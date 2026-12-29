import { afterEach, beforeEach, expect, test } from "bun:test"
import { writeFile } from "node:fs/promises"
import { readState, stateFile, updateState } from "../src/storage/state"
import { accountId, bankedReset, cachedQuota, ccpaQuotaPath, ccpaSummaryPath, consumerStatus, otherId, provider, quotaFixture, quotaPath, resetTime, start } from "./fixtures/quota"

let fixture: Awaited<ReturnType<typeof quotaFixture>>
const minute = 60_000

beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })

test("stopped cached quota disables autopoll and only offers confirmed offline resume", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  await updateState(fixture.directory, accountId, () => ({ accountStop: { reason: "TOS_VIOLATION", stoppedAt: start } }))
  fixture.advance(60 * minute)
  const hooks = fixture.hooks({ "auto-poll-usage": true, "use-credits-fallback": true })
  const answer = await hooks.usage(fixture.getAuth, provider)
  expect(answer.windows[0].used).toBe(75)
  expect(answer.error).toMatch(/stopped/i)
  expect(answer.actions?.map(({ id }) => id)).toEqual(["resume-account"])
  expect(answer.actions?.[0].confirm).toMatch(/restrictions.*lifted/i)
  expect(answer.resets).toBeUndefined()
  expect(fixture.lockReads()).toBe(0)
  expect(fixture.hits).toEqual([])
  await expect(hooks.action(fixture.getAuth, provider, { id: "refresh-quota" })).rejects.toThrow(/stopped/i)
  const resumed = await hooks.action(fixture.getAuth, provider, { id: "resume-account" })
  expect(resumed.message).toMatch(/resum/i)
  expect((await readState(fixture.directory, accountId)).accountStop).toBeUndefined()
  expect(fixture.lockReads()).toBe(0)
  expect(fixture.hits).toEqual([])
})

test("corrupt quota state blocks autopoll and explicit refresh without repairing the file", async () => {
  await writeFile(stateFile(fixture.directory, accountId), "{invalid")
  const hooks = fixture.hooks({ "auto-poll-usage": true })
  expect((await hooks.usage(fixture.getAuth, provider)).error).toMatch(/state|blocked/i)
  await expect(hooks.action(fixture.getAuth, provider, { id: "refresh-quota" })).rejects.toThrow(/state|blocked/i)
  expect(await Bun.file(stateFile(fixture.directory, accountId)).text()).toBe("{invalid")
  expect(fixture.lockReads()).toBe(0)
  expect(fixture.hits).toEqual([])
})

