import { expect, test } from "bun:test"
import { frameAICode, frameCCPA, pickRequestType, requiresV1InternalRoute, thinkingLevelOf, type FrameInput } from "../src/protocol/request"
import * as requestProtocol from "../src/protocol/request"

const gemini = {
  contents: [{ role: "user", parts: [{ text: "hello" }] }],
  systemInstruction: { parts: [{ text: "Answer briefly" }] },
  tools: [{ functionDeclarations: [{ name: "lookup" }] }],
  toolConfig: { functionCallingConfig: { mode: "AUTO" } },
  labels: { purpose: "task" }, safetySettings: [{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" }],
  generationConfig: { maxOutputTokens: 100 },
}
const logical = {
  requestType: "agent" as const,
  requestId: "agent/hello/1800000000000/trajectory-1/1",
  sessionId: "-6615550055289275125",
  labels: {
    purpose: "task", cascade_id: "hello", root_cascade_id: "hello", trajectory_id: "trajectory-1",
    request_id: "trajectory-1-0", last_step_index: "0", model_enum: "GEMINI_CARBON",
    used_claude: "false", used_claude_conservative: "false", used_non_gemini_model: "false",
  },
}
const input: FrameInput = {
  gemini, model: "gemini-4-carbon", modelEnum: "GEMINI_CARBON", project: "project-1", sessionId: "session-1",
  requestType: "agent", experience: "", userTier: "fixture-tier", credits: false, effort: "", stream: false,
  envelope: logical,
}
const expectedRequest = {
  ...gemini, systemInstruction: { role: "user", parts: [{ text: "Answer briefly" }] },
  labels: logical.labels, sessionId: logical.sessionId,
}

test("AICode emits canonical fields, the actual model ID and the logical request labels", () => {
  const { body } = frameAICode({ ...input, gemini: {
    ...gemini, request: {}, model: "wrong", sessionId: "wrong", entitlement: {}, metadata: {}, userAgent: "wrong",
  } })
  expect(body).toEqual({ ...expectedRequest, model: "gemini-4-carbon" })
})

test("ordinary AICode requests include only a verified paid entitlement, independent of credits", () => {
  for (const credits of [false, true]) {
    const { body } = frameAICode({ ...input, experience: "experience-1", verifiedUserTier: " g1-pro-tier ", credits })
    expect(body.model).toBeUndefined()
    expect(body.entitlement).toEqual({ userTier: "g1-pro-tier" })
    expect(body.aicode).toEqual({ experience: "experience-1", ...(credits ? { enabledCredits: ["GOOGLE_ONE_AI"] } : {}) })
  }
  for (const verifiedUserTier of [undefined, "", "free-tier", " FREE-TIER "]) {
    expect(frameAICode({ ...input, experience: "experience-1", credits: true, verifiedUserTier }).body.entitlement).toBeUndefined()
  }
})

test("an explicit thinking config takes precedence over effort, and level excludes budget", () => {
  function request(thinkingConfig: Record<string, unknown>) {
    return frameAICode({ ...input, effort: "low", gemini: { generationConfig: { thinkingConfig } } }).body
  }
  expect(request({ thinkingBudget: 1024 }).generationConfig).toEqual({ thinkingConfig: { thinkingBudget: 1024 } })
  expect(request({ thinkingBudget: 1024, thinkingLevel: "HIGH", includeThoughts: true }).generationConfig).toEqual({
    thinkingConfig: { thinkingLevel: "HIGH", includeThoughts: true },
  })
  expect(frameAICode({ ...input, effort: "high" }).body.generationConfig).toEqual({
    maxOutputTokens: 100, thinkingConfig: { thinkingLevel: "HIGH" },
  })
})

test("CCPA addresses the model ID and puts the enum only in labels", () => {
  expect(frameCCPA({ ...input, credits: true }).body).toEqual({
    project: "project-1", model: "gemini-4-carbon", userAgent: "antigravity", requestType: "agent",
    requestId: logical.requestId, request: expectedRequest, enabledCreditTypes: ["GOOGLE_ONE_AI"],
  })
  const { body } = frameCCPA({ ...input, project: "outside-of-project", modelEnum: "" })
  expect(body.project).toBeUndefined()
  expect(body.model).toBe("gemini-4-carbon")
  expect(body.request.labels.model_enum).toBeUndefined()
  expect(body.enabledCreditTypes).toBeUndefined()
})

test("auth, capacity and paid reframing reuse a logical request without advancing IDs or step", () => {
  const first = frameCCPA(input)
  const retry = frameCCPA({ ...input, now: 1_800_000_123_456 })
  const paid = frameAICode({ ...input, credits: true, experience: "experience-1", verifiedUserTier: "g1-pro-tier" })
  expect(retry.body.requestId).toBe(first.body.requestId)
  expect(retry.body.request).toEqual(first.body.request)
  expect(paid.body.labels).toEqual(first.body.request.labels)
  expect(paid.body.sessionId).toBe(first.body.request.sessionId)
})

test("CCPA countTokens stays a tokenizer request without agent or entitlement fields", () => {
  const count = { ...input, countTokens: true, effort: "high", credits: true, experience: "experience-1", verifiedUserTier: "g1-pro-tier" }
  expect(frameCCPA(count).body).toEqual({ request: {
    model: "models/gemini-4-carbon", contents: gemini.contents, tools: gemini.tools,
    systemInstruction: { role: "user", parts: [{ text: "Answer briefly" }] }, generationConfig: { maxOutputTokens: 100 },
  } })
  expect(frameAICode(count).body.entitlement).toBeUndefined()
})

test("effort mapping preserves xhigh/max on CCPA and detects v1internal-only routes", () => {
  expect(["minimal", "low", "medium", "high", "xhigh", "max", "", "unknown"].map((level) => thinkingLevelOf(level, "aicode")))
    .toEqual(["MINIMAL", "LOW", "MEDIUM", "HIGH", "HIGH", "HIGH", undefined, undefined])
  expect(["minimal", "low", "medium", "high", "xhigh", "max", "", "unknown"].map((level) => thinkingLevelOf(level, "ccpa")))
    .toEqual(["MINIMAL", "LOW", "MEDIUM", "HIGH", "XHIGH", "MAX", undefined, undefined])
  expect(frameCCPA({ ...input, effort: "xhigh" }).body.request.generationConfig).toEqual({
    maxOutputTokens: 100, thinkingConfig: { thinkingLevel: "XHIGH" },
  })
  expect(requiresV1InternalRoute(gemini, "high")).toBe(false)
  expect(requiresV1InternalRoute(gemini, "xhigh")).toBe(true)
  expect(requiresV1InternalRoute(gemini, "max")).toBe(true)
  expect(requiresV1InternalRoute({ generationConfig: { thinkingConfig: { thinkingLevel: "EXTRA_HIGH" } } })).toBe(true)
  expect(requiresV1InternalRoute({ generationConfig: { thinkingConfig: { thinkingLevel: 5 } } })).toBe(true)
  expect(requiresV1InternalRoute({ toolConfig: { functionCallingConfig: { mode: "VALIDATED" } } })).toBe(true)
  expect(pickRequestType("gemini-4-carbon", "high")).toBe("agent")
  expect(pickRequestType("gemini-3-pro-image-preview", "")).toBe("image_gen")
})

test("known generation limits cap output without increasing a smaller caller limit", () => {
  for (const frame of [frameAICode, frameCCPA]) {
    const generate = (generationConfig: Record<string, unknown>, maxOutputTokens?: number) => {
      const body = frame({ ...input, gemini: { generationConfig }, maxOutputTokens }).body
      return (body.request ?? body).generationConfig
    }
    expect(generate({ maxOutputTokens: 9000, temperature: 0.2 }, 4096)).toEqual({ maxOutputTokens: 4096, temperature: 0.2 })
    expect(generate({ maxOutputTokens: 100 }, 4096)).toEqual({ maxOutputTokens: 100 })
    expect(generate({}, 4096)).toEqual({ maxOutputTokens: 4096 })
    expect(generate({ maxOutputTokens: 9000 })).toEqual({ maxOutputTokens: 9000 })
  }
})

test("Claude thinking budget stays below effective output and disappears below its minimum", () => {
  function generation(limit: number | undefined, maxOutputTokens: number, thinkingBudget: number) {
    return frameCCPA({ ...input, model: "claude-sonnet-4-6", maxOutputTokens: limit, gemini: {
      generationConfig: { maxOutputTokens, thinkingConfig: { thinkingBudget, includeThoughts: true } },
    } }).body.request.generationConfig
  }
  expect(generation(4096, 8000, 8192)).toEqual({ maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 4095, includeThoughts: true } })
  expect(generation(undefined, 3000, 8192)).toEqual({ maxOutputTokens: 3000, thinkingConfig: { thinkingBudget: 2999, includeThoughts: true } })
  expect(generation(1024, 8000, 8192)).toEqual({ maxOutputTokens: 1024 })
  expect(generation(4096, 8000, -1)).toEqual({ maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: -1, includeThoughts: true } })
})

