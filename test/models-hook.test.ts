import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { StoredAuth } from "../src/auth/token-manager"
import { AICODE_SCOPE, CCPA_API_VERSION, MODEL_DISCOVERY_RETRY_COOLDOWN_MS } from "../src/constants"
import { type Deps, userAgentOf } from "../src/deps"
import * as entry from "../src/index"
import { createPlugin } from "../src/plugin"
import { readState, stateFile, updateState, type ModelCache, type StoredCatalogModel } from "../src/storage/state"

const owner = "owner@example.test"
const other = "other@example.test"
const configPath = "/v1alpha:fetchConfig"
const licensesPath = "/v1alpha:fetchLicenses"
const ccpaPath = `/${CCPA_API_VERSION}:fetchAvailableModels`
const fellBack = Symbol.for("magpie.fellBack")
const fellBackWhy = Symbol.for("magpie.fellBackWhy")
type HostRecord = StoredAuth & { revision?: number }
type HostPath = { path: { id: string } }

const seed: StoredCatalogModel = {
  id: "seed", name: "Seed", npm: "@ai-sdk/google", reasoning: true,
  limit: { context: 1000, output: 500 }, modalities: { input: ["text"], output: ["text"] }, variants: {},
}
const provider = { models: { seed } }

let directory: string
let server: ReturnType<typeof Bun.serve>
let deps: Deps
let now: number
let hits: string[]
let handle: (request: Request, path: string) => Response | Promise<Response>

function reply(_request: Request, route: string) {
  if (route === "/token") return Response.json({ access_token: "scoped-access", scope: AICODE_SCOPE, expires_in: 3600 })
  if (route === configPath) return Response.json({ availableModels: [{
    modelId: "discovered", clientModelEnumName: "MODEL_DISCOVERED", displayName: "Discovered",
    inputTokenLimit: 4000, outputTokenLimit: 2000, supportedThinkingLevels: ["HIGH"],
  }] })
  if (route === licensesPath) return Response.json({ licenses: [{ userTier: "fixture-tier" }] })
  if (route === ccpaPath) return Response.json({ models: { broad: { model: "MODEL_BROAD", maxTokens: 3000, maxOutputTokens: 1000 } } })
  return new Response(null, { status: 404 })
}

function login(accountId = owner): HostRecord {
  return {
    type: "oauth", accountId, access: "current-broad", expires: now + 3_600_000,
    refresh: "fixture-refresh|fixture-project", metadata: { projectId: "fixture-project", note: "keep" }, revision: 1,
  }
}

function host(initial = login()) {
  let live: HostRecord | undefined = initial
  let lockDepth = 0
  let reads = 0
  const saved: HostRecord[] = []
  const fixture = {
    snapshot: () => structuredClone(live!),
    replace: (next: HostRecord | undefined) => { live = next },
    saved,
    beforeLock: () => {},
    commit: (next: HostRecord) => { live = structuredClone(next) },
    lockReads: () => reads,
    client: { auth: {
      async lock<Result>(opts: HostPath, work: (stored: HostRecord | undefined) => Promise<Result>) {
        expect(opts).toEqual({ path: { id: "agy-cpa" } })
        reads++
        lockDepth++
        try {
          fixture.beforeLock()
          return await work(structuredClone(live))
        } finally {
          lockDepth--
        }
      },
      async set(opts: HostPath & { body: HostRecord }) {
        expect(opts.path).toEqual({ id: "agy-cpa" })
        expect(lockDepth).toBeGreaterThan(0)
        saved.push(structuredClone(opts.body))
        fixture.commit(opts.body)
        return { data: true }
      },
    } },
  }
  return fixture
}

function cached(id: string): ModelCache {
  return {
    models: { [id]: { ...seed, id, name: id } }, modelEnums: {}, reroutes: {}, userTier: "", experiences: {},
    fetchedAt: now - 1, source: "aicode",
  }
}

function plugin(client: unknown, magpie: unknown = {}, useAICode = true) {
  return createPlugin({ directory, client, magpie }, { ...deps, useAICode })
}

