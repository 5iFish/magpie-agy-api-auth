import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { StoredAuth } from "../src/auth/token-manager"
import { AICODE_SCOPE } from "../src/constants"
import { type Deps, userAgentOf } from "../src/deps"
import { seedModels } from "../src/models/seed"
import { createPlugin } from "../src/plugin"
import { stateFile, updateState } from "../src/storage/state"

const account = "loader@example.test"
const other = "other@example.test"
const model = "gemini-4-carbon"
const now = 1_800_000_000_000
const input = { contents: [{ role: "user", parts: [{ text: "hello" }] }] }
const reply = { candidates: [{ content: { parts: [{ text: "reply" }] } }] }
type Hit = { route: string; method: string; headers: Headers; body: string }
let directory: string
let server: ReturnType<typeof Bun.serve>
let deps: Deps
let hits: Hit[]
let handle: (hit: Hit) => Response | Promise<Response>

function login(accountId = account, metadata: StoredAuth["metadata"] = { paidTier: "fixture-tier" }): StoredAuth {
  return { type: "oauth", accountId, access: "fixture-broad", refresh: "fixture-refresh|quota-project", expires: now + 3_600_000,
    metadata }
}

function plugin({ prefer = true, auth = login(), overrides = {} }: { prefer?: boolean; auth?: StoredAuth; overrides?: Partial<Deps> } = {}) {
  const saved: StoredAuth[] = []
  let current: StoredAuth | undefined = auth
  const hooks = createPlugin({ directory, magpie: {
    option: (_provider: string, key: string) => key === "use-credits-fallback" ? true : undefined,
  }, client: { auth: {
    lock: async (_opts: unknown, work: (auth: unknown) => Promise<void>) => work(structuredClone(current)),
    set: async ({ body }: { body: StoredAuth }) => { saved.push(body); current = body },
  } } }, { ...deps, ...overrides, useAICode: prefer })
  return {
    saved,
    replace(auth: StoredAuth | undefined) { current = auth },
    load: (snapshot: StoredAuth = current!) => hooks.auth.loader(async () => snapshot, {}),
  }
}

function target(modelId = model, action = "generateContent", query = "") {
  return `https://request.invalid/configured/path/models/${modelId}:${action}${query}`
}

function post(body: unknown = input, headers: HeadersInit = {}): RequestInit {
  return { method: "POST", headers, body: JSON.stringify(body) }
}

function agentMetadata(body: Record<string, any>, modelEnum = "", claude = false) {
  const uuid = expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
  const labels = body.labels
  expect(labels).toEqual({
    cascade_id: uuid, root_cascade_id: labels?.cascade_id, trajectory_id: uuid,
    request_id: `${labels?.trajectory_id}-0`, last_step_index: "0",
    ...(modelEnum ? { model_enum: modelEnum } : {}), used_claude: String(claude),
    used_claude_conservative: String(claude), used_non_gemini_model: String(claude),
  })
  expect(body.sessionId).toMatch(/^-?\d+$/)
  return { labels, sessionId: body.sessionId }
}

function vendor(hit: Hit): Response {
  if (hit.route === "/token") {
    const scope = new URLSearchParams(hit.body).get("scope")
    return Response.json(scope ? { access_token: "fixture-scoped", expires_in: 3600, scope: AICODE_SCOPE }
      : { access_token: "renewed-broad", refresh_token: "renewed-refresh", expires_in: 3600 })
  }
  return Response.json({ response: reply })
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-loader-"))
  hits = []
  handle = vendor
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url)
    const hit = { route: url.pathname + url.search, method: request.method, headers: request.headers, body: await request.text() }
    hits.push(hit)
    return handle(hit)
  } })
  deps = {
    fetch: (input, init) => {
      if (new URL(String(input)).origin !== server.url.origin) throw new Error("Expected a loopback endpoint")
      return fetch(input, init)
    },
    now: () => now, oauthClientId: "fixture-client", oauthClientSecret: "", tokenURL: new URL("token", server.url).href,
    authURL: server.url.href, userInfoURL: server.url.href, aicodeBase: `${server.url.origin}/ac/`,
    ccpaBase: `${server.url.origin}/cc/`, ccpaProdBase: `${server.url.origin}/prod`, userAgent: userAgentOf("loader-fixture"),
    stateDir: directory,
  }
})

afterEach(async () => {
  await server.stop(true)
  await rm(stateFile(directory, account), { force: true })
  await rm(stateFile(directory, other), { force: true })
  await rmdir(directory)
})

