import { isDeepStrictEqual } from "node:util"
import { hostAccountID, scopedHostAuth, type ReadHostAuth } from "../auth/host"
import { asRecord, asText, OAuthRequestError, requireActive, splitRefresh } from "../auth/token"
import { TokenExpiredError, type StoredAuth, type TokenManager } from "../auth/token-manager"
import { ACTION_PROXY_HANDOFF_TTL_MS, ACTION_REFRESH_TIMEOUT_MS, DEFAULT_POLL_COOLDOWN_MIN, MIN_POLL_COOLDOWN_MIN } from "../constants"
import type { Deps } from "../deps"
import { lockQuotaReset, quotaForProject, readState, readStateForNetwork, AccountStateUnavailableError, updateState, type AccountState, type BankedReset, type QuotaResetGuard, type QuotaSnapshot } from "../storage/state"
import { assertAccountActive, AccountStoppedError, clearAccountStop } from "../storage/account-guard"
import { formatPlanTier, resetOffers, snapshotFromStatus, usageFromSnapshot, type UsageAnswer } from "./adapter"
import { fetchCCPAQuotaStatus, fetchQuotaStatus, quotaProjectOf, QuotaRequestError, type QuotaStatus } from "./fetcher"
import { claimBankedReset } from "./reset"

type UsageHookOptions = { signal?: AbortSignal; asked?: boolean; printOnly?: boolean }
type Settings = { autoPollUsage: boolean; creditsFallback: boolean; cardActions: boolean }
type Session = { token: string; project: string; tier: string; verify: () => Promise<void> }
type CCPASession = Session & { retry: () => Promise<void> }
type RefreshFlight = { controller: AbortController; result: Promise<boolean>; waiters: number; project: string }
type PublishedOffers = { ids: Set<string>; project: string }
type PendingManualRefresh = { project: string; expiresAt: number; fromProxyHandoff?: boolean }
type RecentActionRefresh = { project: string; expiresAt: number }

class QuotaUnavailable extends QuotaRequestError {
  constructor() { super("AICode v1alpha is unavailable for this account — quota and resets are unavailable.") }
}

const changedReset = () => new QuotaRequestError("The reset card changed or expired. Read the card and confirm again.")
const busyClaim = () => new QuotaRequestError("A quota reset is already in progress for this account.")
const missingAction = (id: string) => new QuotaRequestError(/^[a-z0-9_-]{1,40}$/.test(id)
  ? `the card doesn't have the action ${id}` : "the card doesn't have the requested action")

export function pollCooldownMs(minutes: number | undefined): number {
  const configured = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_POLL_COOLDOWN_MIN
  return Math.max(MIN_POLL_COOLDOWN_MIN, configured) * 60_000
}

function quotaError(error: unknown): string {
  return error instanceof QuotaRequestError || error instanceof OAuthRequestError || error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError
    ? error.message : "Could not update quota for this account."
}

function expired(): UsageAnswer {
  return { error: "The stored OAuth login has expired. Sign in again to see quota.", signIn: "expired", windows: [] }
}

function resetGuards(state: AccountState): QuotaResetGuard[] {
  return Array.isArray(state.quotaResetGuards) ? state.quotaResetGuards : []
}

function appliesTo(guard: QuotaResetGuard, reset: BankedReset, now: number): boolean {
  return guard.resetId === reset.resetId && !(Date.parse(guard.expireTime) <= now && Date.parse(reset.expireTime) > now)
}

function visibleQuota(state: AccountState, project: string, now: number, hideResets = false, ownGuard?: QuotaResetGuard): QuotaSnapshot | undefined {
  const quota = quotaForProject(state, project)
  if (!quota) return undefined
  const blocked = resetGuards(state).filter((guard) => !isDeepStrictEqual(guard, ownGuard))
  return { ...quota, resets: hideResets ? [] : quota.resets.filter((reset) => !blocked.some((guard) => appliesTo(guard, reset, now))) }
}

