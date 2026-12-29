import { randomUUID } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { AICODE_SCOPE, AICODE_SCOPE_COOLDOWN_MS, AICODE_TOKEN_MAX_TTL_S, SCOPES, TOKEN_SAFETY_WINDOW_MS, UNIFIED_BUSINESS_SCOPES } from "../constants"
import type { Deps } from "../deps"
import { assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import { readStateForNetwork, updateState } from "../storage/state"
import { OAuthRequestError, packRefresh, refreshTokensForMetadata, requireActive, splitRefresh, type AuthOptions, type Tokens } from "./token"

export { packRefresh, splitRefresh } from "./token"

export interface StoredAuth extends Tokens {
  type: "oauth"
  accountId: string
  metadata?: Record<string, unknown>
}

type GetAuth = () => Promise<StoredAuth>
type WithRenewal = <Result>(key: string, work: () => Promise<Result>) => Promise<Result>
export type CompareAndSaveAuth = (next: StoredAuth, expected: StoredAuth) => Promise<boolean>
export type TokenKind = "broad" | "aicode"
export type AICodeResult = { ok: true; token: string } | { ok: false; reason: "cooldown" | "scope-missing"; until: number }

export interface TokenManager {
  identity?(getAuth: GetAuth, options?: AuthOptions): Promise<string>
  broad(getAuth: GetAuth, compareAndSave: CompareAndSaveAuth, options?: AuthOptions): Promise<string>
  retryBroad(original: StoredAuth, getAuth: GetAuth, compareAndSave: CompareAndSaveAuth, options?: AuthOptions): Promise<StoredAuth>
  aicode(getAuth: GetAuth, compareAndSave: CompareAndSaveAuth, accountId: string, options?: AuthOptions): Promise<AICodeResult>
  invalidate(accountId: string, kind: TokenKind, usedToken?: string): void
}

export class TokenExpiredError extends OAuthRequestError {
  readonly signIn = "expired" as const

  constructor(status?: number) {
    super("invalid_grant", "The OAuth grant was rejected. Sign in again with the configured client.", status)
    this.name = "TokenExpiredError"
  }
}

interface Flight<Result> {
  controller: AbortController
  result: Promise<Result>
  waiters: number
  committing?: boolean
}

type BroadFlight = Flight<string> & { original: StoredAuth }

interface Login {
  identity: string
  credentials: Tokens
  lastObservation: number
  writing?: StoredAuth
  pending?: { original: StoredAuth; next: StoredAuth }
  resetCooldown: boolean
  broadInvalid?: boolean
  broadRotation?: { original: StoredAuth; committed: StoredAuth }
  broadFlight?: BroadFlight
  aicodeFlight?: Flight<AICodeResult>
  scoped?: { token: string; expires: number }
}

function startFlight<Result>(run: (signal: AbortSignal) => Promise<Result>, finish: (flight: Flight<Result>) => void): Flight<Result> {
  const controller = new AbortController()
  const flight: Flight<Result> = {
    controller, waiters: 0,
    result: Promise.resolve().then(() => run(controller.signal)).finally(() => finish(flight)),
  }
  return flight
}

async function waitFor<Result>(flight: Flight<Result>, signal?: AbortSignal): Promise<Result> {
  requireActive(signal)
  flight.waiters++
  let onAbort: (() => void) | undefined
  try {
    if (!signal) return await flight.result
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "OAuth request was cancelled."))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    const result = await Promise.race([flight.result, cancelled])
    requireActive(signal)
    return result
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    if (--flight.waiters === 0 && signal?.aborted && !flight.committing) flight.controller.abort()
  }
}

function normalizeAccount(accountId: string): string {
  return accountId.trim().toLowerCase()
}

function matches(left: Tokens, right: Tokens): boolean {
  return left.refresh === right.refresh && left.access === right.access && left.expires === right.expires
}

function credentialsOf({ access, refresh, expires }: StoredAuth): Tokens {
  return { access, refresh, expires }
}

