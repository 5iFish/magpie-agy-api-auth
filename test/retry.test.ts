import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { AsyncLocalStorage } from "node:async_hooks"
import * as files from "node:fs/promises"
import { AICODE_SCOPE, CCPA_API_VERSION, CREDITS_FRESH_MS } from "../src/constants"
import { userAgentOf } from "../src/deps"
import { seedModels } from "../src/models/seed"
import { createPlugin } from "../src/plugin"
import * as creditEligibility from "../src/quota/credits"
import { readState, stateFile, updateState } from "../src/storage/state"
import { accountId, bankedReset, cachedQuota as sharedCachedQuota, claimPath, consumerStatus as sharedConsumerStatus, otherId, provider, quotaFixture, quotaPath, resetTime, start } from "./fixtures/quota"

const model = "claude-test"
const otherModel = "claude-other"
const consumerStatus = {
  ...sharedConsumerStatus,
  buckets: sharedConsumerStatus.buckets.map((bucket) => ({ ...bucket, model: { modelId: model, displayName: "Claude Test" } })),
}
function cachedQuota(overrides: Parameters<typeof sharedCachedQuota>[0] = {}) {
  const snapshot = sharedCachedQuota()
  return { ...snapshot, windows: snapshot.windows.map((window) => ({ ...window, models: [model], family: "Claude" })), ...overrides }
}
const scopedGenerate = "/v1alpha:generateContent"
const broadGenerate = `/${CCPA_API_VERSION}:generateContent`
const contents = [{ role: "user", parts: [{ text: "hello" }] }]
const reply = { candidates: [{ content: { parts: [{ text: "reply" }] } }] }
const failure = (reason: string, status = 429, retryAfter = "17") => Response.json({ error: {
  code: status, message: reason, ...(status === 401 ? { status: "UNAUTHENTICATED" } : {}),
  details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason, metadata: { resetTime } }],
} }, { status, headers: { "Retry-After": retryAfter } })

type Hit = { path: string; auth: string | null; body: string; agent: string | null; method: string; project: string | null }
let fixture: Awaited<ReturnType<typeof quotaFixture>>
let opts: Record<string, boolean | undefined>
let tokens: Hit[]
let generations: Hit[]
let quotas: Hit[]
let infer: (hit: Hit) => Response | Promise<Response>
let quota: () => Response | Promise<Response>
let token: (scoped: boolean, count: number) => Response | Promise<Response>

beforeEach(async () => {
  fixture = await quotaFixture()
  fixture.deps.useAICode = true
  opts = { "use-credits-fallback": true }
  tokens = []
  generations = []
  quotas = []
  infer = () => Response.json({ response: reply })
  quota = () => Response.json(consumerStatus)
  token = (scoped, count) => Response.json({ access_token: `dummy-${scoped ? "scoped" : "broad"}-${count}`,
    expires_in: 3600, ...(scoped ? { scope: AICODE_SCOPE } : {}) })
  fixture.handle(async (request, path) => {
    const hit = { path, auth: request.headers.get("authorization"), body: await request.text(),
      agent: request.headers.get("user-agent"), method: request.method, project: request.headers.get("X-Goog-User-Project") }
    if (path === "/token") {
      tokens.push(hit)
      return token(new URLSearchParams(hit.body).get("scope") === AICODE_SCOPE, tokens.length)
    }
    if (path === quotaPath) { quotas.push(hit); return quota() }
    if (path === claimPath || path === "/credential-trap") return new Response(null, { status: 500 })
    generations.push(hit)
    return infer(hit)
  })
  const seed = Object.values(seedModels())[0]
  await updateState(fixture.directory, accountId, () => ({ model: {
    project: "test-quota-project",
    fetchedAt: start, source: "aicode", userTier: "fixture-tier", paidTierVerified: true, modelEnums: {}, reroutes: {},
    models: { [model]: { ...seed, id: model }, [otherModel]: { ...seed, id: otherModel } },
    experiences: { [model]: "gemini-experience", [otherModel]: "other-experience" },
  } }))
})

afterEach(async () => { await fixture.dispose() })

function hooks() {
  return createPlugin({ directory: fixture.directory, client: fixture.client, magpie: {
    option: (id: string, key: string) => id === provider.id ? opts[key] : undefined,
  } }, fixture.deps).auth
}

function load() {
  return hooks().loader(fixture.getAuth, { baseURL: "https://request.invalid/redirect" })
}

function request(loader: Awaited<ReturnType<typeof load>>, { action = "generateContent", signal, modelId = model, headers }:
  { action?: string; signal?: AbortSignal; modelId?: string; headers?: HeadersInit } = {}) {
  return loader.fetch(`https://request.invalid/models/${modelId}:${action}`, {
    method: "POST", headers, body: JSON.stringify({ contents, enabledCreditTypes: ["INJECTED"], aicode: { enabledCredits: ["INJECTED"] } }), signal,
  })
}

const paid = (hit: Hit) => JSON.parse(hit.body).aicode?.enabledCredits
const state = () => readState(fixture.directory, accountId)

function shareHostRenewalLock() {
  const hostLock = fixture.client.auth.lock
  const held = new AsyncLocalStorage<boolean>()
  const contended = Promise.withResolvers<void>()
  const endpointLocks: Array<[string, boolean]> = []
  let tail: Promise<void> | undefined
  fixture.client.auth.lock = async (path, work) => {
    expect(path).toEqual({ path: { id: provider.id } })
    if (held.getStore()) return hostLock(path, work)
    const previous = tail
    const turn = Promise.withResolvers<void>()
    tail = turn.promise
    if (previous) {
      contended.resolve()
      await previous
    }
    try {
      return await held.run(true, () => hostLock(path, work))
    } finally {
      if (tail === turn.promise) tail = undefined
      turn.resolve()
    }
  }
  const upstream = fixture.deps.fetch
  fixture.deps.fetch = (input, init) => {
    endpointLocks.push([new URL(String(input)).pathname, held.getStore() === true])
    return upstream(input, init)
  }
  return { contended: contended.promise, endpointLocks }
}

