import { expect, test } from "bun:test"
import { collectSignatures, rewriteSSE, unwrapAICodeBody, unwrapAICodeChunk } from "../src/protocol/response"
import { createSignatureReplay } from "../src/protocol/signature"
import { redactErrorBody } from "../src/protocol/errors"

test("Gemini chunks are always bare; in-band errors and non-JSON markers are preserved", () => {
  const flat = '{"candidates":[{"content":{"parts":[{"text":"hello"}]}}]}'
  expect(unwrapAICodeChunk(flat)).toBe(flat)
  expect(unwrapAICodeChunk(`{"response":${flat},"outerId":"not Gemini"}`)).toBe(flat)
  expect(unwrapAICodeChunk('{"error":{"code":403}, "response":{}}')).toBe('{"error":{"code":403}, "response":{}}')
  expect(unwrapAICodeChunk("[DONE]")).toBe("[DONE]")
})

test("aliases and finish reasons normalize without transforming user tool arguments", () => {
  const raw = JSON.stringify({ response: {
    usage_metadata: { prompt_token_count: 5, candidates_tokens_details: [{ modality: "TEXT", token_count: 2 }] },
    response_id: "request-1", model_version: "model-1", prompt_feedback: { block_reason: "SAFETY" },
    candidates: [{ finish_reason: 2, content: { parts: [{
      function_call: { name: "search", args: { leave_me_alone: true } }, thought_signature: "opaque",
    }] } }, { finishReason: 99 }, { finishReason: 15 }],
  } })
  expect(JSON.parse(unwrapAICodeBody(raw))).toEqual({
    usageMetadata: { promptTokenCount: 5, candidatesTokensDetails: [{ modality: "TEXT", tokenCount: 2 }] },
    responseId: "request-1", modelVersion: "model-1", promptFeedback: { blockReason: "SAFETY" },
    candidates: [{ finishReason: "MAX_TOKENS", content: { parts: [{
      functionCall: { name: "search", args: { leave_me_alone: true } }, thoughtSignature: "opaque",
    }] } }, { finishReason: "FINISH_REASON_UNSPECIFIED" }, { finishReason: "NO_IMAGE" }],
  })
  expect(JSON.parse(unwrapAICodeBody('{"response":{"total_tokens":7,"cached_content_token_count":2}}')))
    .toEqual({ totalTokens: 7, cachedContentTokenCount: 2 })
})

test("collectSignatures reads Gemini parts and not arbitrary nested data", () => {
  const signatures: string[] = []
  collectSignatures({ candidates: [{ content: { parts: [
    { thought: true, thoughtSignature: "thought" }, { text: "hello", thoughtSignature: "text" },
    { functionCall: { name: "search", args: { thoughtSignature: "argument" } }, thoughtSignature: "call" },
  ] } }] }, signatures)
  expect(signatures).toEqual(["thought", "text", "call"])
})

test("SSE transforms only on demand, even when a chunk contains multiple events, and releases its reader", async () => {
  const seen: unknown[] = []
  const encoder = new TextEncoder()
  let sourcePulls = 0
  let cancelled: unknown
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      sourcePulls++
      controller.enqueue(encoder.encode('data: {"response":{"candidates":[]}}\n\ndata: {"total_tokens":2}\n\n'))
    },
    cancel(reason) { cancelled = reason },
  }, { highWaterMark: 0 })
  const transformed = rewriteSSE(source, (body) => seen.push(body))
  await Promise.resolve()
  expect(sourcePulls).toBe(0)
  const reader = transformed.getReader()
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"candidates":[]}\n\n')
  expect(seen).toEqual([{ candidates: [] }])
  await Promise.resolve()
  expect(sourcePulls).toBe(1)
  expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"totalTokens":2}\n\n')
  expect(sourcePulls).toBe(1)
  await reader.cancel("stop")
  expect(cancelled).toBe("stop")
  expect(source.locked).toBe(false)
})

