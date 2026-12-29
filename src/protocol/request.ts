import { fillClaudeToolIDs } from "./claude-tools"
import { randomUUID } from "node:crypto"
import { asRecord } from "../auth/token"
import { normalizeThinkingLevel } from "../models/catalog"
import { createAgentEnvelopeCache, isClaudeModel, type AgentEnvelopeContext } from "./envelope"

type JSONRecord = Record<string, unknown>

export interface UpstreamTarget { url: string; headers: Record<string, string>; body: string; mode: "aicode" | "ccpa" }

export interface FrameInput {
  gemini: JSONRecord
  model: string
  modelEnum: string
  project: string
  sessionId: string
  requestType: string
  experience: string
  userTier: string
  credits: boolean
  effort: string
  stream: boolean
  countTokens?: boolean
  /** Only a tier verified from allowed paid/license sources by the loader. */
  verifiedUserTier?: string
  /** Known output limit of the actual target model, not a sibling variant. */
  maxOutputTokens?: number
  accountId?: string
  now?: number
  envelope?: AgentEnvelopeContext
}

type AICodeBody = JSONRecord & {
  model?: string
  aicode?: { experience: string; enabledCredits?: string[] }
  entitlement?: { userTier: string }
}

const canonicalFields = ["contents", "systemInstruction", "tools", "labels", "generationConfig", "toolConfig", "safetySettings"]
const agentRequestOrder = ["contents", "systemInstruction", "tools", "labels", "generationConfig", "sessionId", "toolConfig", "safetySettings"]
const localProjects = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"])
const creditType = "GOOGLE_ONE_AI"

type Normalizer = (value: unknown) => unknown

// Traverse protobuf message fields only: maps and arbitrary JSON values are not messages.
function normalizeFields(value: unknown, fields: readonly string[], children: Record<string, Normalizer> = {}): unknown {
  const record = asRecord(value)
  if (!record) return value
  const result = { ...record }
  for (const key of [...fields, ...Object.keys(children)]) {
    const alias = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    if (alias === key || !Object.hasOwn(result, alias)) continue
    if (!Object.hasOwn(result, key)) result[key] = result[alias]
    delete result[alias]
  }
  for (const [key, normalize] of Object.entries(children)) {
    if (Object.hasOwn(result, key)) result[key] = normalize(result[key])
  }
  return result
}

const normalizeList = (normalize: Normalizer): Normalizer => (value) => Array.isArray(value) ? value.map(normalize) : value

function normalizeSchema(value: unknown, depth = 0): unknown {
  // The schema sanitizer owns validation and budgets; do not recurse beyond its depth limit.
  if (depth > 64) return value
  const child = (value: unknown): unknown => normalizeSchema(value, depth + 1)
  return normalizeFields(value, ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties", "propertyOrdering"], {
    properties: (value) => {
      const properties = asRecord(value)
      return properties ? Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, child(schema)])) : value
    },
    items: child, anyOf: normalizeList(child), oneOf: normalizeList(child), allOf: normalizeList(child), additionalProperties: child,
  })
}

function normalizePart(value: unknown): unknown {
  const part = asRecord(normalizeFields(value, ["executableCode", "codeExecutionResult"], {
    inlineData: (value) => normalizeFields(value, ["mimeType"]),
    fileData: (value) => normalizeFields(value, ["mimeType", "fileUri"]),
  }))
  if (!part) return value
  for (const [canonical, alias] of [["functionCall", "function_call"], ["functionResponse", "function_response"]]) {
    if (!Object.hasOwn(part, canonical) && Object.hasOwn(part, alias)) {
      part[canonical] = part[alias]
      delete part[alias]
    }
  }
  // Preserve conflicting signatures for replay's ownership checks instead of hiding the conflict.
  if (!Object.hasOwn(part, "thoughtSignature") && Object.hasOwn(part, "thought_signature")) {
    part.thoughtSignature = part.thought_signature
    delete part.thought_signature
  }
  return part
}