test("Claude CCPA defaults tool mode only when tools are present and no explicit mode exists", () => {
  const tools = gemini.tools
  for (const model of ["claude-sonnet-4-6", "sonnet-5-5", "fable-fixture"]) {
    const body = frameCCPA({ ...input, model, gemini: { tools } }).body.request
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "VALIDATED" } })
  }
  for (const mode of ["NONE", "AUTO", "ANY", "VALIDATED", 0, 3]) {
    const toolConfig = { functionCallingConfig: { mode, allowedFunctionNames: ["lookup"] } }
    expect(frameCCPA({ ...input, model: "claude-sonnet-4-6", gemini: { tools, toolConfig } }).body.request.toolConfig).toEqual(toolConfig)
  }
  expect(frameAICode({ ...input, model: "claude-sonnet-4-6", gemini: { tools } }).body.toolConfig).toBeUndefined()
  expect(frameCCPA({ ...input, model: "claude-sonnet-4-6", gemini: { contents: gemini.contents } }).body.request.toolConfig).toBeUndefined()
  expect(frameCCPA({ ...input, model: "claude-sonnet-5-5", gemini: {
    tools, generationConfig: { responseSchema: { type: "object", properties: { answer: { type: "string" } } } },
  } }).body.request.toolConfig).toBeUndefined()
})

