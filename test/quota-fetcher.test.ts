import { afterEach, beforeEach, expect, test } from "bun:test"
import { formatPlanTier, snapshotFromStatus } from "../src/quota/adapter"
import { creditsUsable, fetchCCPAQuotaStatus, fetchQuotaStatus, parseCCPAQuota, parseQuotaStatus } from "../src/quota/fetcher"
import { readState, updateState } from "../src/storage/state"
import { accountId, consumerStatus, quotaFixture, quotaPath, resetTime, start } from "./fixtures/quota"

test("parses consumer buckets, grouped amounts, banked resets, and credits", () => {
  const quota = parseQuotaStatus(JSON.stringify(consumerStatus))
  expect(quota.buckets).toEqual([{ remainingFraction: 0.25, resetTime, quotaType: "REQUESTS", modelId: "gemini-test", displayName: "Gemini Test" }])
  expect(quota.summary?.bankedResets[0]).toMatchObject({ resetId: "r-1", label: "5 hours", remainingCount: 1, bucketIds: ["FIVE_HOUR"] })
  expect(quota.summary?.groups[0].buckets[1]).toMatchObject({ remainingAmount: 45, remainingFraction: null })
  expect(creditsUsable(quota)).toEqual({ usable: true, amount: 1200, min: 100 })
})

test("reads snake_case aliases, numeric enums, and missing measurements", () => {
  const quota = parseQuotaStatus(JSON.stringify({
    buckets: [
      { remaining_fraction: "0.5", reset_time: resetTime, quota_type: "REQUESTS", model: { model_id: "claude-test", display_name: "Claude Test" } },
      { model: { model_id: "sonnet-test" } },
    ],
    quota_summary: { banked_resets: [{
      reset_id: "r-1", display_label: "Weekly", expire_time: resetTime, claimable: false,
      remaining_count: "2", bucket_ids: ["weekly"], ineligible_reason: 1,
    }] },
    available_credits: [{ credit_type: 1, credit_amount: 100, minimum_usable_credit_amount: "100" }],
  }))
  expect(quota.buckets[0]).toEqual({ remainingFraction: 0.5, resetTime, quotaType: "REQUESTS", modelId: "claude-test", displayName: "Claude Test" })
  expect(quota.buckets[1].remainingFraction).toBeNull()
  expect(quota.summary?.bankedResets[0]).toEqual({
    resetId: "r-1", label: "Weekly", expireTime: resetTime, claimable: false,
    remainingCount: 2, bucketIds: ["weekly"], ineligibleReason: "USAGE_BELOW_THRESHOLD",
  })
  expect(creditsUsable(quota)).toEqual({ usable: true, amount: 100, min: 100 })
})

test("parses the business schema without a consumer summary", () => {
  const quota = parseQuotaStatus(JSON.stringify({
    groups: [{ displayName: "Business pool", buckets: [{ bucket_id: "b-1", remaining_fraction: 0.75, disabled: true }] }],
    description: "Business plan", overageInfo: { enabled: true },
  }))
  expect(quota.groups[0].buckets[0]).toMatchObject({ bucketId: "b-1", remainingFraction: 0.75, disabled: true })
  expect(quota.description).toBe("Business plan")
  expect(quota.summary).toBeNull()
  expect(quota.overageEnabled).toBe(true)
  expect(parseQuotaStatus('{"overage_info":{"enabled":false}}').overageEnabled).toBe(false)
})

test.each([["GOOGLE_ONE_AI", 50, 100], ["GOOGLE_ONE_AI", 0, 0], ["OTHER", 1200, 100]])(
  "credits of type %s with amount %d and minimum %d are not usable", (creditType, creditAmount, minimumUsableCreditAmount) => {
    expect(creditsUsable(parseQuotaStatus(JSON.stringify({ availableCredits: [{ creditType, creditAmount, minimumUsableCreditAmount }] }))).usable).toBe(false)
  },
)

