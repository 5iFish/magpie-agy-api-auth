import { asRecord, asText } from "../auth/token"
import { STRICT_DENIAL_REASONS } from "./errors"

type JSONRecord = Record<string, unknown>
export interface ResponseObserver {
  observe(chunk: JSONRecord): void
  finalize(complete: boolean): void
}
type Observe = ((chunk: JSONRecord) => void) | ResponseObserver
type RedactError = (body: string) => string

const reasons = [
  "FINISH_REASON_UNSPECIFIED", "STOP", "MAX_TOKENS", "SAFETY", "RECITATION", "OTHER", "BLOCKLIST", "PROHIBITED_CONTENT",
  "SPII", "MALFORMED_FUNCTION_CALL", "IMAGE_SAFETY", "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "IMAGE_OTHER",
  "UNEXPECTED_TOOL_CALL", "NO_IMAGE",
]
const responseFields = ["usageMetadata", "responseId", "modelVersion", "promptFeedback", "totalTokens", "cachedContentTokenCount"]
const candidateFields = ["finishReason", "finishMessage", "safetyRatings", "citationMetadata", "groundingMetadata", "tokenCount"]
const partFields = ["thoughtSignature", "functionCall", "functionResponse", "inlineData", "fileData", "executableCode", "codeExecutionResult"]
// Canonical gRPC statuses in numeric order (0 = OK has no error mapping).
const rpcNames = ["", "CANCELLED", "UNKNOWN", "INVALID_ARGUMENT", "DEADLINE_EXCEEDED", "NOT_FOUND", "ALREADY_EXISTS",
  "PERMISSION_DENIED", "RESOURCE_EXHAUSTED", "FAILED_PRECONDITION", "ABORTED", "OUT_OF_RANGE", "UNIMPLEMENTED",
  "INTERNAL", "UNAVAILABLE", "DATA_LOSS", "UNAUTHENTICATED"]
const rpcHTTP = [502, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401]

export function inBandStatus(error: JSONRecord): number {
  let rpc = 0
  for (const raw of [error.code, error.status_code, error.statusCode]) {
    const code = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
    if (typeof code !== "number" || !Number.isInteger(code)) continue
    if (code >= 400 && code < 600) return code
    if (!rpc && code > 0 && code < rpcHTTP.length) rpc = code
  }
  return rpcHTTP[rpc || rpcNames.indexOf(asText(error.status).toUpperCase())] ?? 502
}

const errorShape = 1
const geminiShape = 2
const isGeminiPayload = (key: string, value: unknown) => key === "candidates" ? Array.isArray(value)
  : /^(?:usageMetadata|usage_metadata|promptFeedback|prompt_feedback)$/.test(key) && !!asRecord(value)

function inBandError(record: JSONRecord): boolean {
  const { error, errors, code, status, message, details, reason } = record
  const statusName = asText(status).toUpperCase()
  const typedReason = record["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" && !!asText(reason)
  return !!asRecord(error) || !!asText(error) || typedReason || STRICT_DENIAL_REASONS.has(asText(reason).toUpperCase()) ||
    (Array.isArray(errors) ? errors.length > 0 : !!asRecord(errors)) ||
    STRICT_DENIAL_REASONS.has(statusName) || rpcNames.indexOf(statusName) > 0 ||
    [code, status].some((value) => typeof value === "number" && Number.isInteger(value) &&
      (value >= 400 && value < 600 || value >= 1 && value <= 16 && (!!asText(message) || Array.isArray(details))))
}

function inBandShape(value: unknown): number {
  if (Array.isArray(value)) return value.reduce<number>((shape, entry) => shape | inBandShape(entry), 0)
  const record = asRecord(value)
  if (!record) return 0
  if (inBandError(record)) return errorShape
  let shape = 0
  for (const [key, child] of Object.entries(record)) {
    if (isGeminiPayload(key, child)) shape |= geminiShape
    else shape |= inBandShape(child)
  }
  return shape
}

function scrubInBandErrors(value: unknown, redact: RedactError, shape = inBandShape(value)): unknown {
  if (!(shape & errorShape)) return value
  const scrub = (data: unknown): unknown => {
    const raw = JSON.stringify(data)
    const safe = redact(raw)
    return safe === raw ? data : JSON.parse(safe)
  }
  if (!(shape & geminiShape)) return scrub(value)
  if (Array.isArray(value)) return value.map((entry) => scrubInBandErrors(entry, redact))
  const reply: [string, unknown][] = []
  const rest: [string, unknown][] = []
  for (const [key, child] of Object.entries(asRecord(value) ?? {})) {
    if (isGeminiPayload(key, child)) reply.push([key, child])
    else {
      const childShape = inBandShape(child)
      if (childShape & geminiShape) reply.push([key, scrubInBandErrors(child, redact, childShape)])
      else rest.push([key, child])
    }
  }
  return { ...asRecord(scrub(Object.fromEntries(rest))), ...Object.fromEntries(reply) }
}

function aliases(record: JSONRecord, keys: string[]): JSONRecord {
  const result = { ...record }
  for (const key of keys) {
    const alias = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
    if (!Object.hasOwn(result, alias)) continue
    if (!Object.hasOwn(result, key)) result[key] = result[alias]
    delete result[alias]
  }
  return result
}

function camelMetadata(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(camelMetadata)
  const record = asRecord(value)
  if (!record) return value
  return Object.fromEntries(Object.entries(record).flatMap(([key, child]) => {
    const camel = key.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())
    return camel !== key && Object.hasOwn(record, camel) ? [] : [[camel, camelMetadata(child)]]
  }))
}

