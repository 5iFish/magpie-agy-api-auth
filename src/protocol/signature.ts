import { createHash, randomUUID } from "node:crypto"
import { asRecord } from "../auth/token"
import { SIGNATURE_CACHE_MAX, SIGNATURE_CACHE_TTL_MS } from "../constants"
import { isClaudeModel } from "./envelope"
import type { ResponseObserver } from "./response"

type JSONRecord = Record<string, unknown>

export interface SignatureContext {
  /** Trusted account + login generation; stable across access-token refreshes. */
  accountKey: string
  model: string
}

function replayScope(scope?: readonly string[], context?: SignatureContext): readonly string[] | undefined {
  if (context) {
    if (!context.accountKey.trim() || !context.model.trim()) return
    return ["owner", context.accountKey, context.model, ...(scope ? ["session", ...scope] : ["stateless"])]
  }
  return scope?.length ? ["legacy", ...scope] : undefined
}

function targetsClaude(scope?: readonly string[], context?: SignatureContext): boolean {
  const model = context?.model ?? scope?.find((value) => isClaudeModel(value) || /(?:^|\/)gemini(?:-|$)/i.test(value)) ?? ""
  return isClaudeModel(model)
}

export interface SignatureCache {
  remember(key: string, sig: string): void
  recall(key: string): string
  forget(key: string): void
}

function expiringCache<Value>(now: () => number, max = SIGNATURE_CACHE_MAX, ttl = SIGNATURE_CACHE_TTL_MS) {
  const cache = new Map<string, { value: Value; expires: number }>()
  return {
    remember(key: string, value: Value) {
      if (max < 1 || ttl <= 0) return
      cache.delete(key)
      cache.set(key, { value, expires: now() + ttl })
      if (cache.size > max) cache.delete(cache.keys().next().value!)
    },
    recall(key: string): Value | undefined {
      const entry = cache.get(key)
      cache.delete(key)
      if (!entry || entry.expires <= now()) return
      cache.set(key, entry)
      return entry.value
    },
    forget(key: string) { cache.delete(key) },
    forgetMatching(predicate: (key: string) => boolean) {
      for (const key of cache.keys()) if (predicate(key)) cache.delete(key)
    },
  }
}

export function createSignatureCache(now: () => number, max = SIGNATURE_CACHE_MAX, ttl = SIGNATURE_CACHE_TTL_MS): SignatureCache {
  const cache = expiringCache<string>(now, max, ttl)
  return { ...cache, recall: (key) => cache.recall(key) ?? "" }
}

export const SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator"
const skipBytes = Buffer.from(SKIP_THOUGHT_SIGNATURE)
const forbiddenEncodedSignatures = new Set([skipBytes.toString("base64"), skipBytes.toString("base64url")])
const callFields = ["functionCall", "function_call"]
const responseFields = ["functionResponse", "function_response"]
const partTypes = [
  ...callFields, ...responseFields, "text", "inlineData", "inline_data", "fileData", "file_data",
  "executableCode", "executable_code", "codeExecutionResult", "code_execution_result",
]

function isSkipSentinel(sig: unknown): boolean {
  return typeof sig === "string" && sig.trim() === SKIP_THOUGHT_SIGNATURE
}

function isForbiddenEncoded(sig: unknown): boolean {
  return typeof sig === "string" && forbiddenEncodedSignatures.has(sig.trim())
}

function rawSignature(part: JSONRecord): string {
  const { thoughtSignature, thought_signature: alias } = part
  if (thoughtSignature !== undefined && alias !== undefined && thoughtSignature !== alias) return ""
  const sig = thoughtSignature ?? alias
  return typeof sig === "string" && sig.trim() && !isForbiddenEncoded(sig) ? sig : ""
}

function realSignature(part: JSONRecord): string {
  const sig = rawSignature(part)
  return sig && !isSkipSentinel(sig) ? sig : ""
}

function singleCallField(part: JSONRecord): string | undefined {
  let matched: string | undefined
  for (const field of callFields) {
    if (asRecord(part[field]) === undefined) continue
    if (matched) return undefined
    matched = field
  }
  return matched && unambiguous(part, matched) ? matched : undefined
}

function hasAnyCallField(part: JSONRecord): boolean {
  return callFields.some((field) => asRecord(part[field]) !== undefined)
}

function hasServerSideToolField(part: JSONRecord): boolean {
  return ["toolCall", "tool_call", "toolResponse", "tool_response"].some((field) => asRecord(part[field]) !== undefined)
}