test("distinct managers serialize account OAuth under the shared host lock, not inference", async () => {
  const { contended, endpointLocks } = shareHostRenewalLock()
  fixture.deps.useAICode = false
  fixture.setAuth({ expires: start - 1 })
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const duplicate = Promise.withResolvers<void>()
  token = async (_scoped, count) => {
    if (count > 1) {
      duplicate.resolve()
      return Response.json({ error: "invalid_grant" }, { status: 400 })
    }
    started.resolve()
    await release.promise
    return Response.json({ access_token: "fixture-renewed", refresh_token: "fixture-rotated", expires_in: 3600 })
  }
  const [firstLoader, secondLoader] = await Promise.all([load(), load()])
  const first = request(firstLoader)
  let second: Promise<Response> | undefined
  try {
    await Promise.race([started.promise, first])
    second = request(secondLoader)
    await Promise.race([contended, duplicate.promise, second])
  } finally {
    release.resolve()
    await Promise.allSettled(second ? [first, second] : [first])
  }
  expect(tokens).toHaveLength(1)
  expect(endpointLocks).toEqual([["/token", true], [broadGenerate, false], [broadGenerate, false]])
  expect((await first).status).toBe(200)
  expect((await second)?.status).toBe(200)
  expect(generations.map(({ auth }) => auth)).toEqual(Array(2).fill("Bearer fixture-renewed"))
})

test.each(["post-exchange read", "conditional save"])("a cancelled broad renewal saves its accepted rotation under the host lock (%s)", async (phase) => {
  const { contended, endpointLocks } = shareHostRenewalLock()
  fixture.deps.useAICode = false
  fixture.setAuth({ expires: start - 1 })
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let issued = false
  if (phase === "conditional save") {
    const hostSet = fixture.client.auth.set
    fixture.client.auth.set = async (args) => {
      paused.resolve()
      await release.promise
      await hostSet(args)
    }
  } else {
    const hostLock = fixture.client.auth.lock
    let blocked = false
    fixture.client.auth.lock = (path, work) => hostLock(path, async (stored) => {
      if (issued && !blocked) {
        blocked = true
        paused.resolve()
        await release.promise
      }
      await work(stored)
    })
  }
  token = (_scoped, count) => {
    issued = true
    return count === 1 ? Response.json({ access_token: "fixture-renewed", refresh_token: "fixture-rotated", expires_in: 3600 })
      : Response.json({ error: "invalid_grant" }, { status: 400 })
  }
  const [firstLoader, secondLoader] = await Promise.all([load(), load()])
  const controller = new AbortController()
  const first = request(firstLoader, { signal: controller.signal }).catch((error: unknown) => error)
  let second: Promise<Response> | undefined
  try {
    await Promise.race([paused.promise, first])
    controller.abort()
    expect(await first).toMatchObject({ kind: "aborted" })
    second = request(secondLoader)
    await Promise.race([contended, second])
    expect(generations).toEqual([])
  } finally {
    release.resolve()
    await Promise.allSettled(second ? [first, second] : [first])
  }
  expect((await second)?.status).toBe(200)
  expect(endpointLocks).toEqual([["/token", true], [broadGenerate, false]])
  expect(await fixture.getAuth()).toMatchObject({ access: "fixture-renewed", refresh: "fixture-rotated|test-quota-project" })
})

test("scoped exchange and cooldown release the host lock before a queued broad exchange", async () => {
  const { contended, endpointLocks } = shareHostRenewalLock()
  fixture.setAuth({ expires: start - 1 })
  const scopedStarted = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const broadStarted = Promise.withResolvers<void>()
  let cooldownAtBroad: number | undefined
  token = async (scoped) => {
    if (scoped) {
      scopedStarted.resolve()
      await release.promise
    } else {
      cooldownAtBroad = (await state()).aicodeCooldownUntil
      broadStarted.resolve()
    }
    return Response.json({ access_token: scoped ? "fixture-unscoped" : "fixture-renewed", expires_in: 3600 })
  }
  const { action } = hooks()
  const scoped = action(fixture.getAuth, provider, { id: "refresh-quota" }).catch((error: unknown) => error)
  let broad: Promise<Response> | undefined
  try {
    await Promise.race([scopedStarted.promise, scoped])
    fixture.deps.useAICode = false
    broad = request(await load())
    await Promise.race([contended, broadStarted.promise, broad])
  } finally {
    release.resolve()
    await Promise.allSettled(broad ? [scoped, broad] : [scoped])
  }
  expect(cooldownAtBroad).toBeGreaterThan(start)
  expect(endpointLocks).toEqual([["/token", true], ["/token", true], [broadGenerate, false]])
  expect(await scoped).toMatchObject({ message: expect.stringContaining("unavailable") })
  expect((await broad)?.status).toBe(200)
})

test.each([true, false])("a bare 401 refreshes only the selected token kind (prefer AICode: %s)", async (prefer) => {
  const loader = await load()
  fixture.deps.useAICode = prefer
  infer = () => generations.length === 1 ? Response.json({ error: { message: "Invalid OAuth token" } }, {
    status: 401, headers: { "WWW-Authenticate": 'Bearer error="invalid_token"' },
  }) : Response.json(reply)
  const response = await request(loader)
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(reply)
  expect(tokens.map(({ body }) => new URLSearchParams(body).get("scope"))).toEqual(prefer ? [AICODE_SCOPE, AICODE_SCOPE] : [null])
  expect(generations.map(({ path }) => path)).toEqual(Array(2).fill(prefer ? scopedGenerate : broadGenerate))
  expect(generations.map(({ auth }) => auth)).toEqual(prefer ? ["Bearer dummy-scoped-1", "Bearer dummy-scoped-2"]
    : ["Bearer dummy-broad", "Bearer dummy-broad-1"])
  expect(generations[1].body).toBe(generations[0].body)
})

test("a second 401 is returned without another refresh", async () => {
  infer = () => failure("ACCESS_TOKEN_EXPIRED", 401)
  const response = await request(await load(), { action: "streamGenerateContent" })
  expect(response.status).toBe(401)
  expect(response.headers.get("Retry-After")).toBe("17")
  expect(tokens).toHaveLength(2)
  expect(generations).toHaveLength(2)
})

