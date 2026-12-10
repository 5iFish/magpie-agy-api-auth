import { createHash, randomUUID } from "node:crypto"
import { asRecord } from "../auth/token"

export type AgentRequestType = "agent" | "custom_agent"

export interface AgentEnvelopeInput {
  /** Trusted, non-secret account/login identity supplied by the loader. */
  accountId?: string
  sessionId?: string
  model: string
  modelEnum?: string
  requestType?: string
  contents?: unknown
  labels?: unknown
  now?: number
}

export interface AgentEnvelopeContext {
  readonly requestType: AgentRequestType
  readonly requestId: string
  readonly sessionId: string
  readonly labels: Readonly<Record<string, string>>
}

export interface AgentEnvelopeCache {
  /** Call once per logical request; reuse the result for every transport attempt. */
  begin(input: AgentEnvelopeInput): AgentEnvelopeContext | undefined
}

export function isClaudeModel(model: string): boolean {
  return /(?:^|[-/])claude(?:[-/]|$)|(?:^|\/)(?:fable|opus|sonnet|haiku)-/i.test(model)
}

export function hashAgentSessionID(cascade: string): string {
  let hash = 0xcbf29ce484222325n
  for (const byte of new TextEncoder().encode(cascade)) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n)
  return BigInt.asIntN(64, hash).toString(10)
}

const forbiddenLabels = new Set(["via_remote_control", "remote_control_transport", "remote_control_user_agent", "client_event_time_ms"])
const identityLabels = ["cascade_id", "root_cascade_id", "parent_cascade_id", "trajectory_id", "prompt_id", "request_id", "last_step_index", "X-Aicode-Request-Id", "X-Aicode-Prompt-Id"]

function labelsOf(value: unknown): Record<string, string> {
  if (value == null) return {}
  const labels = asRecord(value)
  if (!labels || Object.values(labels).some((entry) => typeof entry !== "string")) throw new TypeError("Agent labels must be an object of string values.")
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !key.includes(":") && !forbiddenLabels.has(key.trim().toLowerCase()))
    .map(([key, value]) => [key, (value as string).replaceAll(":", key === "subagent_type" ? "_" : "-")]))
}

function progress(contents: unknown): { turns: number; step: number } {
  let turns = 0
  let results = 0
  for (const value of Array.isArray(contents) ? contents : []) {
    const content = asRecord(value)
    const model = content?.role === "model" || content?.role === "assistant"
    let generated = false
    for (const value of Array.isArray(content?.parts) ? content.parts : []) {
      const part = asRecord(value)
      if (asRecord(part?.functionResponse) || asRecord(part?.function_response)) results++
      else if (model) generated = true
    }
    if (generated) turns++
  }
  return { turns, step: turns + results }
}

type Session = {
  cascade: string
  trajectory: string
  stamp: number
  usedClaude: boolean
  usedClaudeConservative: boolean
  usedNonGemini: boolean
}

