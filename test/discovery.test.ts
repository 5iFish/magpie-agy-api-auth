import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { readState, stateFile } from "../src/storage/state"
import { type StoredAuth, type TokenManager } from "../src/auth/token-manager"
import { CCPA_API_VERSION } from "../src/constants"
import { type Deps, userAgentOf } from "../src/deps"
import { catalogFromCCPA } from "../src/models/catalog"
import { discover, fetchAICodeConfig, fetchAICodeLicenses, fetchCCPAAvailableModels } from "../src/models/discovery"

const configPath = "/v1alpha:fetchConfig"
const licensesPath = "/v1alpha:fetchLicenses"
const ccpaPath = `/${CCPA_API_VERSION}:fetchAvailableModels`
const account: StoredAuth = {
  type: "oauth", accountId: "owner@example.test", access: "broad-access", expires: 1_900_000_000_000,
  refresh: "fixture-refresh|quota-project", metadata: { projectId: "different-project" },
}

const aicodeConfig = {
  available_experiences: [{
    name: "experiences/carbon", surface_config: { client_model_enum_name: "MODEL_CARBON" },
    model: {
      model_name: "models/Gemini-4-Carbon", display_name: "Carbon", input_token_limit: 1048576,
      agy_supported_mime_types: ["image/png", "application/pdf"], supported_features: [2, "AUDIO_INPUT"],
      supported_thinking_levels: ["2", 4, 6], supports_adaptive_thinking: true,
      generation_config: { max_output_tokens: 65536, thinking_config: { thinking_level: 3, thinking_budget: 0, include_thoughts: false } },
    },
  }],
  userTier: "config-tier",
  availableModels: [{ modelId: "gemini-disabled", disabled: true }],
  modelToExperience: { "models/gemini-4-carbon": "experiences/other", "gemini-disabled": "experiences/disabled" },
}

const ccpaCatalog = {
  models: {
    "Gemini-4-Carbon": {
      model: "MODEL_CARBON", display_name: "Carbon", maxTokens: "1048576", max_output_tokens: 65536,
      supported_mime_types: { "image/png": true, "audio/wav": false, "application/pdf": true },
      thinking_level: 6, supportsAdaptiveThinking: true,
    },
    "gemini-4-carbon-high": { model: "MODEL_CARBON_HIGH", maxOutputTokens: 32768 },
    "gemini-4-carbon-low": { model: "MODEL_CARBON_LOW", authorized: false, maxOutputTokens: 32768 },
    "gemini-hidden": { model: "MODEL_HIDDEN", visibility: "INTERNAL" },
  },
  groupedModels: { "gemini-4-carbon": { supportedThinkingLevels: [{ thinkingSuffix: "high" }, { thinkingSuffix: "low" }] } },
  deprecatedModelIds: { "Gemini-Old": { newModelId: "Gemini-4-Carbon", newModelEnum: "MODEL_CARBON" } },
  webSearchModelIds: ["Gemini-4-Carbon", "gemini-hidden"],
}

let server: ReturnType<typeof Bun.serve>
let deps: Deps
let requests: { path: string; method: string; headers: Headers; body: unknown }[]
let route: (path: string) => Response | Promise<Response>

function reply(path: string) {
  if (path === configPath) return Response.json(aicodeConfig)
  if (path === licensesPath) return Response.json({ licenses: [{ user_tier: "" }, { userTier: "licensed-tier" }], userTier: "top-tier" })
  if (path === ccpaPath) return Response.json(ccpaCatalog)
  return new Response(null, { status: 404 })
}

function runDiscovery(options?: { preferAICode?: boolean; signal?: AbortSignal }, scoped?: TokenManager["aicode"]) {
  const manager: TokenManager = {
    aicode: scoped ?? (async () => ({ ok: true, token: "aicode-access" })),
    broad: async () => account.access,
    retryBroad: async () => { throw new Error("Unexpected 401 retry") },
    invalidate() {},
  }
  return discover(deps, manager, async () => account, async () => { throw new Error("Unexpected save") }, account.accountId, options)
}