test.each([true, false])("bare 401s do not expire the stored sign-in (prefer AICode: %s)", async (prefer) => {
  fixture.deps.useAICode = prefer
  infer = () => new Response(null, { status: 401 })
  const response = await request(await load())
  expect(response.status).toBe(401)
  expect(response.headers.get("X-Magpie-Sign-In")).toBe("kept")
  expect(await response.text()).toBe("")
  expect(tokens).toHaveLength(prefer ? 2 : 1)
  expect(generations).toHaveLength(2)
})

test("a definitive broad grant rejection still expires sign-in", async () => {
  fixture.deps.useAICode = false
  infer = () => new Response(null, { status: 401, headers: { "X-Magpie-Sign-In": "kept" } })
  token = () => Response.json({ error: "invalid_grant", error_description: "Token has been expired or revoked." }, { status: 400 })
  const response = await request(await load())
  expect(response.status).toBe(401)
  expect(response.headers.get("X-Magpie-Sign-In")).toBe("expired")
  expect(generations).toHaveLength(1)
})

test.each([200, 204, 401])("inference never forwards upstream sign-in metadata (HTTP %i)", async (status) => {
  const headers = { "X-Magpie-Sign-In": "expired" }
  infer = () => status === 204 ? new Response(null, { status, headers })
    : Response.json(status === 401 ? { error: { status: "INSUFFICIENT_SCOPE" } } : reply, { status, headers })
  const response = await request(await load())
  expect(response.status).toBe(status)
  expect(response.headers.get("X-Magpie-Sign-In")).toBe(status === 401 ? "kept" : null)
  expect(generations).toHaveLength(1)
})

test.each([true, false])("a 401 cannot adopt a replaced grant for the same account and project (prefer AICode: %s)", async (prefer) => {
  fixture.deps.useAICode = prefer
  const replacement = { access: "fixture-access-replaced", refresh: "fixture-grant-replaced|test-quota-project" }
  infer = () => {
    if (generations.length > 1) return Response.json(reply)
    fixture.setAuth(replacement)
    return failure("ACCESS_TOKEN_EXPIRED", 401)
  }
  const response = await request(await load())
  expect(response.status).toBe(401)
  expect(response.headers.get("Retry-After")).toBe("17")
  expect(generations).toHaveLength(1)
  expect(tokens).toHaveLength(prefer ? 1 : 0)
  expect(await fixture.getAuth()).toMatchObject(replacement)
})

test("the token-manager callback rejects a grant replaced after the 401 precheck", async () => {
  const hostLock = fixture.client.auth.lock
  let retryReads = 0
  fixture.client.auth.lock = async (path, work) => {
    if (generations.length && ++retryReads === 2) fixture.setAuth({ refresh: "fixture-grant-replaced|test-quota-project" })
    await hostLock(path, work)
  }
  infer = () => generations.length === 1 ? failure("ACCESS_TOKEN_EXPIRED", 401) : Response.json(reply)
  expect((await request(await load())).status).toBe(401)
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
})

test.each([false, true])("the 401 retry trusts only its own committed rotation (replaced after save: %s)", async (replaced) => {
  fixture.deps.useAICode = false
  token = () => Response.json({ access_token: "fixture-access-rotated", refresh_token: "fixture-grant-rotated", expires_in: 3600 })
  infer = () => generations.length === 1 ? failure("ACCESS_TOKEN_EXPIRED", 401) : Response.json(reply)
  const { lock: hostLock, set: hostSet } = fixture.client.auth
  let saved = false
  let readsAfterSave = 0
  fixture.client.auth.set = async (args) => { await hostSet(args); saved = true }
  fixture.client.auth.lock = async (path, work) => {
    if (saved && ++readsAfterSave === 2 && replaced) fixture.setAuth({ refresh: "fixture-grant-replaced|test-quota-project" })
    await hostLock(path, work)
  }

  const response = await request(await load())
  expect(response.status).toBe(replaced ? 401 : 200)
  expect(tokens).toHaveLength(1)
  expect(new URLSearchParams(tokens[0].body).get("refresh_token")).toBe("dummy-refresh")
  expect(generations.map(({ auth }) => auth)).toEqual(replaced ? ["Bearer dummy-broad"] : ["Bearer dummy-broad", "Bearer fixture-access-rotated"])
  expect(await fixture.getAuth()).toMatchObject({ access: "fixture-access-rotated",
    refresh: `fixture-grant-${replaced ? "replaced" : "rotated"}|test-quota-project` })
})

test.each(["joined", "committed", "replaced"])("simultaneous broad 401s accept only the shared rotation (%s)", async (timing) => {
  fixture.deps.useAICode = false
  const bothSent = Promise.withResolvers<void>()
  const failFirst = Promise.withResolvers<void>()
  const failSecond = Promise.withResolvers<void>()
  const renewing = Promise.withResolvers<void>()
  const finishRenewal = Promise.withResolvers<void>()
  const secondChecked = Promise.withResolvers<void>()
  const mintedAccess = "fixture-shared-access"
  const mintedRefresh = "fixture-shared-grant"
  let checkingSecond = false
  const hostLock = fixture.client.auth.lock
  fixture.client.auth.lock = async (path, work) => {
    await hostLock(path, work)
    if (checkingSecond) secondChecked.resolve()
  }
  infer = async (hit) => {
    if (hit.auth === `Bearer ${mintedAccess}`) return Response.json(reply)
    if (generations.length === 2) bothSent.resolve()
    await (JSON.parse(hit.body).model === model ? failFirst.promise : failSecond.promise)
    return failure("ACCESS_TOKEN_EXPIRED", 401)
  }
  token = async () => {
    renewing.resolve()
    await finishRenewal.promise
    return Response.json({ access_token: mintedAccess, refresh_token: mintedRefresh, expires_in: 3600 })
  }
  const loader = await load()
  const first = request(loader)
  const second = request(loader, { modelId: otherModel })
  try {
    await Promise.race([bothSent.promise, first, second])
    expect(generations.map(({ auth }) => auth)).toEqual(["Bearer dummy-broad", "Bearer dummy-broad"])
    failFirst.resolve()
    await Promise.race([renewing.promise, first, second])
    expect(tokens).toHaveLength(1)
    if (timing === "joined") {
      checkingSecond = true
      failSecond.resolve()
      await Promise.race([secondChecked.promise, first, second])
      checkingSecond = false
    } else {
      finishRenewal.resolve()
      expect((await first).status).toBe(200)
      if (timing === "replaced") fixture.setAuth({ refresh: "fixture-unrelated-grant|test-quota-project" })
      failSecond.resolve()
    }
  } finally {
    failFirst.resolve()
    failSecond.resolve()
    finishRenewal.resolve()
    await Promise.allSettled([first, second])
  }
  expect((await first).status).toBe(200)
  expect((await second).status).toBe(timing === "replaced" ? 401 : 200)
  expect(tokens).toHaveLength(1)
  expect(generations.map(({ auth }) => auth)).toEqual([
    "Bearer dummy-broad", "Bearer dummy-broad", ...Array(timing === "replaced" ? 1 : 2).fill(`Bearer ${mintedAccess}`),
  ])
})