test("aborting an outstanding SSE read cancels the source and releases the lock", async () => {
  const { promise: pulling, resolve: started } = Promise.withResolvers<void>()
  let cancelled = false
  const source = new ReadableStream<Uint8Array>({
    pull() { started() },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const abort = new AbortController()
  const reader = rewriteSSE(source, undefined, abort.signal).getReader()
  const outcome = reader.read().catch((error: Error) => error.name)
  await pulling
  abort.abort()
  expect(await outcome).toBe("AbortError")
  expect(cancelled).toBe(true)
  expect(source.locked).toBe(false)
})

test("SSE dispatches on CR without reading ahead for LF, including split multibyte text", async () => {
  const encoder = new TextEncoder()
  const text = new TextDecoder()
  const frame = encoder.encode('id: fixture\rdata: {"response":{"response_id":"🌸"}}\r\r')
  const split = frame.indexOf(0xf0) + 1
  const chunks = [frame.subarray(0, split), frame.subarray(split), encoder.encode("\ndata: [DONE]\r\n\r\n")]
  let read = 0
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      const chunk = chunks[read++]
      if (chunk) controller.enqueue(chunk)
      else controller.close()
    },
  }, { highWaterMark: 0 })
  const reader = rewriteSSE(source).getReader()
  expect(text.decode((await reader.read()).value)).toBe('id: fixture\ndata: {"responseId":"🌸"}\n\n')
  expect(read).toBe(2)
  expect(text.decode((await reader.read()).value)).toBe("data: [DONE]\n\n")
  expect((await reader.read()).done).toBe(true)
})

test.each(["", "\n", "\r\n"])("SSE EOF never emits or observes a frame without a blank line (%j)", async (lineEnd) => {
  const complete = 'data: {"candidates":[]}\n\n'
  const incomplete = 'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"query"},"thoughtSignature":"discard"}]}}]}'
  const source = new Response(complete + incomplete + lineEnd).body!
  const seen: unknown[] = []
  const output = await new Response(rewriteSSE(source, (chunk) => seen.push(chunk))).text()
  expect({ output, seen }).toEqual({ output: complete, seen: [{ candidates: [] }] })
  expect(source.locked).toBe(false)
})

const replayScope = ["account:login-1", "session", "claude-sonnet-4-5"]
const thought = { thought: true, text: "complete thought", thoughtSignature: "response-signature" }
const signedHistory = { contents: [{ role: "model", parts: [thought] }] }

function reply(parts: Record<string, unknown>[]) {
  return { candidates: [{ index: 0, content: { role: "model", parts } }] }
}

function event(body: unknown) {
  return `data: ${JSON.stringify(body)}\n\n`
}

test("a unary observer commits the complete response but never commits an error's embedded candidate", () => {
  const replay = createSignatureReplay(() => 0)
  const observer = replay.createResponseObserver(replayScope)
  const raw = JSON.stringify({ response: reply([thought]) })
  expect(JSON.parse(unwrapAICodeBody(raw, observer))).toEqual(reply([thought]))
  expect(replay.apply(signedHistory, replayScope)).toEqual(signedHistory)
  const failed = createSignatureReplay(() => 0)
  unwrapAICodeBody(JSON.stringify({ error: { code: 403 }, response: reply([thought]) }), failed.createResponseObserver(replayScope))
  expect(failed.apply(signedHistory, replayScope)).toEqual({ contents: [] })
})

test("malformed unary JSON redacts echoed credentials and discards staged signatures", () => {
  const replay = createSignatureReplay(() => 0)
  const observer = replay.createResponseObserver(replayScope)
  observer.observe(reply([thought]))
  const raw = '{"message":"upstream echoed fixture-malformed-access-token"'
  const redact = (body: string) => redactErrorBody(body, new Set(["fixture-malformed-access-token"]))
  expect(unwrapAICodeBody(raw, observer, redact)).toBe('{"message":"upstream echoed [redacted]"')
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
})

test("malformed SSE data redacts echoed credentials without committing earlier signed events", async () => {
  const replay = createSignatureReplay(() => 0)
  const raw = event(reply([thought])) + 'data: {"message":"upstream echoed fixture-malformed-access-token"\n\ndata: [DONE]\n\n'
  const redact = (body: string) => redactErrorBody(body, new Set(["fixture-malformed-access-token"]))
  const output = await new Response(rewriteSSE(new Response(raw).body!, replay.createResponseObserver(replayScope), undefined, redact)).text()
  expect(output).toBe(event(reply([thought])) + 'data: {"message":"upstream echoed [redacted]"\n\ndata: [DONE]\n\n')
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
})