const normalizeContent: Normalizer = (value) => normalizeFields(value, [], { parts: normalizeList(normalizePart) })
const normalizeDeclaration: Normalizer = (value) => normalizeFields(value, ["parametersJsonSchema", "responseJsonSchema"], {
  parameters: normalizeSchema, response: normalizeSchema,
})
const normalizeTool: Normalizer = (value) => normalizeFields(value, ["codeExecution", "urlContext"], {
  functionDeclarations: normalizeList(normalizeDeclaration),
  googleSearch: (value) => normalizeFields(value, ["excludeDomains", "timeRangeFilter", "includedDomains"], {
    enhancedContent: (value) => normalizeFields(value, [], {
      imageSearch: (value) => normalizeFields(value, ["maxResultCount"]),
    }),
  }),
  googleSearchRetrieval: (value) => normalizeFields(value, [], {
    dynamicRetrievalConfig: (value) => normalizeFields(value, ["dynamicThreshold"]),
  }),
})
function normalizeImageConfig(value: unknown) {
  const image = asRecord(normalizeFields(value, ["aspectRatio", "imageSize"], {
    imageOutputOptions: (options) => normalizeFields(options, ["mimeType", "compressionQuality"]),
  }))
  if (!image) return value
  if (typeof image.imageSize === "string" && /^[1248]k$/i.test(image.imageSize)) image.imageSize = image.imageSize.toUpperCase()
  if (typeof image.background === "string" && /^(auto|opaque|transparent)$/i.test(image.background)) image.background = image.background.toUpperCase()
  if (typeof image.task === "string" && /^(upscale|svg[-_]layering)$/i.test(image.task)) image.task = image.task.toUpperCase().replace("-", "_")
  const options = asRecord(image.imageOutputOptions)
  if (typeof options?.mimeType === "string" && /^(png|jpg|jpeg|webp|gif)$/i.test(options.mimeType)) {
    options.mimeType = `image/${options.mimeType.toLowerCase().replace("jpg", "jpeg")}`
  }
  return image
}

const normalizeGenerationConfig: Normalizer = (value) => normalizeFields(value, [
  "maxOutputTokens", "topP", "topK", "candidateCount", "stopSequences", "presencePenalty", "frequencyPenalty",
  "responseMimeType", "responseJsonSchema", "responseModalities", "responseLogprobs", "mediaResolution",
], {
  thinkingConfig: (value) => normalizeFields(value, ["thinkingLevel", "thinkingBudget", "includeThoughts"]),
  responseSchema: normalizeSchema, imageConfig: normalizeImageConfig,
})

/** Normalize before routing, signature replay and schema sanitation; never rewrite arbitrary JSON payloads. */
export function normalizeGeminiRequest(gemini: JSONRecord, { countTokens, model }: { countTokens?: boolean; model?: string } = {}): JSONRecord {
  const topFields = ["systemInstruction", "generationConfig", "toolConfig", "safetySettings", "continuationToken", "generateContentRequest"]
  let request = normalizeFields(gemini, topFields) as JSONRecord
  if (countTokens && Object.hasOwn(request, "generateContentRequest")) {
    if (Object.hasOwn(request, "contents")) throw new TypeError("countTokens cannot combine contents and generateContentRequest.")
    const nested = asRecord(request.generateContentRequest)
    if (!nested || Object.hasOwn(nested, "generateContentRequest") || Object.hasOwn(nested, "generate_content_request") ||
      !Array.isArray(nested.contents) || !nested.contents.length || !nested.contents.every((value) => {
        const content = asRecord(value)
        return Array.isArray(content?.parts) && content.parts.length > 0 && content.parts.every((part: unknown) => !!asRecord(part))
      })) throw new TypeError("countTokens generateContentRequest must be an object containing non-empty contents and parts.")
    request = normalizeFields(nested, topFields) as JSONRecord
  }
  request = normalizeFields(request, [], {
    contents: normalizeList(normalizeContent), systemInstruction: normalizeContent,
    tools: normalizeList(normalizeTool), generationConfig: normalizeGenerationConfig,
    toolConfig: (value) => normalizeFields(value, [], {
      functionCallingConfig: (value) => normalizeFields(value, ["allowedFunctionNames", "streamFunctionCallArguments"]),
    }),
  }) as JSONRecord
  if (countTokens && model) request.model = `models/${model.replace(/^models\//, "")}`
  return request
}

const v1InternalOnlyLevels = new Set(["xhigh", "max"])
const numericThinkingLevels: Record<number, string> = {
  1: "low", 2: "medium", 3: "high", 4: "minimal", 5: "xhigh", 6: "max", 7: "xhigh", 100: "xhigh",
}