test("the loader posts a flat, allowlisted Gemini frame to the configured AICode base and returns bare JSON", async () => {
  const { load } = plugin()
  const loader = await load()
  expect(loader.baseURL).toBe(`${server.url.origin}/ac/v1alpha`)
  expect(loader.apiKey).toBe("")
  expect(hits).toEqual([])
  const response = await loader.fetch(target(model, "generateContent", "?untrusted=1"), post({
    ...input, model: "not-the-path", metadata: { client: "vendor" }, userAgent: "vendor", enabledCreditTypes: ["GOOGLE_ONE_AI"],
  }, [
    ["X-Magpie-Session", "my-session"], ["x-magpie-effort", "high"], ["x-magpie-other", "private"],
    ["X-Magpie-Subagent", "worker"], ["X-Goog-User-Project", "wrong-project"],
    ["X-Goog-Api-Client", "wrong-client"], ["Authorization", "Bearer wrong"], ["User-Agent", "wrong"], ["Cookie", "wrong"],
  ]))
  expect(hits.map(({ route }) => route)).toEqual(["/token", "/ac/v1alpha:generateContent"])
  const sent = hits[1]
  expect(new URLSearchParams(hits[0].body).get("scope")).toBe(AICODE_SCOPE)
  expect(sent.method).toBe("POST")
  const framed = JSON.parse(sent.body)
  expect(framed).toEqual({ ...input, model, ...agentMetadata(framed), entitlement: { userTier: "fixture-tier" },
    generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } } })
  expect(framed.sessionId).not.toBe("my-session")
  expect(sent.headers.get("authorization")).toBe("Bearer fixture-scoped")
  expect(sent.headers.get("content-type")).toBe("application/json")
  expect(sent.headers.get("user-agent")).toBe("loader-fixture")
  expect(sent.headers.get("x-goog-user-project")).toBe("quota-project")
  expect(sent.headers.get("x-goog-api-client")).toBeNull()
  expect(sent.headers.get("connection")).not.toBe("close")
  expect(sent.headers.get("cookie")).toBeNull()
  expect([...sent.headers.keys()].filter((name) => name.startsWith("x-magpie-"))).toEqual([])
  expect(response.headers.get("content-type")).toContain("application/json")
  expect(response.headers.get("content-length")).toBeNull()
  expect(response.headers.get("x-magpie-sent-model")).toBe(model)
  expect(await response.json()).toEqual(reply)
})

test("cached reroute, experience and thinking variant are applied without catalog traffic", async () => {
  await updateState(directory, account, () => ({ model: {
    project: "quota-project",
    source: "aicode", fetchedAt: now, paidTierVerified: true, modelEnums: { "claude-target": "MODEL_TARGET" },
    reroutes: { legacy: "claude-target" }, experiences: { "claude-target": "experience-target" }, userTier: "fixture-tier",
    models: { "claude-target": { ...seedModels()[model], id: "claude-target", limit: { context: 32000, output: 4096 }, variants: { custom: { thinkingLevel: "medium" } } } },
  } }))
  const { fetch: send } = await plugin().load()
  const parametersJsonSchema = { anyOf: [
    { properties: { title: { type: "string", title: "remove" } } }, { properties: { count: { type: "integer" } } },
  ] }
  const response = await send(target("legacy"), post({ ...input, tools: [{ functionDeclarations: [{ name: "lookup", parametersJsonSchema }] }] }, { "x-magpie-effort": "custom" }))
  expect(response.headers.get("x-magpie-sent-model")).toBe("claude-target")
  await response.text()
  expect(hits.map(({ route }) => route)).toEqual(["/token", "/ac/v1alpha:generateContent"])
  const framed = JSON.parse(hits[1].body)
  expect(framed).toEqual({ ...input, ...agentMetadata(framed, "MODEL_TARGET", true),
    aicode: { experience: "experience-target" }, entitlement: { userTier: "fixture-tier" },
    tools: [{ functionDeclarations: [{ name: "lookup", parameters: { type: "object", properties: {
      title: { type: "string" }, count: { type: "integer" },
    } } }] }], generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingLevel: "MEDIUM" } },
  })
})

test("cooldown selects the configured CCPA base and never the production fallback", async () => {
  await updateState(directory, account, () => ({ aicodeCooldownUntil: now + 1000, model: {
    source: "ccpa", fetchedAt: now, modelEnums: { [model]: "MODEL_CARBON" }, models: {}, reroutes: {}, experiences: {}, userTier: "",
  } }))
  const loader = await plugin().load()
  expect(await (await loader.fetch(target(), post())).json()).toEqual(reply)
  expect(hits.map(({ route }) => route)).toEqual(["/cc/v1internal:generateContent"])
  expect(hits[0].headers.get("authorization")).toBe("Bearer fixture-broad")
  const framed = JSON.parse(hits[0].body)
  expect(framed).toEqual({
    model, project: "quota-project", userAgent: "antigravity", request: { ...input, ...agentMetadata(framed.request, "MODEL_CARBON") }, requestType: "agent",
    requestId: `agent/${framed.request.labels.cascade_id}/${now}/${framed.request.labels.trajectory_id}/1`,
  })
})