function normalizeCandidate(value: unknown): unknown {
  const record = asRecord(value)
  if (!record) return value
  const candidate = aliases(record, candidateFields)
  if (typeof candidate.finishReason === "number") candidate.finishReason = reasons[candidate.finishReason] ?? reasons[0]
  if (Object.hasOwn(candidate, "groundingMetadata")) candidate.groundingMetadata = camelMetadata(candidate.groundingMetadata)
  if (Object.hasOwn(candidate, "citationMetadata")) candidate.citationMetadata = camelMetadata(candidate.citationMetadata)
  const content = asRecord(candidate.content)
  if (Array.isArray(content?.parts)) candidate.content = { ...content, parts: content.parts.map((part: unknown) => {
    const entry = asRecord(part)
    if (!entry) return part
    const normalized = aliases(entry, partFields)
    for (const field of ["inlineData", "fileData"]) {
      const data = asRecord(normalized[field])
      if (data) normalized[field] = aliases(data, ["mimeType", "fileUri"])
    }
    return normalized
  }) }
  return candidate
}

function finalize(observe: Observe | undefined, complete: boolean): void {
  if (typeof observe !== "function") observe?.finalize(complete)
}

export function unwrapAICodeChunk(raw: string, observe?: Observe, redactError?: RedactError): string {
  let parsed: unknown
  try { parsed = JSON.parse(raw) } catch {
    if (raw.trim() === "[DONE]") return raw
    finalize(observe, false)
    return redactError ? redactError(raw) : raw
  }
  const outer = asRecord(parsed)
  const failed = !!(inBandShape(parsed) & errorShape)
  if (!outer || failed) finalize(observe, false)
  if (!outer || inBandError(outer)) {
    const safe = redactError ? scrubInBandErrors(parsed, redactError) : parsed
    return safe === parsed ? raw : JSON.stringify(safe)
  }
  const body = asRecord(outer.response) ?? outer
  const safe = redactError ? asRecord(scrubInBandErrors(body, redactError)) ?? body : body
  if (inBandError(body)) return JSON.stringify(safe)
  if (!failed) {
    if (typeof observe === "function") observe(safe)
    else observe?.observe(safe)
  }
  const bare = aliases(safe, responseFields)
  if (Object.hasOwn(bare, "usageMetadata")) bare.usageMetadata = camelMetadata(bare.usageMetadata)
  if (Object.hasOwn(bare, "promptFeedback")) bare.promptFeedback = camelMetadata(bare.promptFeedback)
  if (Array.isArray(bare.candidates)) bare.candidates = bare.candidates.map(normalizeCandidate)
  return JSON.stringify(bare)
}