test("a legal DONE marker bypasses error redaction and still permits a completed signature replay", async () => {
  const replay = createSignatureReplay(() => 0)
  const raw = event(reply([thought])) + 'data: [DONE]\n\n'
  const redact = (body: string) => redactErrorBody(body, new Set(["[DONE]"]))
  const output = await new Response(rewriteSSE(new Response(raw).body!, replay.createResponseObserver(replayScope), undefined, redact)).text()
  expect(output).toBe(raw)
  expect(replay.apply(signedHistory, replayScope)).toEqual(signedHistory)
})

test("SSE commits a split thought and detached signature only after a clean end", async () => {
  const replay = createSignatureReplay(() => 0)
  const source = new Response([
    event({ response: reply([{ thought: true, text: "complete " }]) }),
    event(reply([{ thought: true, text: "thought" }])),
    event(reply([{ thought_signature: "response-signature" }])),
    "data: [DONE]\n\n",
  ].join("")).body!
  const reader = rewriteSSE(source, replay.createResponseObserver(replayScope)).getReader()
  await reader.read()
  await reader.read()
  await reader.read()
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
  expect(new TextDecoder().decode((await reader.read()).value)).toBe("data: [DONE]\n\n")
  expect((await reader.read()).done).toBe(true)
  expect(replay.apply(signedHistory, replayScope)).toEqual(signedHistory)
  expect(source.locked).toBe(false)
})

test.each(["data: {", 'data: {"candidates":[]}\n'])
  ("an incomplete SSE event discards even earlier complete signed events (%j)", async (tail) => {
    const replay = createSignatureReplay(() => 0)
    const source = new Response(event(reply([thought])) + tail).body!
    const output = await new Response(rewriteSSE(source, replay.createResponseObserver(replayScope))).text()
    expect(output).toBe(event(reply([thought])))
    expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
    expect(source.locked).toBe(false)
  })

test.each(["cancel", "abort"])("SSE %s discards a delivered signature and unread complete events", async (kind) => {
  const replay = createSignatureReplay(() => 0)
  let cancelled = false
  const source = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(new TextEncoder().encode(event(reply([thought])) + event(reply([thought])))) },
    cancel() { cancelled = true },
  }, { highWaterMark: 0 })
  const abort = new AbortController()
  const reader = rewriteSSE(source, replay.createResponseObserver(replayScope), abort.signal).getReader()
  await reader.read()
  if (kind === "cancel") await reader.cancel("done")
  else {
    abort.abort()
    await expect(reader.read()).rejects.toHaveProperty("name", "AbortError")
  }
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
  expect(cancelled).toBe(true)
  expect(source.locked).toBe(false)
})

test.each([
  { raw: { error: { code: 403, status: "PERMISSION_DENIED" } }, output: { error: { code: 403, status: "PERMISSION_DENIED" } } },
  { raw: { response: { error: { code: 429, status: "RESOURCE_EXHAUSTED" } } }, output: { error: { code: 429, status: "RESOURCE_EXHAUSTED" } } },
  {
    raw: { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCOUNT_DISABLED" }] },
    output: { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCOUNT_DISABLED" }] },
  },
])("SSE structured errors discard staged signatures and await the raw error hook (%j)", async ({ raw: error, output }) => {
  const replay = createSignatureReplay(() => 0)
  const { promise, resolve } = Promise.withResolvers<void>()
  const { promise: started, resolve: markStarted } = Promise.withResolvers<void>()
  const received: string[] = []
  const onError = async (raw: string) => { received.push(raw); markStarted(); await promise }
  const reader = rewriteSSE(new Response(event(reply([thought])) + event(error)).body!, replay.createResponseObserver(replayScope), undefined, undefined, onError).getReader()
  await reader.read()
  let delivered = false
  const failure = reader.read().then((value) => { delivered = true; return value })
  await Promise.race([started, failure])
  expect(delivered).toBe(false)
  expect(received).toEqual([JSON.stringify(error)])
  resolve()
  expect(new TextDecoder().decode((await failure).value)).toBe(event(output))
  expect((await reader.read()).done).toBe(true)
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
})

test("normal text and tool result strings never invoke the SSE error hook", async () => {
  const replay = createSignatureReplay(() => 0)
  const raw = event(reply([thought, { text: "ACCOUNT_DISABLED" }, {
    functionCall: { name: "fixture", args: { error: "ACCOUNT_DISABLED", reason: "PERMISSION_DENIED" }, id: "call" },
  }]))
  let failures = 0
  await new Response(rewriteSSE(new Response(raw).body!, replay.createResponseObserver(replayScope), undefined, undefined,
    async () => { failures++ })).text()
  expect(failures).toBe(0)
  expect(replay.apply(signedHistory, replayScope)).toEqual(signedHistory)
})

test.each(["invalid-json", "source-error", "truncated-utf8"])("SSE %s does not commit previously observed signatures", async (failure) => {
  const replay = createSignatureReplay(() => 0)
  let pulls = 0
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pulls++) controller.enqueue(new TextEncoder().encode(event(reply([thought]))))
      else if (failure === "source-error") controller.error(new Error("fixture source failed"))
      else {
        controller.enqueue(failure === "invalid-json" ? new TextEncoder().encode("data: {oops}\n\n") : new Uint8Array([0xe4, 0xb8]))
        controller.close()
      }
    },
  }, { highWaterMark: 0 })
  const output = new Response(rewriteSSE(source, replay.createResponseObserver(replayScope))).text()
  if (failure === "invalid-json") expect(await output).toContain("data: {oops}\n\n")
  else await expect(output).rejects.toBeInstanceOf(Error)
  expect(replay.apply(signedHistory, replayScope)).toEqual({ contents: [] })
  expect(source.locked).toBe(false)
})

