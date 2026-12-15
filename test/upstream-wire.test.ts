import { expect, test } from "bun:test"
import { captureUpstreamRequests } from "./fixtures/wire"
import { CCPA_API_VERSION } from "../src/constants"

test("the real loader emits CPA model IDs, a verified entitlement and countTokens on CCPA", async () => {
  const capture = await captureUpstreamRequests()
  const ccpa = capture.requests.find((r) => r.scenario === "default-ccpa-generation" && r.path.endsWith(":generateContent"))!
  expect(ccpa.path).toBe(`/${CCPA_API_VERSION}:generateContent`)
  const broad = ccpa.body as any
  expect(broad.model).toBe("claude-fixture")
  expect(broad.request.labels.model_enum).toBe("MODEL_CLAUDE_FIXTURE")
  expect(broad.requestId).toMatch(/^agent\/[0-9a-f-]+\/\d+\/[0-9a-f-]+\/\d+$/)
  expect(broad.request.sessionId).toMatch(/^-?\d+$/)
  expect(broad.request.generationConfig.maxOutputTokens).toBe(4096)
  expect(broad.request.toolConfig.functionCallingConfig.mode).toBe("VALIDATED")
  expect(broad.enabledCreditTypes).toBeUndefined()
  const ai = capture.requests.find((r) => r.scenario === "explicit-aicode-generation" && r.path.endsWith(":generateContent"))!.body as any
  expect(ai.request).toBeUndefined()
  expect(ai.model).toBeUndefined()
  expect(ai.aicode).toEqual({ experience: "fixture-experience" })
  expect(ai.entitlement).toEqual({ userTier: "g1-pro-tier" })
  expect(ai.toolConfig?.functionCallingConfig?.mode).not.toBe("VALIDATED")
  const stream = capture.requests.find((r) => r.scenario === "default-ccpa-stream")!
  expect(stream.path).toBe(`/${CCPA_API_VERSION}:streamGenerateContent?alt=sse`)
  const count = capture.requests.filter((r) => r.scenario === "count-tokens-with-aicode-enabled")
  expect(count).toHaveLength(1)
  expect(count[0].path).toBe(`/${CCPA_API_VERSION}:countTokens`)
  expect((count[0].body as any).request.model).toBe("models/claude-fixture")
  const pluginUA = "antigravity/hub/2.40.0 (aidev_client; os_type=darwin; arch=arm64; cl=1042482837)"
  expect(capture.requests.find((r) => r.path === "/token")?.headers["user-agent"]).toBe(`Bun/${Bun.version}`)
  for (const request of capture.requests) {
    if (request.path === "/token") {
      expect(request.headers["user-agent"]).toBe((request.body as any).scope ? pluginUA : `Bun/${Bun.version}`)
    }
    if (request.path.includes("/v1internal") || request.path.includes("/v1alpha")) {
      expect(request.headers["user-agent"]).toBe(pluginUA)
    }
    if (request.path.includes(":generateContent") || request.path.includes(":countTokens")) {
      expect(request.method).toBe("POST")
      expect(request.headers["content-type"]).toBe("application/json")
      expect(request.headers.authorization).toMatch(/^Bearer /)
      expect(request.headers["user-agent"]).toBe(pluginUA)
      expect(Object.keys(request.headers).filter((key) => key.toLowerCase() === "user-agent")).toHaveLength(1)
      expect((request.body as any).userAgent).toBe(["default-ccpa-generation", "default-ccpa-stream"].includes(request.scenario) ? "antigravity" : undefined)
    }
    expect(Object.keys(request.headers).some((key) => key.startsWith("x-magpie-"))).toBe(false)
  }
})