test("Unified CCPA requests carry account track only for trusted Cloud Code endpoints", async () => {
  const trusted = "https://cloudcode-pa.googleapis.com/cc/"
  const rewriteFetch = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input))
    return fetch(`${server.url.origin}${url.pathname}${url.search}`, init)
  }
  const loader = await plugin({ prefer: false, auth: login(account, { paidTier: "fixture-tier", oauth_client: "unified" }),
    overrides: { ccpaBase: trusted, fetch: rewriteFetch } }).load()
  await (await loader.fetch(target(), post())).text()
  expect(hits[0].headers.get("x-aicode-account-track")).toBe("consumer")

  const aicode = await plugin({ prefer: true, auth: login(account, { paidTier: "fixture-tier", oauth_client: "unified" }) }).load()
  await (await aicode.fetch(target(), post())).text()
  expect(hits.at(-1)?.headers.get("x-aicode-account-track")).toBeNull()

  const custom = await plugin({ prefer: false, auth: login(account, { paidTier: "fixture-tier", oauth_client: "unified" }),
    overrides: { ccpaBase: "https://proxy.example.test/cc/", fetch: rewriteFetch } }).load()
  await (await custom.fetch(target(), post())).text()
  expect(hits.at(-1)?.headers.get("x-aicode-account-track")).toBeNull()
})

test("a scope-less successful grant selects CCPA; an HTTP policy denial does not", async () => {
  const loader = await plugin().load()
  handle = (hit) => hit.route === "/token" ? Response.json({ error: "access_denied" }, { status: 403 }) : vendor(hit)
  await expect(loader.fetch(target(), post())).rejects.toMatchObject({ kind: "denied", status: 403 })
  expect(hits.map(({ route }) => route)).toEqual(["/token"])
  handle = (hit) => hit.route === "/token" ? Response.json({ access_token: "wrong-scope", expires_in: 3600 }) : vendor(hit)
  expect(await (await loader.fetch(target(), post())).json()).toEqual(reply)
  expect(hits.map(({ route }) => route)).toEqual(["/token", "/token", "/cc/v1internal:generateContent"])
})

test("lazy CCPA renewal saves the current OAuth revision with scoped host auth", async () => {
  const initial = { ...login(), expires: now - 1 }
  const fixture = plugin({ prefer: false, auth: initial })
  const loader = await fixture.load()
  fixture.replace({ ...initial, refresh: "current-refresh|current-project" })
  await (await loader.fetch(target(), post())).text()
  expect(hits.map(({ route }) => route)).toEqual(["/token", "/cc/v1internal:generateContent"])
  expect(new URLSearchParams(hits[0].body).get("refresh_token")).toBe("current-refresh")
  expect(hits[1].headers.get("authorization")).toBe("Bearer renewed-broad")
  expect(JSON.parse(hits[1].body).project).toBe("current-project")
  expect(fixture.saved).toEqual([{
    ...initial, refresh: "renewed-refresh|current-project", access: "renewed-broad", expires: now + 3_600_000,
  }])
  fixture.replace(login(other))
  await expect(loader.fetch(target(), post())).rejects.toThrow()
  expect(hits).toHaveLength(2)
})

test.each([true, false])("countTokens stays unary and returns a bare count (prefer AICode: %s)", async (prefer) => {
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json({ response: { total_tokens: 7 } })
  const loader = await plugin({ prefer }).load()
  const response = await loader.fetch(target(model, "countTokens", "?alt=sse"), post(input, {
    "x-magpie-effort": "max", "x-magpie-session": "count-session",
  }))
  expect(hits.map(({ route }) => route)).toEqual(["/cc/v1internal:countTokens"])
  expect(hits[0].headers.get("authorization")).toBe("Bearer fixture-broad")
  const body = JSON.parse(hits[0].body)
  expect(body).toEqual({ request: { ...input, model: `models/${model}` } })
  expect(response.headers.get("content-type")).toContain("application/json")
  expect(await response.json()).toEqual({ totalTokens: 7 })
})

test("a loopback stream emits a bare frame before EOF and handles split UTF-8 and CRLF", async () => {
  const release = Promise.withResolvers<void>()
  const bytes = new TextEncoder().encode('data: {"response":\r\ndata: {"candidates":[{"content":{"parts":[{"text":"雪🌸"}]}}]}}\r\n\r')
  const split = bytes.indexOf(0xf0) + 2
  const encoder = new TextEncoder()
  handle = (hit) => hit.route === "/token" ? vendor(hit) : new Response(new ReadableStream<Uint8Array>({
    async start(controller) {
      controller.enqueue(bytes.subarray(0, split))
      controller.enqueue(bytes.subarray(split))
      controller.enqueue(encoder.encode("\n"))
      await release.promise
      controller.enqueue(encoder.encode("data: [DONE]\r\n\r\n"))
      controller.close()
    },
  }), { headers: { "content-type": "text/event-stream" } })
  const loader = await plugin().load()
  try {
    const response = await loader.fetch(target(model, "streamGenerateContent"), post())
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    const reader = response.body!.getReader()
    const first = new TextDecoder().decode((await reader.read()).value)
    expect(first.startsWith("data: ")).toBe(true)
    expect(JSON.parse(first.slice(6))).toEqual({ candidates: [{ content: { parts: [{ text: "雪🌸" }] } }] })
    expect(hits.at(-1)?.route).toBe("/ac/v1alpha:streamGenerateContent?alt=sse")
    release.resolve()
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: [DONE]\n\n")
    expect((await reader.read()).done).toBe(true)
  } finally {
    release.resolve()
  }
})