function attemptFile(accountId: string) {
  return `${stateFile(directory, accountId)}.models-attempted`
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-model-hook-"))
  now = 1_800_000_000_000
  hits = []
  handle = reply
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const route = new URL(request.url).pathname
    hits.push(route)
    return handle(request, route)
  } })
  deps = {
    fetch: (input, init) => {
      if (new URL(String(input)).origin !== server.url.origin) throw new Error("Expected a loopback URL")
      return fetch(input, init)
    },
    now: () => now, oauthClientId: "fixture-client", oauthClientSecret: "", tokenURL: new URL("token", server.url).href,
    authURL: server.url.href, userInfoURL: server.url.href, ccpaBase: server.url.origin, ccpaProdBase: server.url.origin,
    aicodeBase: server.url.origin, userAgent: userAgentOf("hook-fixture"), stateDir: directory,
  }
})

afterEach(async () => {
  await server.stop(true)
  await rm(stateFile(directory, owner), { force: true })
  await rm(stateFile(directory, other), { force: true })
  await rm(attemptFile(owner), { force: true })
  await rm(attemptFile(other), { force: true })
  await rmdir(directory)
})

test.each(["native", "legacy"])("stopped %s model refresh stays offline while cached listing remains readable", async (kind) => {
  await updateState(directory, owner, () => ({ model: cached("kept") }))
  const state = await readState(directory, owner)
  await writeFile(stateFile(directory, owner), JSON.stringify({ ...state, accountStop: { reason: "TOS_VIOLATION", stoppedAt: now } }))
  const fixture = host()
  const { provider: hook } = plugin(kind === "native" ? fixture.client : { auth: { lock: async () => ({ data: undefined }) } })
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot() }))).toEqual(["kept"])
  const refreshed = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Object.keys(refreshed)).toEqual(["kept"])
  expect(Reflect.get(refreshed, fellBack)).toBe(true)
  expect(fixture.lockReads()).toBe(0)
  expect(hits).toEqual([])
})

test("corrupt state blocks explicit model refresh before host credentials are read", async () => {
  await writeFile(stateFile(directory, owner), "{invalid")
  const fixture = host()
  const { provider: hook } = plugin(fixture.client)
  const result = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Object.keys(result)).toEqual(["seed"])
  expect(Reflect.get(result, fellBack)).toBe(true)
  expect(fixture.lockReads()).toBe(0)
  expect(hits).toEqual([])
})

test("catalog denial stops later explicit discovery after restart", async () => {
  const fixture = host()
  handle = (_request, route) => route === configPath
    ? Response.json({ error: { status: "PERMISSION_DENIED", message: "private-denial", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }] } }, { status: 403 }) : reply(_request, route)
  const first = await plugin(fixture.client).provider.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Reflect.get(first, fellBackWhy)).not.toContain("private-denial")
  expect((await readState(directory, owner)).accountStop).toBeDefined()
  handle = reply
  const second = await plugin(fixture.client).provider.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Reflect.get(second, fellBack)).toBe(true)
  expect(hits).toEqual(["/token", configPath])
})

test("the sole entrypoint factory loads with Magpie's package options as the second argument", async () => {
  const hooks = await entry.AgyPlugin({ directory, client: {} }, { pollCooldownMinutes: 30 })
  const configured = {}
  await hooks.config(configured)

  expect(Object.keys(entry)).toEqual(["AgyPlugin"])
  expect(configured).toMatchObject({ provider: { "agy-cpa": {
    api: "https://aicode.googleapis.com/v1alpha", models: { "gemini-4-carbon": expect.any(Object) },
  } } })
  expect(await hooks.provider.models(provider)).toBe(provider.models)
  expect(hits).toEqual([])
})

test("config supplies seeds without discarding configured models", async () => {
  const { config } = await plugin({})
  const state = { provider: { "agy-cpa": { name: "Custom", models: provider.models }, other: {} } }
  await config(state)
  expect(state.provider).toMatchObject({
    "agy-cpa": { name: "Custom", npm: "@ai-sdk/google", models: { seed, "gemini-4-carbon": expect.any(Object) } },
    other: {},
  })
  expect(hits).toEqual([])
})

test("no OAuth login returns the original config models without networking", async () => {
  const { provider: hook } = await plugin({})
  expect(await hook.models(provider, { auth: null })).toBe(provider.models)
  expect(hits).toEqual([])
})

test("default listing returns cached models without touching host auth or network even with expired access", async () => {
  await updateState(directory, owner, () => ({ model: cached("owner-model") }))
  const fixture = host({ ...login(), accountId: owner.toUpperCase(), expires: now - 1 })
  const { provider: hook } = await plugin(fixture.client)

  for (const refresh of [false, undefined]) {
    expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot(), refresh }))).toEqual(["owner-model"])
  }
  expect(fixture.lockReads()).toBe(0)
  expect(hits).toEqual([])
})