function scopedID(owner: string, kind: string, raw: string, salt = 0): string {
  const bytes = createHash("sha256").update(JSON.stringify(["agy-cpa-envelope", owner, kind, raw, salt])).digest().subarray(0, 16)
  bytes[6] = (bytes[6] & 15) | 0x50
  bytes[8] = (bytes[8] & 63) | 0x80
  const hex = bytes.toString("hex")
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

export function createAgentEnvelopeCache(now: () => number = Date.now, maxSessions = 512): AgentEnvelopeCache {
  const capacity = Number.isSafeInteger(maxSessions) ? Math.max(0, maxSessions) : 512
  const sessions = new Map<string, Session>()
  const owners = new Map<string, string>()
  const maxOwners = Math.max(16, capacity * 16)
  let ownersEvicted = false

  function claim(id: string, owner: string): void {
    if (!id) return
    owners.delete(id)
    owners.set(id, owner)
    if (owners.size > maxOwners) {
      owners.delete(owners.keys().next().value!)
      ownersEvicted = true
    }
  }

  return {
    begin(input) {
      let requestType = input.requestType || "agent"
      if (requestType !== "agent" && requestType !== "custom_agent") return
      const labels = labelsOf(input.labels)
      const account = input.accountId?.trim() ?? ""
      const sessionID = input.sessionId?.trim() ?? ""
      const key = account && sessionID ? JSON.stringify([account, sessionID]) : ""
      const previous = key ? sessions.get(key) : undefined
      if (key) sessions.delete(key)
      const owner = account || `request:${randomUUID()}`
      // Without a stable caller session, no incoming identity is evidence of a
      // continuing request. Arbitrary non-identity labels remain untouched.
      if (!key) for (const label of identityLabels) delete labels[label]
      const raw = (name: string) => labels[name]?.trim() ?? ""
      const incomingCascade = raw("cascade_id")
      const incomingRoot = raw("root_cascade_id")
      const incomingParent = raw("parent_cascade_id")
      const incomingTrajectory = raw("trajectory_id")
      const incomingPrompt = raw("prompt_id")
      if (requestType === "agent" && ((incomingRoot && incomingRoot !== incomingCascade) || (incomingParent && incomingParent !== incomingCascade))) requestType = "custom_agent"

      let remapped = false
      function resolve(id: string, kind: string): string {
        if (!id) return ""
        const recordedOwner = owners.get(id)
        if (recordedOwner === owner || (recordedOwner === undefined && !ownersEvicted)) {
          claim(id, owner)
          return id
        }
        // Once old ownership records have been evicted, unknown inbound IDs are
        // remapped too; forgetting an owner must not permit a cross-account reuse.
        remapped = true
        let salt = 0
        let mapped = scopedID(owner, kind, id)
        while (owners.has(mapped) && owners.get(mapped) !== owner) mapped = scopedID(owner, kind, id, ++salt)
        claim(mapped, owner)
        return mapped
      }

      const cascade = resolve(incomingCascade, "cascade") || previous?.cascade || randomUUID()
      const root = incomingRoot === incomingCascade ? cascade : resolve(incomingRoot, "cascade") || cascade
      const parent = !incomingParent ? "" : incomingParent === incomingCascade ? cascade : incomingParent === incomingRoot ? root : resolve(incomingParent, "cascade")
      const trajectory = resolve(incomingTrajectory, "trajectory") || previous?.trajectory || randomUUID()
      const prompt = resolve(incomingPrompt, "prompt")
      for (const id of [cascade, root, parent, trajectory, prompt]) claim(id, owner)
      labels.cascade_id = cascade
      labels.root_cascade_id = root
      labels.trajectory_id = trajectory
      if (parent) labels.parent_cascade_id = parent
      else delete labels.parent_cascade_id
      if (prompt) labels.prompt_id = prompt
      else delete labels.prompt_id

      const { turns, step } = progress(input.contents)
      if (remapped) {
        delete labels["X-Aicode-Request-Id"]
        delete labels["X-Aicode-Prompt-Id"]
      }
      if (remapped || !raw("request_id")) labels.request_id = (!remapped && raw("X-Aicode-Request-Id")) || `${trajectory}-${turns}`
      if (remapped || !raw("last_step_index")) labels.last_step_index = String(step)
      if (input.modelEnum?.trim()) labels.model_enum = input.modelEnum.trim()
      else delete labels.model_enum
      const trueLabel = (name: string) => raw(name).toLowerCase() === "true"
      const usedClaude = !!previous?.usedClaude || trueLabel("used_claude") || isClaudeModel(input.model)
      const usedClaudeConservative = !!previous?.usedClaudeConservative || trueLabel("used_claude_conservative") || usedClaude ||
        (!previous && !raw("used_claude_conservative") && turns > 0)
      const usedNonGemini = !!previous?.usedNonGemini || trueLabel("used_non_gemini_model") || !input.model.toLowerCase().includes("gemini")
      labels.used_claude = String(usedClaude)
      labels.used_claude_conservative = String(usedClaudeConservative)
      labels.used_non_gemini_model = String(usedNonGemini)
      const suppliedTime = input.now ?? now()
      const stamp = Math.max(Number.isFinite(suppliedTime) ? Math.trunc(suppliedTime) : 0, (previous?.stamp ?? -1) + 1)
      if (key && capacity) {
        sessions.set(key, { cascade, trajectory, stamp, usedClaude, usedClaudeConservative, usedNonGemini })
        if (sessions.size > capacity) sessions.delete(sessions.keys().next().value!)
      }
      const sortedLabels = Object.fromEntries(Object.keys(labels).sort().map((name) => [name, labels[name]]))
      return Object.freeze({ requestType: requestType as AgentRequestType,
        requestId: `${requestType}/${cascade}/${stamp}/${trajectory}/${step + 1}`,
        sessionId: hashAgentSessionID(cascade), labels: Object.freeze(sortedLabels) })
    },
  }
}