export function upstreamProject(input: string): string {
  const project = input.trim()
  return /^[a-z0-9][a-z0-9.-]*$/i.test(project) && !localProjects.has(project.toLowerCase()) ? project : ""
}

export function rawThinkingLevel(value: unknown): string {
  if (typeof value === "number" && Number.isInteger(value)) return numericThinkingLevels[value] ?? ""
  if (typeof value !== "string") return ""
  const trimmed = value.trim()
  if (/^\d+$/.test(trimmed)) return numericThinkingLevels[Number(trimmed)] ?? ""
  return normalizeThinkingLevel(trimmed)
}

export function requestThinkingLevel(gemini: JSONRecord, fallbackEffort = ""): string {
  const config = asRecord(gemini.generationConfig) ?? asRecord(gemini.generation_config)
  const thinking = asRecord(config?.thinkingConfig) ?? asRecord(config?.thinking_config)
  const raw = thinking?.thinkingLevel ?? thinking?.thinking_level
  const explicit = rawThinkingLevel(raw)
  if (explicit) return explicit
  if (thinking !== undefined) return ""
  return normalizeThinkingLevel(fallbackEffort)
}

export function requiresV1InternalRoute(gemini: JSONRecord, fallbackEffort = ""): boolean {
  if (v1InternalOnlyLevels.has(requestThinkingLevel(gemini, fallbackEffort))) return true
  const toolConfig = asRecord(gemini.toolConfig) ?? asRecord(gemini.tool_config)
  const fnConfig = asRecord(toolConfig?.functionCallingConfig) ?? asRecord(toolConfig?.function_calling_config)
  const mode = fnConfig?.mode
  return mode === 4 || (typeof mode === "string" && (mode.trim().toUpperCase() === "VALIDATED" || mode.trim() === "4"))
}

export function thinkingLevelOf(effort: string, mode: "aicode" | "ccpa" = "aicode"): string | undefined {
  const level = normalizeThinkingLevel(effort)
  if (!level) return undefined
  if (mode === "ccpa") return level.toUpperCase()
  return level === "xhigh" || level === "max" ? "HIGH" : level.toUpperCase()
}

export function isWebSearchRequest(gemini: JSONRecord): boolean {
  const toolConfig = asRecord(gemini.toolConfig) ?? asRecord(gemini.tool_config)
  const fnConfig = asRecord(toolConfig?.functionCallingConfig) ?? asRecord(toolConfig?.function_calling_config)
  const mode = fnConfig?.mode
  if (mode === 2 || (typeof mode === "string" && mode.trim().toUpperCase() === "NONE")) return false
  const tools = gemini.tools
  if (!Array.isArray(tools) || !tools.length) return false
  let hasGoogleSearch = false
  for (const tool of tools) {
    const entry = asRecord(tool)
    if (!entry) continue
    if ([entry.functionDeclarations, entry.function_declarations].some((list) => Array.isArray(list) && list.length > 0)) {
      return false
    }
    if ([entry.googleSearch, entry.google_search, entry.googleSearchRetrieval, entry.google_search_retrieval]
      .some((field) => field != null)) {
      hasGoogleSearch = true
    }
  }
  return hasGoogleSearch
}

export function pickRequestType(model: string, _effort: string, gemini?: JSONRecord): string {
  if (/(?:^|-)image(?:-|$)|^imagen(?:-|$)|^gemini-nano-banana-3$/i.test(model)) return "image_gen"
  if (gemini && isWebSearchRequest(gemini)) return "web_search"
  return "agent"
}

function logicalEnvelope(input: FrameInput): AgentEnvelopeContext | undefined {
  if (input.countTokens || !["agent", "custom_agent"].includes(input.requestType)) return
  return input.envelope ?? createAgentEnvelopeCache().begin({
    accountId: input.accountId, sessionId: input.sessionId, model: input.model, modelEnum: input.modelEnum,
    requestType: input.requestType, contents: input.gemini.contents, labels: input.gemini.labels, now: input.now,
  })
}

