import { createHash, randomUUID } from "node:crypto"
import { readFileSync, readlinkSync } from "node:fs"
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises"
import { hostname } from "node:os"
import path from "node:path"
import { MODEL_DISCOVERY_RETRY_COOLDOWN_MS } from "../constants"
import { ACCOUNT_STOP_REASONS } from "../protocol/errors"

export interface StoredCatalogModel {
  id: string
  name: string
  npm: string
  reasoning: boolean
  limit: { context: number; output: number }
  modalities: { input: string[]; output: string[] }
  variants: Record<string, { thinkingLevel?: string; reasoningEffort?: string }>
  former?: string[]
  free?: boolean
  tag?: string
  searches?: boolean
}

export interface ModelCache {
  project?: string
  models: Record<string, StoredCatalogModel>
  modelEnums: Record<string, string>
  reroutes: Record<string, string>
  userTier: string
  experiences: Record<string, string>
  nativeFamilies?: string[]
  searchDisabled?: string[]
  variantModels?: Record<string, Record<string, string>>
  outputLimits?: Record<string, number>
  webSearchModelIds?: string[]
  paidTierVerified?: boolean
  fetchedAt: number
  source: "aicode" | "ccpa"
}

export interface QuotaWindowState {
  name: string
  used: number | null
  resetsAt: string
  span: number
  model?: string
  models: string[]
  family: string
  pool: string
  aside?: boolean
  credits?: boolean
  display?: string
  balance?: number
  unit?: string
}

export interface BankedReset {
  resetId: string
  label: string
  expireTime: string
  claimable: boolean
  ineligibleReason: string
  remainingCount: number
  bucketIds: string[]
}

export interface QuotaSnapshot {
  project?: string
  source?: "aicode" | "ccpa"
  windows: QuotaWindowState[]
  resets: BankedReset[]
  creditAmount: number
  creditMin: number
  creditsUsable: boolean
  plan: string
  fetchedAt: number
  creditsCheckedAt: number
  passiveExhaustedAt: number
}

export interface QuotaResetGuard {
  project?: string
  resetId: string
  expireTime: string
  maxRemaining: number
  confirmed: boolean
  pending?: true
}

export interface AccountStop { reason: string; stoppedAt: number }

export class AccountStateUnavailableError extends Error {
  constructor() {
    super("Account state is unavailable. Network access is blocked.")
    this.name = "AccountStateUnavailableError"
  }
}

export interface AccountState {
  version: 1
  accountStop?: AccountStop
  model?: ModelCache
  quota?: QuotaSnapshot
  aicodeCooldownUntil: number
  creditsUnavailableUntil: number
  creditsUnavailableProject?: string
  quotaPollFailedAt?: number
  quotaResetGuards?: QuotaResetGuard[]
  quotaResetRevision?: number
}

const pendingWrites = new Map<string, Promise<void>>()
const auxiliaryCredentialKeys = new Set([
  "Authorization", "Proxy-Authorization", "Authentication-Info", "Proxy-Authentication-Info",
  "Cookie", "Set-Cookie", "X-CSRF-Token", "X-XSRF-Token",
  "API-Key", "X-API-Key", "X-Goog-API-Key", "api_token", "X-API-Token", "api_secret",
  "access_token", "X-Access-Token", "refresh_token", "X-Refresh-Token", "id_token",
  "auth_token", "X-Auth-Token", "bearer_token", "session_token", "X-Session-Token",
  "oauth_token", "oauth_access_token", "oauth_refresh_token", "oauth_id_token",
  "client_id", "client_secret", "oauth_client_id", "oauth_client_secret",
  "AGY_CPA_OAUTH_CLIENT_ID", "AGY_CPA_OAUTH_CLIENT_SECRET", "password",
].map(normalizeMapKey))

export function emptyState(): AccountState {
  return { version: 1, aicodeCooldownUntil: 0, creditsUnavailableUntil: 0 }
}

export function quotaForProject(state: AccountState, project: string): QuotaSnapshot | undefined {
  return state.quota?.project === project ? state.quota : undefined
}

export function accountKeyOf(accountId: string): string {
  return createHash("sha256").update(accountId.toLowerCase()).digest("hex").slice(0, 16)
}

export function stateFile(stateDir: string, accountId: string): string {
  return path.join(stateDir, `${accountKeyOf(accountId)}.json`)
}

