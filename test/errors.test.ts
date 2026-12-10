import { expect, test } from "bun:test"
import { RETRY_DELAY_CEILING_MS } from "../src/constants"
import { classify, errorInfoReasons, safeErrorResponse } from "../src/protocol/errors"
import * as errors from "../src/protocol/errors"

const errorInfo = "type.googleapis.com/google.rpc.ErrorInfo"
const errorBody = (reason: string) => JSON.stringify({ error: { details: [{ "@type": errorInfo, reason }] } })

test("Google's explicit account TOS message is durable without ErrorInfo, but quoted output is not", () => {
  const message = "This service has been disabled in this account for violation of Terms of Service. Please submit an appeal to continue using this product."
  expect(errors.accountStopReason(403, JSON.stringify({ error: { code: 403, status: "PERMISSION_DENIED", message } }))).toBe("TOS_VIOLATION")
  expect(errors.accountStopReason(200, JSON.stringify({ candidates: [{ content: { parts: [{ text: message }] } }] }))).toBeUndefined()
  expect(errors.accountStopReason(403, JSON.stringify({ error: { message: `Quoted diagnostic: ${message}` } }))).toBeUndefined()
})

test("ErrorInfo reasons are read from all supported wrappers and normalized", () => {
  const details = [{ "@type": errorInfo, reason: " model_capacity_exhausted " }, { reason: "Decode_Preempted" },
    { "@type": "type.googleapis.com/google.rpc.RetryInfo", reason: "not a reason" }]
  for (const body of [{ error: { details } }, { response: { error: { details } } }, { details }]) {
    expect(errorInfoReasons(JSON.stringify(body))).toEqual(["MODEL_CAPACITY_EXHAUSTED", "DECODE_PREEMPTED"])
  }
  expect(errorInfoReasons("invalid JSON")).toEqual([])
})

test.each([401, 429])("policy reason outranks HTTP %i and other RetryInfo", (status) => {
  const body = JSON.stringify({ response: { error: { message: "quota_exhausted", details: [
    { reason: "TPU_EXECUTE_ERROR" }, { reason: "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT" },
  ] } } })
  expect(classify(status, body, new Headers()).kind).toBe("terminal")
})

test.each(["PERMISSION_DENIED", "ENTITLEMENT_DENIED", "MONETIZATION_DENIED", "ACCOUNT_SUSPENDED"])("%s is terminal even on 401", (reason) => {
  expect(classify(401, errorBody(reason), new Headers()).kind).toBe("terminal")
})

test("an explicit entitlement message beats a quota reason without an ErrorInfo denial code", () => {
  const body = JSON.stringify({ error: { message: "You do not have access to this model.", details: [{ reason: "QUOTA_EXHAUSTED" }] } })
  expect(classify(429, body, new Headers()).kind).toBe("terminal")
})

test("an explicit scope challenge is a denial, not a stale token", () => {
  const headers = new Headers({ "WWW-Authenticate": 'Bearer error="insufficient_scope"' })
  expect(classify(401, "{}", headers).kind).toBe("terminal")
  expect(classify(401, "{}", new Headers({ "WWW-Authenticate": 'Bearer error="invalid_token"' })))
    .toEqual({ kind: "auth", refresh: true })
})

test("other auth and terminal statuses retain their distinct decisions", () => {
  expect(classify(401, "{}", new Headers())).toEqual({ kind: "auth", refresh: true })
  for (const status of [402, 403]) expect(classify(status, "{}", new Headers()).kind).toBe("terminal")
  expect(classify(500, "{}", new Headers())).toEqual({ kind: "pass" })
})

test("capacity delay uses Retry-After or three seconds and refuses a delay beyond the ceiling", () => {
  const body = errorBody("PREFILL_QUEUE_OVERLOADED")
  expect(classify(429, body, new Headers())).toEqual({ kind: "retry", delayMs: 3000 })
  expect(classify(429, body, new Headers({ "Retry-After": "2" }))).toEqual({ kind: "retry", delayMs: 2000 })
  expect(classify(429, body, new Headers({ "Retry-After": "240" }))).toEqual({ kind: "retry", delayMs: RETRY_DELAY_CEILING_MS })
  expect(classify(429, body, new Headers({ "Retry-After": "9999" }))).toEqual({ kind: "pass" })
  expect(classify(429, body, new Headers({ "Retry-After": "Wed, 09 Dec 2026 00:00:03 GMT" }), Date.parse("2026-12-09T00:00:00Z")))
    .toEqual({ kind: "retry", delayMs: 3000 })
})