test("system text is normalized without rewriting its wording or explicit safety settings", () => {
  const single = { role: "user", parts: [{ text: "\nKeep exactly.\n" }] }
  expect(frameAICode({ ...input, gemini: { systemInstruction: single, safetySettings: gemini.safetySettings } }).body.systemInstruction).toEqual(single)
  const multi = { parts: [{ text: "first" }, { text: "" }, { text: " second\n" }] }
  const body = frameCCPA({ ...input, gemini: { systemInstruction: multi, safetySettings: gemini.safetySettings } }).body.request
  expect(body.systemInstruction).toEqual({ role: "user", parts: [{ text: "first\n\n second\n" }] })
  expect(body.safetySettings).toEqual(gemini.safetySettings)
  expect(multi).toEqual({ parts: [{ text: "first" }, { text: "" }, { text: " second\n" }] })
})

test("systemInstruction keeps JSON.stringify wire semantics for literal HTML and Claude 5.6 downgrades schemas", () => {
  const frame = frameCCPA({ ...input, model: "claude-opus-5-6", gemini: {
    systemInstruction: { parts: [{ text: "<identity> A & B </identity>" }, { text: "<rules> x < y </rules>" }] },
    tools: [{ functionDeclarations: [{ name: "lookup" }] }],
    toolConfig: { functionCallingConfig: { mode: "VALIDATED", allowedFunctionNames: ["lookup"] } },
    generationConfig: { responseMimeType: "application/json", responseJsonSchema: { type: "object", properties: { answer: { type: "string" } } } },
  } }).body
  const wire = JSON.stringify(frame)
  expect(wire).toContain("<identity> A & B </identity>\\n\\n<rules> x < y </rules>")
  expect(wire).not.toContain("\\u003c")
  expect(frame.request.generationConfig.responseJsonSchema).toBeUndefined()
  expect(frame.request.generationConfig.responseMimeType).toBeUndefined()
  expect(frame.request.toolConfig.functionCallingConfig.mode).toBe("AUTO")
  expect((frame.request.systemInstruction.parts.at(-1) as { text: string }).text).toContain('"properties"')
})

