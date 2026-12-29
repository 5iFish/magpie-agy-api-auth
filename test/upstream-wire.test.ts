import { expect, test } from "bun:test"
import { captureUpstreamRequests } from "./fixtures/wire"
import { CPA_V8140_BASELINE as baseline } from "./fixtures/cpa-v8140-baseline"

type Captured = Awaited<ReturnType<typeof captureUpstreamRequests>>["requests"][number]

function one(requests: Captured[], scenario: string, path: string): Captured {
  const match = requests.filter((request) => request.scenario === scenario && request.path === path)
  expect(match).toHaveLength(1)
  return match[0]
}

function queryOf(path: string): Record<string, string> {
  const url = new URL(`https://fixture.invalid/${path.replace(/^\/+/, "")}`)
  return Object.fromEntries(url.searchParams)
}

function assertURL(request: Captured, host: string, expected: { path: string; query: Record<string, string> }): void {
  expect(request.upstreamHost).toBe(host)
  expect(request.path.split("?", 1)[0]).toBe(expected.path)
  expect(queryOf(request.path)).toEqual(expected.query)
}

function assertHeaders(request: Captured, accountTrack?: string): void {
  expect(request.method).toBe("POST")
  expect(request.headers.authorization).toMatch(/^Bearer /)
  expect(request.headers["content-type"]).toBe("application/json")
  expect(request.headers["user-agent"]).toBe(baseline.headers.userAgent)
  expect(request.headers.accept).toBe(baseline.headers.bunFetchAccept)
  expect(request.headers[baseline.headers.accountTrackHeader]).toBe(accountTrack)
  expect(Object.keys(request.headers).filter((key) => key.startsWith("x" + "-magpie-")).sort()).toEqual([])
}

function assertGenerationBody(body: any, mode: "ccpa" | "aicode"): void {
  const expected = baseline.body[mode]
  const request = mode === "ccpa" ? body.request : body
  expect(request.contents).toEqual(expected.contents)
  expect(request.systemInstruction).toEqual(expected.systemInstruction)
  expect(request.tools).toEqual(expected.tools)
  expect(request.generationConfig).toEqual({ maxOutputTokens: expected.maxOutputTokens })
  expect(request.labels).toBeDefined()
  expect(request.sessionId).toMatch(/^-?\d+$/)
  if (mode === "ccpa") {
    expect(Object.keys(body).sort()).toEqual(["model", "project", "request", "requestId", "requestType", "userAgent"].concat(body.enabledCreditTypes ? ["enabledCreditTypes"] : []).sort())
    expect(Object.keys(request).sort()).toEqual(["contents", "generationConfig", "labels", "sessionId", "systemInstruction", "toolConfig", "tools"].sort())
    expect(body.model).toBe(expected.model)
    expect(body.project).toBe(expected.project)
    expect(body.userAgent).toBe(expected.userAgent)
    expect(body.requestType).toBe(expected.requestType)
    expect(body.requestId).toMatch(/^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/\d+$/)
    expect(request.toolConfig).toEqual({ functionCallingConfig: { mode: expected.toolMode } })
  } else {
    expect(Object.keys(body).sort()).toEqual(["aicode", "contents", "entitlement", "generationConfig", "labels", "sessionId", "systemInstruction", "tools"].sort())
    expect(body.aicode).toEqual({ experience: expected.experience })
    expect(body.entitlement).toEqual(expected.entitlement)
    expect(body.model).toBeUndefined()
    expect(body.request).toBeUndefined()
  }
}