test.each([401, 402, 403, 429, 503])("HTTP %i passes through with its body and headers without another request", async (status) => {
  const denied = '{"error":{"status":"PERMISSION_DENIED","message":"fixture"}}'
  handle = (hit) => hit.route === "/token" ? vendor(hit) : new Response(denied, {
    status, headers: { "content-type": "application/json", "retry-after": "14" },
  })
  const loader = await plugin().load()
  const response = await loader.fetch(target(model, "streamGenerateContent", "?alt=sse"), post())
  expect(response.status).toBe(status)
  expect(response.headers.get("retry-after")).toBe("14")
  expect(await response.text()).toBe(denied)
  expect(hits.map(({ route }) => route)).toEqual(["/token", "/ac/v1alpha:streamGenerateContent?alt=sse"])
})

test("a redirect is surfaced without following Location or trying another route", async () => {
  handle = (hit) => hit.route === "/token" ? vendor(hit) : new Response("redirect body", {
    status: 307, headers: { location: `${server.url.origin}/credential-trap` },
  })
  const loader = await plugin({ prefer: false }).load()
  const response = await loader.fetch(target(), { ...post(), redirect: "follow" })
  expect(response.status).toBe(307)
  expect(await response.text()).toBe("redirect body")
  expect(hits.map(({ route }) => route)).toEqual(["/cc/v1internal:generateContent"])
})

test("malformed URLs and wrapped or invalid inputs are refused before exchanging credentials", async () => {
  const loader = await plugin().load()
  expect((await loader.fetch("https://request.invalid/elsewhere", post())).status).toBe(400)
  expect((await loader.fetch(target(), post({ request: input }))).status).toBe(400)
  expect((await loader.fetch(target(), { body: "not JSON" })).status).toBe(400)
  expect(hits).toEqual([])
})

test("mis-cased action names cannot silently dispatch a different operation", async () => {
  const loader = await plugin().load()
  expect((await loader.fetch(target(model, "counttokens"), post())).status).toBe(400)
  expect(hits).toEqual([])
})

test("a caller abort cancels an in-flight request without another attempt", async () => {
  const arrived = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  handle = async () => { arrived.resolve(); await finish.promise; return Response.json(reply) }
  const loader = await plugin({ prefer: false }).load()
  const controller = new AbortController()
  const request = loader.fetch(target(), { ...post(), signal: controller.signal })
  try {
    await Promise.race([arrived.promise, request])
    controller.abort()
    await expect(request).rejects.toThrow()
    expect(hits.map(({ route }) => route)).toEqual(["/cc/v1internal:generateContent"])
  } finally {
    finish.resolve()
  }
})

function callHistory(functionCall: Record<string, unknown>, signature?: string) {
  return { contents: [{ role: "model", parts: [{ functionCall, ...(signature ? { thoughtSignature: signature } : {}) }] }] }
}

function sentPart() {
  return JSON.parse(hits.at(-1)!.body).contents[0].parts[0]
}

function toolReply(parts: Record<string, unknown>[]) {
  return { candidates: [{ content: { role: "model", parts } }] }
}