test.each([4, "4"])("unrelated numeric credit enum %s does not invalidate Google One", (creditType) => {
  const status = parseQuotaStatus(JSON.stringify({ availableCredits: [{ creditType }, ...consumerStatus.availableCredits] }))
  expect(status.creditsVerified).toBe(true)
  expect(creditsUsable(status)).toEqual({ usable: true, amount: 1200, min: 100 })
  expect(snapshotFromStatus(status, start).creditsCheckedAt).toBe(start)
})

test.each([
  ["absent list", undefined],
  ["missing minimum", [{ creditType: 1, creditAmount: 100 }]],
  ["missing amount", [{ creditType: 1, minimumUsableCreditAmount: 0 }]],
  ["malformed minimum", [{ creditType: "GOOGLE_ONE_AI", creditAmount: 100, minimumUsableCreditAmount: "unknown" }]],
  ["negative amount", [{ creditType: "GOOGLE_ONE_AI", creditAmount: -1, minimumUsableCreditAmount: 0 }]],
  ["mixed valid and malformed", [...consumerStatus.availableCredits, { creditType: 1, creditAmount: "bad", minimumUsableCreditAmount: 0 }]],
  ["unrelated enum and malformed Google One", [{ creditType: 4 }, { creditType: 1, creditAmount: 1200 }]],
] as const)("unverified Credits (%s) never enable fallback or receive a fresh timestamp", (_reason, availableCredits) => {
  const status = parseQuotaStatus(JSON.stringify({ ...consumerStatus, availableCredits }))
  expect(status.creditsVerified).toBe(false)
  expect(creditsUsable(status).usable).toBe(false)
  expect(snapshotFromStatus(status, start)).toMatchObject({ creditsCheckedAt: 0, creditsUsable: false })
})

test.each([[], [{ creditType: 1, creditAmount: "0", minimumUsableCreditAmount: "100" }]] as const)(
  "explicitly verified empty or zero Credits do get a freshness timestamp", (...entries) => {
    const status = parseQuotaStatus(JSON.stringify({ ...consumerStatus, availableCredits: entries }))
    expect(snapshotFromStatus(status, start)).toMatchObject({ creditsCheckedAt: start, creditAmount: 0, creditsUsable: false })
  },
)

test("the adapter keeps both model and pool windows and applies passive exhaustion offline", async () => {
  const { applyPassiveExhaustion } = await import("../src/quota/adapter")
  const status = parseQuotaStatus(JSON.stringify(consumerStatus))
  const snapshot = snapshotFromStatus({ ...status, buckets: [
    ...status.buckets, { ...status.buckets[0], modelId: "anthropic/opus-test", displayName: "Opus Test" },
  ] }, start)
  expect(snapshot.windows).toMatchObject([
    { name: "Gemini Test", used: 75, models: ["gemini-test"], family: "Gemini" },
    { name: "Opus Test", used: 75, family: "Claude" },
    { name: "5 hours", used: 100, pool: "Shared pool", span: 18_000 },
    { name: "Weekly", used: null, display: "45 remaining", pool: "Shared pool", span: 604_800 },
  ])
  const next = applyPassiveExhaustion(snapshot, "gemini-test", "2026-12-09T01:00:00Z", start + 1)
  expect(next.windows[0]).toMatchObject({ used: 100, resetsAt: "2026-12-09T01:00:00Z" })
  expect(next.windows.slice(1)).toEqual(snapshot.windows.slice(1))
  expect(snapshot.windows[0].used).toBe(75)
  expect(next).toMatchObject({ fetchedAt: start, creditsCheckedAt: start, passiveExhaustedAt: start + 1 })
  expect(applyPassiveExhaustion(undefined, "gemini-test", resetTime, start).windows[0]).toMatchObject({ used: 100, models: ["gemini-test"] })
})

let fixture: Awaited<ReturnType<typeof quotaFixture>>

beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })

test("direct account-bound quota request refuses stopped state without networking", async () => {
  await updateState(fixture.directory, accountId, () => ({ accountStop: { reason: "TOS_VIOLATION", stoppedAt: start } }))
  await expect(fetchQuotaStatus(fixture.deps, "dummy-scoped", "", undefined, accountId)).rejects.toThrow(/stopped/i)
  expect(fixture.hits).toEqual([])
})