test("explicit refresh persists the discovered catalog and reuses the scoped token across hook calls", async () => {
  const fixture = host()
  await updateState(directory, owner, () => ({ model: cached("old"), creditsUnavailableUntil: now + 1000 }))
  const { provider: hook } = await plugin(fixture.client)

  const first = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Object.keys(first)).toEqual(["discovered"])
  now += 100
  const second = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
  const state = await readState(directory, owner)
  expect(state.model).toMatchObject({
    fetchedAt: now, source: "aicode", models: second, modelEnums: { discovered: "MODEL_DISCOVERED" }, userTier: "fixture-tier",
  })
  expect(state.creditsUnavailableUntil).toBe(now + 900)
  expect(hits).toEqual(["/token", configPath, licensesPath, configPath, licensesPath])
  expect(fixture.saved).toEqual([])
})

test("a failed refresh annotates only that account's stale table", async () => {
  const fixture = host()
  await updateState(directory, owner, () => ({ model: cached("owner-model") }))
  await updateState(directory, other, () => ({ model: cached("other-model") }))
  handle = (request, route) => route === configPath ? new Response("private-response-text", { status: 500 }) : reply(request, route)
  const { provider: hook } = await plugin(fixture.client)

  const result = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Object.keys(result)).toEqual(["owner-model"])
  expect(Reflect.get(result, fellBack)).toBe(true)
  expect(Reflect.get(result, fellBackWhy)).toEqual(expect.any(String))
  expect(Reflect.get(result, fellBackWhy)).not.toContain("private-response-text")
  expect((await readState(directory, owner)).model).toEqual(cached("owner-model"))
  fixture.replace(login(other))
  const unrelated = await hook.models(provider, { auth: fixture.snapshot() })
  expect(Object.keys(unrelated)).toEqual(["other-model"])
  expect(Reflect.get(unrelated, fellBack)).toBeUndefined()
  expect(Reflect.get(provider.models, fellBack)).toBeUndefined()
  expect(hits).toEqual(["/token", configPath])
})

test("uncached ordinary listings stay offline across concurrent calls and restarts", async () => {
  const fixture = host({ ...login(), expires: now - 1 })
  const { provider: hook } = plugin(fixture.client)
  const results = await Promise.all([false, undefined].map((refresh) => hook.models(provider, { auth: fixture.snapshot(), refresh })))
  expect(results).toEqual([provider.models, provider.models])
  now += MODEL_DISCOVERY_RETRY_COOLDOWN_MS
  expect(await plugin(fixture.client).provider.models(provider, { auth: fixture.snapshot() })).toEqual(provider.models)
  expect((await readState(directory, owner)).model).toBeUndefined()
  expect(await Bun.file(attemptFile(owner)).exists()).toBe(false)
  expect(fixture.lockReads()).toBe(0)
  expect(hits).toEqual([])
})

test("new host defaults refresh CCPA without an AICode token exchange", async () => {
  const fixture = host()
  const { provider: hook } = plugin(fixture.client, {}, false)
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot(), refresh: true }))).toEqual(["broad"])
  expect((await readState(directory, owner)).model?.source).toBe("ccpa")
  expect(hits).toEqual([ccpaPath])
})

test("concurrent explicit refreshes of an uncached account discover once", async () => {
  const fixture = host()
  const { provider: hook } = plugin(fixture.client)
  const results = await Promise.all([hook.models(provider, { auth: fixture.snapshot(), refresh: true }),
    hook.models(provider, { auth: { ...fixture.snapshot(), accountId: owner.toUpperCase() }, refresh: true })])
  expect(results.map(Object.keys)).toEqual([["discovered"], ["discovered"]])
  expect((await readState(directory, owner)).model?.models).toEqual(results[0])
  expect(hits).toEqual(["/token", configPath, licensesPath])
})

test("failed explicit discovery leaves ordinary listings offline and permits explicit retry", async () => {
  const fixture = host()
  handle = (request, route) => route === configPath ? new Response(null, { status: 500 }) : reply(request, route)
  const first = plugin(fixture.client)
  const fallback = await first.provider.models(provider, { auth: fixture.snapshot(), refresh: true })
  expect(Object.keys(fallback)).toEqual(["seed"])
  expect(Reflect.get(fallback, fellBack)).toBe(true)
  const restarted = plugin(fixture.client)
  expect(await restarted.provider.models(provider, { auth: fixture.snapshot() })).toEqual(provider.models)
  expect(hits).toEqual(["/token", configPath])
  handle = reply
  expect(Object.keys(await restarted.provider.models(provider, { auth: fixture.snapshot(), refresh: true }))).toEqual(["discovered"])
  expect(await Bun.file(attemptFile(owner)).exists()).toBe(false)
  expect(hits).toEqual(["/token", configPath, "/token", configPath, licensesPath])
})