beforeEach(async () => {
  requests = []
  route = reply
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const { pathname } = new URL(request.url)
    requests.push({ path: pathname, method: request.method, headers: request.headers, body: request.body ? await request.json() : undefined })
    return route(pathname)
  } })
  deps = {
    fetch: (input, init) => {
      if (new URL(String(input)).origin !== server.url.origin) throw new Error("Expected a loopback URL")
      return fetch(input, init)
    },
    now: () => 1_800_000_000_000, oauthClientId: "fixture-client", oauthClientSecret: "",
    authURL: server.url.href, tokenURL: server.url.href, userInfoURL: server.url.href,
    ccpaBase: server.url.origin, ccpaProdBase: server.url.origin, aicodeBase: server.url.origin,
    userAgent: userAgentOf(), stateDir: await mkdtemp(path.join(tmpdir(), "agy-discovery-")),
  }
})

afterEach(async () => {
  await server.stop(true)
  await rm(stateFile(deps.stateDir, account.accountId), { force: true })
  await rmdir(deps.stateDir)
})

test.each(["aicode", "ccpa"] as const)("%s discovery preserves different concrete variant output limits", async (source) => {
  route = (path) => {
    if (path === configPath) return Response.json({ availableModels: [
      { modelId: "claude-sonnet-low", baseModelId: "claude-sonnet", outputTokenLimit: 1024 },
      { modelId: "claude-sonnet-high", baseModelId: "claude-sonnet", generationConfig: { maxOutputTokens: 8192 } },
      { modelId: "claude-hidden", outputTokenLimit: 2048, disabled: true },
    ] })
    if (path === ccpaPath) return Response.json({ models: {
      "claude-sonnet-low": { maxOutputTokens: 1024 }, "claude-sonnet-high": { maxOutputTokens: 8192 },
      "claude-hidden": { maxOutputTokens: 2048, disabled: true },
    } })
    return reply(path)
  }
  expect((await runDiscovery({ preferAICode: source === "aicode" })).outputLimits).toEqual({
    "claude-sonnet-low": 1024, "claude-sonnet-high": 8192,
  })
})

test("CCPA discovery never promotes an unverified current tier to a paid tier", async () => {
  const auth = { ...account, metadata: { currentTier: "g1-pro-tier" } }
  const { discoverCCPAWithAccess } = await import("../src/models/discovery")
  const result = await discoverCCPAWithAccess(deps, auth)
  expect(result.paidTierVerified).not.toBe(true)
})

test("AICode license-paid tier is marked verified but an unknown config tier is not", async () => {
  route = (path) => path === licensesPath ? Response.json({ licenses: [{ userTier: "g1-pro-tier" }] }) : reply(path)
  expect(await runDiscovery()).toMatchObject({ userTier: "g1-pro-tier", paidTierVerified: true })
  route = (path) => path === licensesPath ? Response.json({ licenses: [] }) : reply(path)
  expect((await runDiscovery()).paidTierVerified).not.toBe(true)
})

test("in-band account denial prevents licenses and remains stopped for later discovery", async () => {
  route = () => Response.json({ ...aicodeConfig, error: { status: "PERMISSION_DENIED", message: "private-denial", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "TOS_VIOLATION" }] } })
  await expect(runDiscovery()).rejects.toThrow()
  expect((await readState(deps.stateDir, account.accountId)).accountStop).toBeDefined()
  route = reply
  await expect(runDiscovery()).rejects.toThrow()
  expect(requests.map(({ path }) => path)).toEqual([configPath])
})

