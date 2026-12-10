// Run in a fresh Bun process. All permitted Google URLs are served by the loopback fixture.
import { rm, rmdir } from "node:fs/promises"
import path from "node:path"
import { AgyPlugin } from "magpie-agy-api-auth/server"
import { seedModels } from "../../src/models/seed"
import { stateFile, updateState } from "../../src/storage/state"
import { accountId, provider, quotaFixture } from "./quota"

export async function captureBuiltStreams() {
  const fixture = await quotaFixture()
  const now = Date.now()
  fixture.setAuth({ expires: now + 3_600_000, metadata: { paidTier: "g1-pro-tier" } })
  const directory = path.join(fixture.directory, "agy-cpa-state")
  const model = "claude-fixture"
  const template = Object.values(seedModels())[0]
  const urls: string[] = []
  const samples: { mode: string; url: string; method: string; headers: Record<string, string>; body: unknown }[] = []
  const nativeFetch = globalThis.fetch
  const permitted = new Set([
    "https://oauth2.googleapis.com/token",
    "https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse",
    "https://aicode.googleapis.com/v1alpha:streamGenerateContent?alt=sse",
  ])
  let preferAICode = false
  try {
    await updateState(directory, accountId, () => ({ model: {
      project: "test-quota-project",
      source: "aicode", userTier: "g1-pro-tier", paidTierVerified: true, fetchedAt: now,
      models: { [model]: { ...template, id: model } }, outputLimits: { [model]: 4096 },
      modelEnums: { [model]: "MODEL_CLAUDE_FIXTURE" }, experiences: { [model]: "fixture-experience" }, reroutes: {},
    } }))
    fixture.handle(async (request, route) => {
      if (route === "/token") return fixture.reply(route)
      const headers = Object.fromEntries(request.headers)
      if (headers.authorization) headers.authorization = "Bearer (synthetic token redacted)"
      headers.host = "(loopback capture server)"
      samples.push({ mode: preferAICode ? "AICode explicitly enabled" : "default CCPA", url: urls.at(-1)!,
        method: request.method, headers, body: await request.json() })
      const result = { candidates: [{ content: { role: "model", parts: [{ text: "Fixture answer" }] }, finishReason: "STOP" }] }
      return new Response(`data: ${JSON.stringify(preferAICode ? result : { response: result })}\n\n`, {
        headers: { "content-type": "text/event-stream" },
      })
    })
    globalThis.fetch = Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
      const intended = new URL(input instanceof Request ? input.url : String(input))
      if (!permitted.has(intended.href)) throw new Error("Unexpected destination in offline bundle test")
      urls.push(intended.href)
      const local = new URL(intended.pathname + intended.search, fixture.deps.ccpaBase)
      if (local.protocol !== "http:" || local.hostname !== "127.0.0.1") throw new Error("Unexpected mock origin")
      return nativeFetch(local, init)
    }, nativeFetch)
    const previousUseAICode = process.env.USE_AICODE
    const contents = [{ role: "user", parts: [{ text: "Synthetic streaming protocol fixture" }] }]
    try {
      for (preferAICode of [false, true]) {
        if (preferAICode) process.env.USE_AICODE = "true"
        else delete process.env.USE_AICODE
        const plugin = await AgyPlugin({ directory: fixture.directory, client: fixture.client, magpie: { option: () => undefined } })
        const loader = await plugin.auth.loader(fixture.getAuth, provider)
        const reply = await loader.fetch(`https://gateway.invalid/models/${model}:streamGenerateContent?alt=sse`, {
          method: "POST", headers: { "x-magpie-session": "fixture-session" }, body: JSON.stringify({ contents }),
        })
        if (!reply.ok || !(await reply.text()).includes("Fixture answer")) throw new Error("Missing synthetic response")
      }
    } finally {
      if (previousUseAICode === undefined) delete process.env.USE_AICODE
      else process.env.USE_AICODE = previousUseAICode
    }
    return { runtime: Bun.version,
      evidence: "The packaged server entry constructed these URLs. The transport boundary rewrote them to 127.0.0.1 before I/O. Headers and bodies were read by the local HTTP server.",
      destinations: urls, streams: samples }
  } finally {
    globalThis.fetch = nativeFetch
    await rm(stateFile(directory, accountId), { force: true })
    await rmdir(directory)
    await fixture.dispose()
  }
}
