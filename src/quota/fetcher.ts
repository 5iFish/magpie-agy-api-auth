import { asRecord, asText, requireActive, splitRefresh } from "../auth/token"
import { AICODE_API_VERSION, CCPA_API_VERSION } from "../constants"
import type { Deps } from "../deps"
import { normalizeModelID } from "../models/catalog"
import { errorInfoReasons, hasExplicitDenial } from "../protocol/errors"
import { assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import type { BankedReset, ModelCache } from "../storage/state"

export interface QuotaBucket {
  bucketId: string
  displayName: string
  description: string
  refreshWindowLabel: string
  window: string
  remainingFraction: number | null
  remainingAmount: number | null
  disabled: boolean
  resetTime: string
}

export interface QuotaGroup { displayName: string; description: string; buckets: QuotaBucket[] }

export interface QuotaStatus {
  buckets: { remainingFraction: number | null; resetTime: string; quotaType: string; modelId: string; modelIds?: string[]; displayName: string }[]
  groups: QuotaGroup[]
  summary: { description: string; groups: QuotaGroup[]; bankedResets: BankedReset[]; emptyResetInventory?: true } | null
  availableCredits: { creditType: string; creditAmount: number; minimumUsable: number }[]
  overageEnabled: boolean | null
  description?: string
  creditsVerified?: boolean
}

type JSONRecord = Record<string, unknown>
type ClaimBody = { resetId: string; requestId: string }

const localProjects = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"])
const sharedConsumerProjects = new Set(["aicode-consumers"])
const refusedStatuses = new Set([400, 401, 403, 404, 405, 422])
const refusedRpcStatuses = new Set(["INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND", "FAILED_PRECONDITION", "UNIMPLEMENTED"])
const refusedRpcCodes = new Set([3, 5, 7, 9, 12, 16])

function effectiveQuotaProject(value: string): string {
  const project = value.trim().replace(/^projects\//i, "")
  return /^[a-z0-9._:-]{1,256}$/i.test(project) && !localProjects.has(project.toLowerCase()) ? project : ""
}

export function userProjectHeaderOf(value: string): string {
  const project = effectiveQuotaProject(value)
  return project && !sharedConsumerProjects.has(project.toLowerCase()) ? project : ""
}

export function quotaProjectOf(auth: unknown): string {
  const stored = asRecord(auth)
  return effectiveQuotaProject(splitRefresh(asText(stored?.refresh)).projectId.trim() || asText(asRecord(stored?.metadata)?.projectId))
}

export class QuotaRequestError extends Error {
  constructor(message: string, readonly refused = false, readonly status?: number) {
    super(message)
    this.name = "QuotaRequestError"
  }
}

function invalidQuotaResponse(): QuotaRequestError {
  return new QuotaRequestError("AICode returned an invalid quota response.")
}

function field(record: JSONRecord | undefined, name: string): unknown {
  return record?.[name] ?? record?.[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)]
}

function rows(value: unknown): JSONRecord[] {
  return Array.isArray(value) ? value.map(asRecord).filter((row): row is JSONRecord => row !== undefined) : []
}

function numeric(value: unknown): number | null {
  const text = asText(value)
  const number = typeof value === "number" ? value : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN
  return Number.isFinite(number) ? number : null
}

function integer(value: unknown): number | null {
  const number = numeric(value)
  return number !== null && Number.isSafeInteger(number) ? number : null
}

function enumName(value: unknown, table: string[]): string {
  const number = integer(value)
  return number === null ? asText(value) : table[number] ?? ""
}

function parseBucket(data: JSONRecord): QuotaBucket {
  let remainingFraction: number | null = null
  let remainingAmount: number | null = null
  for (const [name, value] of Object.entries(data)) {
    if (name === "remainingFraction" || name === "remaining_fraction") {
      const fraction = numeric(value)
      if (fraction !== null) { remainingFraction = fraction; remainingAmount = null }
    } else if (name === "remainingAmount" || name === "remaining_amount") {
      const amount = integer(value)
      if (amount !== null) { remainingAmount = amount; remainingFraction = null }
    }
  }
  return {
    bucketId: asText(field(data, "bucketId")), displayName: asText(field(data, "displayName")), description: asText(data.description),
    refreshWindowLabel: asText(field(data, "refreshWindowLabel")), window: asText(data.window),
    remainingFraction, remainingAmount, disabled: data.disabled === true, resetTime: asText(field(data, "resetTime")),
  }
}

function parseGroups(value: unknown): QuotaGroup[] {
  return rows(value).map((group) => ({
    displayName: asText(field(group, "displayName")), description: asText(group.description),
    buckets: rows(group.buckets).map(parseBucket).filter((bucket) =>
      bucket.bucketId || bucket.displayName || bucket.resetTime || bucket.remainingFraction !== null || bucket.remainingAmount !== null),
  }))
}

function parseSummary(value: unknown): QuotaStatus["summary"] {
  const summary = asRecord(value)
  if (!summary) return null
  const bankedResets = rows(field(summary, "bankedResets")).flatMap((data) => {
    const resetId = asText(field(data, "resetId"))
    if (!resetId) return []
    const bucketIds = field(data, "bucketIds")
    return [{
      resetId, label: asText(field(data, "displayLabel")) || asText(data.label), expireTime: asText(field(data, "expireTime")),
      claimable: data.claimable === true, remainingCount: integer(field(data, "remainingCount")) ?? 0,
      ineligibleReason: enumName(field(data, "ineligibleReason"), ["BANKED_QUOTA_RESET_INELIGIBLE_REASON_UNSPECIFIED", "USAGE_BELOW_THRESHOLD"]),
      bucketIds: Array.isArray(bucketIds) ? bucketIds.map(asText).filter(Boolean) : [],
    }]
  })
  return { description: asText(summary.description), groups: parseGroups(summary.groups), bankedResets }
}

function readQuotaObject(body: string): JSONRecord {
  let data: JSONRecord | undefined
  try { data = asRecord(JSON.parse(body)) } catch { throw invalidQuotaResponse() }
  if (!data) throw invalidQuotaResponse()
  return data
}

function responseError(value: unknown): QuotaRequestError {
  const error = asRecord(value)
  const status = asText(error?.status) || asText(value)
  const code = integer(error?.code)
  const refused = status ? refusedRpcStatuses.has(status) : code !== null && (refusedRpcCodes.has(code) || refusedStatuses.has(code))
  return new QuotaRequestError(refused ? "AICode refused the quota request." : "AICode returned an unconfirmed quota error.", refused)
}

function parseCredits(value: unknown): Pick<QuotaStatus, "availableCredits" | "creditsVerified"> {
  const availableCredits: QuotaStatus["availableCredits"] = []
  if (!Array.isArray(value)) return { availableCredits, creditsVerified: false }
  let creditsVerified = true
  let googleEntries = 0
  for (const raw of value) {
    const entry = asRecord(raw)
    const rawType = field(entry, "creditType")
    const creditType = enumName(rawType, ["CREDIT_TYPE_UNSPECIFIED", "GOOGLE_ONE_AI"])
    if (!creditType && integer(rawType) !== null) continue
    const creditAmount = integer(field(entry, "creditAmount"))
    const minimumUsable = integer(field(entry, "minimumUsableCreditAmount"))
    const valid = creditAmount !== null && creditAmount >= 0 && minimumUsable !== null && minimumUsable >= 0
    if (!creditType || (creditType === "GOOGLE_ONE_AI" && (++googleEntries > 1 || !valid))) creditsVerified = false
    if (creditType && valid) availableCredits.push({ creditType, creditAmount, minimumUsable })
  }
  return { availableCredits, creditsVerified }
}

export function parseQuotaStatus(body: string): QuotaStatus {
  const data = readQuotaObject(body)
  if (hasExplicitDenial(data)) throw new QuotaRequestError("AICode refused the quota request.", true)
  const error = data.error ?? asRecord(data.response)?.error
  if (error != null) throw responseError(error)
  const buckets = rows(data.buckets).flatMap((bucket) => {
    const model = asRecord(bucket.model)
    const remainingFraction = numeric(field(bucket, "remainingFraction"))
    const resetTime = asText(field(bucket, "resetTime"))
    if (!model && remainingFraction === null && !resetTime) return []
    return [{
      remainingFraction, resetTime, quotaType: enumName(field(bucket, "quotaType"), ["QUOTA_TYPE_UNSPECIFIED", "REQUESTS"]),
      modelId: asText(field(model, "modelId")), displayName: asText(field(model, "displayName")),
    }]
  })
  const summary = parseSummary(field(data, "quotaSummary"))
  const credits = field(data, "availableCredits")
  const groups = parseGroups(data.groups)
  const description = asText(data.description)
  const enabled = asRecord(field(data, "overageInfo"))?.enabled
  const overageEnabled = typeof enabled === "boolean" ? enabled : null
  if (!summary && ![data.buckets, data.groups, credits].some(Array.isArray) && overageEnabled === null) throw invalidQuotaResponse()
  return { buckets, groups, summary, ...parseCredits(credits), overageEnabled, ...(description ? { description } : {}) }
}

export function parseClaimQuotaStatus(body: string): QuotaStatus | null {
  if (!body.trim()) return null
  const data = readQuotaObject(body)
  const error = data.error ?? asRecord(data.response)?.error
  if (error != null) throw responseError(error)
  if (data.status != null && data.status !== "OK") throw responseError(asRecord(data.status) ?? data)
  const value = field(data, "quotaSummary")
  if (value == null) return null
  const summary = parseSummary(value)
  if (!summary) throw invalidQuotaResponse()
  const reportedResets = field(asRecord(value), "bankedResets")
  if (Array.isArray(reportedResets) && reportedResets.length === 0) summary.emptyResetInventory = true
  return { buckets: [], groups: [], summary, availableCredits: [], creditsVerified: false, overageEnabled: null }
}

export function creditsUsable(quota: QuotaStatus): { usable: boolean; amount: number; min: number } {
  if (quota.creditsVerified === false) return { usable: false, amount: 0, min: 0 }
  const credit = quota.availableCredits.find(({ creditType }) => creditType === "GOOGLE_ONE_AI" || String(creditType) === "1")
  if (!credit) return { usable: false, amount: 0, min: 0 }
  const { creditAmount: amount, minimumUsable: min } = credit
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(min) || min < 0) return { usable: false, amount: 0, min: 0 }
  return { usable: amount > 0 && amount >= min, amount, min }
}