function systemInstruction(value: unknown): unknown {
  const instruction = asRecord(value)
  if (!instruction) return value
  const parts = instruction.parts
  if (!Array.isArray(parts) || !parts.length) return { ...instruction, role: "user" }
  // Keep protocol extensions and non-text parts intact rather than treating them as text.
  if (!parts.every((part) => {
    const entry = asRecord(part)
    return entry && typeof entry.text === "string" && Object.keys(entry).length === 1
  })) return { ...instruction, role: "user" }
  if (parts.length === 1) return { ...instruction, role: "user" }
  const texts = parts.map((part) => part.text as string).filter((text) => text !== "")
  return texts.length ? { ...instruction, role: "user", parts: [{ text: texts.join("\n\n") }] } : undefined
}

function claude56Model(model: string): boolean {
  const normalized = model.trim().toLowerCase().replace(/^.*\//, "")
  return /^(?:claude-)?(?:opus|sonnet)-5-[56](?:[-\[].*)?$/.test(normalized) ||
    /^(?:claude-)?fable-[a-z0-9][a-z0-9._-]*(?:\[.*\])?$/.test(normalized)
}

function structuredOutputInstruction(schema: unknown): string {
  if (!schema || typeof schema !== "object") return "You must format your entire response as a valid JSON object. Do not include any explanations, markdown code blocks (such as ```json), or any text outside of the JSON object."
  return `You must format your entire response as valid JSON that conforms strictly to the following JSON schema:\nJSON Schema:\n${JSON.stringify(schema)}\nDo not include any explanations, markdown code blocks (such as \`\`\`json), or any text outside of the JSON object.`
}

function prepareClaudeStructuredOutput(request: JSONRecord, model: string): void {
  if (!claude56Model(model)) return
  const config = asRecord(request.generationConfig)
  if (!config) return
  const schema = config.responseSchema ?? config.responseJsonSchema
  if (schema == null) return
  const instruction = structuredOutputInstruction(schema)
  const current = asRecord(request.systemInstruction)
  const parts = Array.isArray(current?.parts) ? current.parts.filter((part) => asRecord(part)?.text !== undefined) : []
  request.systemInstruction = { ...(current ?? { role: "user" }), role: "user", parts: [...parts, { text: instruction }] }
  const next = { ...config }
  for (const key of ["responseSchema", "responseJsonSchema", "responseMimeType"]) delete next[key]
  request.generationConfig = next
  const calling = asRecord(asRecord(request.toolConfig)?.functionCallingConfig)
  if (calling && ["ANY", "VALIDATED", 2, 4].some((mode) => calling.mode === mode)) {
    request.toolConfig = { ...asRecord(request.toolConfig), functionCallingConfig: { ...calling, mode: "AUTO" } }
  }
}

function positiveLimit(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function normalizeGeneration(request: JSONRecord, input: FrameInput): void {
  const config = asRecord(request.generationConfig)
  const limit = positiveLimit(input.maxOutputTokens)
  const requested = positiveLimit(config?.maxOutputTokens)
  const output = limit ? Math.min(limit, requested ?? limit) : requested
  if (!config && !limit) return
  const generation = { ...config }
  if (limit) generation.maxOutputTokens = output
  const thinking = asRecord(generation.thinkingConfig)
  const budget = thinking?.thinkingBudget
  if (isClaudeModel(input.model) && output && typeof budget === "number" && Number.isSafeInteger(budget) && budget >= 0) {
    const capped = Math.min(budget, output - 1)
    if (capped < 1024) delete generation.thinkingConfig
    else generation.thinkingConfig = { ...thinking, thinkingBudget: capped }
  }
  request.generationConfig = generation
}

function defaultClaudeToolMode(request: JSONRecord, input: FrameInput, mode: "aicode" | "ccpa"): void {
  if (mode !== "ccpa" || input.countTokens || !isClaudeModel(input.model) ||
    input.gemini.continuationToken || input.gemini.continuation_token ||
    !["agent", "custom_agent"].includes(input.requestType)) return
  const generation = asRecord(request.generationConfig)
  if (["responseSchema", "responseJsonSchema", "response_schema", "response_json_schema"].some((key) => generation?.[key] != null)) return
  if (!Array.isArray(request.tools) || !request.tools.some((tool: unknown) => {
    const entry = asRecord(tool)
    return [entry?.functionDeclarations, entry?.function_declarations].some((list) => Array.isArray(list) && list.length > 0)
  })) return
  const toolConfig = asRecord(request.toolConfig) ?? {}
  const calling = asRecord(toolConfig.functionCallingConfig) ?? asRecord(toolConfig.function_calling_config) ?? {}
  if (Object.hasOwn(calling, "mode")) return
  request.toolConfig = { ...toolConfig, functionCallingConfig: { ...calling, mode: "VALIDATED" } }
}

function orderObjectKeys(record: JSONRecord, preferred: readonly string[]): JSONRecord {
  const ordered: JSONRecord = {}
  for (const key of preferred) {
    if (Object.hasOwn(record, key)) ordered[key] = record[key]
  }
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(ordered, key)) ordered[key] = record[key]
  }
  return ordered
}

function geminiRequest(input: FrameInput, mode: "aicode" | "ccpa", envelope?: AgentEnvelopeContext): JSONRecord {
  const request = Object.fromEntries(canonicalFields.filter((key) => Object.hasOwn(input.gemini, key)).map((key) => [key, input.gemini[key]]))
  if (envelope) {
    const labels: JSONRecord = { ...envelope.labels }
    if (input.modelEnum) labels.model_enum = input.modelEnum
    else delete labels.model_enum
    request.labels = Object.fromEntries(Object.keys(labels).sort().map((key) => [key, labels[key]]))
    request.sessionId = envelope.sessionId
  } else if (input.sessionId) request.sessionId = input.sessionId
  if (Object.hasOwn(request, "systemInstruction")) {
    const normalized = systemInstruction(request.systemInstruction)
    if (normalized === undefined) delete request.systemInstruction
    else request.systemInstruction = normalized
  }
  const config = asRecord(request.generationConfig)
  const thinking = asRecord(config?.thinkingConfig)
  const level = thinking?.thinkingLevel
  if (thinking && ((typeof level === "string" && level.trim() !== "" && level !== "THINKING_LEVEL_UNSPECIFIED") ||
    (typeof level === "number" && level > 0))) {
    const { thinkingBudget: _budget, ...rest } = thinking
    if (typeof level === "string") {
      const normalized = thinkingLevelOf(level, mode)
      rest.thinkingLevel = normalized ?? level.trim().toUpperCase()
    }
    request.generationConfig = { ...config, thinkingConfig: rest }
  } else if (config?.thinkingConfig == null && !input.countTokens) {
    const chosen = thinkingLevelOf(input.effort, mode)
    if (chosen) request.generationConfig = { ...config, thinkingConfig: { thinkingLevel: chosen } }
  }
  if (isClaudeModel(input.model)) fillClaudeToolIDs(request.contents)
  normalizeGeneration(request, input)
  defaultClaudeToolMode(request, input, mode)
  prepareClaudeStructuredOutput(request, input.model)
  return orderObjectKeys(request, agentRequestOrder)
}

function frameHeaders(_input: FrameInput): Record<string, string> {
  return { "Content-Type": "application/json" }
}

export function frameAICode(input: FrameInput) {
  input = { ...input, gemini: normalizeGeminiRequest(input.gemini, input) }
  const body: AICodeBody = geminiRequest(input, "aicode", logicalEnvelope(input))
  const credits = input.credits && !input.countTokens
  if (input.experience) body.aicode = { experience: input.experience, ...(credits ? { enabledCredits: [creditType] } : {}) }
  else body.model = input.model
  const tier = input.verifiedUserTier?.trim()
  if (!input.countTokens && tier && tier.toLowerCase() !== "free-tier") body.entitlement = { userTier: tier }
  return { body, headers: frameHeaders(input) }
}

export function frameCCPA(input: FrameInput) {
  input = { ...input, gemini: normalizeGeminiRequest(input.gemini, input) }
  const envelope = logicalEnvelope(input)
  const request = geminiRequest(input, "ccpa", envelope)
  const headers = frameHeaders(input)
  if (input.countTokens) {
    for (const key of ["safetySettings", "toolConfig", "labels", "sessionId"]) delete request[key]
    request.model = `models/${input.model}`
    return { body: { request }, headers }
  }
  const project = upstreamProject(input.project)
  return {
    body: {
      ...(project ? { project } : {}),
      requestId: envelope?.requestId ?? `${input.requestType || "request"}/${randomUUID()}`,
      request,
      model: input.model,
      userAgent: "antigravity",
      requestType: envelope?.requestType ?? input.requestType,
      ...(input.credits ? { enabledCreditTypes: [creditType] } : {}),
    },
    headers,
  }
}
