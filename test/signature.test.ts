import { expect, test } from "bun:test"
import { SIGNATURE_CACHE_MAX, SIGNATURE_CACHE_TTL_MS } from "../src/constants"
import { createSignatureCache, createSignatureReplay, scrubSignatures, SKIP_THOUGHT_SIGNATURE } from "../src/protocol/signature"

test("signature cache is opaque, scoped, expiring and explicitly forgettable", () => {
  let time = 0
  const cache = createSignatureCache(() => time)
  const scope = "account\u0000session\u0000model"
  const opaque = " fixture-signature+/= "
  cache.remember(scope, opaque)
  expect(cache.recall(scope)).toBe(opaque)
  expect(cache.recall("other\u0000session\u0000model")).toBe("")
  time = SIGNATURE_CACHE_TTL_MS
  expect(cache.recall(scope)).toBe("")
  cache.remember(scope, opaque)
  cache.forget(scope)
  expect(cache.recall(scope)).toBe("")
})

test("server-side tool signatures never attach to functionCall replay and mismatch invalidates its scope", () => {
  const replay = createSignatureReplay(() => 0)
  const context = { accountKey: "account:login-1", model: "gemini-3-pro" }
  const response = replay.createResponseObserver(signedScope, context)
  response.observe(modelResponse([
    { functionCall: { id: "function-1", name: "lookup", args: { query: "q" } }, thoughtSignature: "function-signature" },
    { toolCall: { id: "server-1", name: "google_search" }, thoughtSignature: "server-tool-signature" },
  ]))
  response.finalize(true)
  const request = modelHistory([
    { functionCall: { id: "function-1", name: "lookup", args: { query: "q" } } },
    { toolCall: { id: "server-1", name: "google_search" }, thoughtSignature: "server-tool-signature" },
  ])
  expect(replay.apply(request, signedScope, context)).toEqual(modelHistory([
    { functionCall: { id: "function-1", name: "lookup", args: { query: "q" } }, thoughtSignature: "function-signature" },
    { toolCall: { id: "server-1", name: "google_search" } },
  ]))
  replay.invalidate(signedScope, context)
  expect(replay.apply(request, signedScope, context)).toEqual(modelHistory([
    { functionCall: { id: "function-1", name: "lookup", args: { query: "q" } }, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
    { toolCall: { id: "server-1", name: "google_search" } },
  ]))
})

test("a recalled live signature survives eviction of the least recently used entry", () => {
  const cache = createSignatureCache(() => 0, 2)
  cache.remember("first", "opaque-1")
  cache.remember("second", "opaque-2")
  expect(cache.recall("first")).toBe("opaque-1")
  cache.remember("third", "opaque-3")
  expect(cache.recall("second")).toBe("")
  expect(cache.recall("first")).toBe("opaque-1")
  expect(cache.recall("third")).toBe("opaque-3")
})

test("signature scrubbing only changes protocol part fields, not arguments", () => {
  const placeholder = { text: "unsigned", thoughtSignature: "unknown", thought_signature: "unknown" }
  const call = { functionCall: { name: "search", args: { thoughtSignature: "ordinary arg" } }, thoughtSignature: "observed" }
  const original = {
    contents: [{ role: "model", parts: [call, placeholder] }],
    systemInstruction: { parts: [{ text: "system", thoughtSignature: "unknown" }] },
  }
  expect(scrubSignatures(original, (sig) => sig === "observed")).toEqual({
    contents: [{ role: "model", parts: [call, { text: "unsigned" }] }],
    systemInstruction: { parts: [{ text: "system" }] },
  })
  expect(original.contents[0].parts[1]).toBe(placeholder)
})

type ToolCall = { name: string; args: { query: string }; id?: string }
type ToolPart = { functionCall: ToolCall; thoughtSignature?: string }
const signedScope = ["account", "signed-session", "model"]
const unsignedScope = ["account", "unsigned-session", "model"]

function candidates(parts: ToolPart[]) {
  return { candidates: [{ content: { role: "model", parts } }] }
}

function unsignedCalls(): ToolPart[] {
  return Array.from({ length: SIGNATURE_CACHE_MAX + 1 }, (_, index) => ({ functionCall: { name: "lookup", args: { query: `unsigned-${index}` } } }))
}

function history(functionCall: ToolCall, thoughtSignature?: string) {
  const id = functionCall.id ? { id: functionCall.id } : {}
  return { contents: [
    { role: "model", parts: [{ functionCall, ...(thoughtSignature ? { thoughtSignature } : {}) }] },
    { role: "user", parts: [{ functionResponse: { name: functionCall.name, ...id, response: { result: "fixture" } } }] },
  ] }
}

test("unsigned correlation churn cannot evict an unexpired signed tool call from another session", () => {
  let time = 0
  const replay = createSignatureReplay(() => time)
  const call = { name: "lookup", args: { query: "precise call" } }
  const signed: ToolPart = { functionCall: call, thoughtSignature: "opaque-signed-call" }
  replay.prepareResponse(candidates([signed]), signedScope)
  const unsigned = unsignedCalls()
  replay.prepareResponse(candidates(unsigned), unsignedScope)

  time = SIGNATURE_CACHE_TTL_MS - 1
  const resend = history(signed.functionCall)
  expect(replay.apply(resend, signedScope)).toEqual(history(call, "opaque-signed-call"))
  expect(replay.apply(resend, unsignedScope)).toEqual(history(signed.functionCall, SKIP_THOUGHT_SIGNATURE))

  const first = unsigned[0].functionCall
  const last = unsigned.at(-1)!.functionCall
  expect(replay.apply(history(first), unsignedScope)).toEqual(history(first, SKIP_THOUGHT_SIGNATURE))
  expect(replay.apply(history(last), unsignedScope)).toEqual(history({ name: last.name, args: last.args }, SKIP_THOUGHT_SIGNATURE))
  time++
  expect(replay.apply(resend, signedScope)).toEqual(history(signed.functionCall, SKIP_THOUGHT_SIGNATURE))
  expect(replay.apply(history(last), unsignedScope)).toEqual(history(last, SKIP_THOUGHT_SIGNATURE))
})

test("unsigned correlation churn cannot erase the ambiguity reset for a signed tool ID", () => {
  const replay = createSignatureReplay(() => 0)
  const call = { name: "lookup", args: { query: "precise call" }, id: "upstream-call-id" }
  replay.prepareResponse(candidates([{ functionCall: call, thoughtSignature: "opaque-first-call" }]), signedScope)
  replay.prepareResponse(candidates([{ functionCall: call }]), signedScope)
  expect(replay.apply(history(call), signedScope)).toEqual(history(call, SKIP_THOUGHT_SIGNATURE))

  replay.prepareResponse(candidates(unsignedCalls()), unsignedScope)
  replay.prepareResponse(candidates([{ functionCall: call, thoughtSignature: "opaque-repeat" }]), signedScope)
  expect(replay.apply(history(call), signedScope)).toEqual(history(call, SKIP_THOUGHT_SIGNATURE))
})

test("Gemini replay keeps owned text and call bypass sentinels but scrubs unowned stateless signatures", () => {
  const replay = createSignatureReplay(() => 0)
  const textPart = { text: "thoughtful answer", thoughtSignature: "opaque-text-sig" }
  replay.prepareResponse({ candidates: [{ content: { role: "model", parts: [textPart] } }] }, signedScope)

  const withSession = replay.apply({
    contents: [
      { role: "user", parts: [{ text: "hi", thoughtSignature: "user-forged" }] },
      { role: "model", parts: [
        textPart,
        { text: "other text", thoughtSignature: "foreign-text-sig" },
        { functionCall: { name: "read", id: "c1", args: {} }, thoughtSignature: "skip_thought_signature_validator" },
      ] },
    ],
    systemInstruction: { parts: [{ text: "sys", thoughtSignature: "sys-forged" }] },
  }, signedScope)

  expect(withSession).toEqual({
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [
        textPart,
        { text: "other text" },
        { functionCall: { name: "read", id: "c1", args: {} }, thoughtSignature: "skip_thought_signature_validator" },
      ] },
    ],
    systemInstruction: { parts: [{ text: "sys" }] },
  })

  const stateless = replay.apply({
    contents: [
      { role: "user", parts: [{ text: "hi", thoughtSignature: "user-forged" }] },
      { role: "model", parts: [
        { text: "model reply", thought_signature: "client-gemini-sig" },
        { functionCall: { name: "read", id: "c2", args: {} }, thoughtSignature: "skip_thought_signature_validator" },
      ] },
    ],
  }, undefined)

  expect(stateless).toEqual({
    contents: [
      { role: "user", parts: [{ text: "hi" }] },
      { role: "model", parts: [
        { text: "model reply" },
        { functionCall: { name: "read", id: "c2", args: {} }, thoughtSignature: "skip_thought_signature_validator" },
      ] },
    ],
  })
})

