import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as credits from "../src/quota/credits"
import { writeFile } from "node:fs/promises"
import { CCPA_API_VERSION } from "../src/constants"
import { seedModels } from "../src/models/seed"
import { createPlugin } from "../src/plugin"
import { readState, stateFile, updateState } from "../src/storage/state"
import { accountId, cachedQuota, provider, quotaFixture, start } from "./fixtures/quota"

const broadGenerate = `/${CCPA_API_VERSION}:generateContent`
const contents = [{ role: "user", parts: [{ text: "hello" }] }]
const success = () => Response.json({ candidates: [{ content: { parts: [{ text: "hello back" }] } }] })
const rpc = (reason: string, status = 403, metadata?: Record<string, string>) => Response.json({ error: {
  code: status, status: status === 401 ? "UNAUTHENTICATED" : status === 429 ? "RESOURCE_EXHAUSTED" : "PERMISSION_DENIED",
  details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, ...(metadata ? { metadata } : {}) }],
} }, { status })
let fixture: Awaited<ReturnType<typeof quotaFixture>>

beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })

function plugin(options: Record<string, boolean> = {}, useAICode = false) {
  return createPlugin({ directory: fixture.directory, client: fixture.client, magpie: {
    cardActions: true, option: (_id: string, key: string) => options[key],
  } }, { ...fixture.deps, useAICode })
}

async function send(hooks = plugin(), model = "gemini-test", action = "generateContent") {
  const loader = await hooks.auth.loader(fixture.getAuth, provider)
  return loader.fetch(`https://gateway.invalid/models/${model}:${action}`, { method: "POST", body: JSON.stringify({ contents }) })
}

test("a recorded TOS suspension stops later inference even with a fresh plugin instance", async () => {
  fixture.handle(() => rpc("TOS_VIOLATION"))
  const first = await send(plugin({ "prefer-aicode": false }))
  expect(first.status).toBe(403)
  await first.text()
  const second = await send(plugin({ "prefer-aicode": false }))
  expect(second.status).toBe(403)
  await second.text()
  expect(fixture.hits).toEqual([broadGenerate])
})

test("ordinary permission refusal does not permanently stop unrelated later requests", async () => {
  fixture.handle(() => rpc("PERMISSION_DENIED"))
  await (await send(plugin({ "prefer-aicode": false }))).text()
  fixture.handle(success)
  const second = await send(plugin({ "prefer-aicode": false }))
  expect(second.status).toBe(200)
  await second.text()
  expect(fixture.hits).toEqual([broadGenerate, broadGenerate])
})

test("service suspension metadata prevents an OAuth refresh despite ACCESS_TOKEN_EXPIRED", async () => {
  fixture.handle((_request, route) => route === "/token"
    ? Response.json({ access_token: "should-not-refresh", expires_in: 3600 })
    : rpc("ACCESS_TOKEN_EXPIRED", 401, { service_suspended_enforcement_id: "fixture-enforcement" }))
  const response = await send(plugin({ "prefer-aicode": false }))
  expect(response.status).toBe(401)
  await response.text()
  expect(fixture.hits).toEqual([broadGenerate])
})

test("an unreadable persisted account state prevents inference from reaching the vendor", async () => {
  await writeFile(stateFile(fixture.directory, accountId), "{not-json", "utf8")
  fixture.handle(success)
  const response = await send(plugin({ "prefer-aicode": false }))
  expect(response.status).toBe(503)
  await response.text()
  expect(fixture.hits).toEqual([])
})

test("AICode preference does not exchange a scoped token when paid eligibility is unknown", async () => {
  fixture.handle((_request, route) => route === "/token" ? fixture.reply(route) : success())
  const response = await send(plugin({}, true))
  expect(response.status).toBe(200)
  await response.text()
  expect(fixture.hits).toEqual([broadGenerate])
})

test("a broken schema is rejected locally before an expired account needs a token", async () => {
  fixture.setAuth({ expires: 1 })
  fixture.handle((_request, route) => route === "/token" ? fixture.reply(route) : success())
  const loader = await plugin().auth.loader(fixture.getAuth, provider)
  const result = await loader.fetch("https://gateway.invalid/models/gemini-test:generateContent", {
    method: "POST", body: JSON.stringify({ contents, tools: [{ functionDeclarations: [{ name: "f",
      parameters: { $ref: "#/$defs/missing" } }] }] }),
  })
  expect(result.status).toBe(400)
  expect(fixture.hits).toEqual([])
})

test("countTokens stays on CCPA even when AICode is preferred and paid eligibility is known", async () => {
  fixture.setAuth({ metadata: { paidTier: "g1-pro-tier" } })
  fixture.handle((_request, route) => route === "/token" ? fixture.reply(route) : Response.json({ totalTokens: 4 }))
  const response = await send(plugin({}, true), "gemini-test", "countTokens")
  expect(response.status).toBe(200)
  await response.text()
  expect(fixture.hits).toEqual([`/${CCPA_API_VERSION}:countTokens`])
})