test("exported normalization prepares routing and schema cleanup without changing caller data", () => {
  const normalize = requestProtocol.normalizeGeminiRequest
  expect(normalize).toBeTypeOf("function")
  const raw = {
    generation_config: { thinking_config: { thinking_level: "MAX" }, response_json_schema: { type: "string" } },
    tools: [{ function_declarations: [{ name: "lookup", parameters_json_schema: { type: "object" } }] }],
    toolConfig: { functionCallingConfig: { mode: "NONE" } },
    tool_config: { function_calling_config: { mode: "VALIDATED" } },
    extension: { custom_field: 1 },
  }
  const original = structuredClone(raw)
  const clean = normalize(raw)
  expect(clean).toEqual({
    generationConfig: { thinkingConfig: { thinkingLevel: "MAX" }, responseJsonSchema: { type: "string" } },
    tools: [{ functionDeclarations: [{ name: "lookup", parametersJsonSchema: { type: "object" } }] }],
    toolConfig: { functionCallingConfig: { mode: "NONE" } }, extension: { custom_field: 1 },
  })
  expect(requiresV1InternalRoute(clean)).toBe(true)
  expect(normalize(clean)).toEqual(clean)
  expect(raw).toEqual(original)
  expect(requiresV1InternalRoute(normalize({
    toolConfig: { functionCallingConfig: { mode: "NONE" } }, tool_config: { function_calling_config: { mode: "VALIDATED" } },
  }))).toBe(false)
  expect(normalize({
    generationConfig: null, generation_config: { thinking_config: { thinking_level: "MAX" } },
  })).toEqual({ generationConfig: null })
  expect(normalize({ generate_content_request: { model: "models/wrong", contents: gemini.contents } }, {
    countTokens: true, model: input.model,
  })).toEqual({ model: "models/gemini-4-carbon", contents: gemini.contents })
  const conflictingSignatures = { contents: [{ role: "model", parts: [{
    text: "thought", thought: true, thoughtSignature: "camel", thought_signature: "different-snake",
  }] }] }
  expect(normalize(conflictingSignatures)).toEqual(conflictingSignatures)
})