const claudeScope = ["account", "session", "claude-sonnet-4-5"]
const geminiContext = { accountKey: "account:login-1", model: "gemini-3-pro" }

function modelHistory(parts: Record<string, unknown>[]) {
  return { contents: [{ role: "model", parts }] }
}

function modelResponse(parts: Record<string, unknown>[]) {
  return { candidates: [{ index: 0, content: { role: "model", parts } }] }
}

test("stateless replay binds observed signatures to account, login generation and model with TTL", () => {
  let time = 0
  const replay = createSignatureReplay(() => time)
  const part = { thought: true, text: "complete thought", thoughtSignature: "owned-stateless" }
  replay.prepareResponse(modelResponse([part]), undefined, geminiContext)
  const input = modelHistory([part])
  const scrubbed = modelHistory([{ thought: true, text: "complete thought" }])
  expect(replay.apply(input, undefined, geminiContext)).toEqual(input)
  expect(replay.apply(input, undefined, { ...geminiContext, accountKey: "other:login-1" })).toEqual(scrubbed)
  expect(replay.apply(input, undefined, { ...geminiContext, accountKey: "account:login-2" })).toEqual(scrubbed)
  expect(replay.apply(input, undefined, { ...geminiContext, model: "gemini-3-flash" })).toEqual(scrubbed)
  expect(replay.apply(input)).toEqual(scrubbed)
  time = SIGNATURE_CACHE_TTL_MS
  expect(replay.apply(input, undefined, geminiContext)).toEqual(scrubbed)
})

