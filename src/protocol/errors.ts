import { RETRY_DELAY_CEILING_MS } from "../constants"

// Keep error classification independent of OAuth and account state to avoid
// token -> account guard -> classifier -> token dependency cycles.
const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const asText = (value: unknown): string => typeof value === "string" ? value.trim() : ""
function requireActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw Object.assign(new Error("OAuth request was cancelled."), { name: "OAuthRequestError", kind: "aborted" })
}


export type Decision = { kind: "retry"; delayMs: number } | { kind: "exhausted"; resetTime: string; model: string }
  | { kind: "terminal"; message: string } | { kind: "auth"; refresh: boolean } | { kind: "pass" }

export const RETRYABLE_429_REASONS: ReadonlySet<string> = new Set([
  "MODEL_CAPACITY_EXHAUSTED", "PREFILL_QUEUE_OVERLOADED", "OVERLOADED PREFILL QUEUE", "PREFILL_QUEUE_PREEMPTED",
  "OVERLOADED LOCAL RECOVERY QUEUE", "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST", "OVERLOADED_TOO_MANY_RETRIES_PER_STUB",
  "THREAD IS CANCELLED BEFORE WE GET PREFILL RESULTS", "PONY ADDRESS RESOLUTION FAILED", "DECODE_PREEMPTED",
  "PREEMPTED OUT OF DECODE QUEUE", "TPU DEVICE RETURNED ERROR", "TPU_EXECUTE_ERROR", "THROTTLED_TASK_LIMIT",
  "INCOMPLETE ENVELOPE: UNEXPECTED EOF", "MODEL UNREACHABLE DUE TO INCOMPLETE ENVELOPE: UNEXPECTED EOF",
])

export const STRICT_DENIAL_REASONS: ReadonlySet<string> = new Set([
  "TOS_VIOLATION", "TOS_VIOLATION_CONTACT_SUPPORT", "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
  "ACCOUNT_SUSPENDED", "SERVICE_SUSPENDED", "USER_SUSPENDED", "ACCOUNT_DISABLED", "USER_DISABLED", "AI_POLICY_REQUIRED",
  "AI_POLICY_SOFT_BLOCK_BANNER", "AI_POLICY_SOFT_BLOCK_CLI", "VALIDATION_REQUIRED", "UNSUPPORTED_CLIENT", "MONETIZATION_DENIED",
  "PERMISSION_DENIED", "ACCESS_DENIED", "FORBIDDEN", "ENTITLEMENT_DENIED", "NOT_ENTITLED", "INSUFFICIENT_SCOPE",
  "BILLING_DISABLED", "MODEL_ACCESS_DENIED", "UNSUPPORTED_REGION", "LOCATION_NOT_SUPPORTED", "REGION_NOT_SUPPORTED",
  "ENTITLEMENT_REQUIRED", "ACCOUNT_NOT_ENTITLED", "UNAUTHORIZED_CLIENT", "INVALID_CLIENT", "TERMS_OF_SERVICE_VIOLATION",
  "GEMINI_ENTERPRISE_LICENSE_NOT_VALID", "GEMINI_ENTERPRISE_LICENSE_REQUIRED", "INELIGIBLE_ACCOUNT",
  "INELIGIBLE_BYOM_DOWNGRADE", "ACCOUNT_NOT_ELIGIBLE_FOR_FREE_TIER", "CONSUMER_INVALID", "SERVICE_DISABLED",
  "API_KEY_INVALID", "INVALID_API_KEY", "ACCESS_TOKEN_EXPIRED", "AUTH_FAILED", "UNAUTHENTICATED",
  "PREPAID_BALANCE_EXCEEDED", "PREPAID_BALANCE_EXHAUSTED", "INSUFFICIENT_CREDITS", "CREDITS_EXHAUSTED",
  "INSUFFICIENT_G1_CREDITS_BALANCE", "FREE_TIER_LIMIT_EXCEEDED", "FREE_TIER_LIMIT_EXHAUSTED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXCEEDED", "GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED", "PROJECT_DISABLED",
  "USER_SPEND_CAP_EXCEEDED", "USER_SPEND_CAP_EXHAUSTED", "PROJECT_SPEND_CAP_EXCEEDED", "PROJECT_SPEND_CAP_EXHAUSTED",
  "BILLING_ACCOUNT_SPEND_CAP_EXCEEDED", "BILLING_ACCOUNT_SPEND_CAP_EXHAUSTED", "BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED",
  "BILLING_ACCOUNT_SPEND_LIMIT_EXHAUSTED", "SECURITY_POLICY_VIOLATED", "ACCOUNT_STATE_INVALID", "USER_PROJECT_DENIED",
])