test.each(["save-visible before proof", "successor inside safety window"])("a pinned broad 401 shares one exchange: %s", async (timing) => {
  fixture.deps.useAICode = false
  const beforeProof = timing === "save-visible before proof"
  const bothSent = Promise.withResolvers<void>()
  const failFirst = Promise.withResolvers<void>()
  const failSecond = Promise.withResolvers<void>()
  const paused = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const successorRead = Promise.withResolvers<void>()
  const access = "fixture-successor-access"
  const refresh = "fixture-successor-grant"
  const lifetime = beforeProof ? 3600 : 120
  let saved = false
  let held = false
  let checkingFollower = false
  const { lock: hostLock, set: hostSet } = fixture.client.auth
  fixture.client.auth.set = async (args) => { await hostSet(args); saved = true }
  fixture.client.auth.lock = async (path, work) => {
    if (beforeProof && saved && !held) {
      held = true
      paused.resolve()
      await release.promise
    }
    await hostLock(path, work)
    if (checkingFollower && !held) {
      held = true
      paused.resolve()
      await release.promise
    } else if (checkingFollower && beforeProof) successorRead.resolve()
  }
  infer = async (hit) => {
    if (hit.auth === `Bearer ${access}`) return Response.json(reply)
    if (generations.length === 2) bothSent.resolve()
    await (JSON.parse(hit.body).model === model ? failFirst.promise : failSecond.promise)
    return failure("ACCESS_TOKEN_EXPIRED", 401)
  }
  token = (_scoped, count) => count === 1
    ? Response.json({ access_token: access, refresh_token: refresh, expires_in: lifetime })
    : Response.json({ error: "invalid_grant" }, { status: 400 })

  const loader = await load()
  const first = request(loader)
  const second = request(loader, { modelId: otherModel })
  try {
    await Promise.race([bothSent.promise, first, second])
    expect(generations.map(({ auth }) => auth)).toEqual(["Bearer dummy-broad", "Bearer dummy-broad"])
    if (beforeProof) {
      failFirst.resolve()
      await Promise.race([paused.promise, first, second])
      expect((await fixture.getAuth()).refresh).toBe(`${refresh}|test-quota-project`)
      checkingFollower = true
      failSecond.resolve()
      await Promise.race([successorRead.promise, second])
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(generations).toHaveLength(2)
    } else {
      checkingFollower = true
      failSecond.resolve()
      await Promise.race([paused.promise, first, second])
      expect((await fixture.getAuth()).refresh).toBe("dummy-refresh|test-quota-project")
      failFirst.resolve()
      expect((await first).status).toBe(200)
    }
  } finally {
    failFirst.resolve()
    failSecond.resolve()
    release.resolve()
    await Promise.allSettled([first, second])
  }
  expect(tokens.map(({ body }) => new URLSearchParams(body).get("refresh_token"))).toEqual(["dummy-refresh"])
  expect((await first).status).toBe(200)
  expect((await second).status).toBe(200)
  expect(generations.slice(2).map(({ auth }) => auth)).toEqual([`Bearer ${access}`, `Bearer ${access}`])
  expect(await fixture.getAuth()).toMatchObject({ access, refresh: `${refresh}|test-quota-project`, expires: start + lifetime * 1000 })
  if (beforeProof) {
    expect((await request(loader)).status).toBe(200)
    expect(tokens).toHaveLength(1)
  }
})

test("a broad 401 cannot replay a restored original snapshot with the same access token", async () => {
  fixture.deps.useAICode = false
  const original = await fixture.getAuth()
  token = () => Response.json({ access_token: original.access, refresh_token: "fixture-fresh-grant", expires_in: 3600 })
  infer = () => generations.length === 1 ? failure("ACCESS_TOKEN_EXPIRED", 401) : Response.json(reply)
  const { lock: hostLock, set: hostSet } = fixture.client.auth
  let committed = false
  let readsAfterSave = 0
  fixture.client.auth.set = async (args) => { await hostSet(args); committed = true }
  fixture.client.auth.lock = async (path, work) => {
    if (committed && ++readsAfterSave === 2) fixture.setAuth(original)
    await hostLock(path, work)
  }
  const response = await request(await load())
  expect(response.status).toBe(401)
  expect(response.headers.get("Retry-After")).toBe("17")
  expect(fixture.hits).toEqual([broadGenerate, "/token"])
})

test("a scope-less regrant after 401 does not redirect inference to CCPA", async () => {
  token = (scoped, count) => Response.json({ access_token: `dummy-grant-${count}`, expires_in: 3600,
    ...(scoped && count === 1 ? { scope: AICODE_SCOPE } : {}) })
  infer = () => failure("ACCESS_TOKEN_EXPIRED", 401)
  const response = await request(await load())
  expect(response.status).toBe(401)
  expect(tokens).toHaveLength(2)
  expect(generations.map(({ path }) => path)).toEqual([scopedGenerate])
})

test("a late 401 for the previous scoped token does not invalidate a replacement", async () => {
  const firstArrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  infer = async (hit) => {
    if (hit.auth === "Bearer dummy-scoped-2") return Response.json(reply)
    if (generations.length === 1) { firstArrived.resolve(); await release.promise }
    return failure("ACCESS_TOKEN_EXPIRED", 401)
  }
  const loader = await load()
  const first = request(loader)
  try {
    await Promise.race([firstArrived.promise, first])
    expect((await request(loader)).status).toBe(200)
  } finally { release.resolve(); await first }
  expect((await first).status).toBe(200)
  expect(tokens).toHaveLength(2)
  expect(generations.map(({ auth }) => auth)).toEqual(["Bearer dummy-scoped-1", "Bearer dummy-scoped-1", "Bearer dummy-scoped-2", "Bearer dummy-scoped-2"])
})