test("explicit quota exhaustion carries the affected model and reset time", () => {
  const body = JSON.stringify({ error: { message: "quota_exhausted", details: [{ metadata: {
    resetTime: "2026-12-09T00:00:00Z", model: "models/gemini-test",
  } }] } })
  expect(classify(429, body, new Headers())).toEqual({ kind: "exhausted", resetTime: "2026-12-09T00:00:00Z", model: "gemini-test" })
  expect(classify(429, errorBody("QUOTA_PRODUCT_EXHAUSTED"), new Headers()).kind).toBe("exhausted")
  expect(classify(429, "Your daily request limit has been reached.", new Headers()).kind).toBe("exhausted")
})

test.each(["RESOURCE_EXHAUSTED", "RATE_LIMIT_EXCEEDED", "SOMETHING_NEW"])("%s alone does not authorize retry or paid fallback", (reason) => {
  expect(classify(429, errorBody(reason), new Headers())).toEqual({ kind: "pass" })
})

test.each(["RATE_LIMIT_EXCEEDED", "USER_RATE_LIMIT_EXCEEDED", "TOO_MANY_REQUESTS", "THROTTLED"])("explicit structured %s overrides quota text", (reason) => {
  const body = { response: { error: { message: "quota_exhausted", details: [{ "@type": errorInfo, reason }] } } }
  expect(classify(429, JSON.stringify(body), new Headers())).toEqual({ kind: "pass" })
})

const retryInfo = "type.googleapis.com/google.rpc.RetryInfo"

// CPA issue8816: an expiry reason cannot erase service-suspension evidence.
test("account stop evidence requires a typed account-level denial, including HTTP 200 errors", () => {
  expect(errors.accountStopReason).toBeFunction()
  const details = [{ "@type": errorInfo, reason: "TOS_VIOLATION" }]
  for (const status of [200, 401, 403, 429, 500]) {
    for (const payload of [{ error: { details } }, { response: { error: { details } } }, [{ candidates: [] }, { error: { details } }], { details }]) {
      expect(errors.accountStopReason(status, JSON.stringify(payload))).toBe("TOS_VIOLATION")
    }
  }
  const metadata = { service_suspended_enforcement_id: "synthetic-enforcement" }
  expect(errors.accountStopReason(401, JSON.stringify({ error: { details: [{ "@type": errorInfo, reason: "ACCESS_TOKEN_EXPIRED", metadata }] } })))
    .toBe("SERVICE_SUSPENDED")
  for (const payload of ["TOS_VIOLATION", { error: { reason: "TOS_VIOLATION" } }, { error: { details: [{ reason: "TOS_VIOLATION" }] } },
    { error: { details: [{ "@type": retryInfo, reason: "TOS_VIOLATION", metadata }] } },
    ...["PERMISSION_DENIED", "PROJECT_DISABLED", "USER_PROJECT_DENIED", "QUOTA_EXHAUSTED", "INSUFFICIENT_CREDITS", "ACCESS_TOKEN_EXPIRED", "AI_POLICY_REQUIRED"]
      .map((reason) => ({ error: { details: [{ "@type": errorInfo, reason }] } })),
  ]) expect(errors.accountStopReason(403, JSON.stringify(payload))).toBeUndefined()
})

test("typed service-suspension metadata stops a refreshable 401 in every RPC wrapper", () => {
  const error = { code: 401, status: "UNAUTHENTICATED", details: [{ "@type": errorInfo,
    reason: "ACCESS_TOKEN_EXPIRED", metadata: { service_suspended_enforcement_id: "synthetic-enforcement" } }] }
  for (const payload of [{ error }, { response: { error } }, [{ candidates: [] }, { error }], { details: error.details }]) {
    expect(classify(401, JSON.stringify(payload), new Headers()).kind).toBe("terminal")
  }
  expect(classify(401, JSON.stringify({ error: { ...error, details: [{ "@type": errorInfo, reason: "ACCESS_TOKEN_EXPIRED" }] } }),
    new Headers())).toEqual({ kind: "auth", refresh: true })
})