test("AICode config decodes experience models and fetches the primary license tier", async () => {
  const config = await fetchAICodeConfig(deps, "aicode-access", "quota-project")

  expect(config.userTier).toBe("licensed-tier")
  expect(config.models).toContainEqual(expect.objectContaining({
    modelId: "gemini-4-carbon", displayName: "Carbon", clientModelEnumName: "MODEL_CARBON",
    inputTokenLimit: 1048576, supportedThinkingLevels: ["LOW", "HIGH", "XHIGH"],
    supportsAdaptiveThinking: true, supportedFeatures: ["IMAGE_OUTPUT", "AUDIO_INPUT"],
    generationConfig: { maxOutputTokens: 65536, thinkingLevel: "MEDIUM", thinkingBudget: 0, includeThoughts: false },
  }))
  expect(config.experiences).toEqual({ "gemini-4-carbon": "experiences/carbon", model_carbon: "experiences/carbon" })
  expect(requests.map(({ path, method }) => ({ path, method }))).toEqual([
    { path: configPath, method: "GET" }, { path: licensesPath, method: "GET" },
  ])
  for (const { headers } of requests) {
    expect(headers.get("Authorization")).toBe("Bearer aicode-access")
    expect(headers.get("User-Agent")).toBe(userAgentOf())
    expect(headers.get("X-Goog-Api-Client")).toBeNull()
    expect(headers.get("X-Goog-User-Project")).toBe("quota-project")
  }
})

test("AICode keeps config-tier when a valid license reply has no tier", async () => {
  route = (path) => path === licensesPath ? Response.json({ licenses: [] }) : reply(path)
  expect((await fetchAICodeConfig(deps, "aicode-access", "")).userTier).toBe("config-tier")
  expect(requests.every(({ headers }) => !headers.has("X-Goog-User-Project"))).toBe(true)
})

test("CCPA posts the project and parses ModelDetails, groups, and web search IDs", async () => {
  const result = await fetchCCPAAvailableModels(deps, "broad-access", "auth-project")

  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ path: ccpaPath, method: "POST", body: { project: "auth-project" } })
  expect(requests[0].headers.get("Authorization")).toBe("Bearer broad-access")
  expect(requests[0].headers.get("User-Agent")).toBe(userAgentOf())
  expect(result.entries["gemini-4-carbon"]).toMatchObject({
    displayName: "Carbon", inputTokenLimit: 1048576, outputTokenLimit: 65536, enumName: "MODEL_CARBON",
    thinkingLevels: ["max"], inputModalities: ["image", "document"], supportsAdaptiveThinking: true,
  })
  expect(result.webSearchModelIds).toEqual(["gemini-4-carbon"])
  const models = catalogFromCCPA(result)
  expect(Object.keys(models)).toEqual(["gemini-4-carbon"])
  expect(models["gemini-4-carbon"].variants).toEqual({ max: { thinkingLevel: "max" }, high: { thinkingLevel: "high" } })
})

test.each(["", "outside-of-project", "default-cli-project", "agy-sobi-project"])("CCPA omits the empty or local project %j", async (project) => {
  await fetchCCPAAvailableModels(deps, "broad-access", project)
  expect(requests[0].body).toEqual({})
})

test("AICode discovery preserves model enums and experience mappings without a broad request", async () => {
  const result = await runDiscovery()

  expect(result.source).toBe("aicode")
  expect(result.models).toEqual({ "gemini-4-carbon": expect.objectContaining({
    limit: { context: 1048576, output: 65536 },
    modalities: { input: ["text", "image", "document", "audio"], output: ["text", "image"] },
  }) })
  expect(result.modelEnums).toEqual({ "gemini-4-carbon": "MODEL_CARBON" })
  expect(result.experiences).toEqual({ "gemini-4-carbon": "experiences/carbon", model_carbon: "experiences/carbon" })
  expect(requests.map(({ path }) => path)).toEqual([configPath, licensesPath])
  expect(requests[0].headers.get("X-Goog-User-Project")).toBe("quota-project")
})