test("snake-case config and tool aliases preserve explicit NONE in both frames", () => {
  const request = {
    contents: gemini.contents,
    system_instruction: { parts: [{ text: "Keep this instruction" }] },
    safety_settings: gemini.safetySettings,
    generation_config: {
      max_output_tokens: 2048, top_p: 0.9, top_k: 5, candidate_count: 1, stop_sequences: ["END"],
      thinking_config: { thinking_budget: 1500, include_thoughts: true },
    },
    tools: [{ function_declarations: [{ name: "lookup", parameters_json_schema: {
      type: "object", properties: { user_name: { type: "string" } }, required: ["user_name"],
    } }] }],
    tool_config: { function_calling_config: { mode: "NONE", allowed_function_names: ["lookup"] } },
  }
  for (const frame of [frameAICode, frameCCPA]) {
    const body = frame({ ...input, model: "claude-sonnet-4-6", gemini: request }).body
    const outgoing = body.request ?? body
    expect(outgoing.systemInstruction).toEqual({ role: "user", parts: [{ text: "Keep this instruction" }] })
    expect(outgoing.safetySettings).toEqual(gemini.safetySettings)
    expect(outgoing.generationConfig).toEqual({
      maxOutputTokens: 2048, topP: 0.9, topK: 5, candidateCount: 1, stopSequences: ["END"],
      thinkingConfig: { thinkingBudget: 1500, includeThoughts: true },
    })
    expect(outgoing.tools).toEqual([{ functionDeclarations: [{ name: "lookup", parametersJsonSchema: {
      type: "object", properties: { user_name: { type: "string" } }, required: ["user_name"],
    } }] }])
    expect(outgoing.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE", allowedFunctionNames: ["lookup"] } })
  }
})

test("camelCase wins alias conflicts at every config and tool boundary", () => {
  const body = frameCCPA({ ...input, model: "claude-sonnet-4-6", gemini: {
    systemInstruction: { parts: [{ text: "canonical" }] }, system_instruction: { parts: [{ text: "alias" }] },
    generationConfig: {
      maxOutputTokens: 2048, max_output_tokens: 9000,
      thinkingConfig: { thinkingLevel: "LOW", thinking_level: "MAX", includeThoughts: false, include_thoughts: true },
      thinking_config: { thinking_level: "HIGH" },
    },
    generation_config: { max_output_tokens: 5000 },
    tools: [{
      functionDeclarations: [{ name: "lookup", parametersJsonSchema: { type: "object" }, parameters_json_schema: false }],
      function_declarations: [{ name: "wrong" }],
    }],
    toolConfig: {
      functionCallingConfig: { mode: "NONE", allowedFunctionNames: [], allowed_function_names: ["wrong"] },
      function_calling_config: { mode: "ANY" },
    },
    tool_config: { function_calling_config: { mode: "ANY" } },
  } }).body.request
  expect(body.systemInstruction).toEqual({ role: "user", parts: [{ text: "canonical" }] })
  expect(body.generationConfig).toEqual({ maxOutputTokens: 2048, thinkingConfig: { thinkingLevel: "LOW", includeThoughts: false } })
  expect(body.tools).toEqual([{ functionDeclarations: [{ name: "lookup", parametersJsonSchema: { type: "object" } }] }])
  expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "NONE", allowedFunctionNames: [] } })
})

test("normalization leaves function payloads and JSON schema property keys opaque", () => {
  const payload = { user_name: "Ada", generation_config: { max_output_tokens: 3 }, function_call: { custom_key: true } }
  const jsonSchema = {
    type: "object", properties: { user_name: { type: "string" }, max_output_tokens: { const: payload } },
    required: ["user_name"], $defs: { snake_case: { const: payload } },
  }
  const request = {
    contents: [{ role: "model", parts: [
      { function_call: { name: "lookup", args: payload }, thought_signature: "owned-signature" },
      { function_response: { name: "lookup", response: payload } },
      { inline_data: { mime_type: "text/plain", data: "eA==" } },
      { file_data: { mime_type: "text/plain", file_uri: "gs://example/input" } },
    ] }],
    tools: [{ function_declarations: [{ name: "lookup", parameters_json_schema: jsonSchema }] }],
    generation_config: { response_mime_type: "application/json", response_json_schema: jsonSchema },
  }
  const original = structuredClone(request)
  const body = frameCCPA({ ...input, gemini: request }).body.request
  expect(body.contents).toEqual([{ role: "model", parts: [
    { functionCall: { name: "lookup", args: payload }, thoughtSignature: "owned-signature" },
    { functionResponse: { name: "lookup", response: payload } },
    { inlineData: { mimeType: "text/plain", data: "eA==" } },
    { fileData: { mimeType: "text/plain", fileUri: "gs://example/input" } },
  ] }])
  expect(body.tools).toEqual([{ functionDeclarations: [{ name: "lookup", parametersJsonSchema: jsonSchema }] }])
  expect(body.generationConfig).toEqual({ responseMimeType: "application/json", responseJsonSchema: jsonSchema })
  expect(request).toEqual(original)
})