test("an id-less tool call gets a stable ID and restores the exact upstream call and result on resend", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session", "x-magpie-subagent": "worker" }
  const original = { name: "query", args: null }
  const signature = "opaque-round-trip"
  handle = (hit) => hit.route === "/token" ? vendor(hit) : new Response(
    `data: ${JSON.stringify({ response: toolReply([{ functionCall: original, thoughtSignature: signature }]) })}\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  )
  const output = await (await loader.fetch(target(model, "streamGenerateContent"), post(input, headers))).text()
  const visible = JSON.parse(output.slice(6)).candidates[0].content.parts[0]
  expect(visible).toEqual({ functionCall: { ...original, id: expect.stringMatching(/^call_[A-Za-z0-9_-]+$/) }, thoughtSignature: signature })
  const id = visible.functionCall.id
  const result = { name: "query", response: { title: "value to preserve", id: "ordinary-data" } }
  const history = (args: unknown, callID = id, resultName = result.name) => ({ contents: [
    { role: "model", parts: [{ functionCall: { id: callID, name: "query", args } }] },
    { role: "user", parts: [{ functionResponse: { ...result, id: callID, name: resultName } }] },
  ] })

  handle = vendor
  const continued = await loader.fetch(target(), post(history({}), headers))
  await continued.text()
  expect(JSON.parse(hits.at(-1)!.body).contents).toEqual([
    { role: "model", parts: [{ functionCall: original, thoughtSignature: signature }] },
    { role: "user", parts: [{ functionResponse: result }] },
  ])

  const withSkip = (contents: readonly { role: string; parts: readonly Record<string, unknown>[] }[]) =>
    contents.map((turn) => turn.role === "model"
      ? { ...turn, parts: turn.parts.map((part, idx) => idx === 0 ? { ...part, thoughtSignature: "skip_thought_signature_validator" } : part) }
      : turn)
  for (const [body, scope] of [
    [history({ count: 3 }), headers], [history({}, "call_unrecognized"), headers], [history({}, id, "another-tool"), headers],
    [history({}), { ...headers, "x-magpie-subagent": "other" }],
    [{ contents: [...history({}).contents, history({}).contents[0]] }, headers],
  ] as const) {
    await (await loader.fetch(target(), post(body, scope))).text()
    expect(JSON.parse(hits.at(-1)!.body).contents).toEqual(withSkip(body.contents))
  }
})

test("an unsigned repeat never inherits the signature of an older id-less tool call", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", args: { count: 2 } }
  const signature = "opaque-first-call"
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json(toolReply([{ functionCall: call, thoughtSignature: signature }]))
  const first = await (await loader.fetch(target(), post(input, headers))).json() as ReturnType<typeof toolReply>
  handle = () => Response.json(toolReply([{ functionCall: call }]))
  const second = await (await loader.fetch(target(), post(input, headers))).json() as ReturnType<typeof toolReply>
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(call), headers))).text()
  expect(sentPart()).toEqual({ functionCall: call, thoughtSignature: "skip_thought_signature_validator" })

  const signedCall = first.candidates[0].content.parts[0].functionCall as Record<string, unknown>
  const unsignedCall = second.candidates[0].content.parts[0].functionCall as Record<string, unknown>
  expect(signedCall.id).toMatch(/^call_/)
  expect(unsignedCall.id).toMatch(/^call_/)
  expect(signedCall.id).not.toBe(unsignedCall.id)
  await (await loader.fetch(target(), post({ contents: [{ role: "model", parts: [
    { functionCall: signedCall }, { functionCall: unsignedCall, thoughtSignature: signature },
  ] }] }, headers))).text()
  expect(JSON.parse(hits.at(-1)!.body).contents[0].parts).toEqual([
    { functionCall: call, thoughtSignature: signature }, { functionCall: call },
  ])
})

test("a repeated real ID becomes ambiguous when the upstream uses it again without a signature", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", id: "upstream-call", args: { count: 2 } }
  const signature = "opaque-first-call"
  const signed = toolReply([{ functionCall: call, thoughtSignature: signature }])
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json(signed)
  expect(await (await loader.fetch(target(), post(input, headers))).json()).toEqual(signed)
  handle = () => Response.json(toolReply([{ functionCall: call }]))
  await (await loader.fetch(target(), post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(call), headers))).text()
  expect(sentPart()).toEqual({ functionCall: call, thoughtSignature: "skip_thought_signature_validator" })
})

test("a Gemini skip sentinel upgrades to an observed signature and stays intact for uncached calls", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const geminiTarget = target(model)
  const call = { name: "query", id: "call-verified", args: { count: 2 } }
  const signature = "opaque-original"
  const placeholder = "skip_thought_signature_validator"
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json(toolReply([{ functionCall: call, thoughtSignature: signature }]))
  await (await loader.fetch(geminiTarget, post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(geminiTarget, post(callHistory(call, placeholder), headers))).text()
  expect(sentPart()).toEqual({ functionCall: call, thoughtSignature: signature })
  const different = { ...call, args: { count: 3 } }
  await (await loader.fetch(geminiTarget, post(callHistory(different, placeholder), headers))).text()
  expect(sentPart()).toEqual({ functionCall: different, thoughtSignature: placeholder })
})

test("Claude history never forwards a Gemini sentinel or unowned thinking signature", async () => {
  const loader = await plugin().load()
  const call = { name: "query", id: "call-unobserved", args: { count: 2 } }
  const response = await loader.fetch(target("claude-model"), post({ contents: [
    { role: "model", parts: [
      { thought: true, text: "foreign thinking", thoughtSignature: "unobserved-thinking" },
      { functionCall: call, thoughtSignature: "skip_thought_signature_validator" },
    ] },
  ] }, { "x-magpie-session": "session" }))
  await response.text()
  expect(JSON.parse(hits.at(-1)!.body).contents).toEqual([{ role: "model", parts: [{ functionCall: call }] }])
})

test("an observed signature replays for exact scope, keeps text signatures, and downgrades cross-account misses to skip sentinel", async () => {
  const fixture = plugin()
  const loader = await fixture.load()
  const headers = { "x-magpie-session": "shared", "x-magpie-subagent": "worker", "x-magpie-parent-subagent": "parent" }
  const call = { name: "query", id: "call-1", args: { count: 2, title: "keep" } }
  const signature = "opaque+/signature=="
  handle = (hit) => hit.route === "/token" ? vendor(hit) : new Response(
    `data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [
      { ...callHistory(call, signature).contents[0].parts[0] }, { text: "not a tool", thoughtSignature: "text-signature" },
    ] } }] } })}\n\n`, { headers: { "content-type": "text/event-stream" } },
  )
  expect(await (await loader.fetch(target(model, "streamGenerateContent"), post(input, headers))).text()).toContain(signature)
  handle = vendor
  async function send(functionCall: Record<string, unknown>, nextHeaders: HeadersInit, nextModel = model, supplied?: string) {
    await (await loader.fetch(target(nextModel), post(callHistory(functionCall, supplied), nextHeaders))).text()
    return sentPart()
  }
  expect(await send({ ...call, args: { title: "keep", count: 2 } }, headers)).toEqual({ functionCall: call, thoughtSignature: signature })
  // Text signature observed in the same session replays on the matching text part, not transplanted onto a functionCall.
  await (await loader.fetch(target(model), post({
    contents: [{ role: "model", parts: [{ text: "not a tool", thoughtSignature: "text-signature" }] }],
  }, headers))).text()
  expect(sentPart()).toEqual({ text: "not a tool", thoughtSignature: "text-signature" })
  expect((await send({ ...call, args: { count: 3, title: "keep" } }, headers, model, signature)).thoughtSignature).toBe("skip_thought_signature_validator")
  expect((await send({ ...call, id: "call-2" }, headers)).thoughtSignature).toBe("skip_thought_signature_validator")
  expect((await send(call, headers, model, "text-signature")).thoughtSignature).toBe("skip_thought_signature_validator")
  for (const context of [{ "x-magpie-session": "other" }, { "x-magpie-subagent": "other" }, { "x-magpie-parent-subagent": "other" }]) {
    expect((await send(call, { ...headers, ...context })).thoughtSignature).toBe("skip_thought_signature_validator")
  }
  // Removing the session header cannot transplant the session-owned signature into a stateless request.
  expect((await send(call, {}, model, signature)).thoughtSignature).toBe("skip_thought_signature_validator")
  await (await loader.fetch(target(model), post({ contents: [{ role: "model", parts: [
    { text: "not a tool", thoughtSignature: "text-signature" },
  ] }] }))).text()
  expect(sentPart()).toEqual({ text: "not a tool" })
  // Cross-model and cross-account cache misses scrub the foreign signature and fall back to the bypass sentinel.
  expect((await send(call, headers, "gemini-other", signature)).thoughtSignature).toBe("skip_thought_signature_validator")
  expect(hits.filter(({ route }) => route === "/token")).toHaveLength(1)
  fixture.replace(login(other))
  await (await (await fixture.load()).fetch(target(), post(callHistory(call, signature), headers))).text()
  expect(sentPart().thoughtSignature).toBe("skip_thought_signature_validator")
})

test("collapsed thinking-variant models resolve variant experience, enum and X-Magpie-Sent-Model", async () => {
  await updateState(directory, account, () => ({ model: {
    project: "quota-project",
    source: "aicode", fetchedAt: now, paidTierVerified: true,
    modelEnums: { "gemini-4-carbon-low": "M_LOW", "gemini-4-carbon-high": "M_HIGH", "gemini-4-carbon-xhigh": "M_XHIGH" },
    reroutes: {},
    experiences: {
      "gemini-4-carbon": "exp-low",
      "gemini-4-carbon-low": "exp-low",
      "gemini-4-carbon-high": "exp-high",
      "gemini-4-carbon-xhigh": "exp-xhigh",
    },
    variantModels: {
      "gemini-4-carbon": { low: "gemini-4-carbon-low", high: "gemini-4-carbon-high", xhigh: "gemini-4-carbon-xhigh" },
    },
    userTier: "g1-pro-tier",
    models: { "gemini-4-carbon": seedModels()["gemini-4-carbon"] },
  } }))
  const loader = await plugin().load()
  const highRes = await loader.fetch(target("gemini-4-carbon"), post(input, { "x-magpie-effort": "high" }))
  expect(highRes.headers.get("x-magpie-sent-model")).toBe("gemini-4-carbon-high")
  await highRes.text()
  expect(hits.at(-1)?.route).toBe("/ac/v1alpha:generateContent")
  expect(JSON.parse(hits.at(-1)!.body)).toMatchObject({
    aicode: { experience: "exp-high" },
    generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
  })

  // xhigh routes to CCPA with the real variant ID; its enum belongs only in labels.
  const xhighRes = await loader.fetch(target("gemini-4-carbon"), post(input, { "x-magpie-effort": "xhigh" }))
  expect(xhighRes.headers.get("x-magpie-sent-model")).toBe("gemini-4-carbon-xhigh")
  await xhighRes.text()
  expect(hits.at(-1)?.route).toBe("/cc/v1internal:generateContent")
  expect(JSON.parse(hits.at(-1)!.body)).toMatchObject({
    model: "gemini-4-carbon-xhigh",
    userAgent: "antigravity",
    request: { labels: { model_enum: "M_XHIGH" }, generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } },
  })

  // Omitted effort on a synthesized group falls back to a real variant member rather than a missing base ID.
  const defaultRes = await loader.fetch(target("gemini-4-carbon"), post(input))
  expect(defaultRes.headers.get("x-magpie-sent-model")).toBe("gemini-4-carbon-high")
  await defaultRes.text()
})

test("explicit free-tier accounts route inference to v1internal CCPA instead of AICode v1alpha", async () => {
  const freeAuth: StoredAuth = {
    ...login(),
    metadata: { email: account, projectId: "quota-project", paidTier: "", currentTier: "free-tier" },
  }
  const loader = await plugin({ auth: freeAuth }).load(freeAuth)
  const response = await loader.fetch(target(), post())
  expect(response.status).toBe(200)
  expect(hits.map(({ route }) => route)).toEqual(["/cc/v1internal:generateContent"])
  expect(JSON.parse(hits[0].body)).toMatchObject({ model, userAgent: "antigravity" })
})

test("unary tool signatures are not guessed when identical id-less calls have different observed signatures", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", args: { count: 2 } }
  const parts = ["opaque-first", "opaque-second"].map((thoughtSignature) => ({ functionCall: call, thoughtSignature }))
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json({ response: { candidates: [{ content: { parts } }] } })
  await (await loader.fetch(target(), post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(call), headers))).text()
  expect(sentPart()).toEqual({ functionCall: call, thoughtSignature: "skip_thought_signature_validator" })
})

test("a signed call is replayed only when one unambiguous part matches the observation", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", id: "call-unique", args: { count: 2 } }
  const signature = "opaque-observed"
  const part = { functionCall: call, thoughtSignature: signature }
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json({ candidates: [{ content: { parts: [part] } }] })
  await (await loader.fetch(target(), post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(call, signature), headers))).text()
  expect(sentPart()).toEqual(part)

  const conflicted = { ...part, function_call: { ...call, args: { count: 3 } } }
  await (await loader.fetch(target(), post({ contents: [{ role: "model", parts: [conflicted] }] }, headers))).text()
  const aliasSignature = sentPart().thoughtSignature
  await (await loader.fetch(target(), post({ contents: [{ role: "model", parts: [part, { functionCall: call }] }] }, headers))).text()
  const duplicateSignature = sentPart().thoughtSignature
  const changed = { ...call, id: "call-ambiguous" }
  handle = () => Response.json({ candidates: [{ content: { parts: [
    { functionCall: changed, function_call: { ...changed, args: { count: 3 } }, thoughtSignature: signature },
  ] } }] })
  await (await loader.fetch(target(), post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(changed), headers))).text()
  expect([aliasSignature, duplicateSignature, sentPart().thoughtSignature]).toEqual([
    undefined, "skip_thought_signature_validator", "skip_thought_signature_validator",
  ])
})

test("an upstream-reserved marker is not replayed as an opaque signature", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", id: "call-unique", args: { count: 2 } }
  const marker = Buffer.from("skip_thought_signature_validator").toString("base64url")
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json({ candidates: [{ content: { parts: [
    { functionCall: call, thoughtSignature: marker },
  ] } }] })
  await (await loader.fetch(target(), post(input, headers))).text()
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(call), headers))).text()
  expect(sentPart().thoughtSignature).toBe("skip_thought_signature_validator")
})

test("a model and an equally named experience do not share replay signatures", async () => {
  const loader = await plugin().load()
  const headers = { "x-magpie-session": "session" }
  const call = { name: "query", args: { count: 2 } }
  handle = (hit) => hit.route === "/token" ? vendor(hit) : Response.json({ candidates: [{ content: { parts: [
    { functionCall: call, thoughtSignature: "opaque-observed" },
  ] } }] })
  const output = await (await loader.fetch(target(), post(input, headers))).json() as ReturnType<typeof toolReply>
  const visible = output.candidates[0].content.parts[0].functionCall as Record<string, unknown>
  await updateState(directory, account, () => ({ model: {
    source: "aicode", fetchedAt: now, modelEnums: {}, models: {}, reroutes: {}, experiences: { [model]: model }, userTier: "",
  } }))
  handle = vendor
  await (await loader.fetch(target(), post(callHistory(visible), headers))).text()
  expect(JSON.parse(hits.at(-1)!.body).aicode).toEqual({ experience: model })
  expect(sentPart()).toEqual({ functionCall: visible, thoughtSignature: "skip_thought_signature_validator" })
})

test("a googleSearch-only request uses requestType web_search without agent labels and normalizes groundingMetadata", async () => {
  const loader = await plugin({ prefer: false }).load()
  handle = () => Response.json({
    response: {
      candidates: [{
        content: { role: "model", parts: [{ text: "Found it." }] },
        finish_reason: "STOP",
        grounding_metadata: {
          web_search_queries: ["magpie"],
          grounding_chunks: [{ web: { uri: "https://example.test/p", title: "Example" } }],
        },
      }],
    },
  })
  const searchBody = { contents: input.contents, tools: [{ googleSearch: {} }] }
  const response = await loader.fetch(target("gemini-3.8-flash"), post(searchBody))
  expect(response.status).toBe(200)
  const sent = JSON.parse(hits.at(-1)!.body)
  expect(sent.requestType).toBe("web_search")
  expect(sent.requestId).toMatch(/^web_search\//)
  expect(sent.request.labels).toBeUndefined()
  expect(sent.request.tools).toEqual([{ googleSearch: {} }])
  const body = await response.json() as { candidates: [{ groundingMetadata: { webSearchQueries: string[]; groundingChunks: unknown[] } }] }
  expect(body.candidates[0].groundingMetadata).toEqual({
    webSearchQueries: ["magpie"],
    groundingChunks: [{ web: { uri: "https://example.test/p", title: "Example" } }],
  })
})

test("a streamed Claude call with an assigned ID keeps it on resend after signature validation", async () => {
  const loader = await plugin({ prefer: false }).load()
  const headers = { "x-magpie-session": "session" }
  const claude = "claude-sonnet-5-5"
  const part = { functionCall: { name: "lookup", args: {} }, thoughtSignature: "opaque-claude" }
  handle = () => new Response(`data: ${JSON.stringify({ response: toolReply([part]) })}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  })
  const output = await (await loader.fetch(target(claude, "streamGenerateContent"), post(input, headers))).text()
  const visible = JSON.parse(output.slice(6)).candidates[0].content.parts[0]
  const { id } = visible.functionCall
  expect(id).toMatch(/^call_/)
  handle = vendor
  await (await loader.fetch(target(claude), post({ contents: [
    { role: "model", parts: [{ functionCall: visible.functionCall }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: {} } }] },
  ] }, headers))).text()
  const { contents } = JSON.parse(hits.at(-1)!.body).request
  expect(contents[0].parts[0]).toEqual(visible)
  expect(contents[1].parts[0].functionResponse.id).toBe(id)
})