test("a sparse AICode experience cannot erase a directly advertised model's details or enum", async () => {
  route = (path) => path === configPath ? Response.json({
    availableModels: [{ modelId: "carbon", clientModelEnumName: "MODEL_CARBON",
      outputTokenLimit: 1024, inputTokenLimit: 4096, displayName: "Carbon", supportedFeatures: ["IMAGE_INPUT"] }],
    availableExperiences: [{ name: "experiences/carbon", clientModelEnumName: "MODEL_CARBON_ROUTE", model: { modelId: "carbon" } }],
  }) : reply(path)
  const result = await runDiscovery()
  expect(result.models.carbon).toMatchObject({ name: "Carbon", limit: { context: 4096, output: 1024 }, modalities: { input: ["text", "image"] } })
  expect(result.modelEnums.carbon).toBe("MODEL_CARBON")
})

test("an exact experience model ID outranks an earlier base-model alias", async () => {
  route = (path) => path === configPath ? Response.json({
    availableExperiences: [
      { name: "experiences/carbon-high", model: { modelId: "carbon-high", baseModelId: "carbon" } },
      { name: "experiences/carbon", model: { modelId: "carbon" } },
    ],
  }) : reply(path)
  const result = await runDiscovery()
  expect(result.experiences).toEqual({ "carbon-high": "experiences/carbon-high", carbon: "experiences/carbon" })
})

test.each(["cooldown", "scope-missing"] as const)("known AICode %s selects CCPA and retains deprecated aliases", async (reason) => {
  const result = await runDiscovery({}, async () => ({ ok: false, reason, until: 1_900_000_000_000 }))

  expect(result.source).toBe("ccpa")
  expect(result.reroutes).toEqual({ "gemini-old": "gemini-4-carbon" })
  expect(result.modelEnums).toEqual({
    "gemini-4-carbon": "MODEL_CARBON", "gemini-4-carbon-high": "MODEL_CARBON_HIGH", "gemini-old": "MODEL_CARBON",
  })
  expect(requests.map(({ path }) => path)).toEqual([ccpaPath])
  expect(requests[0].body).toEqual({ project: "quota-project" })
})

test("unimplemented AICode config can select CCPA without asking for licenses", async () => {
  route = (path) => path === configPath ? new Response(null, { status: 501 }) : reply(path)
  expect((await runDiscovery()).source).toBe("ccpa")
  expect(requests.map(({ path }) => path)).toEqual([configPath, ccpaPath])
})

test.each([401, 403, 429, 500])("HTTP %i from AICode does not trigger any other request", async (status) => {
  route = () => new Response("response-must-not-echo", { status })
  const result = runDiscovery()
  await expect(result).rejects.toThrow()
  await expect(result).rejects.not.toThrow("response-must-not-echo")
  expect(requests.map(({ path }) => path)).toEqual([configPath])
})

test.each([200, 404, 501])("structured permission denial takes precedence over HTTP %i", async (status) => {
  route = () => Response.json({ error: { code: 7, status: "PERMISSION_DENIED" } }, { status })
  await expect(runDiscovery()).rejects.toThrow()
  expect(requests.map(({ path }) => path)).toEqual([configPath])
  expect((await readState(deps.stateDir, account.accountId)).accountStop).toBeUndefined()
})

test("an OAuth challenge prevents interpreting an empty HTTP 404 as route unavailability", async () => {
  route = (path) => path === configPath
    ? new Response(null, { status: 404, headers: { "WWW-Authenticate": 'Bearer error="insufficient_scope"' } })
    : reply(path)
  await expect(runDiscovery()).rejects.toThrow()
  expect(requests.map(({ path }) => path)).toEqual([configPath])
})

test("a denial from licenses does not restart discovery on CCPA", async () => {
  route = (path) => path === licensesPath ? new Response(null, { status: 403 }) : reply(path)
  await expect(runDiscovery()).rejects.toThrow()
  expect(requests.map(({ path }) => path)).toEqual([configPath, licensesPath])
})

test("explicitly denied catalogs stay empty and do not trigger a licenses or CCPA request", async () => {
  route = () => Response.json({ availableModels: [{ modelId: "hidden", enabled: false }, { modelId: "HIDDEN" }] })
  expect(await runDiscovery()).toMatchObject({ models: {}, modelEnums: {}, source: "aicode" })
  expect(requests.map(({ path }) => path)).toEqual([configPath])
})

