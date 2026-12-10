import { expect, test } from "bun:test"
import { createAgentEnvelopeCache, hashAgentSessionID } from "../src/protocol/envelope"
import { frameAICode, frameCCPA } from "../src/protocol/request"

const now = 1_800_000_000_000
const base = { accountId: "account-a/login-1", sessionId: "session-a", model: "gemini-4-carbon", modelEnum: "MODEL_CARBON", requestType: "agent" }
const user = { role: "user", parts: [{ text: "hello" }] }

test("session hashes are signed FNV-1a 64-bit decimal values", () => {
  expect(hashAgentSessionID("")).toBe("-3750763034362895579")
  expect(hashAgentSessionID("hello")).toBe("-6615550055289275125")
  expect(hashAgentSessionID("a")).toBe("-5808556873153909620")
})

test("logical requests keep a session cascade and trajectory but use monotonic request timestamps", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const first = cache.begin({ ...base, contents: [user] })!
  const next = cache.begin({ ...base, contents: [user,
    { role: "model", parts: [{ functionCall: { name: "lookup", args: {} } }, { functionCall: { name: "read", args: {} } }] },
    { role: "user", parts: [{ functionResponse: { name: "lookup", response: {} } }, { functionResponse: { name: "read", response: {} } }] },
  ] })!
  expect(next.labels.cascade_id).toBe(first.labels.cascade_id)
  expect(next.labels.trajectory_id).toBe(first.labels.trajectory_id)
  expect(next.sessionId).toBe(first.sessionId)
  expect(next.requestId).toBe(`agent/${first.labels.cascade_id}/${now + 1}/${first.labels.trajectory_id}/4`)
  expect(next.labels.last_step_index).toBe("3")
  expect(next.labels.request_id).toBe(`${first.labels.trajectory_id}-1`)
  expect(first.labels.last_step_index).toBe("0")
  expect(first.labels.parent_cascade_id).toBeUndefined()
  expect(first.labels.prompt_id).toBeUndefined()
  expect(first.requestId).toBe(`agent/${first.labels.cascade_id}/${now}/${first.labels.trajectory_id}/1`)
})

test("sessions and accounts do not share automatically allocated identifiers", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const a = cache.begin(base)!
  const otherSession = cache.begin({ ...base, sessionId: "session-b" })!
  const otherAccount = cache.begin({ ...base, accountId: "account-b/login-1" })!
  expect(new Set([a.sessionId, otherSession.sessionId, otherAccount.sessionId]).size).toBe(3)
  expect(cache.begin(base)!.sessionId).toBe(a.sessionId)
})

test("verified caller metadata is preserved but cross-account cascade provenance is remapped", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const labels = {
    custom: "leave untouched", cascade_id: "native-cascade", root_cascade_id: "native-root", parent_cascade_id: "native-parent",
    trajectory_id: "native-trajectory", prompt_id: "native-prompt", request_id: "native-request", last_step_index: "12", model_enum: "stale",
  }
  const a = cache.begin({ ...base, labels })!
  expect(a.labels).toMatchObject({ ...labels, model_enum: "MODEL_CARBON" })
  expect(a.requestType).toBe("custom_agent")
  expect(a.requestId).toBe(`custom_agent/native-cascade/${now}/native-trajectory/1`)
  const b = cache.begin({ ...base, accountId: "account-b/login-1", labels })!
  expect(b.labels.custom).toBe("leave untouched")
  for (const key of ["cascade_id", "root_cascade_id", "parent_cascade_id", "trajectory_id", "prompt_id"]) {
    expect(b.labels[key]).not.toBe(labels[key as keyof typeof labels])
  }
  expect(b.labels.request_id).toBe(`${b.labels.trajectory_id}-0`)
  expect(b.labels.last_step_index).toBe("0")
  const againB = cache.begin({ ...base, accountId: "account-b/login-1", labels })!
  expect(againB.labels.cascade_id).toBe(b.labels.cascade_id)
  expect(againB.labels.trajectory_id).toBe(b.labels.trajectory_id)
  expect(cache.begin({ ...base, labels })!.labels.cascade_id).toBe("native-cascade")
  expect(labels.cascade_id).toBe("native-cascade")
})

test("a foreign cascade cannot import an old request ID even when it returns in labels", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const a = cache.begin(base)!
  const b = cache.begin({ ...base, accountId: "account-b/login-1", labels: a.labels })!
  expect(b.labels.cascade_id).not.toBe(a.labels.cascade_id)
  expect(b.labels.trajectory_id).not.toBe(a.labels.trajectory_id)
  expect(b.labels.request_id).not.toBe(a.labels.request_id)
  expect(b.sessionId).not.toBe(a.sessionId)
  expect(cache.begin({ ...base, accountId: "account-b/login-1", labels: a.labels })!.sessionId).toBe(b.sessionId)
})