function rewriteSignatures<Body>(body: Body, visit: (part: JSONRecord, clean: JSONRecord, role: unknown) => void, claude = false): Body {
  const record = asRecord(body)
  if (!record) return body
  function cleanContent(value: unknown, history: boolean): unknown {
    const content = asRecord(value)
    if (!Array.isArray(content?.parts)) return value
    const parts = content.parts.flatMap((value: unknown) => {
      const part = asRecord(value)
      if (!part) return [value]
      const { thoughtSignature: _camel, thought_signature: _snake, ...clean } = part
      if (hasServerSideToolField(part)) {
        return [clean]
      }
      visit(part, clean, history ? content.role : undefined)
      if (claude && !realSignature(clean)) {
        const carrier = (_camel !== undefined || _snake !== undefined) &&
          Object.keys(clean).every((key) => key === "text" && clean.text === "")
        if (part.thought === true || carrier) return []
      }
      return [clean]
    })
    if (claude && history && content.role === "model" && content.parts.length && !parts.length) return undefined
    return { ...content, parts }
  }
  const clean = { ...record }
  if (Array.isArray(record.contents)) {
    const contents: unknown[] = []
    let droppedModel = false
    for (const value of record.contents) {
      const content = cleanContent(value, true)
      if (content === undefined && value !== undefined) {
        droppedModel = true
        continue
      }
      const previous = asRecord(contents.at(-1))
      const current = asRecord(content)
      if (droppedModel && previous?.role === "user" && current?.role === "user" &&
        Array.isArray(previous.parts) && Array.isArray(current.parts)) {
        contents[contents.length - 1] = { ...previous, parts: [...previous.parts, ...current.parts] }
      } else contents.push(content)
      droppedModel = false
    }
    clean.contents = contents
  }
  for (const field of ["systemInstruction", "system_instruction"]) {
    if (Object.hasOwn(record, field)) clean[field] = cleanContent(record[field], false)
  }
  return clean as Body
}

export function scrubSignatures<Body>(body: Body, keep: (sig: string) => boolean): Body {
  return rewriteSignatures(body, (part, clean) => {
    const sig = realSignature(part)
    if (sig && keep(sig)) clean.thoughtSignature = sig
  })
}

function digestOf(call: JSONRecord): string {
  const canonical = JSON.stringify(call, (_key, value: unknown) => {
    const record = asRecord(value)
    return record ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])) : value
  })
  return createHash("sha256").update(canonical).digest("hex")
}

type ObservedCall = { digest: string; sig: string; original?: { id?: string | null; args?: "missing" | "null" } }
type MatchedPart = { field: string; clean: JSONRecord; value: JSONRecord }
type MatchedCall = MatchedPart & { observed: ObservedCall; part: JSONRecord }
type CallCandidate = { part: JSONRecord; clean: JSONRecord; id: string }

function unambiguous(part: JSONRecord, field: string): boolean {
  return !partTypes.some((key) => key !== field && Object.hasOwn(part, key))
}

function rememberUnique<Value>(matches: Map<string, Value | undefined>, id: string, value?: Value): void {
  matches.set(id, matches.has(id) ? undefined : value)
}

function restoreCall(call: JSONRecord, observed: ObservedCall): JSONRecord | undefined {
  const { original } = observed
  if (!original) return digestOf(call) === observed.digest ? call : undefined
  const restored = { ...call }
  if (original.id === undefined) delete restored.id
  else restored.id = original.id
  const args = asRecord(restored.args)
  if (original.args && args && Object.keys(args).length === 0) {
    if (original.args === "missing") delete restored.args
    else restored.args = null
  }
  return digestOf(restored) === observed.digest ? restored : undefined
}

function ensureGeminiTurnCallSignatures(request: JSONRecord): void {
  if (!Array.isArray(request.contents)) return
  for (const value of request.contents) {
    const content = asRecord(value)
    if (content?.role !== "model" || !Array.isArray(content.parts)) continue
    let inCallGroup = false
    for (const entry of content.parts) {
      const part = asRecord(entry)
      if (!part) continue
      const isCall = singleCallField(part) !== undefined
      if (isCall) {
        if (!inCallGroup && !(typeof part.thoughtSignature === "string" && part.thoughtSignature.trim())) {
          part.thoughtSignature = SKIP_THOUGHT_SIGNATURE
        }
        inCallGroup = true
      } else if (part.thought !== true) {
        inCallGroup = false
      }
    }
  }
}