test("session replay cannot bypass a changed login generation or an empty ownership key", () => {
  const replay = createSignatureReplay(() => 0)
  const part = { text: "answer", thoughtSignature: "scoped-login" }
  replay.prepareResponse(modelResponse([part]), signedScope, geminiContext)
  expect(replay.apply(modelHistory([part]), signedScope, geminiContext)).toEqual(modelHistory([part]))
  for (const accountKey of ["account:login-2", "", "   "]) {
    expect(replay.apply(modelHistory([part]), signedScope, { ...geminiContext, accountKey }))
      .toEqual(modelHistory([{ text: "answer" }]))
  }
})

test("stateless tool replay restores the native call only for its observed owner", () => {
  const replay = createSignatureReplay(() => 0)
  const part = { functionCall: { name: "lookup", args: { query: "fixture" } }, thoughtSignature: "owned-call" }
  replay.prepareResponse(candidates([part]), undefined, geminiContext)
  const visible = part.functionCall
  expect(visible).toHaveProperty("id", expect.stringMatching(/^call_/))
  expect(replay.apply(history(visible), undefined, geminiContext))
    .toEqual(history({ name: "lookup", args: { query: "fixture" } }, "owned-call"))
  expect(replay.apply(history(visible), undefined, { ...geminiContext, accountKey: "account:login-2" }))
    .toEqual(history(visible, SKIP_THOUGHT_SIGNATURE))
})

test("Claude drops unowned thinking and empty signature carriers without damaging visible text or turn order", () => {
  const replay = createSignatureReplay(() => 0)
  const input = { contents: [
    { role: "user", parts: [{ text: "first" }] },
    { role: "model", parts: [
      { thought: true, text: "unowned", thought_signature: "foreign" },
      { thought: true, text: "unsigned" },
      { text: "", thoughtSignature: "foreign-carrier" },
      { thoughtSignature: "foreign-carrier" },
    ] },
    { role: "user", parts: [{ text: "second" }] },
    { role: "user", parts: [{ text: "preexisting boundary" }] },
    { role: "model", parts: [
      { thought: true, text: "skip is not Claude", thoughtSignature: "skip_thought_signature_validator" },
      { text: "visible answer", thoughtSignature: "foreign" },
    ] },
  ] }
  const before = structuredClone(input)
  expect(replay.apply(input, claudeScope)).toEqual({ contents: [
    { role: "user", parts: [{ text: "first" }, { text: "second" }] },
    { role: "user", parts: [{ text: "preexisting boundary" }] },
    { role: "model", parts: [{ text: "visible answer" }] },
  ] })
  expect(input).toEqual(before)
})