test("protobuf schema aliases normalize values without renaming declared properties", () => {
  const schema = {
    type: "OBJECT", properties: { user_name: { type: "STRING", min_length: 1 }, max_output_tokens: { type: "INTEGER" } },
    required: ["user_name"], property_ordering: ["user_name", "max_output_tokens"],
    any_of: [{ type: "OBJECT", max_properties: 2 }],
  }
  const body = frameCCPA({ ...input, gemini: {
    tools: [{ function_declarations: [{ name: "lookup", parameters: schema }] }],
    generation_config: { response_schema: schema },
  } }).body.request
  const expected = {
    type: "OBJECT", properties: { user_name: { type: "STRING", minLength: 1 }, max_output_tokens: { type: "INTEGER" } },
    required: ["user_name"], propertyOrdering: ["user_name", "max_output_tokens"],
    anyOf: [{ type: "OBJECT", maxProperties: 2 }],
  }
  expect(body.tools).toEqual([{ functionDeclarations: [{ name: "lookup", parameters: expected }] }])
  expect(body.generationConfig).toEqual({ responseSchema: expected })
})

test.each(["generateContentRequest", "generate_content_request"])("countTokens unwraps %s and the path model wins", (field) => {
  const body = frameCCPA({ ...input, countTokens: true, gemini: {
    model: "models/wrong-outer-model",
    [field]: {
      model: "models/wrong-nested-model", contents: gemini.contents,
      system_instruction: { parts: [{ text: "Count this instruction too" }] },
      tools: [{ function_declarations: [{ name: "lookup" }] }],
      generation_config: { max_output_tokens: 50 },
    },
  } }).body
  expect(body).toEqual({ request: {
    model: "models/gemini-4-carbon", contents: gemini.contents,
    systemInstruction: { role: "user", parts: [{ text: "Count this instruction too" }] },
    tools: [{ functionDeclarations: [{ name: "lookup" }] }], generationConfig: { maxOutputTokens: 50 },
  } })
})

test("countTokens gives the camelCase nested request precedence", () => {
  expect(frameCCPA({ ...input, countTokens: true, gemini: {
    generateContentRequest: { contents: gemini.contents },
    generate_content_request: { contents: [{ parts: [{ text: "wrong" }] }] },
  } }).body.request.contents).toEqual(gemini.contents)
})

test.each([null, [], "bad", 7, true, {}, { contents: [] }, { contents: {} },
  { contents: [null] }, { contents: [{ parts: [] }] }, { contents: [{ parts: [null] }] },
  { contents: gemini.contents, generateContentRequest: { contents: gemini.contents } },
].map((nested) => [nested]))("countTokens rejects malformed generateContentRequest %j without using a snake alias fallback", (nested) => {
  expect(() => frameCCPA({ ...input, countTokens: true, gemini: {
    generateContentRequest: nested, generate_content_request: { contents: gemini.contents },
  } })).toThrow(/generateContentRequest/)
})

test("countTokens rejects ambiguous direct contents plus a nested generation request", () => {
  expect(() => frameCCPA({ ...input, countTokens: true, gemini: {
    contents: gemini.contents, generateContentRequest: { contents: gemini.contents },
  } })).toThrow(/contents.*generateContentRequest|generateContentRequest.*contents/)
})