async function readAuth(getAuth: GetAuth, signal?: AbortSignal): Promise<{ auth: StoredAuth; key: string }> {
  requireActive(signal)
  let auth: StoredAuth
  try {
    auth = await getAuth()
  } catch {
    requireActive(signal)
    throw new OAuthRequestError("transient", "Could not read the stored OAuth login.")
  }
  requireActive(signal)
  const key = typeof auth?.accountId === "string" ? normalizeAccount(auth.accountId) : ""
  if (!key || auth?.type !== "oauth") throw new OAuthRequestError("denied", "A verified OAuth login is required.")
  if (typeof auth.refresh !== "string" || !splitRefresh(auth.refresh).refreshToken.trim() ||
      typeof auth.access !== "string" || !Number.isFinite(auth.expires)) {
    throw new OAuthRequestError("invalid_response", "The stored OAuth login is incomplete.")
  }
  return { auth: { ...auth, accountId: key }, key }
}

export function aicodeExpiresAt(requestedAt: number, tokenExpiresAt: number): number {
  return Math.min(tokenExpiresAt, requestedAt + AICODE_TOKEN_MAX_TTL_S * 1000)
}

function requireUnexpired(expires: number, now: number): void {
  if (expires <= now) throw new OAuthRequestError("invalid_response", "Token endpoint returned an expired access token.")
}

function loginChanged(): OAuthRequestError {
  return new OAuthRequestError("denied", "The stored OAuth login changed during the request.")
}

function activeBroadFlight(login: Login | undefined): BroadFlight | undefined {
  const flight = login?.broadFlight
  return flight && (!flight.controller.signal.aborted || flight.committing) ? flight : undefined
}