const WRITE_LOCK_STALE_MS = 15_000
const RENEW_LOCK_STALE_MS = 60_000
const RESET_LOCK_STALE_MS = 120_000

const lockHost = (() => {
  let ns = ""
  try { ns = readlinkSync("/proc/self/ns/pid") } catch {}
  return `${hostname()} ${ns}`.trim()
})()

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function isLockStale(raw: string, mtimeMs: number, staleMs: number, now: number): boolean {
  let parsed: { pid?: unknown; host?: unknown; at?: unknown } | undefined
  try { parsed = JSON.parse(raw) } catch {}
  const pid = parsed?.pid
  const host = parsed?.host
  const at = typeof parsed?.at === "number" && Number.isFinite(parsed.at) ? parsed.at : undefined
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    const sameHost = host === undefined || host === lockHost
    if (sameHost && !isProcessAlive(pid)) return true
    if (at !== undefined) return now - at > staleMs
  }
  return now - mtimeMs > staleMs
}

export async function claimModelDiscovery(
  stateDir: string,
  accountId: string,
  now = Date.now(),
  cooldownMs = MODEL_DISCOVERY_RETRY_COOLDOWN_MS,
): Promise<boolean> {
  const file = `${stateFile(stateDir, accountId)}.models-attempted`
  await mkdir(path.dirname(file), { recursive: true })
  const marker = JSON.stringify({ at: now, token: randomUUID() })
  for (let attempt = 0; attempt < 2; attempt++) {
    const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    if (handle) {
      try { await handle.writeFile(marker, "utf8") } finally { await handle.close() }
      return true
    }
    const info = await Promise.all([readFile(file, "utf8"), stat(file)]).catch(() => undefined)
    if (!info) continue
    const [raw, stats] = info
    let attemptedAt: number | undefined
    try {
      const parsed = JSON.parse(raw) as { at?: unknown }
      if (typeof parsed?.at === "number" && Number.isFinite(parsed.at)) attemptedAt = parsed.at
    } catch {}
    if (now - (attemptedAt ?? stats.mtimeMs) < cooldownMs) return false
    const check = await readFile(file, "utf8").catch(() => undefined)
    if (check === raw) await unlink(file).catch(() => {})
  }
  return false
}

export async function clearModelDiscovery(stateDir: string, accountId: string): Promise<void> {
  await unlink(`${stateFile(stateDir, accountId)}.models-attempted`).catch(() => {})
}

async function tryFileLock(file: string, staleMs: number): Promise<(() => Promise<void>) | undefined> {
  await mkdir(path.dirname(file), { recursive: true })
  const owner = JSON.stringify({ pid: process.pid, host: lockHost, at: Date.now(), token: randomUUID() })
  for (let attempt = 0; attempt < 2; attempt++) {
    const handle = await open(file, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error
    })
    if (handle) {
      try {
        await handle.writeFile(owner, "utf8")
        await handle.sync()
      } catch (error) {
        await handle.close().catch(() => {})
        await unlink(file).catch(() => {})
        throw error
      }
      await handle.close()
      return async () => {
        const current = await readFile(file, "utf8").catch(() => undefined)
        if (current === owner) await unlink(file).catch(() => {})
      }
    }
    const info = await Promise.all([readFile(file, "utf8"), stat(file)]).catch(() => undefined)
    if (!info) continue
    const [raw, stats] = info
    if (!isLockStale(raw, stats.mtimeMs, staleMs, Date.now())) return undefined
    const check = await readFile(file, "utf8").catch(() => undefined)
    if (check === raw) await unlink(file).catch(() => {})
  }
  return undefined
}

export function lockQuotaReset(stateDir: string, accountId: string): Promise<(() => Promise<void>) | undefined> {
  return tryFileLock(`${path.resolve(stateFile(stateDir, accountId))}.reset-lock`, RESET_LOCK_STALE_MS)
}