test("loopback requests match the explicit CLIProxyAPI v8.1.40 wire baseline", async () => {
  const capture = await captureUpstreamRequests()
  expect(baseline.release).toBe("8.1.40")
  expect(baseline.sourceTag).toBe("d7cf8b619c3f817540e4b9ec5761bf1eec1cf7b2")
  expect(capture.evidence).toContain("Local loopback capture")
  expect(capture.ccpaVersion).toBe("v1internal")

  const ccpaGenerate = one(capture.requests, "default-ccpa-generation", baseline.ccpa.generate.path)
  assertURL(ccpaGenerate, baseline.ccpa.host, baseline.ccpa.generate)
  assertHeaders(ccpaGenerate, baseline.headers.accountTrack)
  assertGenerationBody(ccpaGenerate.body, "ccpa")
  const ccpaBody = ccpaGenerate.body as any

  const stream = one(capture.requests, "default-ccpa-stream", `${baseline.ccpa.stream.path}?alt=sse`)
  assertURL(stream, baseline.ccpa.host, baseline.ccpa.stream)
  assertHeaders(stream, baseline.headers.accountTrack)
  expect((stream.body as any).request).toEqual(ccpaBody.request)

  const structured = one(capture.requests, "claude56-structured-schema", baseline.ccpa.generate.path)
  assertURL(structured, baseline.ccpa.host, baseline.ccpa.generate)
  assertHeaders(structured, baseline.headers.accountTrack)
  const structuredBody = structured.body as any
  const structuredRequest = structuredBody.request
  expect(structuredBody.model).toBe("claude-sonnet-5-6")
  expect(structuredRequest.generationConfig.responseJsonSchema).toBeUndefined()
  expect(structuredRequest.generationConfig.responseMimeType).toBeUndefined()
  expect(structuredRequest.toolConfig).toEqual({ functionCallingConfig: { mode: "AUTO" } })
  expect(structuredRequest.systemInstruction.parts.at(-1)).toEqual({ text: baseline.body.claude56.instruction })

  const count = one(capture.requests, "count-tokens-with-aicode-enabled", baseline.ccpa.countTokens.path)
  assertURL(count, baseline.ccpa.host, baseline.ccpa.countTokens)
  assertHeaders(count, baseline.headers.accountTrack)
  const countBody = count.body as any
  expect(Object.keys(countBody)).toEqual(["request"])
  expect(Object.keys(countBody.request).sort()).toEqual(["contents", "generationConfig", "model", "systemInstruction", "tools"].sort())
  expect(countBody.request.model).toBe(baseline.body.countTokensModel)
  expect(countBody.request.contents).toEqual(baseline.body.ccpa.contents)
  expect(countBody.request.systemInstruction).toEqual(baseline.body.ccpa.systemInstruction)
  expect(countBody.request.tools).toEqual(baseline.body.ccpa.tools)
  expect(countBody.request.generationConfig).toEqual({ maxOutputTokens: baseline.body.ccpa.maxOutputTokens })

  const ai = one(capture.requests, "explicit-aicode-generation", baseline.aicode.generate.path)
  assertURL(ai, baseline.aicode.host, baseline.aicode.generate)
  assertHeaders(ai)
  assertGenerationBody(ai.body, "aicode")
  const aiStream = one(capture.requests, "explicit-aicode-stream", `${baseline.aicode.stream.path}?alt=sse`)
  assertURL(aiStream, baseline.aicode.host, baseline.aicode.stream)
  assertHeaders(aiStream)
  expect(aiStream.body).toEqual(ai.body)

  const token = one(capture.requests, "oauth-refresh", baseline.oauth.token.path)
  assertURL(token, baseline.oauth.host, baseline.oauth.token)
  expect(token.method).toBe(baseline.oauth.refresh.method)
  expect(token.upstreamHost).toBe(baseline.oauth.host)
  expect(token.headers["content-type"]).toBe(baseline.oauth.refresh.contentType)
  expect(token.headers.authorization).toBeUndefined()
  expect(Object.keys(token.body as any).sort()).toEqual(baseline.oauth.refresh.requiredFields.sort())
  expect((token.body as any).grant_type).toBe(baseline.oauth.refresh.grantType)
  expect((token.body as any).scope).toBe(baseline.oauth.refresh.scope)
  expect((token.body as any).client_id).toBe("(synthetic value redacted)")
  expect((token.body as any).refresh_token).toBe("(synthetic value redacted)")

  const discovery = one(capture.requests, "load-code-assist", baseline.discovery.loadCodeAssist.path)
  assertURL(discovery, baseline.discovery.host, baseline.discovery.loadCodeAssist)
  assertHeaders(discovery, baseline.headers.accountTrack)
  expect(discovery.body).toEqual(baseline.discovery.loadCodeAssist.body)
  const onboarding = one(capture.requests, "onboard-user", baseline.discovery.onboardUser.path)
  assertURL(onboarding, baseline.discovery.host, baseline.discovery.onboardUser)
  assertHeaders(onboarding, baseline.headers.accountTrack)
  expect(onboarding.body).toEqual(baseline.discovery.onboardUser.body)
})