test("Claude preserves only the matching owned thought and never puts Gemini sentinels on calls", () => {
  const replay = createSignatureReplay(() => 0)
  const owned = { thought: true, text: "owned thought", thoughtSignature: "claude-owned" }
  replay.prepareResponse(modelResponse([owned]), claudeScope)
  const call = { name: "lookup", id: "tool-1", args: { thoughtSignature: "ordinary argument" } }
  const parts = [
    owned,
    { ...owned, text: "changed thought" },
    { functionCall: call, thoughtSignature: "foreign-call" },
    { functionCall: { ...call, id: "tool-2" }, thoughtSignature: "skip_thought_signature_validator" },
  ]
  expect(replay.apply(modelHistory(parts), claudeScope)).toEqual(modelHistory([
    owned,
    { functionCall: call },
    { functionCall: { ...call, id: "tool-2" } },
  ]))
  replay.prepareResponse(modelResponse([{ functionCall: call }]), claudeScope)
  expect(replay.apply(modelHistory([{ functionCall: call, thoughtSignature: "skip_thought_signature_validator" }]), claudeScope))
    .toEqual(modelHistory([{ functionCall: call }]))
})

test("explicit Claude model context takes precedence over a Gemini scope even without ownership", () => {
  const replay = createSignatureReplay(() => 0)
  const input = modelHistory([
    { thought: true, text: "foreign thought", thoughtSignature: "unknown" },
    { functionCall: { name: "read", args: {} }, thoughtSignature: "unknown" },
  ])
  const expected = modelHistory([{ functionCall: { name: "read", args: {} } }])
  expect(replay.apply(input, ["account", "session", "gemini-3-pro"], { accountKey: "", model: "claude-sonnet-4-5" })).toEqual(expected)
  expect(replay.apply(input, undefined, { accountKey: "account:login-1", model: "claude-sonnet-4-5" })).toEqual(expected)
})

test.each(["sonnet-4", "fable-4", "opus-4", "haiku-4", "anthropic/sonnet-4", "provider-claude-sonnet-4"])
  ("Claude-family alias %s drops unknown thoughts and rejects Gemini call sentinels", (model) => {
    const replay = createSignatureReplay(() => 0)
    const input = modelHistory([
      { thought: true, text: "unsigned thought" },
      { thought: true, text: "foreign thought", thoughtSignature: "unknown" },
      { functionCall: { name: "read", args: {} }, thoughtSignature: "unknown" },
      { functionCall: { name: "write", args: {} }, thoughtSignature: "skip_thought_signature_validator" },
    ])
    const expected = modelHistory([
      { functionCall: { name: "read", args: {} } },
      { functionCall: { name: "write", args: {} } },
    ])
    const context = { accountKey: "account:login-1", model }
    expect(replay.apply(input, ["account", "session", "gemini-3-pro"], context)).toEqual(expected)
    expect(replay.apply(input, undefined, context)).toEqual(expected)
    expect(replay.apply(input, ["account", "session", model])).toEqual(expected)
  })

test("a completed response binds a detached signature to the entire contiguous thought, not its last chunk", () => {
  const replay = createSignatureReplay(() => 0)
  replay.prepareResponse(modelResponse([
    { thought: true, text: "first " },
    { thought: true, text: "second" },
    { thought: true, text: "", thought_signature: "complete-thought" },
    { text: "visible answer" },
  ]), claudeScope)
  expect(replay.apply(modelHistory([
    { thought: true, text: "first second", thoughtSignature: "complete-thought" },
    { text: "visible answer" },
  ]), claudeScope)).toEqual(modelHistory([
    { thought: true, text: "first second", thoughtSignature: "complete-thought" },
    { text: "visible answer" },
  ]))
})