export async function requestQuota(
  deps: Deps, token: string, quotaProject: string, signal?: AbortSignal, claim?: ClaimBody, accountId?: string,
): Promise<string> {
  requireActive(signal)
  if (accountId) await assertAccountActive(deps, accountId)
  requireActive(signal)
  const operation = claim ? "claimBankedQuotaReset" : "fetchQuotaStatus"
  let url: URL
  try {
    url = new URL(deps.aicodeBase)
    const secure = url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    if (!secure || url.username || url.password || url.search || url.hash) throw new Error()
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${AICODE_API_VERSION}:${operation}`
  } catch {
    throw new QuotaRequestError("The configured AICode quota endpoint is invalid.", true)
  }
  if (!token.trim()) throw new QuotaRequestError("A scoped OAuth token is required for quota requests.", true)
  const send = async (headerProject: string) => {
    let response: Response
    try {
      const headers = new Headers({ Authorization: `Bearer ${token}`, "User-Agent": deps.userAgent, Accept: "application/json" })
      if (headerProject) headers.set("X-Goog-User-Project", headerProject)
      if (claim) headers.set("Content-Type", "application/json")
      response = await deps.fetch(url, { method: claim ? "POST" : "GET", headers, body: claim ? JSON.stringify(claim) : undefined, redirect: "manual", signal })
    } catch {
      requireActive(signal)
      throw new QuotaRequestError(`AICode ${operation} could not be reached.`)
    }
    let body: string
    try {
      body = await response.text()
      if (!claim) requireActive(signal)
    } catch {
      requireActive(signal)
      throw invalidQuotaResponse()
    }
    return { response, body }
  }
  const project = userProjectHeaderOf(quotaProject)
  let { response, body } = await send(project)
  if (project && response.status === 403 && !response.redirected && errorInfoReasons(body).includes("USER_PROJECT_DENIED")) {
    requireActive(signal)
    ;({ response, body } = await send(""))
  }
  const { status } = response
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body)
    await assertAccountActive(deps, accountId)
  }
  if (response.redirected || !response.ok || response.headers.has("WWW-Authenticate")) {
    throw new QuotaRequestError(`AICode ${operation} failed (HTTP ${status}).`, !response.redirected && refusedStatuses.has(status), status)
  }
  return body
}

export async function fetchQuotaStatus(deps: Deps, token: string, quotaProject: string, signal?: AbortSignal, accountId?: string): Promise<QuotaStatus> {
  return parseQuotaStatus(await requestQuota(deps, token, quotaProject, signal, undefined, accountId))
}

const thinkingSuffixPattern = /^(.*)-(minimal|low|medium|high|xhigh|extra_high|extra-high|max)$/

function variantGroupMap(rawIds: readonly string[], catalog?: ModelCache): Map<string, string> {
  const memberToBase = new Map<string, string>()
  for (const [base, variants] of Object.entries(catalog?.variantModels ?? {})) {
    const normalizedBase = normalizeModelID(base)
    if (!normalizedBase) continue
    for (const member of Object.values(variants)) {
      const normalizedMember = normalizeModelID(member)
      if (normalizedMember && normalizedMember !== normalizedBase) memberToBase.set(normalizedMember, normalizedBase)
    }
  }
  const siblings = new Map<string, string[]>()
  for (const id of rawIds) {
    if (memberToBase.has(id)) continue
    const match = thinkingSuffixPattern.exec(id)
    if (!match?.[1]) continue
    const base = match[1]
    if (catalog?.models[base]) {
      memberToBase.set(id, base)
      continue
    }
    const list = siblings.get(base) ?? []
    list.push(id)
    siblings.set(base, list)
  }
  const rawSet = new Set(rawIds)
  for (const [base, members] of siblings) {
    if (members.length < 2 && !rawSet.has(base)) continue
    for (const member of members) memberToBase.set(member, base)
  }
  return memberToBase
}

function earlierReset(first: string, second: string): string {
  if (!first) return second
  if (!second) return first
  const a = Date.parse(first)
  const b = Date.parse(second)
  if (Number.isFinite(a) && Number.isFinite(b)) return a <= b ? first : second
  return first
}

export function parseCCPAQuota(quotaBody: string, summaryBody?: string, catalog?: ModelCache): QuotaStatus {
  const data = readQuotaObject(quotaBody)
  if (hasExplicitDenial(data)) throw new QuotaRequestError("CCPA refused the quota request.", true)
  const error = data.error ?? asRecord(data.response)?.error
  if (error != null) throw responseError(error)
  if (!Array.isArray(data.buckets)) throw invalidQuotaResponse()

  const rawBuckets = rows(data.buckets).flatMap((bucket) => {
    const model = asRecord(bucket.model)
    const rawId = normalizeModelID(asText(field(bucket, "modelId")) || asText(field(model, "modelId")))
    if (!rawId || /^(?:tab|chat)_/i.test(rawId)) return []
    const resetTime = asText(field(bucket, "resetTime"))
    const parsedFraction = numeric(field(bucket, "remainingFraction"))
    const remainingFraction = parsedFraction !== null ? parsedFraction : resetTime ? 0 : null
    if (remainingFraction === null && !resetTime) return []
    return [{
      rawId,
      remainingFraction,
      resetTime,
      quotaType: asText(field(bucket, "tokenType")) || enumName(field(bucket, "quotaType"), ["QUOTA_TYPE_UNSPECIFIED", "REQUESTS"]),
      displayName: asText(field(model, "displayName")),
    }]
  })

  const memberToBase = variantGroupMap(rawBuckets.map(({ rawId }) => rawId), catalog)
  const grouped = new Map<string, {
    modelId: string
    modelIds: Set<string>
    displayName: string
    remainingFraction: number | null
    resetTime: string
    quotaType: string
  }>()

  for (const entry of rawBuckets) {
    const base = memberToBase.get(entry.rawId) ?? entry.rawId
    const existing = grouped.get(base)
    if (!existing) {
      const ids = new Set<string>([base, entry.rawId])
      grouped.set(base, {
        modelId: base,
        modelIds: ids,
        displayName: catalog?.models[base]?.name || catalog?.models[entry.rawId]?.name || entry.displayName || base,
        remainingFraction: entry.remainingFraction,
        resetTime: entry.resetTime,
        quotaType: entry.quotaType,
      })
      continue
    }
    existing.modelIds.add(entry.rawId)
    if (entry.remainingFraction !== null && (existing.remainingFraction === null || entry.remainingFraction < existing.remainingFraction)) {
      existing.remainingFraction = entry.remainingFraction
      if (entry.resetTime) existing.resetTime = entry.resetTime
    } else if (entry.remainingFraction === existing.remainingFraction) {
      existing.resetTime = earlierReset(existing.resetTime, entry.resetTime)
    }
  }

  let groups: QuotaGroup[] = []
  let description = ""
  if (summaryBody?.trim()) {
    const summaryData = readQuotaObject(summaryBody)
    if (hasExplicitDenial(summaryData)) throw new QuotaRequestError("CCPA refused the quota summary request.", true)
    const summaryError = summaryData.error ?? asRecord(summaryData.response)?.error
    if (summaryError != null) throw responseError(summaryError)
    groups = parseGroups(summaryData.groups).map((group) => ({
      ...group,
      buckets: group.buckets
        .filter((bucket) => !bucket.disabled)
        .map((bucket) => bucket.remainingFraction === null && bucket.remainingAmount === null && bucket.resetTime
          ? { ...bucket, remainingFraction: 0 } : bucket),
    })).filter((group) => group.buckets.length > 0)
    description = asText(summaryData.description)
  }

  const buckets = Array.from(grouped.values(), ({ modelIds, ...bucket }) => ({
    ...bucket,
    modelIds: [...modelIds],
  }))
  return {
    buckets,
    groups,
    summary: null,
    availableCredits: [],
    creditsVerified: false,
    overageEnabled: null,
    ...(description ? { description } : {}),
  }
}

async function requestCCPAQuota(
  deps: Deps, operation: "retrieveUserQuota" | "retrieveUserQuotaSummary", token: string, project: string, signal?: AbortSignal, accountId?: string,
): Promise<{ status: number; ok: boolean; redirected: boolean; authChallenge: boolean; body: string }> {
  requireActive(signal)
  if (accountId) await assertAccountActive(deps, accountId)
  requireActive(signal)
  let url: URL
  try {
    url = new URL(deps.ccpaBase)
    const secure = url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    if (!secure || url.username || url.password || url.search || url.hash) throw new Error()
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${CCPA_API_VERSION}:${operation}`
  } catch {
    throw new QuotaRequestError("The configured CCPA quota endpoint is invalid.", true)
  }
  if (!token.trim()) throw new QuotaRequestError("An OAuth access token is required for quota requests.", true)
  const effectiveProject = effectiveQuotaProject(project)
  let response: Response
  try {
    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      "User-Agent": deps.userAgent,
      Accept: "application/json",
      "Content-Type": "application/json",
    })
    response = await deps.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(effectiveProject ? { project: effectiveProject } : {}),
      redirect: "manual",
      signal,
    })
  } catch {
    requireActive(signal)
    throw new QuotaRequestError(`CCPA ${operation} could not be reached.`)
  }
  const { status, ok, redirected } = response
  const authChallenge = response.headers.has("WWW-Authenticate")
  let body: string
  try {
    body = await response.text()
    requireActive(signal)
  } catch {
    requireActive(signal)
    throw invalidQuotaResponse()
  }
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body)
    await assertAccountActive(deps, accountId)
  }
  return { status, ok, redirected, authChallenge, body }
}