test("quota account denial persists across restart and ordinary permission denial does not", async () => {
  fixture.handle((_request, route) => route === quotaPath ? Response.json({ error: { status: "PERMISSION_DENIED", details: [
    { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" },
  ] } }) : fixture.reply(route))
  const first = await fixture.hooks({ "auto-poll-usage": true }).usage(fixture.getAuth, provider)
  expect(first.actions?.map(({ id }) => id)).toEqual(["resume-account"])
  expect((await readState(fixture.directory, accountId)).accountStop?.reason).toBe("TOS_VIOLATION")
  fixture.advance(60 * minute)
  await fixture.hooks({ "auto-poll-usage": true }).usage(fixture.getAuth, provider)
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("ordinary usage keeps cached quota and shows refresh action only when auto-poll is disabled", async () => {
  const { usage } = fixture.hooks({ "auto-poll-usage": false })
  expect(typeof usage).toBe("function")
  await fixture.seed(cachedQuota())
  await usage(fixture.getAuth, provider)
  await usage(fixture.getAuth, provider, { asked: true })
  fixture.setAuth({ expires: start - 1 })
  const answer = await usage(fixture.getAuth, provider)
  expect(answer.signIn).not.toBe("expired")
  expect(answer.windows[0]).toMatchObject({ used: 75 })
  expect(answer.actions?.map(({ id }) => id)).toContain("refresh-quota")
  expect(fixture.lockReads()).toBe(0)
  expect(fixture.hits).toEqual([])
})

test("an unread account has a text window and localized refresh instead of 0%", async () => {
  const { usage } = fixture.hooks({ "auto-poll-usage": false })
  const answer = await usage(fixture.getAuth, provider)
  expect(answer.windows).toEqual([{ name: "Quota", used: null, aside: true, display: "Not read yet — press “Refresh quota”" }])
  expect(answer.actions).toEqual([{ id: "refresh-quota", label: "Refresh quota", labels: { zh: "刷新额度", "zh-TW": "重新整理額度" } }])
  expect(fixture.hits).toEqual([])
})

test("an unreadable login keeps sign-in without exposing its error", async () => {
  const { usage } = fixture.hooks({ "auto-poll-usage": true })
  const answer = await usage(async () => { throw new Error("private-host-error") }, provider)
  expect(answer).toMatchObject({ signIn: "kept", windows: [] })
  expect(answer.error).not.toContain("private-host-error")
  expect(fixture.hits).toEqual([])
})

test("usage marks a missing or definitively rejected refresh grant expired", async () => {
  const { usage } = fixture.hooks({ "auto-poll-usage": true })
  expect(await usage(async () => ({ ...await fixture.getAuth(), refresh: "|project" }), provider)).toMatchObject({ signIn: "expired", windows: [] })
  expect(fixture.hits).toEqual([])
  fixture.handle(() => Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }))
  expect(await usage(fixture.getAuth, provider)).toMatchObject({ signIn: "expired", windows: [] })
  expect(fixture.hits).toEqual(["/token"])
})

test("generic invalid_grant keeps stored sign-in rather than claiming verified token expiry", async () => {
  fixture.handle(() => Response.json({ error: "invalid_grant" }, { status: 400 }))
  const answer = await fixture.hooks({ "auto-poll-usage": true }).usage(fixture.getAuth, provider)
  expect(answer.signIn).toBe("kept")
  expect(answer.error).toMatch(/grant.*rejected/i)
  expect(fixture.hits).toEqual(["/token"])
})

test("cached quota does not clear a definitive login lapse", async () => {
  await fixture.seed(cachedQuota({ fetchedAt: start - 31 * minute }))
  fixture.handle(() => Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 }))
  const optedIn = fixture.hooks({ "auto-poll-usage": true })
  expect((await optedIn.usage(fixture.getAuth, provider)).signIn).toBe("expired")

  const cached = await fixture.hooks({ "auto-poll-usage": false }).usage(fixture.getAuth, provider)
  expect(cached.signIn).toBe("kept")
  expect(cached.windows[0]).toMatchObject({ used: 75 })
  expect(fixture.hits).toEqual(["/token"])
})

test("a cached snapshot maps buckets to windows and summarizes eligible resets", async () => {
  await fixture.seed(cachedQuota({ resets: [
    bankedReset("later", { expireTime: "2026-12-10T00:00:00Z", remainingCount: 2 }),
    bankedReset("expired", { expireTime: "2026-12-07T00:00:00Z" }), bankedReset("first"),
    bankedReset("ineligible", { claimable: false }),
  ] }))
  const answer = await fixture.hooks().usage(fixture.getAuth, provider)
  expect(answer.windows[0]).toMatchObject({ used: 75, resetsAt: resetTime, model: "gemini-test", family: "Gemini" })
  expect(answer.resets).toMatchObject({ count: 3, until: resetTime, each: [{ until: resetTime, window: "fiveHour" }, { until: "2026-12-10T00:00:00Z", window: "fiveHour" }] })
  expect(answer.actions?.[0]).toMatchObject({ id: "reset", confirm: expect.stringContaining(accountId) })
  expect(answer.actions?.some(({ id }) => id === "refresh-quota")).toBe(false)
})

test.each([true, false])("an exhausted window only offers opted-in usable credits (%s)", async (enabled) => {
  const quota = cachedQuota()
  quota.windows[0].used = 100
  await fixture.seed(quota)
  const { usage } = fixture.hooks({ "use-credits-fallback": enabled })
  const { windows } = await usage(fixture.getAuth, provider)
  expect(windows[0].credits).toBe(enabled ? true : undefined)
  if (enabled) expect(windows[1]).toEqual({ name: "AI Credits", used: null, aside: true, display: "1200 credits", balance: 1200, unit: "credits" })
  else expect(windows).toHaveLength(1)
  expect(fixture.hits).toEqual([])
})

test.each([[undefined, 1, true], [0, 1, true], [30, 5, false], [30, 31, true], [10, 5, false], [10, 10, true]])(
  "poll cooldown %s with a %d-minute-old snapshot refreshes: %s", async (minutes, age, shouldPoll) => {
    fixture.deps.pollCooldownMinutes = minutes
    await fixture.seed(cachedQuota({ fetchedAt: start - age * minute }))
    await fixture.hooks({ "auto-poll-usage": true }).usage(fixture.getAuth, provider)
    expect(fixture.hits).toEqual(shouldPoll ? ["/token", quotaPath] : [])
    expect((await readState(fixture.directory, accountId)).quota?.fetchedAt).toBe(shouldPoll ? start : start - age * minute)
  },
)