test("requests with no stable session use only request-owned identities, not an account-global session", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const supplied = { cascade_id: "unscoped", trajectory_id: "unscoped-trajectory", custom: "keep" }
  const first = cache.begin({ ...base, sessionId: "", labels: supplied })!
  const second = cache.begin({ ...base, sessionId: "", labels: supplied })!
  expect(first.sessionId).not.toBe(second.sessionId)
  expect(first.labels.cascade_id).not.toBe("unscoped")
  expect(first.labels.custom).toBe("keep")
  expect(second.labels.custom).toBe("keep")
  expect(Object.isFrozen(first)).toBe(true)
  expect(Object.isFrozen(first.labels)).toBe(true)
})

test("model provenance latches within a session and stale model enums are not inherited", () => {
  const cache = createAgentEnvelopeCache(() => now)
  cache.begin({ ...base, model: "claude-sonnet-4-6", contents: [user] })
  const gemini = cache.begin({ ...base, contents: [user], modelEnum: "", labels: { model_enum: "foreign", used_claude: "false" } })!
  expect(gemini.labels).toMatchObject({ used_claude: "true", used_claude_conservative: "true", used_non_gemini_model: "true" })
  expect(gemini.labels.model_enum).toBeUndefined()
  const cold = cache.begin({ ...base, sessionId: "cold", contents: [user, { role: "model", parts: [{ text: "earlier" }] }] })!
  expect(cold.labels.used_claude).toBe("false")
  expect(cold.labels.used_claude_conservative).toBe("true")
})

test("agent labels validate string values, remove internal-only names and normalize protocol ID separators", () => {
  const cache = createAgentEnvelopeCache(() => now)
  expect(() => cache.begin({ ...base, labels: { custom: 7 } })).toThrow()
  const result = cache.begin({ ...base, labels: {
    cascade_id: " native:cascade ", trajectory_id: "native:trajectory", subagent_type: "type:worker",
    custom: "keep", "invalid:key": "drop", via_remote_control: "true", client_event_time_ms: "now",
  } })!
  expect(result.labels).toMatchObject({ cascade_id: "native-cascade", trajectory_id: "native-trajectory", subagent_type: "type_worker", custom: "keep" })
  for (const key of ["invalid:key", "via_remote_control", "client_event_time_ms"]) expect(result.labels[key]).toBeUndefined()
})

test("bounded session eviction cannot reassign a known foreign cascade", () => {
  const cache = createAgentEnvelopeCache(() => now, 1)
  const a = cache.begin(base)!
  cache.begin({ ...base, sessionId: "churn" })
  const b = cache.begin({ ...base, accountId: "account-b/login-1", labels: a.labels })!
  expect(b.labels.cascade_id).not.toBe(a.labels.cascade_id)
  expect(cache.begin({ ...base, accountId: "account-b/login-1" })!.sessionId).toBe(b.sessionId)
})

test("evicted ownership records do not turn stale IDs into unowned reusable metadata", () => {
  const cache = createAgentEnvelopeCache(() => now, 1)
  const first = cache.begin(base)!
  for (let index = 0; index < 12; index++) cache.begin({ ...base, sessionId: `churn-${index}` })
  const replay = { ...base, accountId: "account-b/login-1", labels: first.labels }
  const other = cache.begin(replay)!
  expect(other.labels.cascade_id).not.toBe(first.labels.cascade_id)
  expect(other.labels.trajectory_id).not.toBe(first.labels.trajectory_id)
  expect(other.labels.request_id).not.toBe(first.labels.request_id)
  expect(other.labels.parent_cascade_id).toBeUndefined()
  expect(cache.begin(replay)!.sessionId).toBe(other.sessionId)
})

test.each(["image_gen", "web_search", "chat"])("%s is not converted into an agent", (requestType) => {
  expect(createAgentEnvelopeCache(() => now).begin({ ...base, requestType })).toBeUndefined()
})

test("one context frames both protocols without changing request identity on a retry", () => {
  const cache = createAgentEnvelopeCache(() => now)
  const envelope = cache.begin({ ...base, requestType: "custom_agent", contents: [user] })!
  const frame = { gemini: { contents: [user] }, model: base.model, modelEnum: base.modelEnum, project: "project-1",
    sessionId: base.sessionId, requestType: "custom_agent", experience: "experience-1", userTier: "", verifiedUserTier: "g1-pro-tier",
    credits: false, effort: "", stream: true, envelope }
  const ccpa = frameCCPA(frame).body
  const aicode = frameAICode(frame).body
  expect(ccpa.requestId).toBe(envelope.requestId)
  expect(ccpa.requestType).toBe("custom_agent")
  expect(aicode.labels).toEqual(ccpa.request.labels)
  expect(aicode.sessionId).toBe(ccpa.request.sessionId)
  expect(frameCCPA(frame).body.requestId).toBe(ccpa.requestId)
})
