export const CPA_V8140_BASELINE = {
  release: "8.1.40",
  sourceTag: "d7cf8b619c3f817540e4b9ec5761bf1eec1cf7b2",
  ccpa: {
    host: "daily-cloudcode-pa.googleapis.com",
    generate: { path: "/v1internal:generateContent", query: {} },
    stream: { path: "/v1internal:streamGenerateContent", query: { alt: "sse" } },
    countTokens: { path: "/v1internal:countTokens", query: {} },
  },
  aicode: {
    host: "aicode.googleapis.com",
    generate: { path: "/v1alpha:generateContent", query: {} },
    stream: { path: "/v1alpha:streamGenerateContent", query: { alt: "sse" } },
  },
  oauth: {
    host: "oauth2.googleapis.com",
    token: { path: "/token", query: {} },
    refresh: {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      grantType: "refresh_token",
      requiredFields: ["client_id", "grant_type", "refresh_token", "scope"],
      scope: "https://www.googleapis.com/auth/cloud-platform https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/aicode https://www.googleapis.com/auth/cclog https://www.googleapis.com/auth/experimentsandconfigs",
    },
  },
  discovery: {
    host: "daily-cloudcode-pa.googleapis.com",
    loadCodeAssist: {
      method: "POST",
      path: "/v1internal:loadCodeAssist",
      query: {},
      body: { metadata: { ideType: "ANTIGRAVITY" }, mode: "FULL_ELIGIBILITY_CHECK" },
    },
    onboardUser: {
      method: "POST",
      path: "/v1internal:onboardUser",
      query: {},
      body: { tierId: "fixture-tier", metadata: { ideType: "ANTIGRAVITY" } },
    },
  },
  headers: {
    required: ["authorization", "content-type", "user-agent"],
    generationContentType: "application/json",
    userAgent: "antigravity/hub/2.40.0 (aidev_client; os_type=darwin; arch=arm64; cl=1042482837)",
    accountTrackHeader: "x-aicode-account-track",
    accountTrack: "consumer",
    bunFetchAccept: "*/*",
  },
  replay: {
    functionCall: { id: "function-1", name: "lookup", args: { query: "q" } },
    serverToolCall: { id: "server-1", name: "google_search" },
    functionSignature: "function-signature",
    serverToolSignature: "server-tool-signature",
    fallbackSignature: "skip_thought_signature_validator",
  },
  body: {
    claude56: {
      schema: { type: "object", properties: { answer: { type: "string" } }, required: ["answer"] },
      instruction: "You must format your entire response as valid JSON that conforms strictly to the following JSON schema:\nJSON Schema:\n{\"type\":\"object\",\"properties\":{\"answer\":{\"type\":\"string\"}},\"required\":[\"answer\"]}\nDo not include any explanations, markdown code blocks (such as ```json), or any text outside of the JSON object.",
    },
    ccpa: {
      model: "claude-fixture",
      project: "test-quota-project",
      userAgent: "antigravity",
      requestType: "agent",
      maxOutputTokens: 4096,
      toolMode: "VALIDATED",
      contents: [{ role: "user", parts: [{ text: "Synthetic test: add two numbers." }] }],
      systemInstruction: { role: "user", parts: [{ text: "Synthetic protocol fixture." }] },
      tools: [{ functionDeclarations: [{ name: "add", parameters: {
        type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"],
      } }] }],
    },
    aicode: {
      experience: "fixture-experience",
      entitlement: { userTier: "g1-pro-tier" },
      maxOutputTokens: 4096,
      contents: [{ role: "user", parts: [{ text: "Synthetic test: add two numbers." }] }],
      systemInstruction: { role: "user", parts: [{ text: "Synthetic protocol fixture." }] },
      tools: [{ functionDeclarations: [{ name: "add", parameters: {
        type: "object", properties: { a: { type: "number" }, b: { type: "number" } }, required: ["a", "b"],
      } }] }],
    },
    countTokensModel: "models/claude-fixture",
  },
} as const