test("concurrent opted-in reads coalesce per account", async () => {
  const { usage } = fixture.hooks({ "auto-poll-usage": true })
  const answers = await Promise.all(Array.from({ length: 5 }, () => usage(fixture.getAuth, provider)))
  expect(answers.map((answer) => answer.windows[0].used)).toEqual([75, 75, 75, 75, 75])
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("an opted-in poll aborted after starting still cools down before another read", async () => {
  const options = { "auto-poll-usage": true }
  const { usage } = fixture.hooks(options)
  const { promise: arrived, resolve } = Promise.withResolvers<void>()
  const { promise: paused, resolve: resume } = Promise.withResolvers<void>()
  fixture.handle(async (_request, route) => {
    if (route === quotaPath) { resolve(); await paused }
    return fixture.reply(route)
  })
  const controller = new AbortController()
  const first = usage(fixture.getAuth, provider, { signal: controller.signal })
  try {
    await Promise.race([arrived, first])
    controller.abort(new DOMException("dummy deadline", "TimeoutError"))
    expect((await first).error).toMatch(/cancelled/i)
  } finally {
    resume()
  }
  await fixture.hooks(options).usage(fixture.getAuth, provider)
  expect(fixture.hits).toEqual(["/token", quotaPath])
  expect(await readState(fixture.directory, accountId)).toMatchObject({ quotaPollFailedAt: start })
})

test("a refresh with malformed Credits updates quota but disables paid fallback and credit freshness", async () => {
  const { action, usage } = fixture.hooks({ "use-credits-fallback": true })
  await fixture.seed(cachedQuota())
  fixture.advance(minute)
  fixture.handle((_request, route) => route === quotaPath ? Response.json({
    ...consumerStatus, availableCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 1200, minimumUsableCreditAmount: null }],
  }) : fixture.reply(route))
  await action(fixture.getAuth, provider, { id: "refresh-quota" })
  const quota = (await readState(fixture.directory, accountId)).quota
  expect(quota).toMatchObject({ fetchedAt: start + minute, creditsCheckedAt: 0, creditsUsable: false })
  const { windows } = await usage(fixture.getAuth, provider)
  expect(windows.find(({ name }) => name === "5 hours")).toMatchObject({ used: 100 })
  expect(windows.some(({ credits, name }) => credits || name === "AI Credits")).toBe(false)
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("a policy denial throttles repeated polls for only that account with no fallback", async () => {
  fixture.handle((_request, route) => route === quotaPath && fixture.hits.filter((hit) => hit === quotaPath).length === 1
    ? new Response("private-vendor-text", { status: 403 }) : fixture.reply(route))
  const options = { "auto-poll-usage": true }
  const first = await fixture.hooks(options).usage(fixture.getAuth, provider)
  expect(first.error).toContain("403")
  expect(first.error).not.toContain("private-vendor-text")
  const { usage } = fixture.hooks(options)
  expect((await usage(fixture.getAuth, provider)).windows[0].used).toBeNull()
  expect(fixture.hits).toEqual(["/token", quotaPath])
  fixture.setAuth({ accountId: otherId })
  expect((await usage(fixture.getAuth, provider)).windows[0].used).toBe(75)
  fixture.setAuth({ accountId })
  fixture.advance(30 * minute)
  expect((await usage(fixture.getAuth, provider)).windows[0].used).toBe(75)
  expect(fixture.hits).toEqual(["/token", quotaPath, "/token", quotaPath, "/token", quotaPath])
})

test("AICode off by scope cooldown displays no reset and stays offline", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  await updateState(fixture.directory, accountId, () => ({ aicodeCooldownUntil: start + minute }))
  const { usage } = fixture.hooks({ "auto-poll-usage": true })
  const answer = await usage(fixture.getAuth, provider)
  expect(answer.windows[0].display).toContain("AICode")
  expect(answer.resets).toBeUndefined()
  expect(answer.actions).toBeUndefined()
  expect(fixture.hits).toEqual([])
})

test("quota refresh works by default without any prefer-aicode switch", async () => {
  const { usage } = fixture.hooks({})
  const first = await usage(fixture.getAuth, provider)
  expect(first.windows[0]).toMatchObject({ used: 75 })
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("a transient manual refresh failure does not poison auto-poll and hands off once to the follow-up usage read", async () => {
  const { action, usage } = fixture.hooks({ "auto-poll-usage": false })
  let tokenAttempts = 0
  fixture.handle((_request, route) => {
    if (route === "/token" && ++tokenAttempts === 1) return Response.json({ error: "temporarily_unavailable" }, { status: 503 })
    return fixture.reply(route)
  })
  await expect(action(fixture.getAuth, provider, { id: "refresh-quota" })).rejects.toThrow(/temporarily unavailable/i)
  expect((await readState(fixture.directory, accountId)).quotaPollFailedAt).toBeUndefined()
  expect(fixture.hits).toEqual(["/token"])

  const followUp = await usage(fixture.getAuth, provider)
  expect(followUp.error).toBeUndefined()
  expect(followUp.windows[0]).toMatchObject({ used: 75 })
  expect(fixture.hits).toEqual(["/token", "/token", quotaPath])

  const later = await usage(fixture.getAuth, provider)
  expect(later.windows[0]).toMatchObject({ used: 75 })
  expect(fixture.hits).toEqual(["/token", "/token", quotaPath])
})

test("a policy refusal on manual refresh does not hand off to the follow-up usage read", async () => {
  const { action, usage } = fixture.hooks({ "auto-poll-usage": false })
  fixture.handle((_request, route) => route === quotaPath ? Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 }) : fixture.reply(route))
  await expect(action(fixture.getAuth, provider, { id: "refresh-quota" })).rejects.toThrow(/403/)
  const followUp = await usage(fixture.getAuth, provider)
  expect(followUp.windows[0].display).toContain("Refresh quota")
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("actions are omitted without Magpie's cardActions feature", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  expect((await fixture.hooks({}, false).usage(fixture.getAuth, provider)).actions).toBeUndefined()
  expect(fixture.hits).toEqual([])
})

test("default CCPA quota mode reads real retrieveUserQuota + retrieveUserQuotaSummary with broad token even during AICode cooldown", async () => {
  const ccpa = await quotaFixture({ useAICode: false })
  try {
    ccpa.setAuth({
      refresh: "dummy-refresh|aicode-consumers",
      metadata: { email: accountId, projectId: "aicode-consumers", paidTier: "g1-pro-tier", currentTier: "free-tier" },
    })
    await updateState(ccpa.directory, accountId, () => ({ aicodeCooldownUntil: start + 30 * minute }))
    const answer = await ccpa.hooks({ "auto-poll-usage": true }).usage(ccpa.getAuth, provider)
    expect(answer.error).toBeUndefined()
    expect(answer.plan).toBe("Google AI Pro")
    expect(answer.windows).toMatchObject([
      { name: "gemini-4-carbon", used: 72, model: "gemini-4-carbon", family: "Gemini", pool: "Gemini" },
      { name: "claude-opus-5-5", used: 0, model: "claude-opus-5-5", family: "Claude", pool: "Claude & GPT" },
      { name: "7 days", used: 70, span: 604_800, pool: "Gemini", aside: true },
      { name: "5 hours", used: 72, span: 18_000, pool: "Gemini", aside: true },
      { name: "7 days", used: 0, span: 604_800, pool: "Claude & GPT", aside: true },
      { name: "5 hours", used: 0, span: 18_000, pool: "Claude & GPT", aside: true },
    ])
    expect((await readState(ccpa.directory, accountId)).quota?.windows[0].model).toBe("gemini-4-carbon")
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath])
  } finally {
    await ccpa.dispose()
  }
})