test("ordinary frames synthesize correlated agent metadata when no context was supplied", () => {
  const body = frameCCPA({ ...input, envelope: undefined, accountId: "account-a", now: 1_800_000_000_000 }).body
  const [kind, cascade, stamp, trajectory, step] = body.requestId.split("/")
  expect(kind).toBe("agent")
  expect(stamp).toBe("1800000000000")
  expect(step).toBe("1")
  expect(body.request.labels).toMatchObject({ cascade_id: cascade, root_cascade_id: cascade, trajectory_id: trajectory, request_id: `${trajectory}-0`, last_step_index: "0", purpose: "task" })
  expect(body.request.sessionId).toMatch(/^-?\d+$/)
  expect(body.request.sessionId).not.toBe("session-1")
})

test.each(["image_gen", "web_search"])("%s does not inherit an agent context", (requestType) => {
  const body = frameCCPA({ ...input, requestType }).body
  expect(body.requestType).toBe(requestType)
  expect(body.requestId).not.toBe(logical.requestId)
  expect(body.request.labels).toEqual(gemini.labels)
  expect(body.request.sessionId).toBe("session-1")
})

test("inference frames omit Accept headers and follow CPA agent key ordering", () => {
  const ccpa = frameCCPA({ ...input, modelEnum: "MODEL_CARBON" })
  const aicode = frameAICode({ ...input, experience: "exp-1", verifiedUserTier: "g1-pro-tier" })
  expect(ccpa.headers).toEqual({ "Content-Type": "application/json" })
  expect(aicode.headers).toEqual({ "Content-Type": "application/json" })
  expect(Object.keys(ccpa.body.request)).toEqual([
    "contents", "systemInstruction", "tools", "labels", "generationConfig", "sessionId", "toolConfig", "safetySettings",
  ])
  const labelKeys = Object.keys(ccpa.body.request.labels)
  expect(labelKeys).toEqual([...labelKeys].sort())
})

test("pure googleSearch requests route as requestType web_search without agent envelope labels", () => {
  const searchGemini = {
    contents: [{ role: "user", parts: [{ text: "latest release?" }] }],
    tools: [{ google_search: { included_domains: ["go.dev"], enhanced_content: { image_search: { max_result_count: 5 } } } }],
  }
  expect(pickRequestType("gemini-3.8-flash", "", searchGemini)).toBe("web_search")
  expect(pickRequestType("gemini-3.8-flash", "", {
    ...searchGemini, tools: [...searchGemini.tools, { functionDeclarations: [{ name: "bash" }] }],
  })).toBe("agent")
  expect(pickRequestType("gemini-3.8-flash", "", {
    ...searchGemini, toolConfig: { functionCallingConfig: { mode: "NONE" } },
  })).toBe("agent")

  const framed = frameCCPA({
    ...input, gemini: searchGemini, requestType: "web_search", envelope: undefined, sessionId: "",
  }).body
  expect(framed.requestType).toBe("web_search")
  expect(framed.requestId).toMatch(/^web_search\//)
  expect(framed.request.labels).toBeUndefined()
  expect(framed.request.sessionId).toBeUndefined()
  expect(framed.request.tools).toEqual([{
    googleSearch: { includedDomains: ["go.dev"], enhancedContent: { imageSearch: { maxResultCount: 5 } } },
  }])
})

test("native image options are normalized without changing tool JSON or explicit camelCase settings", () => {
  const image = { ...input, model: "gemini-nano-banana-3", gemini: {
    generation_config: { response_modalities: ["TEXT", "IMAGE"], image_config: {
      aspect_ratio: "16:9", image_size: "2k", task: "svg-layering", background: "transparent",
      image_output_options: { mime_type: "jpg", compression_quality: 70, compressionQuality: 85 },
    } },
  } }
  expect(pickRequestType(image.model, "")).toBe("image_gen")
  for (const body of [frameAICode(image).body, frameCCPA(image).body.request]) {
    expect(body.generationConfig).toEqual({ responseModalities: ["TEXT", "IMAGE"], imageConfig: {
      aspectRatio: "16:9", imageSize: "2K", task: "SVG_LAYERING", background: "TRANSPARENT",
      imageOutputOptions: { mimeType: "image/jpeg", compressionQuality: 85 },
    } })
  }
})