test("a failed scoped grant is not treated as known scope unavailability", async () => {
  await expect(runDiscovery({}, async () => { throw new Error("Grant refused") })).rejects.toThrow("Grant refused")
  expect(requests).toHaveLength(0)
})

test("an abort during AICode config prevents licenses and route fallback", async () => {
  const { promise: reached, resolve } = Promise.withResolvers<void>()
  const { promise: resume, resolve: release } = Promise.withResolvers<void>()
  const controller = new AbortController()
  route = async (path) => {
    if (path !== configPath) return reply(path)
    resolve()
    await resume
    return reply(path)
  }
  const result = runDiscovery({ signal: controller.signal })
  try {
    await Promise.race([reached, result])
    controller.abort()
    await expect(result).rejects.toThrow()
    expect(requests.map(({ path }) => path)).toEqual([configPath])
  } finally {
    release()
  }
})

test("non-JSON config is rejected without a second request", async () => {
  route = () => new Response("not JSON")
  await expect(fetchAICodeConfig(deps, "aicode-access", "")).rejects.toThrow()
  expect(requests.map(({ path }) => path)).toEqual([configPath])
})

test.each([configPath, licensesPath])("%s rejects streamed responses above 8 MiB", async (oversizedPath) => {
  route = (path) => path === oversizedPath
    ? new Response(new ReadableStream({ start(stream) {
        stream.enqueue(new TextEncoder().encode(`{"ignored":"${"x".repeat(8 * 1024 * 1024)}"}`))
        stream.close()
      } }))
    : reply(path)
  const fetchCatalog = oversizedPath === configPath ? fetchAICodeConfig : fetchAICodeLicenses
  await expect(fetchCatalog(deps, "aicode-access", "")).rejects.toThrow("8 MiB")
  expect(requests.map(({ path }) => path)).toEqual([oversizedPath])
})

test("discovery records variantModels for collapsed thinking variants on AICode and CCPA", async () => {
  route = (path) => {
    if (path === configPath) {
      return Response.json({
        availableExperiences: [
          { name: "exp-low", model: { modelId: "gemini-4-carbon-low", baseModelId: "gemini-4-carbon", clientModelEnumName: "M_LOW", inputTokenLimit: 1000, outputTokenLimit: 500 } },
          { name: "exp-high", model: { modelId: "gemini-4-carbon-high", baseModelId: "gemini-4-carbon", clientModelEnumName: "M_HIGH", inputTokenLimit: 1000, outputTokenLimit: 500 } },
        ],
      })
    }
    if (path === licensesPath) return Response.json({ licenses: [{ userTier: "g1-pro-tier" }] })
    if (path === ccpaPath) {
      return Response.json({
        models: {
          "gemini-3.1-pro-low": { model: "M36", maxTokens: 1000, maxOutputTokens: 500 },
          "gemini-3.1-pro-high": { model: "M37", maxTokens: 1000, maxOutputTokens: 500 },
        },
        groupedModels: {
          "gemini-3.1-pro": { supportedThinkingLevels: [{ thinkingSuffix: "low" }, { thinkingSuffix: "high" }] },
        },
      })
    }
    return new Response(null, { status: 404 })
  }
  const aicodeResult = await runDiscovery()
  expect(aicodeResult.variantModels).toEqual({
    "gemini-4-carbon": { low: "gemini-4-carbon-low", high: "gemini-4-carbon-high" },
  })
  expect(aicodeResult.experiences["gemini-4-carbon-high"]).toBe("exp-high")
  expect(aicodeResult.modelEnums["gemini-4-carbon-high"]).toBe("M_HIGH")

  const ccpaResult = await runDiscovery({ preferAICode: false })
  expect(ccpaResult.variantModels).toEqual({
    "gemini-3.1-pro": { low: "gemini-3.1-pro-low", high: "gemini-3.1-pro-high" },
  })
  expect(ccpaResult.modelEnums["gemini-3.1-pro-high"]).toBe("M37")
})