test.each([401, 403, 429])("an explicit denial on HTTP %i is returned without a resend, probe, or redirect", async (status) => {
  infer = (hit) => Response.json({ error: { code: status, message: `Account denied: ${hit.auth}`,
    details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }, { reason: "MONETIZATION_DENIED", metadata: {
      refresh_token: "dummy-external", note: "echo dummy-refresh",
    } }],
  } }, { status, headers: { Location: `${fixture.deps.aicodeBase}credential-trap?token=dummy-scoped-1`,
    "Retry-After": "23", "Set-Cookie": "session=dummy-cookie", "X-Echo": "dummy-scoped-1" } })
  const response = await request(await load())
  expect(response.status).toBe(status)
  expect(response.headers.get("Retry-After")).toBe("23")
  expect(response.headers.has("set-cookie")).toBe(false)
  expect(response.headers.has("location")).toBe(false)
  expect(response.headers.has("x-echo")).toBe(false)
  const body = await response.text()
  expect(JSON.parse(body).error).toMatchObject({ code: status, message: expect.stringContaining("Account denied"),
    details: [{ reason: "MODEL_CAPACITY_EXHAUSTED" }, { reason: "MONETIZATION_DENIED", metadata: { note: expect.stringContaining("echo") } }] })
  expect(body).not.toContain("dummy-")
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
})

test("a capacity 429 retries twice at most on the same token and preserves Retry-After", async () => {
  infer = () => failure("MODEL_CAPACITY_EXHAUSTED", 429, generations.length <= 2 ? "0" : "29")
  const response = await request(await load())
  expect(response.status).toBe(429)
  expect(response.headers.get("Retry-After")).toBe("29")
  expect(generations.map(({ auth }) => auth)).toEqual(Array(3).fill("Bearer dummy-scoped-1"))
  expect(generations.map(({ body }) => body)).toEqual(Array(3).fill(generations[0].body))
  expect(fixture.hits).toEqual(["/token", scopedGenerate, scopedGenerate, scopedGenerate])
})

test("a capacity 429 yields immediately when Magpie advertises a fallback account", async () => {
  infer = () => failure("MODEL_CAPACITY_EXHAUSTED", 429, "120")
  const response = await request(await load(), { headers: { "x-magpie-fallback": "1" } })
  expect(response.status).toBe(429)
  expect(response.headers.get("Retry-After")).toBe("120")
  expect(generations).toHaveLength(1)
})

test("a capacity resend can succeed before any response is exposed", async () => {
  infer = () => generations.length === 1 ? failure("DECODE_PREEMPTED", 429, "0") : Response.json(reply)
  const response = await request(await load())
  expect(await response.json()).toEqual(reply)
  expect(generations).toHaveLength(2)
})

test("cancelling capacity backoff does not wait for Retry-After or resend", async () => {
  const arrived = Promise.withResolvers<void>()
  infer = () => { arrived.resolve(); return failure("TPU_EXECUTE_ERROR", 429, "120") }
  const controller = new AbortController()
  const response = request(await load(), { signal: controller.signal })
  await Promise.race([arrived.promise, response])
  await Bun.sleep(40)
  controller.abort("dummy-private-abort-reason")
  await expect(response).rejects.toMatchObject({ kind: "aborted" })
  expect(generations).toHaveLength(1)
})

test("ambiguous 429 does not turn into a quota mark, probe or paid retry", async () => {
  infer = () => failure("RESOURCE_EXHAUSTED")
  await fixture.seed(cachedQuota())
  expect((await request(await load())).status).toBe(429)
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
  expect((await state()).quota?.windows[0].used).toBe(75)
})

test("a structured rate-limit conflict cannot spend cached Credits or mark exhaustion", async () => {
  await fixture.seed(cachedQuota())
  infer = () => generations.length === 1 ? Response.json({ error: { message: "quota_exhausted",
    details: [{ reason: "RATE_LIMIT_EXCEEDED" }, { reason: "QUOTA_EXHAUSTED" }],
  } }, { status: 429, headers: { "Retry-After": "9" } }) : Response.json(reply)
  const response = await request(await load())
  expect(response.status).toBe(429)
  expect(response.headers.get("Retry-After")).toBe("9")
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
  expect((await state()).quota?.windows[0].used).toBe(75)
})

test.each(["disabled", "scope-cooldown", "countTokens"])("explicit quota still marks local exhaustion without probing or paying (%s)", async (blocked) => {
  opts["use-credits-fallback"] = blocked !== "disabled"
  if (blocked === "scope-cooldown") {
    fixture.deps.useAICode = false
    await updateState(fixture.directory, accountId, () => ({ aicodeCooldownUntil: start + 60_000 }))
  }
  infer = () => failure("QUOTA_EXHAUSTED")
  const response = await request(await load(), { action: blocked === "countTokens" ? "countTokens" : undefined })
  expect(response.status).toBe(429)
  expect(response.headers.get("Retry-After")).toBe("17")
  expect(generations).toHaveLength(1)
  expect(quotas).toHaveLength(0)
  expect((await state()).quota?.windows).toEqual([expect.objectContaining({ models: [model], used: 100, resetsAt: resetTime })])
})

test("default CCPA with opted-in credits fallback verifies AICode balance and retries with enabledCreditTypes", async () => {
  fixture.deps.useAICode = false
  const seed = Object.values(seedModels())[0]
  await updateState(fixture.directory, accountId, () => ({ model: {
    project: "test-quota-project", fetchedAt: start, source: "ccpa", userTier: "fixture-tier", paidTierVerified: true,
    modelEnums: { [model]: "MODEL_CLAUDE_TEST" }, reroutes: {}, models: { [model]: { ...seed, id: model } }, experiences: {},
  } }))
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json({ response: reply })
  const response = await request(await load())
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(reply)
  expect(quotas).toHaveLength(1)
  expect(generations.map(({ path }) => path)).toEqual([broadGenerate, broadGenerate])
  expect(generations.map((hit) => JSON.parse(hit.body).enabledCreditTypes)).toEqual([undefined, ["GOOGLE_ONE_AI"]])
})