test("default CCPA quota mode retries once on 401 and merges optional AICode credits without overwriting CCPA usage", async () => {
  const ccpa = await quotaFixture({ useAICode: false })
  try {
    let quotaCalls = 0
    ccpa.handle((request, route) => {
      if (route === "/token") return Response.json({ access_token: "fresh-broad", scope: "https://www.googleapis.com/auth/aicode", expires_in: 3600 })
      if (route === ccpaQuotaPath && ++quotaCalls === 1) return Response.json({ error: { code: 401 } }, { status: 401 })
      if (route === quotaPath) {
        // Simulate AICode returning stale 100% remaining alongside valid Google One credits.
        return Response.json({
          buckets: [{ model: { modelId: "gemini-4-carbon" }, remainingFraction: 1, resetTime }],
          availableCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: "500", minimumUsableCreditAmount: 50 }],
        })
      }
      if (route === ccpaQuotaPath) expect(request.headers.get("Authorization")).toBe("Bearer fresh-broad")
      return ccpa.reply(route)
    })
    const { action, usage } = ccpa.hooks({ "use-credits-fallback": true })
    await action(ccpa.getAuth, provider, { id: "refresh-quota" })
    const saved = (await readState(ccpa.directory, accountId)).quota
    expect(saved).toMatchObject({ creditAmount: 500, creditMin: 50, creditsUsable: true })
    const answer = await usage(ccpa.getAuth, provider)
    expect(answer.windows.find((w) => w.pool === "Gemini" && w.name === "5 hours")?.used).toBe(72)
  } finally {
    await ccpa.dispose()
  }
})