function debit(reset: BankedReset, guard: QuotaResetGuard): BankedReset {
  const remainingCount = Math.min(reset.remainingCount, guard.maxRemaining)
  return { ...reset, remainingCount, claimable: reset.claimable && remainingCount > 0 }
}

function tierOf(auth: StoredAuth | undefined): string {
  const meta = asRecord(auth?.metadata)
  return asText(meta?.paidTier) || asText(meta?.paid_tier) || asText(meta?.currentTier) || asText(meta?.current_tier)
}

function usableCachedPlan(value: string | undefined): string {
  const trimmed = asText(value)
  return trimmed && trimmed.length <= 64 && !/\.\s/.test(trimmed) ? trimmed : ""
}

function refreshedState(state: AccountState, status: QuotaStatus, project: string, now: number, tier = "", source?: "aicode" | "ccpa"): Partial<AccountState> {
  const quota = snapshotFromStatus(status, now)
  const guards = resetGuards(state).filter((guard) => {
    if (guard.project !== project || guard.pending || !guard.confirmed) return true
    const matches = quota.resets.filter(({ resetId }) => resetId === guard.resetId)
    if (matches.length !== 1) return true
    const [reset] = matches
    const lower = reset.claimable && reset.remainingCount > 0 && reset.remainingCount <= guard.maxRemaining
    return appliesTo(guard, reset, now) && !lower
  })
  const confirmed = guards.filter((guard) => guard.project === project && guard.confirmed)
  const plan = quota.plan || formatPlanTier(tier) || formatPlanTier(state.model?.userTier ?? "") || usableCachedPlan(quotaForProject(state, project)?.plan)
  return {
    quota: { ...quota, project, ...(source ? { source } : {}), plan, resets: quota.resets.map((reset) => {
      const guard = confirmed.find((guard) => appliesTo(guard, reset, now))
      return guard ? debit(reset, guard) : reset
    }) },
    quotaResetGuards: guards,
    quotaPollFailedAt: undefined,
    ...(status.creditsVerified === true && quota.creditsUsable && state.creditsUnavailableProject === project
      ? { creditsUnavailableUntil: 0, creditsUnavailableProject: undefined } : {}),
  }
}

async function waitForRefresh(flight: RefreshFlight, signal?: AbortSignal): Promise<boolean> {
  requireActive(signal)
  flight.waiters++
  let onAbort: (() => void) | undefined
  try {
    if (!signal) return await flight.result
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "The quota request was cancelled."))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    const result = await Promise.race([flight.result, cancelled])
    requireActive(signal)
    return result
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    if (--flight.waiters === 0 && signal?.aborted) flight.controller.abort()
  }
}