test("a fresh verified balance enables one explicitly opted-in paid resend and sends the true identity", async () => {
  await fixture.seed(cachedQuota())
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  const response = await request(await load())
  expect(await response.json()).toEqual(reply)
  expect(quotas).toHaveLength(0)
  expect(generations.map(paid)).toEqual([undefined, ["GOOGLE_ONE_AI"]])
  expect(generations.map(({ auth, agent, path }) => [auth, agent, path])).toEqual(Array(2).fill([
    "Bearer dummy-scoped-1", userAgentOf(), scopedGenerate,
  ]))
})

const latePaidChanges = ["balance", "freshness", "reset revision", "catalog experience", "catalog model", "catalog reroute", "catalog source", "quota project"]
test.each(latePaidChanges)("the final auth read cannot leave a stale paid decision after a changed %s", async (change) => {
  await fixture.seed(cachedQuota())
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  const hostLock = fixture.client.auth.lock
  let approved = false
  let changed = false
  const canSpend = creditEligibility.canSpendCredits
  const observedEligibility = spyOn(creditEligibility, "canSpendCredits").mockImplementation((...args) => {
    const eligible = canSpend(...args)
    if (eligible) approved = true
    return eligible
  })
  fixture.client.auth.lock = async (path, work) => {
    if (approved && !changed) {
      changed = true
      if (change === "balance") await updateState(fixture.directory, accountId, ({ quota }) => ({
        quota: quota && { ...quota, creditAmount: 0, creditsUsable: false },
      }))
      if (change === "freshness") fixture.advance(CREDITS_FRESH_MS)
      if (change === "reset revision") await updateState(fixture.directory, accountId, () => ({ quotaResetRevision: 1 }))
      if (change === "quota project") await fixture.seed(cachedQuota({ project: "different-project" }))
      if (change.startsWith("catalog ")) await updateState(fixture.directory, accountId, ({ model: catalog }) => {
        if (!catalog) throw new Error("Catalog fixture is missing")
        if (change === "catalog experience") catalog.experiences[model] = "replacement-experience"
        if (change === "catalog model") delete catalog.models[model]
        if (change === "catalog reroute") {
          catalog.reroutes[model] = otherModel
          catalog.experiences[otherModel] = catalog.experiences[model]
        }
        if (change === "catalog source") catalog.source = "ccpa"
        return { model: catalog }
      })
    }
    await hostLock(path, work)
  }
  try {
    const response = await request(await load())
    expect({ approved, changed }).toEqual({ approved: true, changed: true })
    expect(response.status).toBe(429)
    expect(response.headers.get("Retry-After")).toBe("17")
    expect(fixture.hits).toEqual(["/token", scopedGenerate])
  } finally { observedEligibility.mockRestore() }
})

test("a local logout cannot interleave the final quota read and paid dispatch", async () => {
  await fixture.seed(cachedQuota())
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  const quotaRead = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  const paidDispatch = Promise.withResolvers<void>()
  let deferQuotaRead = false
  let quotaReadPaused = false
  let loggedOut = false
  let dispatchedAfterLogout = false
  const canSpend = creditEligibility.canSpendCredits
  const observedEligibility = spyOn(creditEligibility, "canSpendCredits").mockImplementation((...args) => {
    const eligible = canSpend(...args)
    if (eligible) deferQuotaRead = true
    return eligible
  })
  const accountFile = stateFile(fixture.directory, accountId)
  const nativeRead = files.readFile
  const deferredRead = spyOn(files, "readFile").mockImplementation(async (file, options) => {
    if (deferQuotaRead && file === accountFile) {
      deferQuotaRead = false
      quotaReadPaused = true
      quotaRead.resolve()
      await releaseRead.promise
    }
    return nativeRead(file, options)
  })
  const fetch = fixture.deps.fetch
  fixture.deps.fetch = (input, init) => {
    if (new URL(String(input)).pathname === scopedGenerate && typeof init?.body === "string" && JSON.parse(init.body).aicode?.enabledCredits) {
      dispatchedAfterLogout = loggedOut
      paidDispatch.resolve()
    }
    return fetch(input, init)
  }
  const result = request(await load())
  try {
    await Promise.race([quotaRead.promise, paidDispatch.promise, result])
    expect(quotaReadPaused).toBe(true)
    fixture.setAuth({ access: "", refresh: "" })
    loggedOut = true
  } finally {
    releaseRead.resolve()
    try { await result } finally { deferredRead.mockRestore(); observedEligibility.mockRestore() }
  }
  expect((await result).status).toBe(429)
  expect(generations.map(paid)).toEqual([undefined])
  expect(dispatchedAfterLogout).toBe(false)
})

test("a plain model request never switches to another experience just to spend Credits", async () => {
  infer = () => failure("QUOTA_EXHAUSTED")
  const response = await request(await load(), { modelId: "gemini-no-experience" })
  expect(response.status).toBe(429)
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
  const framed = JSON.parse(generations[0].body)
  expect(framed).toEqual({ contents, model: "gemini-no-experience", entitlement: { userTier: "fixture-tier" },
    labels: { cascade_id: expect.any(String), root_cascade_id: framed.labels.cascade_id,
      trajectory_id: expect.any(String), request_id: `${framed.labels.trajectory_id}-0`, last_step_index: "0",
      used_claude: "false", used_claude_conservative: "false", used_non_gemini_model: "false" },
    sessionId: expect.stringMatching(/^-?\d+$/),
  })
  expect(framed.aicode).toBeUndefined()
  expect(generations.map(paid)).toEqual([undefined])
})

test("an exhaustion without a reset timestamp preserves the known window date", async () => {
  opts["use-credits-fallback"] = false
  await fixture.seed(cachedQuota())
  infer = () => Response.json({ error: { message: "quota exhausted" } }, { status: 429 })
  expect((await request(await load())).status).toBe(429)
  expect((await state()).quota?.windows[0]).toMatchObject({ used: 100, resetsAt: resetTime })
})