export function createTokenManager(deps: Deps, stateDir: string, withRenewal: WithRenewal = (_key, work) => work()): TokenManager {
  const logins = new Map<string, Login>()
  const pendingCommits = new Map<string, Promise<void>>()
  let observation = 0

  async function enterCommit(key: string): Promise<() => void> {
    const previous = pendingCommits.get(key)
    const { promise, resolve } = Promise.withResolvers<void>()
    pendingCommits.set(key, promise)
    if (previous) await previous
    return () => {
      if (pendingCommits.get(key) === promise) pendingCommits.delete(key)
      resolve()
    }
  }

  function observe(key: string, auth: StoredAuth, readOrder: number): Login {
    const previous = logins.get(key)
    if (previous && previous.pending && isDeepStrictEqual(auth, previous.pending.next)) {
      previous.credentials = credentialsOf(auth)
      previous.broadRotation = { original: previous.pending.original, committed: auth }
      previous.pending = undefined
      previous.lastObservation = Math.max(previous.lastObservation, readOrder)
      return previous
    }
    if (previous && (matches(previous.credentials, auth) || (previous.writing && matches(previous.writing, auth)) ||
      (previous.pending && matches(credentialsOf(previous.pending.original), auth)))) {
      previous.lastObservation = Math.max(previous.lastObservation, readOrder)
      return previous
    }
    if (previous && readOrder < previous.lastObservation) throw loginChanged()
    const login: Login = {
      identity: randomUUID(), credentials: credentialsOf(auth), lastObservation: ++observation, resetCooldown: previous !== undefined,
    }
    logins.set(key, login)
    return login
  }

  function requireCurrent(key: string, login: Login, signal?: AbortSignal, submitted?: string): void {
    requireActive(signal)
    if (logins.get(key) !== login) throw loginChanged()
    if (submitted !== undefined && (login.writing?.refresh ?? login.credentials.refresh) !== submitted) throw loginChanged()
  }

  async function currentAuth(key: string, login: Login, getAuth: GetAuth, signal?: AbortSignal, submitted?: string): Promise<StoredAuth> {
    requireCurrent(key, login, signal)
    const readOrder = ++observation
    const current = await readAuth(getAuth, signal)
    requireCurrent(key, login, signal)
    if (current.key !== key || observe(key, current.auth, readOrder) !== login) throw loginChanged()
    if (submitted !== undefined && current.auth.refresh !== submitted) throw loginChanged()
    return current.auth
  }

  async function exchange(key: string, login: Login, getAuth: GetAuth, before: StoredAuth, signal: AbortSignal, scope?: string, protectAccepted?: () => void) {
    const { refresh } = before
    requireCurrent(key, login, signal)
    const { refreshToken } = splitRefresh(refresh)
    await assertAccountActive(deps, key)
    const started = deps.now()
    const acquisition = AbortSignal.timeout(30_000)
    // A broad refresh may rotate the credential as soon as it is submitted.
    // Protect that acquisition before awaiting fetch, not after reading its body.
    protectAccepted?.()
    const exchangeSignal = protectAccepted ? acquisition : AbortSignal.any([signal, acquisition])
    const metadata = before.metadata
    const unified = metadata?.oauth_client === "unified"
    const requestedScope = scope ?? (unified
      ? (metadata?.account_track === "business" || metadata?.aicode_scope_granted === false ? UNIFIED_BUSINESS_SCOPES.join(" ") : SCOPES.join(" "))
      : undefined)
    const result = await refreshTokensForMetadata(deps, refreshToken, metadata, { signal: exchangeSignal, scope: requestedScope }).catch(async (error: unknown) => {
      if (!unified || scope || !(error instanceof OAuthRequestError) || !["scope", "unified_scope"].includes(error.kind)) throw error
      return refreshTokensForMetadata(deps, refreshToken, metadata, { signal: exchangeSignal, scope: UNIFIED_BUSINESS_SCOPES.join(" ") })
    }).then(
      (tokens) => ({ tokens }), (error: unknown) => ({ error }),
    )
    const committing = protectAccepted !== undefined
    if (committing && "tokens" in result) {
      const { projectId } = splitRefresh(before.refresh)
      login.pending = { original: before, next: { ...before, access: result.tokens.access, expires: result.tokens.expires,
        refresh: packRefresh(result.tokens.refresh, projectId) } }
    }
    const checking = committing ? undefined : signal
    const auth = await currentAuth(key, login, getAuth, checking, refresh)
    requireCurrent(key, login, checking, refresh)
    if (!isDeepStrictEqual(auth, before)) throw loginChanged()
    if ("error" in result) {
      const { error } = result
      if (acquisition.aborted && !signal.aborted) throw new OAuthRequestError("transient", "OAuth token acquisition exceeded its deadline.")
      if (error instanceof OAuthRequestError) {
        if (error.stopReason) await recordAccountDenial(deps, key, error.status ?? 403, JSON.stringify({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: error.stopReason }] } }))
        if (error.terminalGrant) throw new TokenExpiredError(error.status)
        throw error
      }
      throw new OAuthRequestError("transient", "OAuth token refresh failed.")
    }
    return { auth, tokens: result.tokens, started, submitted: refresh }
  }

  async function setCooldown(key: string, login: Login, getAuth: GetAuth, signal: AbortSignal, until: number, submitted: string): Promise<void> {
    let release: (() => void) | undefined
    try {
      await updateState(stateDir, key, async () => {
        release = await enterCommit(key)
        await currentAuth(key, login, getAuth, signal, submitted)
        requireCurrent(key, login, signal, submitted)
        return { aicodeCooldownUntil: until }
      })
      await currentAuth(key, login, getAuth, signal, submitted)
      requireCurrent(key, login, signal, submitted)
    } catch (error) {
      if (error instanceof OAuthRequestError) throw error
      requireCurrent(key, login, signal, submitted)
      throw new OAuthRequestError("transient", "Could not update the AICode cooldown.")
    } finally {
      release?.()
    }
  }

  function startBroadRenewal(key: string, login: Login, original: StoredAuth, getAuth: GetAuth, compareAndSave: CompareAndSaveAuth, pinned = false): BroadFlight {
    const flight: BroadFlight = Object.assign(startFlight<string>((signal) => withRenewal(key, async () => {
      const readOrder = ++observation
      const { auth: current, key: selected } = await readAuth(getAuth, signal)
      requireCurrent(key, login, signal)
      if (selected !== key || pinned && !isDeepStrictEqual(current, original)) throw loginChanged()
      const latest = observe(key, current, readOrder)
      if (latest !== login) {
        if (!pinned && !latest.broadInvalid && current.access.trim() && current.expires > deps.now()) return current.access
        throw loginChanged()
      }
      if (login.pending) {
        const pending = login.pending
        const release = await enterCommit(key)
        try {
          const latestAuth = await currentAuth(key, login, getAuth, signal)
          if (isDeepStrictEqual(latestAuth, pending.next)) {
            login.credentials = credentialsOf(latestAuth)
            login.broadRotation = { original: pending.original, committed: latestAuth }
            login.pending = undefined
            return latestAuth.access
          }
          if (!isDeepStrictEqual(latestAuth, pending.original)) throw loginChanged()
          login.writing = pending.next
          const committed = await compareAndSave(pending.next, pending.original)
          if (committed !== true) throw loginChanged()
          login.credentials = credentialsOf(pending.next)
          login.broadRotation = { original: pending.original, committed: pending.next }
          login.pending = undefined
          login.lastObservation = ++observation
          login.broadInvalid = false
          return pending.next.access
        } finally {
          login.writing = undefined
          release()
        }
      }
      const { auth, tokens, submitted } = await exchange(key, login, getAuth, current, signal, undefined, () => { flight.committing = true })
      const release = await enterCommit(key)
      try {
        requireCurrent(key, login, undefined, submitted)
        const { projectId } = splitRefresh(auth.refresh)
        const updated = { ...auth, access: tokens.access, expires: tokens.expires, refresh: packRefresh(tokens.refresh, projectId) }
        login.pending = { original: auth, next: updated }
        login.writing = updated
        let committed: boolean
        try {
          committed = await compareAndSave(updated, auth)
        } catch {
          throw new OAuthRequestError("transient", "Could not save the refreshed OAuth login.")
        } finally {
          login.writing = undefined
        }
        if (committed !== true) {
          login.pending = undefined
          throw loginChanged()
        }
        requireCurrent(key, login)
        login.credentials = credentialsOf(updated)
        login.broadRotation = { original: auth, committed: updated }
        login.pending = undefined
        login.lastObservation = ++observation
        login.broadInvalid = false
        requireUnexpired(tokens.expires, deps.now())
        return tokens.access
      } finally {
        release()
      }
    }), (finished) => { if (login.broadFlight === finished) login.broadFlight = undefined }), { original })
    login.broadFlight = flight
    return flight
  }

  function cachedScope(login: Login, until: number): AICodeResult | undefined {
    const now = deps.now()
    if (Number.isFinite(until) && until > now) return { ok: false, reason: "cooldown", until }
    if (login.scoped && login.scoped.expires - TOKEN_SAFETY_WINDOW_MS > now) return { ok: true, token: login.scoped.token }
  }

  async function waitBroad(flight: BroadFlight, key: string, signal?: AbortSignal): Promise<string> {
    const token = await waitFor(flight, signal)
    await assertAccountActive(deps, key)
    requireActive(signal)
    return token
  }

  return {
    async identity(getAuth, { signal } = {}) {
      const readOrder = ++observation
      const { auth, key } = await readAuth(getAuth, signal)
      return observe(key, auth, readOrder).identity
    },

    async broad(getAuth, compareAndSave, { signal } = {}) {
      const readOrder = ++observation
      const { auth, key } = await readAuth(getAuth, signal)
      requireActive(signal)
      const login = observe(key, auth, readOrder)
      const active = activeBroadFlight(login)
      if (active) return waitBroad(active, key, signal)
      if (login.pending) return waitBroad(startBroadRenewal(key, login, auth, getAuth, compareAndSave), key, signal)
      await assertAccountActive(deps, key)
      const startedMeanwhile = activeBroadFlight(login)
      if (startedMeanwhile) return waitBroad(startedMeanwhile, key, signal)
      if (!login.broadInvalid && auth.access.trim() && auth.expires - TOKEN_SAFETY_WINDOW_MS > deps.now()) return auth.access
      return waitBroad(startBroadRenewal(key, login, auth, getAuth, compareAndSave), key, signal)
    },

    async retryBroad(snapshot, getAuth, compareAndSave, { signal } = {}) {
      const readOrder = ++observation
      const { auth, key } = await readAuth(getAuth, signal)
      requireActive(signal)
      if (key !== normalizeAccount(snapshot.accountId)) throw loginChanged()
      const original = { ...snapshot, accountId: key }
      await assertAccountActive(deps, key)
      const isOriginal = isDeepStrictEqual(auth, original)
      const login = logins.get(key)
      const active = activeBroadFlight(login)
      const known = login?.broadRotation
      if (active && isDeepStrictEqual(active.original, original) && (isOriginal || isDeepStrictEqual(auth, login?.writing))) {
        await waitFor(active, signal)
      } else if (known && isDeepStrictEqual(known.original, original) && !isDeepStrictEqual(known.committed, original)) {
        if (!isOriginal && !isDeepStrictEqual(auth, known.committed)) throw loginChanged()
      } else {
        if (!isOriginal) throw loginChanged()
        const observed = observe(key, auth, readOrder)
        if (activeBroadFlight(observed)) throw loginChanged()
        observed.broadInvalid = true
        await waitFor(startBroadRenewal(key, observed, original, getAuth, compareAndSave, true), signal)
      }

      const { auth: current } = await readAuth(getAuth, signal)
      requireActive(signal)
      const proof = logins.get(key)?.broadRotation
      if (!proof || !isDeepStrictEqual(proof.original, original) || !isDeepStrictEqual(proof.committed, current)) throw loginChanged()
      requireUnexpired(current.expires, deps.now())
      return current
    },

    async aicode(getAuth, compareAndSave, accountId, { signal } = {}) {
      const readOrder = ++observation
      const { auth, key } = await readAuth(getAuth, signal)
      requireActive(signal)
      if (key !== normalizeAccount(accountId)) {
        throw new OAuthRequestError("denied", "The requested account does not match the verified OAuth login.")
      }
      const login = observe(key, auth, readOrder)
      if (login.pending) await waitFor(activeBroadFlight(login) ?? startBroadRenewal(key, login, auth, getAuth, compareAndSave), signal)
      await assertAccountActive(deps, key)
      const active = login.aicodeFlight
      if (active && !active.controller.signal.aborted) return waitFor(active, signal)

      const flight = startFlight<AICodeResult>(async (signal) => {
        if (!login.resetCooldown) {
          const { aicodeCooldownUntil } = await readStateForNetwork(stateDir, key)
          await currentAuth(key, login, getAuth, signal)
          const cached = cachedScope(login, aicodeCooldownUntil)
          if (cached) return cached
        }

        const broad = activeBroadFlight(login)
        if (broad) await waitFor(broad, signal)
        requireActive(signal)
        return withRenewal(key, async () => {
          if (login.resetCooldown) {
            const current = await currentAuth(key, login, getAuth, signal)
            await setCooldown(key, login, getAuth, signal, 0, current.refresh)
            login.resetCooldown = false
          }
          const { aicodeCooldownUntil } = await readStateForNetwork(stateDir, key)
          const current = await currentAuth(key, login, getAuth, signal)
          const unified = current.metadata?.oauth_client === "unified"
          const cached = cachedScope(login, aicodeCooldownUntil)
          if (cached) return cached
          const result = await exchange(key, login, getAuth, current, signal, AICODE_SCOPE).catch(async (error: unknown) => {
            if (!(error instanceof OAuthRequestError) || error.kind !== "scope" && !(unified && error.kind === "unified_scope") || error.stopReason) throw error
            const until = deps.now() + AICODE_SCOPE_COOLDOWN_MS
            await setCooldown(key, login, getAuth, signal, until, current.refresh)
            return { until }
          })
          if ("until" in result) return { ok: false, reason: "scope-missing", until: result.until }
          const { tokens, started, submitted } = result
          requireCurrent(key, login, signal, submitted)
          requireUnexpired(tokens.expires, deps.now())
          if (tokens.scope !== AICODE_SCOPE) {
            const until = deps.now() + AICODE_SCOPE_COOLDOWN_MS
            await setCooldown(key, login, getAuth, signal, until, submitted)
            requireCurrent(key, login, signal)
            return { ok: false, reason: "scope-missing", until }
          }
          const expires = aicodeExpiresAt(started, tokens.expires)
          requireUnexpired(expires, deps.now())
          login.scoped = { token: tokens.access, expires }
          return { ok: true, token: tokens.access }
        })
      }, (finished) => { if (login.aicodeFlight === finished) login.aicodeFlight = undefined })
      login.aicodeFlight = flight
      return waitFor(flight, signal)
    },

    invalidate(accountId, kind, usedToken) {
      const login = logins.get(normalizeAccount(accountId))
      if (!login) return
      if (kind === "broad") {
        if (usedToken === undefined || usedToken === login.credentials.access) login.broadInvalid = true
      } else if (usedToken === undefined || usedToken === login.scoped?.token) {
        login.scoped = undefined
      }
    },
  }
}