// Only explicit account/service suspensions justify a durable account stop.
// Permission, scope, region, model, project and billing failures stop a request,
// but must not permanently disable the whole account.
export const ACCOUNT_STOP_REASONS: ReadonlySet<string> = new Set([
  "TOS_VIOLATION", "TOS_VIOLATION_CONTACT_SUPPORT", "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
  "ACCOUNT_SUSPENDED", "SERVICE_SUSPENDED", "USER_SUSPENDED", "ACCOUNT_DISABLED", "USER_DISABLED",
])
const errorInfoType = "type.googleapis.com/google.rpc.ErrorInfo"
const retryInfoType = "type.googleapis.com/google.rpc.RetryInfo"

const quotaReasons = new Set([
  "QUOTA_EXHAUSTED", "QUOTA_ENDPOINT_EXHAUSTED", "QUOTA_PRODUCT_EXHAUSTED", "QUOTA_RECIPE_EXHAUSTED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED",
])
export const QUOTA_EXHAUSTED_KEYWORDS: readonly string[] = [
  ...Array.from(quotaReasons, (reason) => reason.toLowerCase()), "quota exhausted", "per day", "daily", "billing account", "individual quota reached",
]

type JSONRecord = Record<string, unknown>
const isRecord = (value: JSONRecord | undefined): value is JSONRecord => value !== undefined
const normalizedReason = (value: unknown) => asText(value).replace(/\s+/g, " ").toUpperCase()

function parseErrorBody(body: string): unknown {
  try { return JSON.parse(body) } catch { return body }
}

function errorFields(payload: unknown) {
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord)
  const records = roots.flatMap((root) => {
    const response = asRecord(root.response)
    return [asRecord(root.error), asRecord(response?.error), response, root].filter(isRecord)
  })
  const details = records.flatMap((record) => Array.isArray(record.details) ? record.details.map(asRecord).filter(isRecord) : [])
  const typedReasons = details.filter((detail) => detail["@type"] === errorInfoType).flatMap((detail) => [
    normalizedReason(detail.reason),
    asText(asRecord(detail.metadata)?.service_suspended_enforcement_id) ? "SERVICE_SUSPENDED" : "",
  ].filter(Boolean))
  const reasons = [...typedReasons, ...details.filter((detail) => !Object.hasOwn(detail, "@type"))
    .map((detail) => normalizedReason(detail.reason)).filter(Boolean)]
  const messages = [...records.flatMap((record) => [record.error, record.message, record.error_description].map(asText)), asText(payload)].filter(Boolean)
  const codes = [...reasons, ...records.flatMap((record) => [record.status, record.reason, record.code, record.error].map(normalizedReason)).filter(Boolean)]
  return { records, details, reasons, typedReasons, messages, codes }
}

export function accountStopReason(status: number, body: string): string | undefined {
  if (!Number.isInteger(status) || status < 100 || status > 599) return
  const payload = parseErrorBody(body)
  const { typedReasons } = errorFields(payload)
  const reason = [...ACCOUNT_STOP_REASONS].find((reason) => typedReasons.includes(reason))
  if (reason) return reason
  if (status !== 403) return
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord)
  const denied = roots.flatMap((root) => [asRecord(root.error), asRecord(asRecord(root.response)?.error)]).filter(isRecord)
  if (denied.some((error) => /^This service has been disabled in this account for violation of Terms of Service\.(?: Please submit an appeal to continue using this product\.)?$/i.test(asText(error.message)))) return "TOS_VIOLATION"
}

