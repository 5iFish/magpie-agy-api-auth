import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { StoredAuth } from "../src/auth/token-manager"
import { defaultDeps, userAgentOf } from "../src/deps"
import { seedModels } from "../src/models/seed"
import { createPlugin } from "../src/plugin"
import { extractSearchPages, pickSearchModel, SearchRefusalError } from "../src/search/google"
import { readState, updateState } from "../src/storage/state"

const now = 1_770_000_000_000
const account = "searcher@example.test"

let server: ReturnType<typeof Bun.serve>
let directory: string
let hits: { route: string; headers: Headers; body: string }[]
let handle: (hit: { route: string; headers: Headers; body: string }) => Response | Promise<Response>

function login(overrides: Partial<StoredAuth> = {}): StoredAuth {
  return {
    type: "oauth",
    accountId: account,
    access: "broad-access",
    refresh: "broad-refresh|aicode-consumers",
    expires: now + 3_600_000,
    metadata: { email: account, projectId: "aicode-consumers" },
    ...overrides,
  }
}

function makePlugin(auth = login()) {
  let current = structuredClone(auth)
  const deps = {
    ...defaultDeps(directory),
    stateDir: directory,
    ccpaBase: `${server.url.origin}/ccpa`,
    aicodeBase: `${server.url.origin}/aicode`,
    tokenURL: `${server.url.origin}/token`,
    oauthClientId: "test-client",
    oauthClientSecret: "test-secret",
    now: () => now,
  }
  const client = {
    auth: {
      lock: async (_opts: unknown, work: (stored: unknown) => Promise<void>) => { await work(structuredClone(current)) },
      set: async ({ body }: { body: StoredAuth }) => { current = structuredClone(body) },
    },
  }
  const plugin = createPlugin({ directory, client, magpie: {} }, deps)
  return {
    plugin,
    getAuth: async () => structuredClone(current),
    current: () => current,
  }
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-search-"))
  hits = []
  handle = () => Response.json({
    response: {
      candidates: [{
        content: { role: "model", parts: [{ text: "Magpie release summary." }] },
        finish_reason: "STOP",
        grounding_metadata: {
          web_search_queries: ["magpie release"],
          grounding_chunks: [
            { web: { uri: "https://example.test/release", title: "Release Notes" } },
            { web: { uri: "https://example.test/docs", title: "Magpie Docs" } },
            { web: { uri: "https://example.test/release", title: "Duplicate URL" } },
          ],
          grounding_supports: [
            { segment: { text: "Version 0.2 adds web search." }, grounding_chunk_indices: [0] },
            { segment: { text: "See the docs for setup." }, grounding_chunk_indices: [1] },
          ],
        },
      }],
    },
  })
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const hit = { route: new URL(request.url).pathname, headers: request.headers, body: await request.text() }
      hits.push(hit)
      return handle(hit)
    },
  })
})

afterEach(async () => {
  server.stop(true)
  await rm(directory, { recursive: true, force: true })
})

test("pickSearchModel prefers advertised webSearchModelIds and flash-lite/flash Gemini models", () => {
  expect(pickSearchModel(undefined).model).toBe("gemini-2.5-flash")
  expect(pickSearchModel({
    source: "ccpa", fetchedAt: now, userTier: "", reroutes: {}, experiences: {}, modelEnums: {},
    models: seedModels(),
    webSearchModelIds: ["gemini-4-carbon", "gemini-3.5-flash-lite", "gemini-3.8-flash"],
  }).model).toBe("gemini-3.5-flash-lite")
  expect(pickSearchModel({
    source: "ccpa", fetchedAt: now, userTier: "", reroutes: {}, experiences: {}, modelEnums: {},
    models: {
      ...seedModels(),
      "gemini-3.8-flash": { ...seedModels()["gemini-4-carbon"], id: "gemini-3.8-flash", name: "Gemini 3.8 Flash" },
      "gemini-3.1-flash-image": { ...seedModels()["gemini-4-carbon"], id: "gemini-3.1-flash-image", searches: undefined, modalities: { input: ["text"], output: ["text", "image"] } },
    },
  }).model).toBe("gemini-3.8-flash")
})

test("extractSearchPages pairs grounding chunks with supports and falls back to inline links", () => {
  const fromInline = extractSearchPages({
    candidates: [{
      content: { role: "model", parts: [{ text: "Check [Guide](https://example.test/guide) and https://example.test/raw." }] },
    }],
  }, 5)
  expect(fromInline).toEqual([{
    title: "Guide", url: "https://example.test/guide",
    text: "Check [Guide](https://example.test/guide) and https://example.test/raw.",
  }])
})