test("Gemini families honor group limits, disabled targets and explicit aliases", async () => {
  const group = { supportedThinkingLevels: [{ thinkingSuffix: "high" }, { thinkingSuffix: "low" }] }
  route = () => Response.json({ models: {
    "gemini-a-high": { maxOutputTokens: 0 }, "gemini-a-low": { maxOutputTokens: 300 }, "gemini-a-xhigh": { maxOutputTokens: 400 },
    "gemini-b-high": { maxOutputTokens: 0 }, "gemini-c-high": {}, "gemini-c": { authorized: false },
    "gemini-d-high": {}, "gemini-e-low": {}, "gemini-f-tiered": {}, "gemini-g-tiered-high": {},
    "gemini-other": {}, "gemini-blocked": { disabled: true },
  }, groupedModels: { "gemini-a": group, "gemini-b": group },
  deprecatedModelReroutes: { "gemini-d": "gemini-other", "gemini-e": "gemini-blocked" } })
  const { models, variantModels, reroutes } = await runDiscovery({ preferAICode: false })
  expect(variantModels).toEqual({ "gemini-a": { low: "gemini-a-low" }, "gemini-f": { tiered: "gemini-f-tiered" } })
  expect(models["gemini-a"].variants).toEqual({ low: { thinkingLevel: "low" } })
  expect(models["gemini-a"].former).toEqual(["gemini-a-low"])
  for (const id of ["gemini-b", "gemini-c", "gemini-d", "gemini-e", "gemini-g-tiered"]) expect(models[id]).toBeUndefined()
  for (const id of ["gemini-a-high", "gemini-a-xhigh", "gemini-b-high", "gemini-d-high", "gemini-e-low"]) expect(models[id]).toBeDefined()
  expect(reroutes).toEqual({ "gemini-d": "gemini-other" })
  expect(models["gemini-other"].former).toContain("gemini-d")
})

test("AICode singleton and mixed enum families use deterministic default metadata and concrete levels", async () => {
  route = (path) => path === configPath ? Response.json({ availableModels: [
    { modelId: "gemini-one-low", outputTokenLimit: 1024 },
    { modelId: "gemini-new-medium", outputTokenLimit: 1000, clientModelEnumName: "M_MED" },
    { modelId: "gemini-new-high", outputTokenLimit: 2000, supportedThinkingLevels: ["MINIMAL"] },
  ] }) : reply(path)
  const catalog = await runDiscovery()
  expect(catalog.models["gemini-one"].former).toEqual(["gemini-one-low"])
  expect(catalog.models["gemini-new"].limit.output).toBe(2000)
  expect(Object.keys(catalog.models["gemini-new"].variants)).toEqual(["medium", "high"])
  expect(catalog.variantModels?.["gemini-new"].high).toBe("gemini-new-high")
})

test("search capability follows the selected default and explicit false wins over generic Gemini hints", async () => {
  route = () => Response.json({ models: {
    "gemini-test-low": {}, "gemini-test-high": { supports_web_search: false }, "gemini-new-high": {},
    "gemini-nano-banana-3": {}, "gemini-native": {}, "gemini-native-low": { maxOutputTokens: 1000 },
  }, webSearchModelIds: ["gemini-test-high"] })
  const result = await runDiscovery({ preferAICode: false })
  expect(result.searchDisabled).toEqual(["gemini-test-high"])
  expect(result.models["gemini-test"].searches).toBe(false)
  expect(result.models["gemini-new"].searches).toBe(true)
  expect(result.models["gemini-nano-banana-3"].modalities.output).toContain("image")
  expect(result.nativeFamilies).toEqual(["gemini-native"])
})

test("wrapped in-band discovery denials cannot replace the cached catalog or trigger a second route", async () => {
  route = () => Response.json({ response: { error: { code: 403, message: "denied" } }, availableModels: [{ modelId: "gemini-fake" }] })
  await expect(runDiscovery()).rejects.toThrow("upstream error")
  expect(requests).toHaveLength(1)
})