export function errorInfoReasons(body: string): string[] {
  return errorFields(parseErrorBody(body)).reasons
}

function retryAfterMs(value: string | null, now: number): number | undefined {
  const text = value?.trim() ?? ""
  if (/^\d+$/.test(text)) return Number(text) * 1000
  if (!/^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT|[a-z]+, \d{2}-[a-z]{3}-\d{2} \d\d:\d\d:\d\d GMT|[a-z]{3} [a-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})$/i.test(text)) return
  const date = Date.parse(text)
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined
}

function millisecondsHeader(value: string | null): number | undefined {
  const text = value?.trim() ?? ""
  return /^\d+$/.test(text) ? Number(text) : undefined
}

function durationMs(value: unknown): number | undefined {
  const object = asRecord(value)
  if (object) {
    const whole = (input: unknown) => typeof input === "number" && Number.isSafeInteger(input) && input >= 0 ? input
      : typeof input === "string" && /^\d+$/.test(input) ? Number(input) : undefined
    const seconds = whole(object.seconds ?? 0)
    const nanos = whole(object.nanos ?? 0)
    if (seconds === undefined || nanos === undefined || nanos >= 1_000_000_000 ||
      !Object.hasOwn(object, "seconds") && !Object.hasOwn(object, "nanos")) return
    return Math.ceil(seconds * 1000 + nanos / 1_000_000)
  }
  const text = asText(value).toLowerCase()
  if (!text || text.startsWith("-")) return
  const units: Record<string, number> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1, us: 0.001, "µs": 0.001, ns: 0.000001 }
  const pieces = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|us|µs|ns|h|m|s)/g)]
  if (!pieces.length || pieces.map(([piece]) => piece).join("") !== text) return
  return Math.ceil(pieces.reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit], 0))
}

function maximumRetryDelay(details: JSONRecord[], headers: Headers, now: number): number | undefined {
  const values: (number | undefined)[] = [retryAfterMs(headers.get("retry-after"), now), millisecondsHeader(headers.get("retry-after-ms"))]
  for (const detail of details) {
    if (detail["@type"] === retryInfoType) values.push(durationMs(detail.retryDelay), durationMs(detail.retry_delay))
    if (detail["@type"] === errorInfoType) {
      const metadata = asRecord(detail.metadata)
      values.push(durationMs(metadata?.quotaResetDelay), durationMs(metadata?.quota_reset_delay))
    }
  }
  const valid = values.filter((value): value is number => value !== undefined && !Number.isNaN(value) && value >= 0)
  return valid.length ? Math.max(...valid) : undefined
}