test.each([
  "GEMINI_ENTERPRISE_LICENSE_NOT_VALID", "GEMINI_ENTERPRISE_LICENSE_REQUIRED", "INELIGIBLE_ACCOUNT",
  "INELIGIBLE_BYOM_DOWNGRADE", "ACCOUNT_NOT_ELIGIBLE_FOR_FREE_TIER", "CONSUMER_INVALID", "SERVICE_DISABLED",
  "API_KEY_INVALID", "INVALID_API_KEY", "AUTH_FAILED", "UNAUTHENTICATED", "PREPAID_BALANCE_EXCEEDED",
  "PREPAID_BALANCE_EXHAUSTED", "INSUFFICIENT_CREDITS", "CREDITS_EXHAUSTED", "INSUFFICIENT_G1_CREDITS_BALANCE",
  "FREE_TIER_LIMIT_EXCEEDED", "FREE_TIER_LIMIT_EXHAUSTED", "GEMINI_ENTERPRISE_USER_QUOTA_EXCEEDED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED", "PROJECT_DISABLED", "USER_SPEND_CAP_EXCEEDED", "USER_SPEND_CAP_EXHAUSTED",
  "PROJECT_SPEND_CAP_EXCEEDED", "PROJECT_SPEND_CAP_EXHAUSTED", "BILLING_ACCOUNT_SPEND_CAP_EXCEEDED",
  "BILLING_ACCOUNT_SPEND_CAP_EXHAUSTED", "BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED", "BILLING_ACCOUNT_SPEND_LIMIT_EXHAUSTED",
  "SECURITY_POLICY_VIOLATED", "ACCOUNT_STATE_INVALID", "USER_PROJECT_DENIED",
])("CPA policy reason %s cannot be overridden by quota text or a capacity reason", (reason) => {
  const body = JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message: "Quota exhausted", details: [
    { "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED" }, { "@type": errorInfo, reason },
  ] } })
  for (const status of [401, 429]) expect(classify(status, body, new Headers()).kind).toBe("terminal")
})

test("an untyped or unrelated detail cannot manufacture suspension from metadata", () => {
  for (const type of [undefined, retryInfo]) {
    const body = JSON.stringify({ error: { status: "UNAUTHENTICATED", details: [{ ...(type ? { "@type": type } : {}),
      reason: "ACCESS_TOKEN_EXPIRED", metadata: { service_suspended_enforcement_id: "synthetic-enforcement" } }] } })
    expect(classify(401, body, new Headers())).toEqual({ kind: "auth", refresh: true })
  }
})

test.each([
  [{ "@type": retryInfo, retryDelay: "0.125s" }, 125],
  [{ "@type": retryInfo, retry_delay: "1.000000001s" }, 1001],
  [{ "@type": retryInfo, retryDelay: { seconds: "2", nanos: 500_000_000 } }, 2500],
  [{ "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED", metadata: { quotaResetDelay: "1m2.5s" } }, 62_500],
  [{ "@type": errorInfo, metadata: { quota_reset_delay: "3s" } }, 3000],
] as const)("structured retry hint %j preserves the server delay", (detail, delayMs) => {
  const error = { details: [{ "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED" }, detail] }
  for (const payload of [{ error }, { response: { error } }, [{ candidates: [] }, { error }], error]) {
    expect(classify(429, JSON.stringify(payload), new Headers())).toEqual({ kind: "retry", delayMs })
  }
})

test("all delay hints form a floor, including repeated fields, metadata and both HTTP headers", () => {
  const body = JSON.stringify({ error: { details: [
    { "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED", metadata: { quotaResetDelay: "5s", quota_reset_delay: "6s" } },
    { "@type": retryInfo, retryDelay: "2s", retry_delay: "3s" }, { "@type": retryInfo, retryDelay: "7s" },
  ] } })
  expect(classify(429, body, new Headers({ "Retry-After": "8", "retry-after-ms": "9000" }))).toEqual({ kind: "retry", delayMs: 9000 })
  expect(classify(429, body, new Headers({ "Retry-After": "Wed, 09 Dec 2026 00:00:10 GMT", "retry-after-ms": "1" }),
    Date.parse("2026-12-09T00:00:00Z"))).toEqual({ kind: "retry", delayMs: 10000 })
  expect(classify(429, body, new Headers({ "Retry-After": "0", "retry-after-ms": "0" }))).toEqual({ kind: "retry", delayMs: 7000 })
})

test.each([
  [{ "@type": retryInfo, retryDelay: "241s" }, {}],
  [{ "@type": errorInfo, metadata: { quotaResetDelay: "2190s" } }, {}],
  [{ "@type": retryInfo, retryDelay: "0s" }, { "retry-after-ms": "240001" }],
  [{ "@type": retryInfo, retryDelay: "0s" }, { "Retry-After": "241" }],
  [{ "@type": retryInfo, retryDelay: "999999999999999999999999999999999999s" }, {}],
] as const)("an over-ceiling hint %j blocks capacity retries even beside a zero hint", (detail, headers) => {
  const body = JSON.stringify({ error: { details: [{ "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED" },
    { "@type": retryInfo, retryDelay: "0s" }, detail] } })
  expect(classify(429, body, new Headers(headers))).toEqual({ kind: "pass" })
})