test("cached Gemini family routes body thinkingLevel, corrects fallback and preserves direct IDs", async () => {
  const family = "gemini-4-neon"
  await updateState(directory, account, () => ({ model: {
    source: "ccpa", fetchedAt: now, modelEnums: { "gemini-old": "OLD", "gemini-4-neon-medium": "MED" },
    reroutes: { "gemini-old": family }, experiences: {}, userTier: "",
    variantModels: { [family]: { medium: `${family}-medium`, high: `${family}-high` } },
    models: { [family]: { ...seedModels()[model], id: family } },
  } }))
  const loader = await plugin({ prefer: false }).load()
  for (const [id, level, wanted] of [["gemini-old", "", "high"], [family, "medium", "medium"], [family, "minimal", "high"], [`${family}-medium`, "", "medium"]]) {
    const payload = level ? { ...input, generation_config: { thinking_config: { thinking_level: level } } } : input
    const response = await loader.fetch(target(id), post(payload, level ? { "x-magpie-effort": "high" } : {}))
    await response.text()
    expect(response.headers.get("x-magpie-sent-model")).toBe(`${family}-${wanted}`)
    const { request } = JSON.parse(hits.at(-1)!.body)
    if (level) expect(request.generationConfig.thinkingConfig.thinkingLevel).toBe(wanted.toUpperCase())
    expect(request.labels?.model_enum).toBe(wanted === "medium" ? "MED" : undefined)
  }
})