const throttling = /\b(?:rate[ _-]limit(?:ing)?|request[ _-]rate|too many requests|per[ _-](?:minute|second))\b/i
const throttleCode = /(?:RATELIMIT(?:ED|EXCEEDED|REACHED|ING)?|TOOMANYREQUESTS|THROTTLED|THROTTLING(?:EXCEPTION|ERROR)?)$/
const boundedQuota = /\b(?:daily|per day|billing account|individual)\b/i
const deniedMessage = /\b(?:permission denied|access denied|entitlement denied|not entitled|(?:do not|don't) have access to (?:this|the) model|account (?:is )?(?:suspended|disabled)|unsupported region|not available in (?:your|this) region|violat(?:es|ion of) (?:our |the )?terms of service)\b/i

function quotaMessage(message: string): boolean {
  if (quotaReasons.has(normalizedReason(message.split(/[:.]/, 1)[0]))) return true
  const exhausted = /^(?:your |the )?(?:(?:individual|daily|regular|standard|generation|request) )*quota (?:has been |is )?(?:exhausted|depleted|reached)(?=$|[.:;,!]| (?:for|until|on)\b)/i
  const reached = /^(?:your |the |this )?(?:(?:daily|individual|billing|account(?:'s)?|requests?|generation|token|usage) ){0,5}(?:quota|limit) (?:has been |is )?(?:reached|exceeded|exhausted)(?=$|[.!:,;]| (?:for|until|on|per|of)\b)/i
  const exceeded = /^(?:you (?:have )?)?(?:reached|exceeded|exhausted) (?:the |your )?(?:(?:daily|individual|requests?|generation|token|usage) ){0,5}(?:quota|limit)(?=$|[.!:,;]| (?:for|until|on|per|of)\b)/i
  return exhausted.test(message) || boundedQuota.test(message) && (reached.test(message) || exceeded.test(message))
}

function explicitDenial({ records, reasons, codes, messages }: ReturnType<typeof errorFields>, status = 0): boolean {
  const strict = (code: string) => STRICT_DENIAL_REASONS.has(code) && !(status === 401 && code === "ACCESS_TOKEN_EXPIRED")
  // UNAUTHENTICATED is an ordinary RPC status on an expired access token.
  // Only its ErrorInfo/reason usage establishes a terminal policy failure.
  const nonStatusDenial = (code: string) => code !== "UNAUTHENTICATED" && strict(code)
  return reasons.some(strict) || codes.some(nonStatusDenial) ||
    records.some(({ reason }) => normalizedReason(reason) === "UNAUTHENTICATED") ||
    records.some(({ code }) => code === 7 || code === 402 || code === 403 || code === "7" || code === "402" || code === "403") ||
    messages.some((message) => nonStatusDenial(normalizedReason(message)) ||
      (message.toUpperCase().match(/\b[A-Z]+(?:_[A-Z]+)+\b/g) ?? []).some(nonStatusDenial) ||
      deniedMessage.test(message))
}

export function hasExplicitDenial(payload: unknown): boolean {
  return explicitDenial(errorFields(payload))
}

export function classify(status: number, body: string, headers: Headers, now = Date.now()): Decision {
  const fields = errorFields(parseErrorBody(body))
  const { records, details, reasons, messages, codes } = fields
  const challenges = [...(headers.get("www-authenticate") ?? "").matchAll(/\berror\s*=\s*"?([a-z][a-z_-]*)/gi)]
  if (status === 402 || status === 403 || explicitDenial(fields, status) ||
    challenges.some((match) => STRICT_DENIAL_REASONS.has(normalizedReason(match[1])))) {
    return { kind: "terminal", message: "Upstream denied the request." }
  }
  if (status === 401) return { kind: "auth", refresh: true }
  if (status !== 429) return { kind: "pass" }
  if (codes.some((code) => throttleCode.test(code.replace(/[\s_-]+/g, "")))) return { kind: "pass" }

  const capacity = [...codes, ...messages.map(normalizedReason)].some((code) => RETRYABLE_429_REASONS.has(code))
  const quota = codes.some((code) => quotaReasons.has(code)) || messages.some(quotaMessage)
  if (capacity && quota) return { kind: "pass" }
  if (capacity && reasons.every((reason) => RETRYABLE_429_REASONS.has(reason))) {
    const delayMs = maximumRetryDelay(details, headers, now) ?? 3000
    return delayMs > RETRY_DELAY_CEILING_MS ? { kind: "pass" } : { kind: "retry", delayMs }
  }
  if (!quota || messages.some((message) => throttling.test(message))) return { kind: "pass" }

  const metadata = [...details.map((detail) => asRecord(detail.metadata)).filter(isRecord), ...records]
  const resetTime = metadata.flatMap((field) => [field.resetTime, field.reset_time, field.quotaResetTime].map(asText)).find((time) =>
    /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/i.test(time) && Number.isFinite(Date.parse(time)))
  const model = metadata.flatMap((field) => [field.model, field.modelId, field.model_id].map((value) => asText(value).replace(/^models\//i, "")))
    .find((name) => /^[a-z0-9._-]{1,256}$/i.test(name))
  return { kind: "exhausted", resetTime: resetTime ?? "", model: model ?? "" }
}

const maxErrorBytes = 64 * 1024
const defaultSSEReadTimeoutMs = 5_000

function parseJSONPayload(text: string): unknown | undefined {
  const trimmed = text.trim()
  if (!trimmed || (trimmed[0] !== "{" && trimmed[0] !== "[")) return undefined
  try {
    const parsed = JSON.parse(trimmed)
    return parsed !== null && typeof parsed === "object" ? parsed : undefined
  } catch { return undefined }
}

function hasErrorObject(payload: unknown): boolean {
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord)
  return roots.some((root) => {
    const response = asRecord(root.response)
    return root.error != null || response?.error != null || Array.isArray(root.details)
  })
}

function extractSSEErrorPayload(text: string, completeOnly: boolean): string | undefined {
  if (!completeOnly && parseJSONPayload(text) !== undefined) return text
  const parts = text.split(/\r?\n\r?\n/)
  const blocks = completeOnly ? parts.slice(0, -1) : parts
  let firstJSON: string | undefined
  const plainData: string[] = []
  for (const block of blocks) {
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5))
    }
    const payload = dataLines.join("\n").trim()
    if (!payload || payload === "[DONE]") continue
    const parsed = parseJSONPayload(payload)
    if (parsed !== undefined) {
      if (hasErrorObject(parsed)) return payload
      firstJSON ??= payload
    } else {
      plainData.push(payload)
    }
  }
  if (firstJSON !== undefined) return firstJSON
  if (completeOnly) return undefined
  return plainData.length ? plainData.join("\n") : text
}

export async function readErrorBody(
  response: Response,
  signal?: AbortSignal,
  { sseReadTimeoutMs = defaultSSEReadTimeoutMs }: { sseReadTimeoutMs?: number } = {},
): Promise<string | undefined> {
  if (!response.body) return ""
  const declaredLength = Number(response.headers.get("content-length"))
  if (Number.isFinite(declaredLength) && declaredLength > maxErrorBytes) {
    void response.body.cancel().catch(() => {})
    return
  }
  const isEventStream = /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "")
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  let complete = false
  const deadline = isEventStream ? Date.now() + Math.max(1, sseReadTimeoutMs) : Infinity
  try {
    while (true) {
      let chunk: { value?: Uint8Array; done: boolean } | "timeout"
      if (isEventStream) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) {
          const partial = extractSSEErrorPayload(text, false)
          return partial !== undefined && parseJSONPayload(partial) !== undefined ? partial : undefined
        }
        let timer: ReturnType<typeof setTimeout> | undefined
        let onAbort: (() => void) | undefined
        const readPromise = reader.read()
        void readPromise.catch(() => {})
        try {
          const racers: Promise<{ value?: Uint8Array; done: boolean } | "timeout">[] = [
            readPromise,
            new Promise<"timeout">((resolve) => { timer = setTimeout(() => resolve("timeout"), remaining) }),
          ]
          if (signal) {
            racers.push(new Promise<never>((_, reject) => {
              onAbort = () => reject(Object.assign(new Error("OAuth request was cancelled."), { name: "OAuthRequestError", kind: "aborted" }))
              if (signal.aborted) onAbort()
              else signal.addEventListener("abort", onAbort, { once: true })
            }))
          }
          chunk = await Promise.race(racers)
        } finally {
          if (timer !== undefined) clearTimeout(timer)
          if (onAbort) signal?.removeEventListener("abort", onAbort)
        }
        if (chunk === "timeout") {
          const partial = extractSSEErrorPayload(text, false)
          return partial !== undefined && parseJSONPayload(partial) !== undefined ? partial : undefined
        }
      } else {
        chunk = await reader.read()
      }
      requireActive(signal)
      if (chunk.done) {
        complete = true
        const finalText = text + decoder.decode()
        return isEventStream ? extractSSEErrorPayload(finalText, false) : finalText
      }
      const value = chunk.value!
      size += value.byteLength
      if (size > maxErrorBytes) return
      text += decoder.decode(value, { stream: true })
      if (isEventStream) {
        const framed = extractSSEErrorPayload(text, true)
        if (framed !== undefined) return framed
      }
    }
  } catch { requireActive(signal) }
  finally {
    if (!complete) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

const credentialField = /^(?:x)?(?:authorization|proxyauthorization|authenticationinfo|proxyauthenticationinfo|cookie|setcookie|(?:goog)?apikey|password|(?:oauth)?client(?:id|secret)|(?:oauth)?(?:access|refresh|bearer|id|session|api|auth)?token)$/i
const credentialAssignment = /\b((?:[a-z][\w-]*[_-])?(?:authorization|password|client[_-]?secret|api[_-]?key|(?:access|refresh|id|session|auth|bearer)[_-]?token|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&,;<>"']+)/gi

function redactor(credentials: ReadonlySet<string>) {
  const secrets = [...credentials].filter(Boolean).flatMap((value) => [value, new URLSearchParams({ value }).toString().slice(6)])
    .sort((left, right) => right.length - left.length)
  return (text: string) => {
    let safe = text.replace(/\b(?:bearer|basic) +[\w.+/=%~\-]+/gi, "[redacted]")
      .replace(credentialAssignment, "$1[redacted]").replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@")
    for (const secret of secrets) safe = safe.split(secret).join("[redacted]")
    return safe
  }
}

export function redactErrorBody(raw: string, credentials: ReadonlySet<string>): string {
  return cleanErrorBody(raw, redactor(credentials))
}

function cleanErrorBody(raw: string, redact: (text: string) => string): string {
  let changed = false
  try {
    const data = JSON.parse(raw, (key, value: unknown) => {
      if (key && (credentialField.test(key.replace(/[^a-z0-9]/gi, "")) || redact(key) !== key)) { changed = true; return undefined }
      if (typeof value !== "string") return value
      const safe = redact(value)
      if (safe !== value) changed = true
      return safe
    })
    return changed ? JSON.stringify(data) : raw
  } catch { return redact(raw) }
}

export function safeErrorResponse(response: Response, raw: string | undefined, credentials: ReadonlySet<string>): Response {
  if (response.status === 0) return Response.error()
  const redact = redactor(credentials)
  const headers = new Headers()
  const retryAfter = response.headers.get("retry-after")
  if (retryAfter && retryAfterMs(retryAfter, 0) !== undefined && redact(retryAfter) === retryAfter) headers.set("Retry-After", retryAfter)
  const retryAfterMS = response.headers.get("retry-after-ms")
  if (retryAfterMS && millisecondsHeader(retryAfterMS) !== undefined && redact(retryAfterMS) === retryAfterMS) {
    headers.set("retry-after-ms", retryAfterMS)
  }
  const type = response.headers.get("content-type") ?? ""
  if (/^(?:application\/(?:[a-z0-9.-]+\+)?json|text\/plain)(?:;\s*charset=(?:utf-8|us-ascii))?$/i.test(type) && redact(type) === type) {
    headers.set("Content-Type", type)
  }
  const init = { status: response.status, statusText: redact(response.statusText), headers }
  if (!response.body) return new Response(null, init)
  if (raw === undefined) {
    headers.set("Content-Type", "application/json")
    return Response.json({ error: { code: response.status, message: "The upstream error body was unavailable." } }, init)
  }
  const cleaned = cleanErrorBody(raw, redact)
  if (!headers.has("Content-Type") && parseJSONPayload(cleaned) !== undefined) {
    headers.set("Content-Type", "application/json; charset=utf-8")
  }
  return new Response(cleaned, init)
}