test("invalid or unrelated retry fields cannot make an immediate retry", () => {
  const body = JSON.stringify({ error: { details: [{ "@type": errorInfo, reason: "MODEL_CAPACITY_EXHAUSTED" },
    { "@type": "unrelated", retryDelay: "0s" }, { "@type": retryInfo, retryDelay: "-1s", retry_delay: "garbage" }] } })
  expect(classify(429, body, new Headers({ "Retry-After": "-1", "retry-after-ms": "NaN" })))
    .toEqual({ kind: "retry", delayMs: 3000 })
})

test("safe errors retain valid millisecond and date retry headers without echoing unsafe headers", () => {
  const response = new Response("{}", { status: 429, headers: {
    "Retry-After": "Wed, 09 Dec 2026 00:00:10 GMT", "retry-after-ms": "2190000", "X-Private": "secret", "Set-Cookie": "secret",
  } })
  const safe = safeErrorResponse(response, "{}", new Set(["secret"]))
  expect(safe.headers.get("retry-after-ms")).toBe("2190000")
  expect(safe.headers.get("Retry-After")).toBe("Wed, 09 Dec 2026 00:00:10 GMT")
  expect(safe.headers.has("set-cookie")).toBe(false)
  expect(safe.headers.has("x-private")).toBe(false)
  for (const value of ["-1", "NaN", "secret", "1.5", "1e3"]) {
    expect(safeErrorResponse(new Response("{}", { status: 429, headers: { "retry-after-ms": value } }), "{}", new Set(["secret"]))
      .headers.has("retry-after-ms")).toBe(false)
  }
})

test("ambiguous or mixed throttling does not prove a quota was exhausted", () => {
  const message = "Temporary rate limit for your billing account; see daily usage."
  for (const body of [JSON.stringify({ error: { status: "RESOURCE_EXHAUSTED", message } }),
    JSON.stringify({ error: { details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }, { reason: "NEW_THROTTLE" }] } }),
    "Request rate too high; daily quota exhausted is a different error.",
    "See the documentation for what to do when your daily quota is reached.",
    JSON.stringify({ error: { message: "Quota exhausted for requests per minute.", details: [{ reason: "QUOTA_EXHAUSTED" }] } }),
  ]) {
    expect(classify(429, body, new Headers())).toEqual({ kind: "pass" })
  }
})

test("readErrorBody and safeErrorResponse preserve JSON bodies sent with text/event-stream", async () => {
  const payload = JSON.stringify({
    error: {
      code: 403,
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
      details: [{ "@type": errorInfo, reason: "VALIDATION_REQUIRED", metadata: { validation_url: "https://accounts.google.com/v3/signin/continue?sarp=1" } }],
    },
  })
  const response = new Response(payload, { status: 403, headers: { "Content-Type": "text/event-stream", "Content-Length": String(payload.length) } })
  const raw = await errors.readErrorBody(response)
  expect(raw).toBe(payload)
  const safe = safeErrorResponse(response, raw, new Set(["secret-token"]))
  expect(safe.status).toBe(403)
  expect(safe.headers.get("content-type")).toBe("application/json; charset=utf-8")
  expect(await safe.json()).toEqual(JSON.parse(payload))
})

test("readErrorBody unwraps SSE-framed error payloads even if the stream stays open", async () => {
  const inner = JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted", details: [{ "@type": errorInfo, reason: "QUOTA_EXHAUSTED" }] } })
  let cancelled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`event: error\ndata: ${inner}\n\n`))
    },
    cancel() { cancelled = true },
  })
  const response = new Response(stream, { status: 429, headers: { "Content-Type": "text/event-stream" } })
  const raw = await errors.readErrorBody(response, undefined, { sseReadTimeoutMs: 500 })
  expect(raw).toBe(inner)
  expect(cancelled).toBe(true)
})

test("readErrorBody bounds hanging or oversized text/event-stream error bodies cleanly", async () => {
  let cancelledHanging = false
  const hanging = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new TextEncoder().encode(": keepalive\n\n")) },
    cancel() { cancelledHanging = true },
  })
  const timedOut = await errors.readErrorBody(
    new Response(hanging, { status: 503, headers: { "Content-Type": "text/event-stream" } }),
    undefined,
    { sseReadTimeoutMs: 30 },
  )
  expect(timedOut).toBeUndefined()
  expect(cancelledHanging).toBe(true)

  const oversized = "x".repeat(65 * 1024)
  const tooBig = await errors.readErrorBody(
    new Response(oversized, { status: 500, headers: { "Content-Type": "text/event-stream" } }),
  )
  expect(tooBig).toBeUndefined()
})