test("response observers isolate concurrent streams and candidates while binding full semantic segments", () => {
  const replay = createSignatureReplay(() => 0)
  const first = replay.createResponseObserver(claudeScope)
  const second = replay.createResponseObserver(claudeScope)
  first.observe(modelResponse([{ thought: true, text: "first " }]))
  second.observe(modelResponse([{ thought: true, text: "other " }]))
  first.observe({ candidates: [
    { index: 1, content: { parts: [{ thought: true, text: "candidate " }] } },
    { index: 0, content: { parts: [{ thought: true, text: "stream" }] } },
  ] })
  second.observe(modelResponse([{ thought: true, text: "stream", thoughtSignature: "other-sig" }]))
  first.observe({ candidates: [
    { index: 0, content: { parts: [{ thought_signature: "first-sig" }] } },
    { index: 1, content: { parts: [{ thought: true, text: "one" }, { thoughtSignature: "candidate-sig" }] } },
  ] })
  first.finalize(true)
  second.finalize(true)
  expect(replay.apply(modelHistory([
    { thought: true, text: "first stream", thoughtSignature: "first-sig" },
    { thought: true, text: "other stream", thoughtSignature: "other-sig" },
    { thought: true, text: "candidate one", thoughtSignature: "candidate-sig" },
    { thought: true, text: "first other stream", thoughtSignature: "first-sig" },
    { thought: true, text: "first stream", thoughtSignature: "candidate-sig" },
  ]), claudeScope)).toEqual(modelHistory([
    { thought: true, text: "first stream", thoughtSignature: "first-sig" },
    { thought: true, text: "other stream", thoughtSignature: "other-sig" },
    { thought: true, text: "candidate one", thoughtSignature: "candidate-sig" },
  ]))
})

test("signature carriers cannot cross visible text, tools, candidate finish, or conflicting signature aliases", () => {
  const replay = createSignatureReplay(() => 0)
  const response = replay.createResponseObserver(claudeScope)
  response.observe(modelResponse([
    { thought: true, text: "early" },
    { text: "visible" },
    { thought: true, thoughtSignature: "orphan" },
    { thought: true, text: "later" },
    { functionCall: { name: "read", args: {} } },
    { thought: true, thoughtSignature: "after-tool" },
    { thought: true, text: "conflict", thoughtSignature: "a", thought_signature: "b" },
    { thoughtSignature: "after-conflict" },
  ]))
  response.observe({ candidates: [{ index: 0, finishReason: "STOP", content: { parts: [{ thought: true, text: "finished" }] } }] })
  response.observe(modelResponse([{ thoughtSignature: "after-finish" }]))
  response.finalize(true)
  expect(replay.apply(modelHistory([
    { thought: true, text: "early", thoughtSignature: "orphan" },
    { thought: true, text: "later", thoughtSignature: "after-tool" },
    { thought: true, text: "conflict", thoughtSignature: "after-conflict" },
    { thought: true, text: "finished", thoughtSignature: "after-finish" },
  ]), claudeScope)).toEqual({ contents: [] })
})

test("signed segments close at their signature instead of absorbing later thought segments", () => {
  const replay = createSignatureReplay(() => 0)
  const response = replay.createResponseObserver(claudeScope)
  response.observe(modelResponse([
    { thought: true, text: "one", thoughtSignature: "segment-one" },
    { thought: true, text: "two" },
    { thoughtSignature: "segment-two" },
  ]))
  response.finalize(true)
  expect(replay.apply(modelHistory([
    { thought: true, text: "one", thoughtSignature: "segment-one" },
    { thought: true, text: "two", thoughtSignature: "segment-two" },
    { thought: true, text: "onetwo", thoughtSignature: "segment-two" },
    { thought: true, text: "two", thoughtSignature: "segment-one" },
  ]), claudeScope)).toEqual(modelHistory([
    { thought: true, text: "one", thoughtSignature: "segment-one" },
    { thought: true, text: "two", thoughtSignature: "segment-two" },
  ]))
})