test("search.google executes CCPA web_search with groundingChunks, respects count, and omits X-Goog-User-Project", async () => {
  await updateState(directory, account, () => ({
    model: {
      source: "ccpa", fetchedAt: now, userTier: "", reroutes: {}, experiences: {},
      modelEnums: { "gemini-3.5-flash-lite": "MODEL_FLASH_LITE" },
      models: {
        ...seedModels(),
        "gemini-3.5-flash-lite": { ...seedModels()["gemini-4-carbon"], id: "gemini-3.5-flash-lite", name: "Gemini 3.5 Flash Lite" },
      },
      webSearchModelIds: ["gemini-3.5-flash-lite"],
    },
  }))
  const { plugin, getAuth } = makePlugin()
  expect(plugin.search.google.auth).toBe("agy-cpa")

  const pages = await plugin.search.google.execute({ query: "magpie release", count: 2 }, { getAuth })
  expect(pages).toEqual([
    { title: "Release Notes", url: "https://example.test/release", text: "Version 0.2 adds web search." },
    { title: "Magpie Docs", url: "https://example.test/docs", text: "See the docs for setup." },
  ])
  expect(hits).toHaveLength(1)
  expect(hits[0].route).toBe("/ccpa/v1internal:generateContent")
  expect(hits[0].headers.get("Authorization")).toBe("Bearer broad-access")
  expect(hits[0].headers.get("User-Agent")).toBe(userAgentOf())
  expect(hits[0].headers.get("X-Goog-User-Project")).toBeNull()
  const sent = JSON.parse(hits[0].body)
  expect(sent.model).toBe("gemini-3.5-flash-lite")
  expect(sent.project).toBe("aicode-consumers")
  expect(sent.requestType).toBe("web_search")
  expect(sent.request.tools).toEqual([{ googleSearch: {} }])
  expect(sent.request.labels).toBeUndefined()
})

test("search.google retries once on 401 after refreshing token and surfaces 429 as SearchRefusalError with retryAfter", async () => {
  const { plugin, getAuth } = makePlugin()
  let attempts = 0
  handle = (hit) => {
    if (hit.route === "/token") {
      return Response.json({ access_token: "fresh-broad", expires_in: 3600 })
    }
    attempts++
    if (attempts === 1) return Response.json({ error: { code: 401, message: "expired" } }, { status: 401 })
    return Response.json({ error: { code: 429, message: "secret-upstream-detail" } }, { status: 429, headers: { "Retry-After": "42" } })
  }
  try {
    await plugin.search.google.execute({ query: "latest news", count: 3 }, { getAuth })
    throw new Error("expected refusal")
  } catch (error) {
    expect(error).toBeInstanceOf(SearchRefusalError)
    expect((error as SearchRefusalError).status).toBe(429)
    expect((error as SearchRefusalError).retryAfter).toBe("42")
    expect((error as Error).message).not.toContain("secret-upstream-detail")
  }
  expect(hits.map((h) => h.route)).toEqual([
    "/ccpa/v1internal:generateContent", "/token", "/ccpa/v1internal:generateContent",
  ])
})

test("search.google refuses stopped accounts without networking and records TOS denial", async () => {
  const { plugin, getAuth } = makePlugin()
  handle = () => Response.json({
    error: {
      code: 403, status: "PERMISSION_DENIED",
      details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }],
    },
  }, { status: 403 })
  await expect(plugin.search.google.execute({ query: "test" }, { getAuth })).rejects.toMatchObject({ status: 403 })
  expect((await readState(directory, account)).accountStop?.reason).toBe("TOS_VIOLATION")

  hits.length = 0
  await expect(plugin.search.google.execute({ query: "test again" }, { getAuth })).rejects.toMatchObject({ status: 403 })
  expect(hits).toEqual([])
})

test("a veto on the default Gemini variant survives aliases, explicit advertisements and fallback", () => {
  const cache = {
    source: "ccpa" as const, fetchedAt: now, userTier: "", reroutes: { "gemini-old": "gemini-family-high" }, experiences: {}, modelEnums: {},
    models: { "gemini-family": { ...seedModels()["gemini-4-carbon"], id: "gemini-family", searches: false } },
    variantModels: { "gemini-family": { high: "gemini-family-high", low: "gemini-family-low" } },
    webSearchModelIds: ["gemini-old", "gemini-family-high"], searchDisabled: ["gemini-family-high"],
  }
  expect(pickSearchModel(cache).model).toBe("gemini-family-low")
  expect(() => pickSearchModel({ ...cache, searchDisabled: ["gemini-family"] })).toThrow(SearchRefusalError)
})