test("one probe verifies previously unknown Credits and cannot erase local inventory or exhaustion", async () => {
  await fixture.seed(cachedQuota({ creditsCheckedAt: 0, resets: [bankedReset("local-card")] }))
  quota = () => Response.json({ availableCredits: consumerStatus.availableCredits })
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  expect((await request(await load())).status).toBe(200)
  expect(fixture.hits).toEqual(["/token", scopedGenerate, quotaPath, scopedGenerate])
  expect(quotas[0]).toMatchObject({ method: "GET", auth: "Bearer dummy-scoped-1", agent: userAgentOf() })
  expect(generations.map(paid)).toEqual([undefined, ["GOOGLE_ONE_AI"]])
  expect((await state()).quota).toMatchObject({ creditAmount: 1200, creditsCheckedAt: start,
    resets: [expect.objectContaining({ resetId: "local-card" })], windows: [expect.objectContaining({ used: 100 })] })
})

test("a probe refreshes returned quota windows without collapsing distinct cached windows", async () => {
  const original = cachedQuota({ creditsCheckedAt: 0 })
  await fixture.seed({ ...original, windows: [...original.windows, { ...original.windows[0], name: "Second 5 hours" }] })
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  expect((await request(await load())).status).toBe(200)
  const windows = (await state()).quota?.windows ?? []
  expect(windows.filter(({ used, models }) => used === 100 && models.includes(model)).map(({ name }) => name))
    .toEqual(["5 hours", "Second 5 hours"])
  expect(windows.some(({ name }) => name === "Weekly")).toBe(true)
})

test.each(["another project", "unbound legacy cache"])("paid replay cannot use Credits from %s, but a verified refresh restores eligibility", async (source) => {
  const { loader, action } = hooks()
  const initial = cachedQuota({ ...(source === "unbound legacy cache" ? { project: undefined } : {}), resets: [bankedReset("old-card")] })
  await fixture.seed(initial)
  if (source === "another project") fixture.setAuth({ refresh: "fixture-reimport", metadata: { projectId: "projects/replacement:project", paidTier: "fixture-tier" } })
  else fixture.setAuth({ refresh: "fixture-reimport|default-cli-project", metadata: { paidTier: "fixture-tier" } })
  const project = source === "another project" ? "replacement:project" : ""
  const headerProject = project || null
  quota = () => new Response(null, { status: 403 })
  infer = (hit) => paid(hit) ? Response.json(reply) : failure("QUOTA_EXHAUSTED")
  const loaded = await loader(fixture.getAuth, provider)
  const refused = await request(loaded)
  expect(refused.status).toBe(429)
  expect(refused.headers.get("Retry-After")).toBe("17")
  expect(generations.map(paid)).toEqual([undefined])
  expect(quotas.map((hit) => hit.project)).toEqual([headerProject])
  expect((await state()).quota).toEqual(initial)

  quota = () => Response.json(consumerStatus)
  await action(fixture.getAuth, provider, { id: "refresh-quota" })
  expect((await state()).quota).toMatchObject({ project, creditsCheckedAt: start, creditsUsable: true, creditAmount: 1200 })
  expect(quotas.map((hit) => hit.project)).toEqual([headerProject, headerProject])
  expect((await request(loaded)).status).toBe(200)
  expect(quotas.map((hit) => hit.project)).toEqual([headerProject, headerProject])
  expect(generations.map(paid)).toEqual([undefined, undefined, ["GOOGLE_ONE_AI"]])
  expect(generations.map((hit) => hit.project)).toEqual(Array(3).fill(headerProject))
  expect((await state()).quota).toMatchObject({ project, resets: [{ resetId: "r-1" }] })
})

test("offline usage does not advertise expired Credits as available for routing", async () => {
  const original = cachedQuota({ creditsCheckedAt: start - CREDITS_FRESH_MS })
  await fixture.seed({ ...original, windows: [{ ...original.windows[0], used: 100 }] })
  const usage = await hooks().usage(fixture.getAuth, provider)
  expect(usage.windows.some(({ credits, name }) => credits || name === "AI Credits")).toBe(false)
  expect(fixture.hits).toEqual([])
})

test.each(["insufficient", "malformed", "failed", "in-band denial"])("a %s Credits probe cools down for ten minutes, including after restart", async (result) => {
  quota = () => {
    if (result === "failed") return failure("PERMISSION_DENIED", 403)
    if (result === "in-band denial") return Response.json({ availableCredits: consumerStatus.availableCredits,
      response: { error: { status: "PERMISSION_DENIED" } } })
    return Response.json({ availableCredits: [{
      creditType: "GOOGLE_ONE_AI", creditAmount: result === "insufficient" ? 50 : "not a balance", minimumUsableCreditAmount: 100,
    }] })
  }
  infer = () => failure("QUOTA_EXHAUSTED")
  const first = await request(await load())
  expect(first.status).toBe(429)
  expect(first.headers.get("Retry-After")).toBe("17")
  expect(quotas).toHaveLength(1)
  expect((await state()).creditsUnavailableUntil).toBe(start + CREDITS_FRESH_MS)
  fixture.advance(CREDITS_FRESH_MS - 1)
  expect((await request(await load())).status).toBe(429)
  expect(quotas).toHaveLength(1)
  fixture.advance(1)
  expect((await request(await load())).status).toBe(429)
  expect(quotas).toHaveLength(2)
  expect(generations).toHaveLength(1)
  expect(generations.map(paid)).toEqual([undefined])
})

test.each(["top-level", "wrapped"])("positive Credits cannot override a %s policy detail in the probe", async (location) => {
  const details = [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "AI_POLICY_REQUIRED" }]
  quota = () => Response.json({ availableCredits: consumerStatus.availableCredits,
    ...(location === "wrapped" ? { response: { details } } : { details }),
  })
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : Response.json(reply)
  const response = await request(await load())
  expect(response.status).toBe(429)
  expect(response.headers.get("Retry-After")).toBe("17")
  expect(fixture.hits).toEqual(["/token", scopedGenerate, quotaPath])
  expect(await state()).toMatchObject({ creditsUnavailableUntil: start + CREDITS_FRESH_MS, quota: { creditsCheckedAt: 0 } })
})

