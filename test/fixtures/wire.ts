import { CCPA_API_VERSION } from "../../src/constants"
import { userAgentOf } from "../../src/deps"
import { seedModels } from "../../src/models/seed"
import { createPlugin } from "../../src/plugin"
import { updateState } from "../../src/storage/state"
import { accountId, provider, quotaFixture, start } from "./quota"

export async function captureUpstreamRequests() {
  const fixture = await quotaFixture({ useAICode: false })
  fixture.deps.userAgent = userAgentOf()
  fixture.setAuth({ expires: 0, metadata: { paidTier: "g1-pro-tier" } })
  let scenario = ""
  const requests: { scenario: string; method: string; path: string; headers: Record<string, string>; body: unknown }[] = []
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
    requests.push({ scenario, method: request.method, path: path + new URL(request.url).search, headers, body })
    if (path.endsWith(":generateContent")) return Response.json({ candidates: [{ content: { role: "model", parts: [{ text: "Synthetic reply" }] }, finishReason: "STOP" }] })
    if (path.endsWith(":countTokens")) return Response.json({ totalTokens: 7 })
    return fixture.reply(path)
  })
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
    method: "POST", headers: { "x-magpie-session": "synthetic-session" }, body: JSON.stringify(body),
  })
  try {
    scenario = "default-ccpa-generation"
    await (await generate("generateContent")).text()
    fixture.deps.useAICode = true
    scenario = "explicit-aicode-generation"
    await (await generate("generateContent")).text()
    scenario = "default-ccpa-stream"
    fixture.deps.useAICode = false
    await (await generate("streamGenerateContent")).text()
    fixture.deps.useAICode = true
    scenario = "count-tokens-with-aicode-enabled"
    await (await generate("countTokens")).text()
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