export async function fetchCCPAQuotaStatus(
  deps: Deps, token: string, project: string, signal?: AbortSignal, accountId?: string, catalog?: ModelCache,
): Promise<QuotaStatus> {
  const quotaRes = await requestCCPAQuota(deps, "retrieveUserQuota", token, project, signal, accountId)
  if (quotaRes.redirected || !quotaRes.ok || quotaRes.authChallenge) {
    throw new QuotaRequestError(`CCPA retrieveUserQuota failed (HTTP ${quotaRes.status}).`, !quotaRes.redirected && refusedStatuses.has(quotaRes.status), quotaRes.status)
  }
  let summaryBody: string | undefined
  try {
    const summaryRes = await requestCCPAQuota(deps, "retrieveUserQuotaSummary", token, project, signal, accountId)
    if (summaryRes.status === 401 && !summaryRes.redirected) {
      throw new QuotaRequestError("CCPA retrieveUserQuotaSummary failed (HTTP 401).", true, 401)
    }
    if (summaryRes.ok && !summaryRes.redirected && !summaryRes.authChallenge) summaryBody = summaryRes.body
  } catch (error) {
    requireActive(signal)
    if (error instanceof QuotaRequestError && error.status === 401) throw error
    if (error instanceof Error && error.name === "AccountStoppedError") throw error
  }
  return parseCCPAQuota(quotaRes.body, summaryBody, catalog)
}