test.each([false, true])("an explicit paid-balance refusal invalidates the balance used at final dispatch (changed late: %s)", async (changedLate) => {
  const model = "claude-fixture"
  const template = Object.values(seedModels())[0]
  await updateState(fixture.directory, accountId, () => ({
    model: { project: "test-quota-project", fetchedAt: start, source: "aicode", userTier: "g1-pro-tier", paidTierVerified: true, modelEnums: {}, reroutes: {},
      models: { [model]: { ...template, id: model } }, experiences: { [model]: "claude-experience" } },
    quota: cachedQuota(),
  }))
  const paid: boolean[] = []
  fixture.handle(async (request, route) => {
    if (route === "/token") return fixture.reply(route)
    if (route !== "/v1alpha:generateContent") return new Response(null, { status: 500 })
    const body = await request.json() as { aicode?: { enabledCredits?: string[] } }
    const spending = body.aicode?.enabledCredits?.includes("GOOGLE_ONE_AI") === true
    paid.push(spending)
    return rpc(spending ? "INSUFFICIENT_G1_CREDITS_BALANCE" : "QUOTA_EXHAUSTED", 429)
  })
  let permitted = false
  let balanceChanged = false
  const allowed = credits.canSpendCredits
  const checked = spyOn(credits, "canSpendCredits").mockImplementation((...args) => {
    const result = allowed(...args)
    if (result) permitted = true
    return result
  })
  const lock = fixture.client.auth.lock
  fixture.client.auth.lock = async (path, work) => {
    if (changedLate && permitted && !balanceChanged) {
      balanceChanged = true
      fixture.advance(1000)
      await fixture.seed(cachedQuota({ fetchedAt: start + 1000, creditsCheckedAt: start + 1000 }))
    }
    return lock(path, work)
  }
  const hooks = plugin({ "use-credits-fallback": true }, true)
  try {
    await (await send(hooks, model)).text()
    await (await send(hooks, model)).text()
    expect(paid).toEqual([false, true, false])
    const state = await readState(fixture.directory, accountId)
    expect(state.quota?.creditsUsable).toBe(false)
    expect(state.creditsUnavailableUntil).toBeGreaterThan(start)
    expect(balanceChanged).toBe(changedLate)
  } finally { checked.mockRestore() }
})

test("concurrent token renewal on the same account does not drop a TOS_VIOLATION stop", async () => {
  let hits = 0
  fixture.handle((_request, route) => {
    if (route === "/token") return fixture.reply(route)
    hits++
    fixture.setAuth({ access: "rotated-access-token", expires: start + 7_200_000 })
    return rpc("TOS_VIOLATION", 403)
  })
  const hooks = plugin()
  const first = await send(hooks)
  expect(first.status).toBe(403)
  expect((await readState(fixture.directory, accountId)).accountStop?.reason).toBe("TOS_VIOLATION")
  const second = await send(hooks)
  expect(second.status).toBe(403)
  expect(hits).toBe(1)
})

test("cross-request quota cooldown blocks subsequent inference locally before token refresh or upstream calls", async () => {
  const futureReset = new Date(start + 3_600_000).toISOString()
  let upstreamHits = 0
  let tokenHits = 0
  fixture.handle((_request, route) => {
    if (route === "/token") { tokenHits++; return fixture.reply(route) }
    upstreamHits++
    return upstreamHits === 1 ? rpc("QUOTA_EXHAUSTED", 429, { resetTime: futureReset }) : success()
  })
  const hooks = plugin()
  const first = await send(hooks, "gemini-test")
  expect(first.status).toBe(429)
  expect(upstreamHits).toBe(1)

  fixture.setAuth({ expires: start - 1000 })
  const blocked = await send(hooks, "gemini-test")
  expect(blocked.status).toBe(429)
  expect(Number(blocked.headers.get("Retry-After"))).toBeGreaterThanOrEqual(3599)
  expect(upstreamHits).toBe(1)
  expect(tokenHits).toBe(0)

  fixture.advance(3_600_000)
  fixture.setAuth({ access: "fresh-after-reset", expires: start + 7_200_000 })
  const recovered = await send(hooks, "gemini-test")
  expect(recovered.status).toBe(200)
  expect(upstreamHits).toBe(2)
})