test("grounding_metadata and citation_metadata subfields are normalized to camelCase without altering URLs", () => {
  const raw = JSON.stringify({
    response: {
      candidates: [{
        content: { role: "model", parts: [{ text: "Go 1.27 is out." }] },
        finish_reason: "STOP",
        grounding_metadata: {
          web_search_queries: ["latest go release"],
          grounding_chunks: [{ web: { uri: "https://example.test/auth_success_gemini", title: "go.dev" } }],
          grounding_supports: [{ segment: { start_index: 0, end_index: 15 }, grounding_chunk_indices: [0] }],
        },
        citation_metadata: { citation_sources: [{ start_index: 0, end_index: 15, uri: "https://example.test/a_b" }] },
      }],
    },
  })
  expect(JSON.parse(unwrapAICodeBody(raw))).toEqual({
    candidates: [{
      content: { role: "model", parts: [{ text: "Go 1.27 is out." }] },
      finishReason: "STOP",
      groundingMetadata: {
        webSearchQueries: ["latest go release"],
        groundingChunks: [{ web: { uri: "https://example.test/auth_success_gemini", title: "go.dev" } }],
        groundingSupports: [{ segment: { startIndex: 0, endIndex: 15 }, groundingChunkIndices: [0] }],
      },
      citationMetadata: { citationSources: [{ startIndex: 0, endIndex: 15, uri: "https://example.test/a_b" }] },
    }],
  })
})

test("image parts retain bytes, MIME type and file references in unary and streamed replies", async () => {
  const parts = [{ inline_data: { mime_type: "image/png", data: "AQID" } }, { file_data: { mime_type: "image/jpeg", file_uri: "fixture:jpg" } }]
  const expected = reply([{ inlineData: { mimeType: "image/png", data: "AQID" } }, { fileData: { mimeType: "image/jpeg", fileUri: "fixture:jpg" } }])
  const data = { response: reply(parts) }
  expect(JSON.parse(unwrapAICodeBody(JSON.stringify(data)))).toEqual(expected)
  const frame = await new Response(rewriteSSE(new Response(event(data)).body!)).text()
  expect(JSON.parse(frame.slice(6))).toEqual(expected)
})

test.each([[{ code: 14, status: "UNAVAILABLE" }, 503], [{ status_code: 503 }, 503], [{ code: 999 }, 502], [{ code: false, status: "INVALID_ARGUMENT" }, 400], [{ code: 8 }, 429]] as const)(
  "SSE maps wrapped error %j to an HTTP code without replaying earlier events", async (error, code) => {
    const first = event(reply([{ text: "partial" }]))
    const wire = first + `data: {"response":{\ndata: "error":${JSON.stringify(error)}}}\n\n`
    const output = await new Response(rewriteSSE(new Response(wire).body!)).text()
    expect(output).toBe(first + event({ error: { ...error, code } }))
  },
)