test.each([200, 403])("direct HTTP %s account denial persists a stop without echoing upstream data", async (status) => {
  fixture.handle(() => Response.json({ error: { status: "PERMISSION_DENIED", message: "private-denial", details: [
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" },
  ] } }, { status }))
  await expect(fetchQuotaStatus(fixture.deps, "dummy-scoped", "", undefined, accountId)).rejects.not.toThrow("private-denial")
  expect((await readState(fixture.directory, accountId)).accountStop?.reason).toBe("TOS_VIOLATION")
  expect(fixture.hits).toEqual([quotaPath])
})

test("direct generic permission denial is not a persistent account stop", async () => {
  fixture.handle(() => Response.json({ error: { status: "PERMISSION_DENIED", details: [
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "MODEL_ACCESS_DENIED" },
  ] } }, { status: 403 }))
  await expect(fetchQuotaStatus(fixture.deps, "dummy-scoped", "", undefined, accountId)).rejects.toThrow()
  expect((await readState(fixture.directory, accountId)).accountStop).toBeUndefined()
})

test("the quota read uses only the configured endpoint and truthful scoped headers", async () => {
  fixture.handle(async (request, route) => {
    expect(request.method).toBe("GET")
    expect(new URL(request.url).search).toBe("")
    expect(request.headers.get("Authorization")).toBe("Bearer dummy-scoped")
    expect(request.headers.get("Connection")).not.toBe("close")
    expect(request.headers.get("User-Agent")).toBe(fixture.deps.userAgent)
    expect(request.headers.get("X-Goog-User-Project")).toBe("test-quota-project")
    expect(await request.text()).toBe("")
    return fixture.reply(route)
  })
  expect((await fetchQuotaStatus(fixture.deps, "dummy-scoped", "projects/test-quota-project")).buckets[0].remainingFraction).toBe(0.25)
  expect(fixture.hits).toEqual([quotaPath])
})

test.each([307, 403, 200])("HTTP %d redirect or refusal is sanitized without a follow-up request", async (status) => {
  fixture.handle(() => Response.json({ error: "private-vendor-body" }, { status, headers: { Location: "/never-follow" } }))
  await expect(fetchQuotaStatus(fixture.deps, "dummy-scoped", "")).rejects.not.toThrow("private-vendor-body")
  expect(fixture.hits).toEqual([quotaPath])
})