export function unwrapAICodeBody(raw: string, observe?: Observe, redactError?: RedactError): string {
  try {
    const body = unwrapAICodeChunk(raw, observe, redactError)
    finalize(observe, true)
    return body
  } catch (error) {
    finalize(observe, false)
    throw error
  }
}

export function* responseParts(chunk: unknown): Iterable<JSONRecord> {
  const body = asRecord(chunk)
  if (!body || body.error != null || !Array.isArray(body.candidates)) return
  for (const candidate of body.candidates) {
    const content = asRecord(asRecord(candidate)?.content)
    if (!Array.isArray(content?.parts) || (content.role !== undefined && content.role !== "model")) continue
    for (const value of content.parts) {
      const part = asRecord(value)
      if (part) yield part
    }
  }
}

export function collectSignatures(chunk: unknown, out: string[]): void {
  for (const part of responseParts(chunk)) {
    const sig = part.thoughtSignature ?? part.thought_signature
    if (typeof sig === "string" && sig) out.push(sig)
  }
}

export function rewriteSSE(source: ReadableStream<Uint8Array>, observe?: Observe, signal?: AbortSignal, redactError?: RedactError,
  onError?: (raw: string) => Promise<void>): ReadableStream<Uint8Array> {
  const reader = source.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const encoder = new TextEncoder()
  let pending = ""
  let lines: string[] = []
  let data: string[] = []
  let skipLF = false
  let stopped = false
  let onAbort: (() => void) | undefined

  function stop(cancel: boolean, reason?: unknown) {
    if (stopped) return
    stopped = true
    if (cancel) finalize(observe, false)
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    const cancelled = cancel ? reader.cancel(reason).catch(() => {}) : undefined
    reader.releaseLock()
    return cancelled
  }

  async function event(): Promise<string> {
    if (data.length) {
      const raw = data.join("\n")
      let body = unwrapAICodeChunk(raw, observe, redactError)
      let failed = false
      try { failed = !!(inBandShape(JSON.parse(raw)) & errorShape) } catch {}
      if (failed) {
        await onError?.(raw)
        const envelope = asRecord(JSON.parse(body))
        if (envelope && !(Array.isArray(envelope.candidates) && envelope.candidates.length)) {
          const error = asRecord(envelope.error)
          if (error) error.code = inBandStatus(error)
          else if (asText(envelope.error)) envelope.error = { code: 502, message: envelope.error }
          body = JSON.stringify(envelope)
        }
      }
      for (const row of body.split("\n")) lines.push(`data: ${row}`)
    }
    const output = lines.length ? `${lines.join("\n")}\n\n` : ""
    data = []
    lines = []
    return output
  }

  function takeLine(): string | undefined {
    if (skipLF && pending) {
      if (pending[0] === "\n") pending = pending.slice(1)
      skipLF = false
    }
    const lineEnd = pending.search(/[\r\n]/)
    if (lineEnd < 0) return
    skipLF = pending[lineEnd] === "\r"
    const line = pending.slice(0, lineEnd)
    pending = pending.slice(lineEnd + 1)
    return line
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (!signal) return
      onAbort = () => {
        const error = new DOMException("Inference request was cancelled.", "AbortError")
        controller.error(error)
        void stop(true, error)
      }
      if (signal.aborted) onAbort()
      else signal.addEventListener("abort", onAbort, { once: true })
    },
    async pull(controller) {
      try {
        while (!stopped) {
          const line = takeLine()
          if (line === "") {
            const output = await event()
            if (stopped) return
            if (output) {
              controller.enqueue(encoder.encode(output))
              return
            }
          } else if (line !== undefined) {
            if (line === "data") data.push("")
            else if (line.startsWith("data:")) data.push(line.slice(line[5] === " " ? 6 : 5))
            else lines.push(line)
          } else {
            const { value, done } = await reader.read()
            if (stopped) return
            if (done) {
              pending += decoder.decode()
              finalize(observe, !pending && !lines.length && !data.length)
              stop(false)
              controller.close()
              return
            }
            pending += decoder.decode(value, { stream: true })
          }
        }
      } catch (error) {
        if (!stopped) {
          controller.error(error)
          void stop(true, error)
        }
      }
    },
    cancel: (reason) => stop(true, reason),
  }, { highWaterMark: 0 })
}