export function createQuotaHooks(deps: Deps, tm: TokenManager, client: unknown, settings: () => Settings, pollMinutes = deps.pollCooldownMinutes) {
  const { stateDir } = deps
  const refreshes = new Map<string, RefreshFlight>()
  const actionRefreshes = new Set<string>()
  const claiming = new Set<string>()
  const offers = new Map<string, PublishedOffers>()
  const pendingManualRefreshes = new Map<string, PendingManualRefresh>()
  const recentActionRefreshes = new Map<string, RecentActionRefresh>()
  const actionNeedsUsageHandoff = new Map<string, number>()
  const manualRefreshHandoffMs = 30_000
  const recentActionDedupMs = 10_000

  const useAICode = () => deps.useAICode === true
  const quotaSource = (): "aicode" | "ccpa" => useAICode() ? "aicode" : "ccpa"
  const available = (state: AccountState, now: number) => !state.accountStop && (!useAICode() || !(state.aicodeCooldownUntil > now))
  const isTransientRefreshFailure = (error: unknown) =>
    (error instanceof OAuthRequestError && error.kind === "transient") ||
    (error instanceof QuotaRequestError && !error.refused && !(error instanceof QuotaUnavailable))
  const isNetworkUnreachable = (error: unknown) =>
    (error instanceof OAuthRequestError && error.kind === "transient" && error.status === undefined && /could not be reached/i.test(error.message)) ||
    (error instanceof QuotaRequestError && !error.refused && error.status === undefined && !(error instanceof QuotaUnavailable) && /could not be reached/i.test(error.message))
  const due = (state: AccountState, project: string, now: number) => {
    const cached = quotaForProject(state, project)
    const cooldown = pollCooldownMs(pollMinutes)
    const failedAt = state.quotaPollFailedAt ?? -Infinity
    if (!cached || cached.source !== quotaSource()) {
      return cooldown > 0 ? now - failedAt >= cooldown : now > failedAt
    }
    const last = Math.max(cached.fetchedAt || -Infinity, failedAt)
    return cooldown > 0 ? now - last >= cooldown : now > last
  }
  const noteFailure = (accountId: string) => updateState(stateDir, accountId, () => ({ quotaPollFailedAt: deps.now() })).catch(() => {})

  async function sessionFor(accountId: string, read: ReadHostAuth, signal?: AbortSignal): Promise<Session> {
    await assertAccountActive(deps, accountId)
    const { getAuth, save } = scopedHostAuth(client, accountId, { stateDir, read })
    let observed: StoredAuth | undefined
    const scoped = await tm.aicode(async () => observed = await getAuth(), save, accountId, { signal })
    requireActive(signal)
    if (!scoped.ok) throw new QuotaUnavailable()
    return { token: scoped.token, project: quotaProjectOf(observed), tier: tierOf(observed), async verify() {
      requireActive(signal)
      await assertAccountActive(deps, accountId)
      const current = await getAuth()
      requireActive(signal)
      if (!isDeepStrictEqual(current, observed)) throw new QuotaRequestError("The stored OAuth login changed during the quota request.")
    } }
  }

  async function sessionForCCPA(accountId: string, read: ReadHostAuth, signal?: AbortSignal): Promise<CCPASession> {
    await assertAccountActive(deps, accountId)
    const { getAuth, save } = scopedHostAuth(client, accountId, { stateDir, read })
    let token = await tm.broad(getAuth, save, { signal })
    let observed = await getAuth()
    requireActive(signal)
    if (observed.access !== token) throw new QuotaRequestError("The stored OAuth login changed during the quota request.")
    const session: CCPASession = {
      token,
      project: quotaProjectOf(observed),
      tier: tierOf(observed),
      async verify() {
        requireActive(signal)
        await assertAccountActive(deps, accountId)
        const current = await getAuth()
        requireActive(signal)
        if (!isDeepStrictEqual(current, observed)) throw new QuotaRequestError("The stored OAuth login changed during the quota request.")
      },
      async retry() {
        requireActive(signal)
        await assertAccountActive(deps, accountId)
        observed = await tm.retryBroad(observed, getAuth, save, { signal })
        requireActive(signal)
        session.token = observed.access
        session.project = quotaProjectOf(observed)
        session.tier = tierOf(observed)
      },
    }
    return session
  }

  async function saveStatus(accountId: string, before: AccountState, status: QuotaStatus, auth: Session, source: "aicode" | "ccpa", signal?: AbortSignal): Promise<void> {
    await updateState(stateDir, accountId, (state) => {
      requireActive(signal)
      if (state.accountStop) throw new AccountStoppedError(state.accountStop.reason)
      if (state.quotaResetRevision !== before.quotaResetRevision || !isDeepStrictEqual(resetGuards(state), resetGuards(before))) {
        throw new QuotaRequestError("A quota reset changed during the read. Refresh quota again.")
      }
      if (state.quota?.project !== before.quota?.project && state.quota?.project !== auth.project) {
        throw new QuotaRequestError("The cached quota project changed during the read. Refresh quota again.")
      }
      return refreshedState(state, status, auth.project, deps.now(), auth.tier, source)
    })
  }

  async function fetchAndSave(accountId: string, auth: Session, signal?: AbortSignal): Promise<void> {
    const before = await readStateForNetwork(stateDir, accountId)
    await auth.verify()
    const status = await fetchQuotaStatus(deps, auth.token, auth.project, signal, accountId)
    await auth.verify()
    await saveStatus(accountId, before, status, auth, "aicode", signal)
  }

  async function fetchAndSaveCCPA(accountId: string, auth: CCPASession, read: ReadHostAuth, signal?: AbortSignal): Promise<void> {
    const before = await readStateForNetwork(stateDir, accountId)
    await auth.verify()
    let status: QuotaStatus
    try {
      status = await fetchCCPAQuotaStatus(deps, auth.token, auth.project, signal, accountId, before.model)
    } catch (error) {
      if (!(error instanceof QuotaRequestError && error.status === 401)) throw error
      await auth.retry()
      status = await fetchCCPAQuotaStatus(deps, auth.token, auth.project, signal, accountId, before.model)
    }
    await auth.verify()
    if (settings().creditsFallback && !(before.aicodeCooldownUntil > deps.now())) {
      try {
        const aicodeAuth = await sessionFor(accountId, read, signal)
        if (aicodeAuth.project === auth.project) {
          const extras = await fetchQuotaStatus(deps, aicodeAuth.token, aicodeAuth.project, signal, accountId)
          await aicodeAuth.verify()
          status = {
            ...status,
            availableCredits: extras.availableCredits,
            creditsVerified: extras.creditsVerified,
            ...(extras.summary?.bankedResets.length ? { summary: { description: "", groups: [], bankedResets: extras.summary.bankedResets } } : {}),
          }
        }
      } catch (error) {
        requireActive(signal)
        if (error instanceof AccountStoppedError) throw error
      }
    }
    await saveStatus(accountId, before, status, auth, "ccpa", signal)
  }

  const projectChangedError = () => new QuotaRequestError("The quota project changed during the refresh. Refresh quota again.")

  async function executeRefresh(accountId: string, project: string, read: ReadHostAuth, force: boolean, signal?: AbortSignal): Promise<boolean> {
    const state = await readStateForNetwork(stateDir, accountId)
    requireActive(signal)
    if (state.accountStop) throw new AccountStoppedError(state.accountStop.reason)
    if (!available(state, deps.now())) throw new QuotaUnavailable()
    if (!force && (!settings().autoPollUsage || !due(state, project, deps.now()))) return false
    if (!force) {
      let started = false
      await updateState(stateDir, accountId, (current) => {
        requireActive(signal)
        const now = deps.now()
        if (!available(current, now)) throw new QuotaUnavailable()
        if (!settings().autoPollUsage || !due(current, project, now)) return {}
        started = true
        return { quotaPollFailedAt: now }
      })
      if (!started) return false
    }
    try {
      if (useAICode()) {
        const auth = await sessionFor(accountId, read, signal)
        if (auth.project !== project) throw projectChangedError()
        await fetchAndSave(accountId, auth, signal)
      } else {
        const auth = await sessionForCCPA(accountId, read, signal)
        if (auth.project !== project) throw projectChangedError()
        await fetchAndSaveCCPA(accountId, auth, read, signal)
      }
      return true
    } catch (error) {
      if (!force && !signal?.aborted && !(error instanceof QuotaUnavailable)) await noteFailure(accountId)
      throw error
    }
  }

  async function refresh(accountId: string, project: string, read: ReadHostAuth, force: boolean, signal?: AbortSignal): Promise<void> {
    requireActive(signal)
    await assertAccountActive(deps, accountId)
    if (claiming.has(accountId)) throw busyClaim()
    let flight = refreshes.get(accountId)
    if (flight && !flight.controller.signal.aborted && flight.project !== project) throw projectChangedError()
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController()
      const started: RefreshFlight = {
        controller, waiters: 0, project,
        result: Promise.resolve().then(() => executeRefresh(accountId, project, read, force, controller.signal)).finally(() => {
          if (refreshes.get(accountId) === started) refreshes.delete(accountId)
        }),
      }
      refreshes.set(accountId, started)
      flight = started
    }
    if (!await waitForRefresh(flight, signal) && force) await refresh(accountId, project, read, true, signal)
  }

  async function refreshManualAction(accountId: string, project: string, read: ReadHostAuth, signal?: AbortSignal): Promise<void> {
    requireActive(signal)
    await assertAccountActive(deps, accountId)
    if (claiming.has(accountId)) throw busyClaim()
    actionRefreshes.add(accountId)
    try {
      await executeRefresh(accountId, project, read, true, signal)
    } finally {
      actionRefreshes.delete(accountId)
    }
  }

  async function useReset(accountId: string, project: string, id: string, read: ReadHostAuth, signal?: AbortSignal) {
    await assertAccountActive(deps, accountId)
    if (claiming.has(accountId)) throw busyClaim()
    const published = offers.get(accountId)
    if (!published?.ids.has(id)) throw missingAction(id)
    if (published.project !== project) throw changedReset()
    if (refreshes.has(accountId) || actionRefreshes.has(accountId)) throw new QuotaRequestError("Quota is being refreshed. Read the card and confirm again.")
    const select = (state: AccountState, ownGuard?: QuotaResetGuard): BankedReset => {
      requireActive(signal)
      const now = deps.now()
      if (!available(state, now) || !settings().cardActions) throw new QuotaUnavailable()
      if (ownGuard && !resetGuards(state).some((current) => isDeepStrictEqual(current, ownGuard))) throw changedReset()
      const visible = visibleQuota(state, project, now, false, ownGuard)
      const selected = resetOffers(visible?.resets ?? [], accountId, now, published.project).find(({ action }) => action.id === id)?.reset
      if (!selected) throw changedReset()
      return selected
    }

    claiming.add(accountId)
    let unlock: (() => Promise<void>) | undefined
    try {
      unlock = await lockQuotaReset(stateDir, accountId)
      if (!unlock) throw busyClaim()
      select(await readStateForNetwork(stateDir, accountId))
      const session = await sessionFor(accountId, read, signal)
      if (session.project !== project) throw changedReset()
      await session.verify()
      const requestId = crypto.randomUUID()
      const reservation: { reset?: BankedReset; guard?: QuotaResetGuard } = {}
      await updateState(stateDir, accountId, (state) => {
        const reset = select(state)
        const guard: QuotaResetGuard = { project, resetId: reset.resetId, expireTime: reset.expireTime, maxRemaining: reset.remainingCount - 1, confirmed: false, pending: true }
        reservation.reset = reset
        reservation.guard = guard
        return { quotaResetGuards: [...resetGuards(state), guard], quotaResetRevision: (state.quotaResetRevision ?? 0) + 1 }
      })
      const { reset, guard } = reservation
      if (!guard || !reset) throw changedReset()
      const updateGuard = (uncertain: boolean) => updateState(stateDir, accountId, (state) => ({
        quotaResetGuards: resetGuards(state).flatMap((current) => !isDeepStrictEqual(current, guard) ? [current]
          : uncertain ? [{ ...guard, pending: undefined }] : []),
        ...(uncertain ? { quotaPollFailedAt: deps.now() } : {}),
      })).catch(() => {})
      try {
        await session.verify()
        if (!isDeepStrictEqual(select(await readStateForNetwork(stateDir, accountId), guard), reset)) throw changedReset()
      } catch (error) {
        await updateGuard(false)
        throw error
      }
      offers.delete(accountId)
      const result = await claimBankedReset(deps, session.token, session.project, guard.resetId, requestId, signal, accountId)
      if (!result.ok) {
        await updateGuard(result.uncertain === true)
        throw new QuotaRequestError(result.error)
      }

      try {
        await updateState(stateDir, accountId, (state) => {
          const quotaResetGuards = [...resetGuards(state).filter((current) => !isDeepStrictEqual(current, guard)), { ...guard, confirmed: true, pending: undefined }]
          const quota = quotaForProject(state, project)
          if (!quota) return { quotaResetGuards }
          const partial = result.status && snapshotFromStatus(result.status, deps.now())
          const resets = partial && (partial.resets.length || result.status?.summary?.emptyResetInventory) ? partial.resets : quota.resets
          return {
            quota: {
              ...quota, plan: partial?.plan || quota.plan,
              windows: partial?.windows.length ? [...quota.windows.filter((window) => !window.pool || window.models.length), ...partial.windows] : quota.windows,
              resets: resets.map((item) => appliesTo(guard, item, deps.now()) ? debit(item, guard) : item),
            },
            quotaResetGuards,
          }
        })
      } catch {
        return { message: "Reset card used, but the result could not be saved locally.", messages: {
          zh: "已使用 1 张重置卡，但无法保存结果。", "zh-TW": "已使用 1 張重置卡，但無法儲存結果。",
        } }
      }
      try {
        await fetchAndSave(accountId, session, signal)
        recentActionRefreshes.set(accountId, { project, expiresAt: deps.now() + recentActionDedupMs })
      } catch {
        await noteFailure(accountId)
        return { message: "Reset card used, but quota could not be refreshed.", messages: {
          zh: "已使用 1 张重置卡，但未能刷新额度。", "zh-TW": "已使用 1 張重置卡，但未能重新整理額度。",
        } }
      }
      return { message: "Reset card used and quota refreshed", messages: { zh: "已使用 1 张重置卡并刷新额度", "zh-TW": "已使用 1 張重置卡並重新整理額度" } }
    } finally {
      if (unlock) await unlock().catch(() => {})
      claiming.delete(accountId)
    }
  }

  return {
    async usage(getAuth: ReadHostAuth, _provider: unknown, { signal }: UsageHookOptions = {}): Promise<UsageAnswer> {
      let auth: unknown
      try {
        requireActive(signal)
        auth = await getAuth()
        requireActive(signal)
      } catch (error) {
        return { error: signal?.aborted ? quotaError(error) : "Could not read the stored OAuth login.", signIn: "kept", windows: [] }
      }
      const accountId = hostAccountID(auth)
      const stored = asRecord(auth)
      if (!accountId || !splitRefresh(asText(stored?.refresh)).refreshToken.trim()) {
        offers.delete(accountId)
        return expired()
      }
      let state = await readState(stateDir, accountId)
      let failure: string | undefined
      const project = quotaProjectOf(auth)
      const now = deps.now()
      const pendingManual = pendingManualRefreshes.get(accountId)
      if (pendingManual) pendingManualRefreshes.delete(accountId)
      const handoffDue = !!pendingManual && pendingManual.project === project && pendingManual.expiresAt > now
      const recentAction = recentActionRefreshes.get(accountId)
      if (recentAction) recentActionRefreshes.delete(accountId)
      const skipDuplicateAfterAction = !handoffDue && !!recentAction && recentAction.project === project && recentAction.expiresAt > now &&
        quotaForProject(state, project)?.source === quotaSource()
      const flight = refreshes.get(accountId)
      const autoDue = !skipDuplicateAfterAction && settings().autoPollUsage && (flight && !flight.controller.signal.aborted || due(state, project, now))
      if ((handoffDue || autoDue) && available(state, now) && !claiming.has(accountId)) {
        try {
          await refresh(accountId, project, getAuth, handoffDue, signal)
          if (handoffDue && pendingManual?.fromProxyHandoff) {
            actionNeedsUsageHandoff.set(accountId, deps.now() + ACTION_PROXY_HANDOFF_TTL_MS)
          }
        } catch (error) {
          if (error instanceof TokenExpiredError) { offers.delete(accountId); return expired() }
          if (!(error instanceof QuotaUnavailable)) failure = quotaError(error)
        }
        state = await readState(stateDir, accountId)
      }
      const options = settings()
      const time = deps.now()
      const aicodeAvailable = available(state, time)
      const snapshot = visibleQuota(state, project, time, claiming.has(accountId))
      const negativeCredits = state.creditsUnavailableProject === project && state.creditsUnavailableUntil > time
      const answer = usageFromSnapshot(snapshot, { ...options, creditsFallback: options.creditsFallback && !negativeCredits,
        accountId, quotaProject: project, aicodeAvailable, now: time, accountStop: state.accountStop })
      const published = answer.actions?.filter(({ id }) => id === "reset" || id.startsWith("reset-"))
      if (published?.length) offers.set(accountId, { project, ids: new Set(published.map(({ id }) => id)) })
      else offers.delete(accountId)
      return { ...answer, ...(failure ? { error: failure } : {}), signIn: "kept" }
    },

    async action(getAuth: ReadHostAuth, _provider: unknown, { id, signal }: { id: string; signal?: AbortSignal }) {
      if (id !== "resume-account" && id !== "refresh-quota" && id !== "reset" && !/^reset-[0-9a-f]{32}$/.test(id)) throw missingAction(id)
      requireActive(signal)
      let auth: unknown
      try { auth = await getAuth() } catch { requireActive(signal); throw new QuotaRequestError("Could not read the stored OAuth login.") }
      requireActive(signal)
      const accountId = hostAccountID(auth)
      if (!accountId) throw new QuotaRequestError("A verified OAuth login is required.")
      const project = quotaProjectOf(auth)
      try {
        if (id === "resume-account") {
          if (!settings().cardActions || !(await readStateForNetwork(stateDir, accountId)).accountStop) throw missingAction(id)
          requireActive(signal)
          await clearAccountStop(deps, accountId)
          offers.delete(accountId)
          return { message: "Account resumed locally. No verification request was sent.", messages: {
            zh: "已在本地恢复账号，未发送验证请求。", "zh-TW": "已在本機恢復帳號，未傳送驗證請求。",
          } }
        }
        await assertAccountActive(deps, accountId)
        if (id !== "refresh-quota") return await useReset(accountId, project, id, getAuth, signal)
        pendingManualRefreshes.delete(accountId)
        recentActionRefreshes.delete(accountId)
        const handoffReply = {
          message: "Quota refreshed via provider proxy",
          messages: { zh: "已通过代理刷新额度", "zh-TW": "已透過代理重新整理額度" },
        }
        const canHandoffViaUsage = settings().cardActions
        if (canHandoffViaUsage && (actionNeedsUsageHandoff.get(accountId) ?? 0) > deps.now()) {
          const state = await readStateForNetwork(stateDir, accountId)
          if (state.accountStop) throw new AccountStoppedError(state.accountStop.reason)
          if (!available(state, deps.now())) throw new QuotaUnavailable()
          pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs, fromProxyHandoff: true })
          return handoffReply
        }
        const timeout = canHandoffViaUsage ? new AbortController() : undefined
        const timeoutMs = deps.actionRefreshTimeoutMs ?? ACTION_REFRESH_TIMEOUT_MS
        const timer = timeout ? setTimeout(() => timeout.abort(), timeoutMs) : undefined
        const combined = timeout ? (signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal) : signal
        try {
          await refreshManualAction(accountId, project, getAuth, combined)
        } catch (error) {
          const timedOut = !!timeout?.signal.aborted && !signal?.aborted
          if (canHandoffViaUsage && !signal?.aborted && (timedOut || isNetworkUnreachable(error))) {
            pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs, fromProxyHandoff: true })
            return handoffReply
          }
          if (!signal?.aborted && isTransientRefreshFailure(error)) {
            pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs })
          }
          throw error
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        actionNeedsUsageHandoff.delete(accountId)
        recentActionRefreshes.set(accountId, { project, expiresAt: deps.now() + recentActionDedupMs })
        return { message: "Quota refreshed", messages: { zh: "额度已刷新", "zh-TW": "額度已重新整理" } }
      } catch (error) {
        throw new QuotaRequestError(quotaError(error))
      }
    },
  }
}