test("default live usage refresh forces a fresh read on each subsequent refresh icon click and invalidates stale-source caches", async () => {
  const ccpa = await quotaFixture({ useAICode: false })
  try {
    // Seed a legacy 0.1.4 snapshot (no source field) inside a configured 30m cooldown: it must still invalidate immediately.
    ccpa.deps.pollCooldownMinutes = 30
    await ccpa.seed(cachedQuota({ source: undefined, fetchedAt: start - 5 * minute, plan: "Old AICode description" }))
    const withCooldown = ccpa.hooks({ "auto-poll-usage": true })
    const upgraded = await withCooldown.usage(ccpa.getAuth, provider)
    expect(upgraded.windows.find((w) => w.pool === "Gemini" && w.name === "5 hours")?.used).toBe(72)
    expect(upgraded.actions).toBeUndefined()
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath])

    // With default cooldown (0), clicking refresh again 1s later immediately forces a live fetch.
    ccpa.deps.pollCooldownMinutes = 0
    const live = ccpa.hooks({ "auto-poll-usage": true })
    ccpa.advance(1000)
    await live.usage(ccpa.getAuth, provider)
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath, ccpaQuotaPath, ccpaSummaryPath])
  } finally {
    await ccpa.dispose()
  }
})

test("manual refresh action hands off cleanly on direct timeout without blocking proxied usage and remembers handoff", async () => {
  const ccpa = await quotaFixture({ useAICode: false })
  try {
    ccpa.deps.actionRefreshTimeoutMs = 40
    let attempt = 0
    const hung = Promise.withResolvers<void>()
    ccpa.handle(async (_request, route) => {
      if (route === ccpaQuotaPath && ++attempt === 1) {
        await hung.promise
      }
      return ccpa.reply(route)
    })
    const { action, usage } = ccpa.hooks({ "auto-poll-usage": false }, true)

    // First click times out quickly and hands off to the immediate proxied follow-up usage read.
    const first = await action(ccpa.getAuth, provider, { id: "refresh-quota" })
    expect(first.message).toMatch(/proxy/i)
    const followUp = await usage(ccpa.getAuth, provider)
    expect(followUp.error).toBeUndefined()
    expect(followUp.windows.find((w) => w.pool === "Gemini" && w.name === "5 hours")?.used).toBe(72)
    expect(followUp.actions?.map(({ id }) => id)).toEqual(["refresh-quota"])
    hung.resolve()

    // Second click hands off immediately without hitting the unproxied action path again.
    const hitsBefore = ccpa.hits.length
    const second = await action(ccpa.getAuth, provider, { id: "refresh-quota" })
    expect(second.message).toMatch(/proxy/i)
    expect(ccpa.hits.length).toBe(hitsBefore)
    ccpa.advance(1000)
    const refreshed = await usage(ccpa.getAuth, provider)
    expect(refreshed.error).toBeUndefined()
    expect(ccpa.hits.slice(hitsBefore)).toEqual([ccpaQuotaPath, ccpaSummaryPath])
  } finally {
    await ccpa.dispose()
  }
})

test("a successful manual refresh deduplicates the immediate follow-up usage read but not a later refresh click", async () => {
  const ccpa = await quotaFixture({ useAICode: false })
  try {
    const { action, usage } = ccpa.hooks({ "auto-poll-usage": true }, true)
    await action(ccpa.getAuth, provider, { id: "refresh-quota" })
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath])

    // Immediate post-action RefreshUsage echo reuses the just-fetched snapshot.
    ccpa.advance(50)
    await usage(ccpa.getAuth, provider)
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath])

    // Subsequent explicit refresh icon click forces a fresh live read.
    ccpa.advance(1000)
    await usage(ccpa.getAuth, provider)
    expect(ccpa.hits).toEqual([ccpaQuotaPath, ccpaSummaryPath, ccpaQuotaPath, ccpaSummaryPath])
  } finally {
    await ccpa.dispose()
  }
})