test("ordinary listing does not join an explicit refresh", async () => {
  const fixture = host()
  const { provider: hook } = plugin(fixture.client, {}, false)
  const [ordinary, refreshed] = await Promise.all([
    hook.models(provider, { auth: fixture.snapshot() }),
    hook.models(provider, { auth: fixture.snapshot(), refresh: true }),
  ])
  expect(Object.keys(ordinary)).toEqual(["seed"])
  expect(Object.keys(refreshed)).toEqual(["broad"])
  expect(hits).toEqual([ccpaPath])
})

test("a cancelled initial listing starts no later request and is not retried by default", async () => {
  const fixture = host()
  const { provider: hook } = await plugin(fixture.client)
  const { promise: arrived, resolve } = Promise.withResolvers<void>()
  const { promise: resume, resolve: release } = Promise.withResolvers<void>()
  handle = async (request, route) => {
    if (route === configPath) {
      resolve()
      await resume
    }
    return reply(request, route)
  }
  const controller = new AbortController()
  const result = hook.models(provider, { auth: fixture.snapshot(), refresh: true, signal: controller.signal })
  try {
    await Promise.race([arrived, result.then(() => { throw new Error("Discovery did not reach the loopback config") })])
    controller.abort("reason-must-not-echo")
    const fallback = await result
    expect(Reflect.get(fallback, fellBack)).toBe(true)
    expect(Reflect.get(fallback, fellBackWhy)).not.toContain("reason-must-not-echo")
  } finally {
    release()
  }
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot() }))).toEqual(["seed"])
  expect(hits).toEqual(["/token", configPath])
})

test("default model discovery aligns with CPA v1internal even if a legacy prefer-aicode option is stored", async () => {
  const fixture = host()
  const magpie = {
    options: (providerId: string) => providerId === "agy-cpa" ? { "prefer-aicode": true } : {},
    option: (providerId: string, key: string) => providerId === "agy-cpa" && key === "prefer-aicode" ? true : undefined,
  }
  const { auth, provider: hook } = await plugin(fixture.client, magpie, false)
  expect(auth.options.some(({ key }) => key === "prefer-aicode")).toBe(false)
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot(), refresh: true }))).toEqual(["broad"])
  expect(hits).toEqual([ccpaPath])
})

test("USE_AICODE-enabled discovery uses AICode when deps.useAICode is true and CCPA when false", async () => {
  const fixture = host()
  const aicodeDeps = { ...deps, useAICode: true }
  const { provider: hook } = await createPlugin({ directory, client: fixture.client, magpie: {} }, aicodeDeps)
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot(), refresh: true }))).toEqual(["discovered"])
  aicodeDeps.useAICode = false
  expect(Object.keys(await hook.models(provider, { auth: fixture.snapshot(), refresh: true }))).toEqual(["broad"])
  expect(hits).toEqual(["/token", configPath, licensesPath, ccpaPath])
})

test("default CCPA discovery uses live scoped broad credentials, not the hook snapshot", async () => {
  const initial = login()
  const fixture = host({ ...initial, access: "live-broad", refresh: "live-refresh|live-project" })
  const { provider: hook } = await plugin(fixture.client, {}, false)
  handle = async (request, route) => {
    if (route !== ccpaPath) return new Response(null, { status: 500 })
    expect(request.headers.get("Authorization")).toBe("Bearer live-broad")
    expect(await request.json()).toEqual({ project: "live-project" })
    return reply(request, route)
  }
  expect(Object.keys(await hook.models(provider, { auth: initial, refresh: true }))).toEqual(["broad"])
  expect(hits).toEqual([ccpaPath])
})