test("cached family search veto and tiered capability checks run before authorization traffic", async () => {
  const family = "gemini-example"
  const tiered = "gemini-flash"
  const template = seedModels()[model]
  await updateState(directory, account, () => ({ model: {
    source: "ccpa", fetchedAt: now, modelEnums: {}, reroutes: {}, experiences: {}, userTier: "",
    searchDisabled: [`${family}-high`],
    variantModels: { [family]: { low: `${family}-low`, high: `${family}-high` }, [tiered]: { tiered: `${tiered}-tiered` } },
    models: { [family]: { ...template, id: family, searches: false }, [tiered]: { ...template, id: tiered } },
  } }))
  const loader = await plugin({ prefer: false }).load()
  const search = { ...input, tools: [{ google_search: {} }] }
  for (const id of [family, `${family}-high`]) expect((await loader.fetch(target(id), post(search))).status).toBe(400)
  expect((await loader.fetch(target(tiered), post(input, { "x-magpie-effort": "max" }))).status).toBe(400)
  expect(hits).toHaveLength(0)
  expect((await loader.fetch(target(family), post(search, { "x-magpie-effort": "low" }))).status).toBe(200)
  expect(JSON.parse(hits.at(-1)!.body).model).toBe(`${family}-low`)
  expect((await loader.fetch(target(tiered), post(input, { "x-magpie-effort": "high" }))).status).toBe(200)
  expect(JSON.parse(hits.at(-1)!.body).model).toBe(`${tiered}-tiered`)
})