async function waitForFileLock(file: string, staleMs: number, message: string): Promise<() => Promise<void>> {
  const deadline = Date.now() + 10_000
  for (;;) {
    const release = await tryFileLock(file, staleMs)
    if (release) return release
    if (Date.now() >= deadline) throw new Error(message)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

export function lockLegacyRenewal(stateDir: string, accountId: string): Promise<() => Promise<void>> {
  return waitForFileLock(`${path.resolve(stateFile(stateDir, accountId))}.renew-lock`, RENEW_LOCK_STALE_MS, "Account renewal is locked by another process.")
}

async function readStateFile(file: string): Promise<AccountState> {
  try {
    return parseNetworkState(await readFile(file, "utf8"))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return emptyState()
    throw new AccountStateUnavailableError()
  }
}

function projectAccountStop(value: unknown): AccountStop | undefined {
  if (value === undefined) return
  const stop = asRecord(value)
  if (typeof stop?.reason !== "string" || !ACCOUNT_STOP_REASONS.has(stop.reason) ||
    typeof stop.stoppedAt !== "number" || !Number.isSafeInteger(stop.stoppedAt) || stop.stoppedAt < 0) {
    throw new AccountStateUnavailableError()
  }
  return { reason: stop.reason, stoppedAt: stop.stoppedAt }
}

function parseNetworkState(contents: string): AccountState {
  try {
    const state = asRecord(JSON.parse(contents))
    if (state?.version !== 1 || asFiniteNumber(state.aicodeCooldownUntil) === undefined ||
      asFiniteNumber(state.creditsUnavailableUntil) === undefined) throw new AccountStateUnavailableError()
    const accountStop = projectAccountStop(state.accountStop)
    return { ...state, ...(accountStop ? { accountStop } : {}) } as unknown as AccountState
  } catch { throw new AccountStateUnavailableError() }
}

function parseState(contents: string): AccountState {
  try {
    const state = asRecord(JSON.parse(contents))
    if (state?.version !== 1) return emptyState()
    const accountStop = projectAccountStop(state.accountStop)
    return { ...state, ...(accountStop ? { accountStop } : {}) } as unknown as AccountState
  } catch { return emptyState() }
}

// Network admission must distinguish unavailable state from an absent cache.
export function readStateForNetwork(stateDir: string, accountId: string): Promise<AccountState> {
  return readStateFile(stateFile(stateDir, accountId))
}

export async function readState(stateDir: string, accountId: string): Promise<AccountState> {
  try {
    return parseState(await readFile(stateFile(stateDir, accountId), "utf8"))
  } catch { return emptyState() }
}

export function readPublishedStateSync(stateDir: string, accountId: string): AccountState {
  try {
    return parseState(readFileSync(stateFile(stateDir, accountId), "utf8"))
  } catch {
    return emptyState()
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items: unknown[] = Array.from(value)
  return items.every((item): item is string => typeof item === "string") ? items : undefined
}

function normalizeMapKey(key: string): string {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase()
}

function projectStringMap(value: unknown): Record<string, string> {
  return Object.fromEntries(Object.entries(asRecord(value) ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === "string" && !auxiliaryCredentialKeys.has(normalizeMapKey(entry[0])),
  ))
}

function projectRecords<Result>(
  value: unknown,
  project: (entry: Record<string, unknown>) => Result | undefined,
): Record<string, Result> {
  return Object.fromEntries(Object.entries(asRecord(value) ?? {}).flatMap(([key, value]) => {
    const entry = asRecord(value)
    const projected = entry && project(entry)
    return projected === undefined ? [] : [[key, projected] as const]
  }))
}

function projectModel(entry: Record<string, unknown>): StoredCatalogModel | undefined {
  const { id, name, npm, reasoning, free, tag, searches } = entry
  const former = asStringArray(entry.former)?.filter((item) => item && item !== id)
  const limit = asRecord(entry.limit)
  const modalities = asRecord(entry.modalities)
  const variants = asRecord(entry.variants)
  const context = asFiniteNumber(limit?.context)
  const output = asFiniteNumber(limit?.output)
  const inputModalities = asStringArray(modalities?.input)
  const outputModalities = asStringArray(modalities?.output)
  if (
    typeof id !== "string" || typeof name !== "string" || typeof npm !== "string" ||
    typeof reasoning !== "boolean" || context === undefined || output === undefined ||
    !inputModalities || !outputModalities || !variants
  ) return undefined

  return {
    id,
    name,
    npm,
    reasoning,
    limit: { context, output },
    modalities: { input: inputModalities, output: outputModalities },
    variants: projectRecords(variants, (variant) => {
      const thinkingLevel = asString(variant.thinkingLevel)
      const reasoningEffort = asString(variant.reasoningEffort)
      if (thinkingLevel !== undefined || reasoningEffort !== undefined) return { thinkingLevel, reasoningEffort }
      if (Object.entries(variant).every(([key, value]) =>
        (key === "thinkingLevel" || key === "reasoningEffort") && value === undefined,
      )) return {}
    }),
    ...(former?.length ? { former } : {}),
    free: typeof free === "boolean" ? free : undefined,
    tag: asString(tag),
    ...(typeof searches === "boolean" ? { searches } : {}),
  }
}

function projectModelCache(model: ModelCache | undefined): ModelCache | undefined {
  if (!model) return undefined
  const { project, models, modelEnums, reroutes, userTier, experiences, variantModels, outputLimits, webSearchModelIds, paidTierVerified, fetchedAt, source } = model
  if (typeof userTier !== "string" || !Number.isFinite(fetchedAt) || (source !== "aicode" && source !== "ccpa")) return undefined
  const projectedVariants = variantModels !== undefined ? projectRecords(variantModels, (entry) => {
    const map = projectStringMap(entry)
    return Object.keys(map).length ? map : undefined
  }) : undefined
  const nativeFamilies = asStringArray(model.nativeFamilies)?.filter(Boolean)
  const searchDisabled = asStringArray(model.searchDisabled)?.filter(Boolean)
  const searchIds = asStringArray(webSearchModelIds)?.filter(Boolean)
  return {
    ...(asString(project) !== undefined ? { project: asString(project) } : {}),
    models: projectRecords(models, projectModel),
    modelEnums: projectStringMap(modelEnums),
    reroutes: projectStringMap(reroutes),
    userTier,
    experiences: projectStringMap(experiences),
    ...(projectedVariants && Object.keys(projectedVariants).length ? { variantModels: projectedVariants } : {}),
    ...(asRecord(outputLimits) ? { outputLimits: Object.fromEntries(Object.entries(outputLimits ?? {}).filter(([key, value]) =>
      !auxiliaryCredentialKeys.has(normalizeMapKey(key)) && typeof value === "number" && Number.isSafeInteger(value) && value > 0)) } : {}),
    ...(nativeFamilies ? { nativeFamilies } : {}),
    ...(searchDisabled?.length ? { searchDisabled } : {}),
    ...(searchIds?.length ? { webSearchModelIds: [...new Set(searchIds)] } : {}),
    ...(typeof paidTierVerified === "boolean" ? { paidTierVerified } : {}),
    fetchedAt,
    source,
  }
}

function projectQuotaWindow(value: unknown): QuotaWindowState | undefined {
  const window = asRecord(value)
  if (!window) return undefined
  const { name, resetsAt, model, family, pool, aside, credits, display, balance, unit } = window
  const used = window.used === null ? null : asFiniteNumber(window.used)
  const span = asFiniteNumber(window.span)
  const models = asStringArray(window.models)
  if (
    typeof name !== "string" || used === undefined || typeof resetsAt !== "string" ||
    span === undefined || !models || typeof family !== "string" || typeof pool !== "string"
  ) return undefined

  return {
    name, used, resetsAt, span, models, family, pool,
    model: asString(model),
    aside: typeof aside === "boolean" ? aside : undefined,
    credits: typeof credits === "boolean" ? credits : undefined,
    display: asString(display),
    balance: asFiniteNumber(balance),
    unit: asString(unit),
  }
}

function projectBankedReset(value: unknown): BankedReset | undefined {
  const reset = asRecord(value)
  if (!reset) return undefined
  const { resetId, label, expireTime, claimable, ineligibleReason } = reset
  const remainingCount = asFiniteNumber(reset.remainingCount)
  const bucketIds = asStringArray(reset.bucketIds)
  if (
    typeof resetId !== "string" || typeof label !== "string" || typeof expireTime !== "string" ||
    typeof claimable !== "boolean" || typeof ineligibleReason !== "string" || remainingCount === undefined || !bucketIds
  ) return undefined

  return { resetId, label, expireTime, claimable, ineligibleReason, remainingCount, bucketIds }
}

function projectQuota(quota: QuotaSnapshot | undefined): QuotaSnapshot | undefined {
  if (!quota) return undefined
  const { windows, resets, creditAmount, creditMin, creditsUsable, plan, fetchedAt, creditsCheckedAt, passiveExhaustedAt } = quota
  if (
    !Array.isArray(windows) || !Array.isArray(resets) || typeof creditsUsable !== "boolean" || typeof plan !== "string" ||
    ![creditAmount, creditMin, fetchedAt, creditsCheckedAt, passiveExhaustedAt].every(Number.isFinite)
  ) return undefined

  return {
    project: asString(quota.project),
    ...(quota.source === "aicode" || quota.source === "ccpa" ? { source: quota.source } : {}),
    windows: Array.from(windows, projectQuotaWindow).filter((window): window is QuotaWindowState => window !== undefined),
    resets: Array.from(resets, projectBankedReset).filter((reset): reset is BankedReset => reset !== undefined),
    creditAmount, creditMin, creditsUsable, plan, fetchedAt, creditsCheckedAt, passiveExhaustedAt,
  }
}

function projectResetGuard(value: unknown): QuotaResetGuard | undefined {
  const guard = asRecord(value)
  if (!guard) return undefined
  const { resetId, expireTime, maxRemaining, confirmed } = guard
  if (typeof resetId !== "string" || !resetId || typeof expireTime !== "string" || typeof confirmed !== "boolean" ||
    typeof maxRemaining !== "number" || !Number.isSafeInteger(maxRemaining) || maxRemaining < 0) return undefined
  return { project: asString(guard.project), resetId, expireTime, maxRemaining, confirmed, pending: guard.pending === true ? true : undefined }
}

async function replaceStateFile(file: string, state: AccountState): Promise<void> {
  const { model, quota, aicodeCooldownUntil, creditsUnavailableUntil, creditsUnavailableProject, quotaPollFailedAt, quotaResetGuards, quotaResetRevision } = state
  const contents = JSON.stringify({
    version: 1,
    accountStop: projectAccountStop(state.accountStop),
    model: projectModelCache(model),
    quota: projectQuota(quota),
    aicodeCooldownUntil: asFiniteNumber(aicodeCooldownUntil) ?? 0,
    creditsUnavailableUntil: asFiniteNumber(creditsUnavailableUntil) ?? 0,
    creditsUnavailableProject: asString(creditsUnavailableProject),
    quotaPollFailedAt: asFiniteNumber(quotaPollFailedAt),
    quotaResetGuards: Array.isArray(quotaResetGuards) && quotaResetGuards.length ? quotaResetGuards.map(projectResetGuard).filter(Boolean) : undefined,
    quotaResetRevision: asFiniteNumber(quotaResetRevision),
  })

  await mkdir(path.dirname(file), { recursive: true })
  const temporaryFile = `${file}.tmp-${randomUUID()}`
  const handle = await open(temporaryFile, "wx", 0o600)
  try {
    try {
      await handle.writeFile(contents, "utf8")
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(temporaryFile, file)
  } catch (error) {
    await unlink(temporaryFile).catch(() => {})
    throw error
  }
}

async function serializeWrite(file: string, write: () => Promise<void>): Promise<void> {
  const key = process.platform === "win32" ? file.toLowerCase() : file
  const previous = pendingWrites.get(key) ?? Promise.resolve()
  const pending = previous.catch(() => {}).then(async () => {
    const release = await waitForFileLock(`${file}.write-lock`, WRITE_LOCK_STALE_MS, "Account state is locked by another process.")
    try { await write() } finally { await release() }
  })
  pendingWrites.set(key, pending)
  try {
    await pending
  } finally {
    if (pendingWrites.get(key) === pending) pendingWrites.delete(key)
  }
}

export function writeState(stateDir: string, accountId: string, state: AccountState): Promise<void> {
  const file = path.resolve(stateFile(stateDir, accountId))
  return serializeWrite(file, async () => {
    const current = await readStateFile(file)
    await replaceStateFile(file, { ...state, accountStop: current.accountStop ?? state.accountStop })
  })
}

// Only the explicit offline recovery action may remove a recorded stop.
export function clearStoredAccountStop(stateDir: string, accountId: string): Promise<void> {
  const file = path.resolve(stateFile(stateDir, accountId))
  return serializeWrite(file, async () => {
    const state = await readStateFile(file)
    if (state.accountStop) await replaceStateFile(file, { ...state, accountStop: undefined })
  })
}

export function updateState(
  stateDir: string,
  accountId: string,
  updater: (state: AccountState) => Partial<AccountState> | Promise<Partial<AccountState>>,
): Promise<void> {
  const file = path.resolve(stateFile(stateDir, accountId))
  return serializeWrite(file, async () => {
    const state = await readStateFile(file)
    const patch = await updater(state)
    await replaceStateFile(file, { ...state, ...patch, accountStop: state.accountStop ?? patch.accountStop, version: 1 })
  })
}
