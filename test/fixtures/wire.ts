import { CCPA_API_VERSION } from "../../src/constants"
import { loadCodeAssist, onboardUser } from "../../src/auth/oauth"
import { refreshTokensForMetadata } from "../../src/auth/token"
import { userAgentOf } from "../../src/deps"
import { seedModels } from "../../src/models/seed"
import { createPlugin } from "../../src/plugin"
import { updateState } from "../../src/storage/state"
import { accountId, provider, quotaFixture, start } from "./quota"

export async function captureUpstreamRequests() {
  const fixture = await quotaFixture({ useAICode: false })
  fixture.deps.userAgent = userAgentOf()
  fixture.setAuth({ expires: 0, metadata: { paidTier: "g1-pro-tier", oauth_client: "unified" } })
  let scenario = ""
  const requests: { scenario: string; method: string; path: string; upstreamHost: string; headers: Record<string, string>; body: unknown }[] = []
  const targetHosts: string[] = []
  fixture.handle(async (request, path) => {
    const headers = Object.fromEntries(request.headers)
    if (headers.authorization) headers.authorization = "Bearer (synthetic token redacted)"
    headers.host = "(loopback capture server)"
    const raw = await request.text()
    let body: unknown = raw
    try { body = JSON.parse(raw) } catch {
      const form = new URLSearchParams(raw)
      for (const key of ["client_id", "client_secret", "refresh_token", "code", "code_verifier"]) {
        if (form.has(key)) form.set(key, "(synthetic value redacted)")
      }
      body = Object.fromEntries(form)
    }
    requests.push({ scenario, method: request.method, path: path + new URL(request.url).search, upstreamHost: targetHosts.shift() ?? new URL(request.url).hostname, headers, body })
    if (path.endsWith(":generateContent")) return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "Synthetic reply" }] }, finishReason: "STOP" }] })
    if (path.endsWith(":countTokens")) return Response.json({ totalTokens: 7 })
    if (path.endsWith(":loadCodeAssist")) return Response.json({ cloudaicompanionProject: "test-quota-project", paidTier: { id: "g1-pro-tier" } })
    if (path.endsWith(":onboardUser")) return Response.json({ done: true, response: { cloudaicompanionProject: "onboarded-project" } })
    return fixture.reply(path)
  })
  const loopbackOrigin = new URL(fixture.deps.tokenURL).origin
  const loopbackFetch = fixture.deps.fetch
  fixture.deps = {
    ...fixture.deps,
    ccpaBase: "https://daily-cloudcode-pa.googleapis.com",
    aicodeBase: "https://aicode.googleapis.com",
    tokenURL: "https://oauth2.googleapis.com/token",
    fetch: (input, init) => {
      const url = new URL(String(input))
      if (["daily-cloudcode-pa.googleapis.com", "aicode.googleapis.com", "oauth2.googleapis.com"].includes(url.hostname)) {
        targetHosts.push(url.hostname)
        return loopbackFetch(`${loopbackOrigin}${url.pathname}${url.search}`, init)
      }
      return loopbackFetch(input, init)
    },
  }
  const template = Object.values(seedModels())[0]
  await updateState(fixture.directory, accountId, () => ({ model: {
    project: "test-quota-project",
    source: "aicode", fetchedAt: start, paidTierVerified: true, userTier: "g1-pro-tier",
    models: { "claude-fixture": { ...template, id: "claude-fixture", limit: { context: 200000, output: 4096 } } },
    modelEnums: { "claude-fixture": "MODEL_CLAUDE_FIXTURE" }, outputLimits: { "claude-fixture": 4096 }, reroutes: {},
    experiences: { "claude-fixture": "fixture-experience" },
  } }))
  const options: Record<string, boolean | undefined> = {}
  const hooks = createPlugin({ directory: fixture.directory, client: fixture.client, magpie: {
    cardActions: true, option: (_id: string, key: string) => options[key],
  } }, fixture.deps)
  const loader = await hooks.auth.loader(fixture.getAuth, provider)
  const body = { contents: [{ role: "user", parts: [{ text: "Synthetic test: add two numbers." }] }],
    systemInstruction: { role: "user", parts: [{ text: "Synthetic protocol fixture." }] },
    tools: [{ functionDeclarations: [{ name: "add", parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"] } }] }],
    generationConfig: { maxOutputTokens: 8192 },
  }
  const generate = (action: string) => loader.fetch(`https://gateway.invalid/models/claude-fixture:${action}`, {
    method: "POST", headers: { ["x" + "-magpie-session"]: "synthetic-session" }, body: JSON.stringify(body),
  })
  try {
    scenario = "oauth-refresh"
    await refreshTokensForMetadata(fixture.deps, "dummy-refresh", { oauth_client: "unified" }, { scope: [
      "https://www.googleapis.com/auth/cloud-platform", "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile", "https://www.googleapis.com/auth/aicode",
      "https://www.googleapis.com/auth/cclog", "https://www.googleapis.com/auth/experimentsandconfigs",
    ].join(" ") })
    fixture.setAuth({ access: "dummy-broad", expires: start + 3_600_000 })
    scenario = "default-ccpa-generation"
    await (await generate("generateContent")).text()
    fixture.deps.useAICode = true
    scenario = "explicit-aicode-generation"
    await (await generate("generateContent")).text()
    scenario = "explicit-aicode-stream"
    await (await generate("streamGenerateContent")).text()
    scenario = "default-ccpa-stream"
    fixture.deps.useAICode = false
    await (await generate("streamGenerateContent")).text()
    scenario = "claude56-structured-schema"
    const structured = { ...body,
      generationConfig: { maxOutputTokens: 8192, responseMimeType: "application/json", responseJsonSchema: {
        type: "object", properties: { answer: { type: "string" } }, required: ["answer"],
      } },
      toolConfig: { functionCallingConfig: { mode: "VALIDATED" } },
    }
    await (await loader.fetch("https://gateway.invalid/models/claude-sonnet-5-6:generateContent", {
      method: "POST", headers: { ["x" + "-magpie-session"]: "synthetic-schema-session" }, body: JSON.stringify(structured),
    })).text()
    fixture.deps.useAICode = true
    scenario = "count-tokens-with-aicode-enabled"
    await (await generate("countTokens")).text()
    scenario = "load-code-assist"
    await loadCodeAssist(fixture.deps, "dummy-access", undefined, undefined, { oauth_client: "unified" })
    scenario = "onboard-user"
    await onboardUser(fixture.deps, "dummy-access", "fixture-tier", undefined, { oauth_client: "unified" })
    scenario = "explicit-quota-refresh"
    await hooks.auth.action(fixture.getAuth, provider, { id: "refresh-quota" })
    await hooks.auth.usage(fixture.getAuth, provider)
    scenario = "confirmed-synthetic-reset"
    await hooks.auth.action(fixture.getAuth, provider, { id: "reset" })
    return {
      evidence: "Local loopback capture using the real plugin loader and Bun fetch, not a live Google request or a TLS capture.",
      runtime: `Bun ${Bun.version}`,
      ccpaVersion: CCPA_API_VERSION,
      requests,
    }
  } finally { await fixture.dispose() }
}