test("an in-band SSE 429 QUOTA_EXHAUSTED frame persists cooldown without replaying the stream", async () => {
  const futureReset = new Date(start + 1_800_000).toISOString()
  let upstreamHits = 0
  fixture.handle(() => {
    upstreamHits++
    const frame = `data: ${JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "partial" }] } }] } })}\n\n`
    const err = `data: ${JSON.stringify({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota_exhausted", details: [{
      "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { resetTime: futureReset },
    }] } })}\n\n`
    return new Response(frame + err, { status: 200, headers: { "Content-Type": "text/event-stream" } })
  })
  const hooks = plugin()
  const first = await send(hooks, "gemini-test", "streamGenerateContent")
  expect(first.status).toBe(200)
  await first.text()
  expect(upstreamHits).toBe(1)
  expect((await readState(fixture.directory, accountId)).quota?.windows[0]).toMatchObject({ used: 100, resetsAt: futureReset })

  const second = await send(hooks, "gemini-test", "streamGenerateContent")
  expect(second.status).toBe(429)
  expect(Number(second.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1799)
  expect(upstreamHits).toBe(1)
})

test("a cached paid tier from an old project does not leak into AICode routing for a new free project", async () => {
  const template = Object.values(seedModels())[0]
  await updateState(fixture.directory, accountId, () => ({ model: {
    project: "old-paid-project", fetchedAt: start, source: "aicode", userTier: "g1-pro-tier", paidTierVerified: true,
    modelEnums: {}, reroutes: {}, models: { "gemini-test": { ...template, id: "gemini-test" } }, experiences: { "gemini-test": "exp-old" },
  } }))
  fixture.setAuth({ refresh: "dummy-refresh|new-free-project", metadata: { currentTier: "free-tier" } })
  let sentBody: Record<string, unknown> | undefined
  fixture.handle(async (request, route) => {
    if (route === "/token") return fixture.reply(route)
    sentBody = await request.json() as Record<string, unknown>
    return success()
  })
  const response = await send(plugin({}, true), "gemini-test")
  expect(response.status).toBe(200)
  expect(fixture.hits).toEqual([broadGenerate])
  expect(sentBody?.entitlement).toBeUndefined()
  expect(sentBody?.project).toBe("new-free-project")
})

test("streaming HTTP 403 VALIDATION_REQUIRED with text/event-stream preserves Google's JSON error without stopping the account", async () => {
  const verifyURL = "https://accounts.google.com/v3/signin/continue?sarp=1&flowName=GlifWebSignIn&authuser"
  const validationBody = JSON.stringify({
    error: {
      code: 403,
      message: "Verify your account to continue.",
      status: "PERMISSION_DENIED",
      details: [
        { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED", domain: "cloudcode-pa.googleapis.com",
          metadata: { validation_url: verifyURL, validation_error_message: "Verify your account to continue." } },
        { "@type": "type.googleapis.com/google.rpc.Help", links: [{ description: "Verify your account", url: verifyURL }] },
      ],
    },
  })
  fixture.handle(() => new Response(validationBody, { status: 403, headers: { "Content-Type": "text/event-stream" } }))
  const response = await send(plugin(), "gemini-test", "streamGenerateContent")
  expect(response.status).toBe(403)
  expect(response.headers.get("content-type")).toContain("application/json")
  expect(await response.json()).toEqual(JSON.parse(validationBody))
  expect((await readState(fixture.directory, accountId)).accountStop).toBeUndefined()
})

test("streaming HTTP 403 TOS_VIOLATION with text/event-stream records durable account stop", async () => {
  const tosBody = JSON.stringify({
    error: { code: 403, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }] },
  })
  fixture.handle(() => new Response(tosBody, { status: 403, headers: { "Content-Type": "text/event-stream" } }))
  const first = await send(plugin(), "gemini-test", "streamGenerateContent")
  expect(first.status).toBe(403)
  expect((await readState(fixture.directory, accountId)).accountStop?.reason).toBe("TOS_VIOLATION")
  const second = await send(plugin(), "gemini-test", "streamGenerateContent")
  expect(second.status).toBe(403)
  expect(fixture.hits).toEqual([`/${CCPA_API_VERSION}:streamGenerateContent`])
})

test("streaming HTTP 429 QUOTA_EXHAUSTED with text/event-stream records quota cooldown", async () => {
  const futureReset = new Date(start + 1_800_000).toISOString()
  const exhaustedBody = JSON.stringify({
    error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "quota_exhausted",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", metadata: { resetTime: futureReset } }] },
  })
  fixture.handle(() => new Response(exhaustedBody, { status: 429, headers: { "Content-Type": "text/event-stream" } }))
  const first = await send(plugin(), "gemini-test", "streamGenerateContent")
  expect(first.status).toBe(429)
  expect((await readState(fixture.directory, accountId)).quota?.windows[0]).toMatchObject({ used: 100, resetsAt: futureReset })
  const second = await send(plugin(), "gemini-test", "streamGenerateContent")
  expect(second.status).toBe(429)
  expect(fixture.hits).toEqual([`/${CCPA_API_VERSION}:streamGenerateContent`])
})