test("count and stream share Gemini selection, without injecting thinking on an omitted level", async () => {
  const family = "gemini-4-neon"
  await updateState(directory, account, () => ({ model: {
    source: "ccpa", fetchedAt: now, modelEnums: {}, reroutes: {}, experiences: {}, userTier: "",
    variantModels: { [family]: { low: `${family}-low`, high: `${family}-high` } },
    outputLimits: { [`${family}-low`]: 1000, [`${family}-high`]: 2000 },
    models: { [family]: { ...seedModels()[model], id: family } },
  } }))
  const loader = await plugin({ prefer: false }).load()
  await (await loader.fetch(target(family, "countTokens"), post({ generateContentRequest: input }))).text()
  const count = JSON.parse(hits.at(-1)!.body).request
  expect(count.model).toBe(`models/${family}-high`)
  expect(count.generationConfig).toBeUndefined()
  const payload = { ...input, generationConfig: { thinkingConfig: { thinkingLevel: "LOW" }, maxOutputTokens: 3000 } }
  await (await loader.fetch(target(family, "streamGenerateContent"), post(payload))).text()
  expect(JSON.parse(hits.at(-1)!.body)).toMatchObject({ model: `${family}-low`, request: { generationConfig: { maxOutputTokens: 1000 } } })
})