test("cancelled observers publish neither signatures nor call ID restoration and cannot be finalized twice", () => {
  const replay = createSignatureReplay(() => 0)
  const response = replay.createResponseObserver(undefined, geminiContext)
  const thought = { thought: true, text: "complete", thoughtSignature: "cancelled-thought" }
  const tool = { functionCall: { name: "read", args: { query: "fixture" } }, thoughtSignature: "cancelled-call" }
  response.observe(modelResponse([thought, tool]))
  const visible = tool.functionCall
  expect(visible).toHaveProperty("id", expect.stringMatching(/^call_/))
  expect(replay.apply(history(visible), undefined, geminiContext)).toEqual(history(visible, SKIP_THOUGHT_SIGNATURE))
  response.finalize(false)
  response.finalize(true)
  response.observe(modelResponse([thought]))
  expect(replay.apply(history(visible), undefined, geminiContext)).toEqual(history(visible, SKIP_THOUGHT_SIGNATURE))
  expect(replay.apply(modelHistory([thought]), undefined, geminiContext))
    .toEqual(modelHistory([{ thought: true, text: "complete" }]))
})

test("successful observers commit staged tool identity, preserve missing args, and keep duplicate IDs ambiguous", () => {
  const replay = createSignatureReplay(() => 0)
  const response = replay.createResponseObserver(signedScope)
  const chunk = modelResponse([{ function_call: { name: "read" }, thought_signature: "tool-sig" }])
  response.observe(chunk)
  const call = chunk.candidates[0].content.parts[0].function_call as { name: string; id: string }
  response.finalize(true)
  expect(replay.apply(modelHistory([{ functionCall: { ...call, args: {} } }]), signedScope))
    .toEqual(modelHistory([{ functionCall: { name: "read" }, thoughtSignature: "tool-sig" }]))
  const duplicate = replay.createResponseObserver(signedScope)
  duplicate.observe(modelResponse([{ functionCall: { name: "read", id: call.id } }]))
  duplicate.finalize(true)
  expect(replay.apply(modelHistory([{ functionCall: { ...call, args: {} } }]), signedScope))
    .toEqual(modelHistory([{ functionCall: { ...call, args: {} }, thoughtSignature: SKIP_THOUGHT_SIGNATURE }]))
})

test("Gemini falls back to skip sentinel when redaction mutates functionCall args or history arrives unsigned, keeping parallel calls clean", () => {
  const replay = createSignatureReplay(() => 0)
  const call1 = { name: "default_api:run_command", id: "call-redacted", args: { CommandLine: "echo raw-secret" } }
  const call2 = { name: "default_api:read_file", id: "call-parallel", args: { Path: "/tmp/a" } }
  replay.prepareResponse(candidates([
    { functionCall: call1, thoughtSignature: "owned-real-sig" },
    { functionCall: call2 },
  ]), signedScope)

  // Redaction replaces a secret in call1.args: owned signature must not be replayed,
  // and first call in the turn gets SKIP_THOUGHT_SIGNATURE while parallel call2 stays unsigned.
  const redactedCall1 = { ...call1, args: { CommandLine: "echo [REDACTED]" } }
  expect(replay.apply(modelHistory([
    { functionCall: redactedCall1, thoughtSignature: "owned-real-sig" },
    { functionCall: call2 },
  ]), signedScope)).toEqual(modelHistory([
    { functionCall: redactedCall1, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
    { functionCall: call2 },
  ]))

  // Unsigned cross-provider failover history (no signature on incoming functionCall)
  // gets SKIP_THOUGHT_SIGNATURE on the first functionCall of each model turn.
  const failover = { name: "default_api:run_command", id: "agr-call-1", args: { CommandLine: "ls" } }
  expect(replay.apply(modelHistory([{ functionCall: failover }]), signedScope)).toEqual(modelHistory([
    { functionCall: failover, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
  ]))

  // Interleaved text starts a new call group in the same model turn.
  expect(replay.apply(modelHistory([
    { functionCall: call1, thoughtSignature: "owned-real-sig" },
    { text: "intermediate text" },
    { functionCall: failover },
  ]), signedScope)).toEqual(modelHistory([
    { functionCall: call1, thoughtSignature: "owned-real-sig" },
    { text: "intermediate text" },
    { functionCall: failover, thoughtSignature: SKIP_THOUGHT_SIGNATURE },
  ]))

  // Claude never receives the Gemini skip sentinel even for unsigned or redacted calls.
  expect(replay.apply(modelHistory([{ functionCall: failover }]), claudeScope)).toEqual(modelHistory([
    { functionCall: failover },
  ]))
})