export function createSignatureReplay(now: () => number) {
  const signed = expiringCache<ObservedCall | null>(now)
  const unsigned = expiringCache<ObservedCall | null>(now)
  const textParts = expiringCache<string>(now)
  const keyOf = (scope: readonly string[], id: string) => JSON.stringify([...scope, id])
  function locate(key: string) {
    const signedCall = signed.recall(key)
    if (signedCall !== undefined) return { cache: signed, observed: signedCall }
    const unsignedCall = unsigned.recall(key)
    if (unsignedCall !== undefined) return { cache: unsigned, observed: unsignedCall }
  }
  return {
    invalidate(scope?: readonly string[], context?: SignatureContext) {
      const owned = replayScope(scope, context)
      if (!owned) return
      const prefix = JSON.stringify(owned).slice(0, -1)
      for (const cache of [signed, unsigned, textParts]) cache.forgetMatching((key) => key.startsWith(prefix))
    },
    apply(body: JSONRecord, scope?: readonly string[], context?: SignatureContext): JSONRecord {
      const claude = targetsClaude(scope, context)
      scope = replayScope(scope, context)
      if (!scope) {
        const request = rewriteSignatures(body, (part, clean, role) => {
          if (!claude && role === "model" && singleCallField(part) && isSkipSentinel(rawSignature(part))) {
            clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE
          }
        }, claude)
        if (!claude) ensureGeminiTurnCallSignatures(request)
        return request
      }
      const calls = new Map<string, MatchedCall | undefined>()
      const results = new Map<string, MatchedPart | undefined>()
      const callCandidates: CallCandidate[] = []
      const request = rewriteSignatures(body, (part, clean, role) => {
        if (hasServerSideToolField(part)) return
        if (role === "model" && !hasAnyCallField(part)) {
          const sig = realSignature(part)
          if (sig && textParts.recall(keyOf(scope, digestOf(clean))) === sig) clean.thoughtSignature = sig
          return
        }
        const callField = role === "model" ? singleCallField(part) : undefined
        if (callField) {
          const call = asRecord(part[callField])
          callCandidates.push({ part, clean, id: typeof call?.id === "string" ? call.id : "" })
        }
        for (const field of callFields) {
          const call = asRecord(part[field])
          if (typeof call?.id !== "string" || !call.id) continue
          const observed = locate(keyOf(scope, call.id))?.observed
          if (!observed) continue
          const value = role === "model" && unambiguous(part, field) ? restoreCall(call, observed) : undefined
          rememberUnique(calls, call.id, value ? { field, clean, value, observed, part } : undefined)
        }
        for (const field of responseFields) {
          const value = asRecord(part[field])
          if (typeof value?.id !== "string" || !value.id) continue
          const valid = role === "user" && unambiguous(part, field)
          rememberUnique(results, value.id, valid ? { field, clean, value } : undefined)
        }
      }, claude)
      const handled = new Set<JSONRecord>()
      for (const [id, match] of calls) {
        if (!match) continue
        const { clean, field, observed, part, value } = match
        if (observed.original) {
          const result = results.get(id)
          if (results.has(id) && (!result || result.value.name !== value.name)) continue
          clean[field] = claude ? { ...value, id } : value
          if (result && !claude) {
            const { id: _id, ...restored } = result.value
            result.clean[result.field] = restored
          }
        }
        handled.add(clean)
        if (observed.sig && [part.thoughtSignature, part.thought_signature].every((sig) =>
          sig === undefined || isSkipSentinel(sig) || isForbiddenEncoded(sig) || sig === observed.sig)) {
          clean.thoughtSignature = observed.sig
        } else if (!claude && !observed.sig && isSkipSentinel(rawSignature(part))) {
          clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE
        }
      }
      for (const { part, clean } of callCandidates) {
        if (claude || handled.has(clean)) continue
        if (isSkipSentinel(rawSignature(part))) {
          clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE
        }
      }
      if (!claude) ensureGeminiTurnCallSignatures(request)
      return request
    },
    createResponseObserver(scope?: readonly string[], context?: SignatureContext): ResponseObserver {
      const ownedScope = replayScope(scope, context)
      const pendingCalls: { key: string; observed: ObservedCall | null }[] = []
      const pendingText: { key: string; sig: string }[] = []
      const segments = new Map<string, JSONRecord>()
      const finished = new Set<string>()
      let responseID = ""
      let closed = false
      const rememberText = (part: JSONRecord, sig: string) => {
        if (ownedScope) pendingText.push({ key: keyOf(ownedScope, digestOf(part)), sig })
      }
      return {
        observe(chunk) {
          if (closed || !ownedScope || !Array.isArray(chunk.candidates)) return
          const id = chunk.responseId ?? chunk.response_id
          if (typeof id === "string" && id !== responseID) {
            segments.clear()
            responseID = id
          }
          const seen = new Set<string>()
          for (const [position, value] of chunk.candidates.entries()) {
            const candidate = asRecord(value)
            if (!candidate) continue
            const index = candidate.index ?? position
            if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue
            const key = JSON.stringify([responseID, index])
            if (seen.has(key)) {
              segments.delete(key)
              finished.add(key)
              continue
            }
            seen.add(key)
            if (finished.has(key)) continue
            const content = asRecord(candidate.content)
            if (content?.role !== undefined && content.role !== "model") {
              segments.delete(key)
              continue
            }
            for (const value of Array.isArray(content?.parts) ? content.parts : []) {
              const part = asRecord(value)
              if (!part) {
                segments.delete(key)
                continue
              }
              const { thoughtSignature: _camel, thought_signature: _snake, ...clean } = part
              const sig = realSignature(part)
              if (hasServerSideToolField(part)) {
                segments.delete(key)
                continue
              }
              if (hasAnyCallField(part)) {
                segments.delete(key)
                for (const field of callFields) {
                  const call = asRecord(part[field])
                  if (!call || (typeof call.id !== "string" && call.id != null)) continue
                  if (!unambiguous(part, field) || typeof call.name !== "string" || !call.name) {
                    if (call.id) pendingCalls.push({ key: keyOf(ownedScope, call.id), observed: null })
                    continue
                  }
                  const id = call.id || `call_${randomUUID().replaceAll("-", "")}`
                  const observed: ObservedCall = { digest: digestOf(call), sig }
                  if (!call.id) {
                    observed.original = { id: call.id, args: call.args === null ? "null" : Object.hasOwn(call, "args") ? undefined : "missing" }
                    part[field] = { ...call, id }
                  }
                  pendingCalls.push({ key: keyOf(ownedScope, id), observed })
                }
                continue
              }
              // Conflicting aliases or reserved/empty signatures never extend an active segment.
              if ((_camel !== undefined || _snake !== undefined) && !sig) {
                segments.delete(key)
                continue
              }
              if (typeof part.text === "string" && part.text && unambiguous(part, "text")) {
                const previous = segments.get(key)
                const { text: _text, ...shape } = clean
                const { text: _previousText, ...previousShape } = previous ?? {}
                const segment = previous && digestOf(shape) === digestOf(previousShape)
                  ? { ...clean, text: String(previous.text) + part.text } : clean
                if (sig) {
                  rememberText(segment, sig)
                  segments.delete(key)
                } else segments.set(key, segment)
                continue
              }
              const carrier = Object.keys(clean).every((field) => field === "thought" || field === "text" && clean.text === "")
              const segment = segments.get(key)
              if (sig && carrier) {
                if (segment && (part.thought === undefined || part.thought === segment.thought)) rememberText(segment, sig)
                segments.delete(key)
                continue
              }
              segments.delete(key)
              if (sig && !carrier) rememberText(clean, sig)
            }
            const finish = candidate.finishReason ?? candidate.finish_reason
            if (finish !== undefined && finish !== 0 && finish !== "FINISH_REASON_UNSPECIFIED" && finish !== "") {
              segments.delete(key)
              finished.add(key)
            }
          }
        },
        finalize(complete) {
          if (closed) return
          closed = true
          if (complete) {
            for (const { key, observed } of pendingCalls) {
              const existing = locate(key)
              const cache = existing?.cache ?? (observed?.sig ? signed : unsigned)
              cache.remember(key, existing ? null : observed)
            }
            for (const { key, sig } of pendingText) textParts.remember(key, sig)
          }
          pendingCalls.length = 0
          pendingText.length = 0
          segments.clear()
          finished.clear()
        },
      }
    },
    prepareResponse(chunk: unknown, scope?: readonly string[], context?: SignatureContext): void {
      const observer = this.createResponseObserver(scope, context)
      const body = asRecord(chunk)
      if (body && body.error == null) observer.observe(body)
      observer.finalize(true)
    },
  }
}