test("a policy challenge on a successful status is not treated as quota data", async () => {
  fixture.handle(() => Response.json(consumerStatus, { headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope"' } }))
  await expect(fetchQuotaStatus(fixture.deps, "dummy-scoped", "")).rejects.toThrow("HTTP 200")
  expect(fixture.hits).toEqual([quotaPath])
})

test.each(["aicode-consumers", "projects/aicode-consumers"])("shared consumer project %s omits X-Goog-User-Project", async (project) => {
  fixture.handle((request, route) => {
    expect(request.headers.get("X-Goog-User-Project")).toBeNull()
    return fixture.reply(route)
  })
  expect((await fetchQuotaStatus(fixture.deps, "dummy-scoped", project)).buckets[0].remainingFraction).toBe(0.25)
  expect(fixture.hits).toEqual([quotaPath])
})

test("USER_PROJECT_DENIED on an explicit project retries once without X-Goog-User-Project", async () => {
  const seenProjects: (string | null)[] = []
  fixture.handle((request, route) => {
    const header = request.headers.get("X-Goog-User-Project")
    seenProjects.push(header)
    if (header) {
      return Response.json({ error: { code: 403, status: "PERMISSION_DENIED", details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "USER_PROJECT_DENIED" },
      ] } }, { status: 403 })
    }
    return fixture.reply(route)
  })
  expect((await fetchQuotaStatus(fixture.deps, "dummy-scoped", "restricted-project", undefined, accountId)).buckets[0].remainingFraction).toBe(0.25)
  expect(seenProjects).toEqual(["restricted-project", null])
  expect((await readState(fixture.directory, accountId)).accountStop).toBeUndefined()
})

test("CCPA quota parses live retrieveUserQuota + retrieveUserQuotaSummary, collapses variants, assigns pools, and fixes 5h/plan", async () => {
  const quotaBody = JSON.stringify({
    buckets: [
      { modelId: "claude-opus-5-5-high", remainingFraction: 1, resetTime, tokenType: "WTUS" },
      { modelId: "claude-opus-5-5-low", remainingFraction: 1, resetTime, tokenType: "WTUS" },
      { modelId: "gemini-4-carbon-high", remainingFraction: 0.28092033, resetTime, tokenType: "WTUS" },
      { modelId: "gemini-4-carbon-low", remainingFraction: 0.28092033, resetTime, tokenType: "WTUS" },
      { modelId: "gemini-3.8-flash", resetTime, tokenType: "WTUS" },
      { modelId: "tab_flash_lite_preview", remainingFraction: 1, tokenType: "WTUS" },
    ],
  })
  const summaryBody = JSON.stringify({
    groups: [
      {
        displayName: "Gemini Models",
        description: "Models within this group: Gemini 4 Carbon, Gemini 3.8 Flash",
        buckets: [
          { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", resetTime: "2026-12-13T06:46:00Z", remainingFraction: 0.3011068 },
          { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", resetTime, remainingFraction: 0.28092033 },
        ],
      },
      {
        displayName: "Claude and GPT models",
        description: "Models within this group: Claude Opus 5.5",
        buckets: [
          { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 1 },
          { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1 },
        ],
      },
    ],
    description: "Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens.",
  })
  const status = parseCCPAQuota(quotaBody, summaryBody)
  expect(status.buckets.map((b) => b.modelId)).toEqual(["claude-opus-5-5", "gemini-4-carbon", "gemini-3.8-flash"])
  expect(status.buckets[1].modelIds).toEqual(["gemini-4-carbon", "gemini-4-carbon-high", "gemini-4-carbon-low"])
  expect(status.buckets[2].remainingFraction).toBe(0)

  const snapshot = snapshotFromStatus(status, start)
  expect(snapshot.plan).toBe("")
  expect(formatPlanTier("g1-pro-tier")).toBe("Google AI Pro")
  expect(snapshot.windows).toMatchObject([
    { name: "claude-opus-5-5", used: 0, model: "claude-opus-5-5", family: "Claude", pool: "Claude & GPT", models: ["claude-opus-5-5", "claude-opus-5-5-high", "claude-opus-5-5-low"] },
    { name: "gemini-4-carbon", used: 71.9, model: "gemini-4-carbon", family: "Gemini", pool: "Gemini", models: ["gemini-4-carbon", "gemini-4-carbon-high", "gemini-4-carbon-low"] },
    { name: "gemini-3.8-flash", used: 100, model: "gemini-3.8-flash", family: "Gemini", pool: "Gemini", models: ["gemini-3.8-flash"] },
    { name: "7 days", used: 69.9, span: 604_800, pool: "Gemini", aside: true },
    { name: "5 hours", used: 71.9, span: 18_000, pool: "Gemini", aside: true },
    { name: "7 days", used: 0, span: 604_800, pool: "Claude & GPT", aside: true },
    { name: "5 hours", used: 0, span: 18_000, pool: "Claude & GPT", aside: true },
  ])
})

test("fetchCCPAQuotaStatus POSTs project in body without X-Goog-User-Project and degrades if summary is 404", async () => {
  const bodies: Record<string, string> = {}
  fixture.handle(async (request, route) => {
    expect(request.method).toBe("POST")
    expect(request.headers.get("X-Goog-User-Project")).toBeNull()
    bodies[route] = await request.text()
    if (route === "/v1internal:retrieveUserQuotaSummary") return new Response("not found", { status: 404 })
    return fixture.reply(route)
  })
  const status = await fetchCCPAQuotaStatus(fixture.deps, "dummy-broad", "aicode-consumers", undefined, accountId)
  expect(JSON.parse(bodies["/v1internal:retrieveUserQuota"])).toEqual({ project: "aicode-consumers" })
  expect(status.buckets.map((b) => b.modelId)).toEqual(["gemini-4-carbon", "claude-opus-5-5"])
  expect(status.groups).toEqual([])
})