test("lazy broad renewal saves the packed credential and metadata through the scoped lock", async () => {
  const expired = { ...login(), expires: now - 1 }
  const fixture = host(expired)
  const { provider: hook } = await plugin(fixture.client, {}, false)
  handle = (request, route) => {
    if (route === "/token") return Response.json({ access_token: "new-broad", refresh_token: "rotated-refresh", expires_in: 3600 })
    expect(request.headers.get("Authorization")).toBe("Bearer new-broad")
    return reply(request, route)
  }

  expect(Object.keys(await hook.models(provider, { auth: expired, refresh: true }))).toEqual(["broad"])
  expect(fixture.saved).toEqual([{
    ...expired, access: "new-broad", refresh: "rotated-refresh|fixture-project", expires: now + 3_600_000,
  }])
  expect(hits).toEqual(["/token", ccpaPath])
})

test("a changed host revision at compare-time is not overwritten", async () => {
  const expired = { ...login(), expires: now - 1 }
  const fixture = host(expired)
  let grantReplied = false
  let grantReads = 0
  fixture.beforeLock = () => {
    if (grantReplied && ++grantReads === 2) fixture.replace({ ...expired, revision: 2 })
  }
  handle = (request, route) => {
    if (route !== "/token") return reply(request, route)
    grantReplied = true
    return Response.json({ access_token: "new-broad", refresh_token: "rotated-refresh", expires_in: 3600 })
  }
  const { provider: hook } = await plugin(fixture.client, {}, false)
  const result = await hook.models(provider, { auth: expired, refresh: true })
  expect(Reflect.get(result, fellBack)).toBe(true)
  expect(fixture.saved).toEqual([])
  expect(fixture.snapshot().revision).toBe(2)
  expect(hits).toEqual(["/token"])
})

test("sign-out during set is not mistaken for a successful renewal despite the host's acknowledgement", async () => {
  const expired = { ...login(), expires: now - 1 }
  const fixture = host(expired)
  fixture.commit = () => fixture.replace(undefined)
  const { provider: hook } = await plugin(fixture.client, {}, false)
  const result = await hook.models(provider, { auth: expired, refresh: true })
  expect(Reflect.get(result, fellBack)).toBe(true)
  expect(fixture.saved).toHaveLength(1)
  expect(hits).toEqual(["/token"])
})

test("a missing renewal lock or callback-less host stub fails before any OAuth exchange", async () => {
  const fixture = host({ ...login(), expires: now - 1 })
  for (const lock of [undefined, async () => ({ data: undefined })]) {
    const { provider: hook } = await plugin({ auth: { set: fixture.client.auth.set, lock } }, {}, false)
    const result = await hook.models(provider, { auth: fixture.snapshot(), refresh: true })
    expect(Reflect.get(result, fellBack)).toBe(true)
    expect(Reflect.get(result, fellBackWhy)).toContain("renewal lock")
  }
  expect(fixture.saved).toEqual([])
  expect(hits).toEqual([])
})

test("legacy model snapshots stay offline by default and permit explicit CCPA or AICode refresh without renewal writes", async () => {
  const fixture = host()
  const { provider: ccpaHook } = await plugin({ auth: {
    set: fixture.client.auth.set, lock: async () => ({ data: undefined }),
  } }, {}, false)
  const snapshot = fixture.snapshot()
  const listed = await ccpaHook.models(provider, { auth: snapshot })
  expect(Object.keys(listed)).toEqual(["seed"])
  expect(await Bun.file(attemptFile(owner)).exists()).toBe(false)
  expect(hits).toEqual([])

  const refreshed = await ccpaHook.models(provider, { auth: snapshot, refresh: true })
  expect(Object.keys(refreshed)).toEqual(["broad"])
  expect((await readState(directory, owner)).model?.source).toBe("ccpa")
  expect(hits).toEqual([ccpaPath])
  expect(fixture.saved).toEqual([])

  const { provider: aicodeHook } = await plugin({ auth: {
    set: fixture.client.auth.set, lock: async () => ({ data: undefined }),
  } }, {}, true)
  const refreshedAICode = await aicodeHook.models(provider, { auth: snapshot, refresh: true })
  expect(Object.keys(refreshedAICode)).toEqual(["discovered"])
  expect((await readState(directory, owner)).model?.source).toBe("aicode")
  expect(fixture.saved).toEqual([])
})

test("a different scoped OAuth login cannot be used to populate the requested account's cache", async () => {
  const fixture = host(login(other))
  const { provider: hook } = await plugin(fixture.client, {}, false)
  const result = await hook.models(provider, { auth: login(), refresh: true })
  expect(Reflect.get(result, fellBack)).toBe(true)
  expect((await readState(directory, owner)).model).toBeUndefined()
  expect(hits).toEqual([])
})