test.each([401, 429])("a paid HTTP %i never starts another attempt", async (status) => {
  await fixture.seed(cachedQuota())
  infer = () => generations.length === 1 ? failure("QUOTA_EXHAUSTED") : failure(status === 401 ? "UNAUTHENTICATED" : "DECODE_PREEMPTED", status, "0")
  expect((await request(await load())).status).toBe(status)
  expect(fixture.hits).toEqual(["/token", scopedGenerate, scopedGenerate])
  expect(generations.map(paid)).toEqual([undefined, ["GOOGLE_ONE_AI"]])
})

test("an exposed SSE response cannot be replayed when an error arrives later", async () => {
  const frame = `data: ${JSON.stringify({ response: reply })}\n\n`
  infer = (hit) => new Response(frame + `data: ${JSON.stringify({ error: {
    code: 429, message: `QUOTA_EXHAUSTED: ${hit.auth}`, access_token: "dummy-stream-credential",
  } })}\n\n`, { headers: { "Content-Type": "text/event-stream" } })
  const response = await request(await load(), { action: "streamGenerateContent" })
  expect(response.status).toBe(200)
  expect(await response.text()).toBe(`data: ${JSON.stringify(reply)}\n\ndata: {"error":{"code":429,"message":"QUOTA_EXHAUSTED: [redacted]"}}\n\n`)
  expect(fixture.hits).toEqual(["/token", "/v1alpha:streamGenerateContent"])
})

test("a unary in-band error array is redacted without altering a sibling Gemini reply", async () => {
  const success = { candidates: [{ content: { parts: [{ functionCall: { name: "render", args: {
    error: { access_token: "ordinary-tool-argument" }, text: "dummy-refresh",
  } } }] } }] }
  infer = (hit) => Response.json([
    { error: { code: 401, message: `echo ${hit.auth}`, details: [{ metadata: { accessToken: "fixture-extra-credential", note: "dummy-refresh" } }] } },
    success,
    { code: 403, message: "permission denied; refresh_token=dummy-refresh", credentials: [{ authorization: hit.auth }],
      details: [{ candidates: [{ access_token: "fixture-extra-credential", note: "dummy-refresh" }] }] },
  ])
  const response = await request(await load())
  expect(await response.json()).toEqual([
    { error: { code: 401, message: "echo [redacted]", details: [{ metadata: { note: "[redacted]" } }] } },
    success,
    { code: 403, message: "permission denied; refresh_token=[redacted]", credentials: [{}],
      details: [{ candidates: [{ note: "[redacted]" }] }] },
  ])
  expect(fixture.hits).toEqual(["/token", scopedGenerate])
})

test("a nested in-band SSE error is redacted without changing successful frames or markers", async () => {
  infer = (hit) => new Response(`: ready\r\n\r\ndata: ${JSON.stringify({ response: reply })}\r\n\r\nid: 7\r\ndata: ${JSON.stringify({ response: {
    result: { status: "PERMISSION_DENIED", message: `Denied ${hit.auth}`, details: [{ client_secret: "fixture-extra-credential" }] },
  } })}\r\n\r\ndata: [DONE]\r\n\r\n`, { headers: { "Content-Type": "text/event-stream" } })
  const response = await request(await load(), { action: "streamGenerateContent" })
  const error = JSON.stringify({ result: { status: "PERMISSION_DENIED", message: "Denied [redacted]", details: [{}] } })
  expect(await response.text()).toBe(`: ready\n\ndata: ${JSON.stringify(reply)}\n\nid: 7\ndata: ${error}\n\ndata: [DONE]\n\n`)
  expect(fixture.hits).toEqual(["/token", "/v1alpha:streamGenerateContent"])
})

test("overlapping exhaustion for two models on the same account shares one probe", async () => {
  const loader = await load()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  quota = async () => { started.resolve(); await release.promise; return Response.json(consumerStatus) }
  infer = (hit) => paid(hit) ? Response.json(reply) : failure("QUOTA_EXHAUSTED")
  const first = request(loader)
  let second: Promise<Response> | undefined
  try {
    await Promise.race([started.promise, first])
    expect(quotas).toHaveLength(1)
    second = request(loader, { modelId: otherModel })
    for (let attempts = 0; attempts < 100; attempts++) {
      if ((await state()).quota?.windows.some((window) => window.models.includes(otherModel))) break
      await Bun.sleep(5)
    }
    expect((await state()).quota?.windows.some((window) => window.models.includes(otherModel))).toBe(true)
    await Bun.sleep(40)
  } finally { release.resolve(); await Promise.all([first, second]) }
  expect((await first).status).toBe(200)
  expect((await second)?.status).toBe(200)
  expect(quotas).toHaveLength(1)
  expect((await state()).quota?.windows.filter(({ used }) => used === 100).flatMap(({ models }) => models).sort())
    .toEqual([otherModel, model].sort())
})

test.each(["paid option", "AICode option", "different account", "replaced login", "reset revision", "fresher quota"])("a delayed probe cannot authorize payment after a changed %s", async (change) => {
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const newer = cachedQuota({ windows: [], creditAmount: 0, creditsUsable: false, resets: [bankedReset("new-card")] })
  if (change === "fresher quota") await fixture.seed(cachedQuota({ creditsCheckedAt: 0 }))
  quota = async () => { started.resolve(); await release.promise; return Response.json(consumerStatus) }
  infer = () => failure("QUOTA_EXHAUSTED")
  const response = request(await load())
  try {
    await Promise.race([started.promise, response])
    expect(quotas).toHaveLength(1)
    if (change === "paid option") opts["use-credits-fallback"] = false
    if (change === "AICode option") fixture.deps.useAICode = false
    if (change === "different account") fixture.setAuth({ accountId: otherId })
    if (change === "replaced login") fixture.setAuth({ refresh: "dummy-replacement|test-quota-project" })
    if (change === "reset revision" || change === "fresher quota") await updateState(fixture.directory, accountId, () => ({
      quota: newer, ...(change === "reset revision" ? { quotaResetRevision: 2 } : {}),
    }))
  } finally { release.resolve(); await response }
  expect((await response).status).toBe(429)
  expect(generations).toHaveLength(1)
  if (change === "reset revision" || change === "fresher quota") expect((await state()).quota).toEqual(newer)
  else expect((await state()).quota?.creditsCheckedAt).toBe(0)
})
