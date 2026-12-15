import { asRecord } from "../auth/token"

type Tool = { part: Record<string, unknown>; field: string; id: string; name: string; index: number }
type Exchange = { calls: Tool[]; results: Tool[] }

function group(tools: Tool[], key: (tool: Tool) => string | Tool) {
  const groups = new Map<string | Tool, Tool[]>()
  for (const tool of tools) {
    const k = key(tool)
    const list = groups.get(k)
    if (list) list.push(tool)
    else groups.set(k, [tool])
  }
  return groups
}

// Minimize lexicographically: prefer names, then pair count, explicit IDs, early parts and FIFO.
type Cost = [number, number, number, number, number]
const zero: Cost = [0, 0, 0, 0, 0]
function add(cost: Cost, call: Tool, result: Tool, sign: number): Cost {
  return [cost[0] - (call.name && call.name === result.name ? sign : 0), cost[1] - sign,
    cost[2] - (call.id || result.id ? sign : 0), cost[3] + sign * (call.index + result.index),
    cost[4] - sign * call.index * result.index]
}
function better(a: Cost, b: Cost | undefined) {
  if (!b) return true
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]
  return false
}

// Each distinct result ID can supply only one call. Find improving alternating paths
// through occupied calls without storing a quadratic table of candidate edges.
function matchAmbiguous(calls: Tool[], results: Tool[], pairs: Map<Tool, Tool>) {
  if (!calls.length || !results.length) return
  const rows = [...group(results, (r) => r.id || r).values()]
  const occupied = new Map<Tool, { row: Tool[]; result: Tool }>()
  const free = new Set(rows)
  while (free.size) {
    const distance = new Map([...free].map((row) => [row, zero] as const))
    const previous = new Map<Tool[], Tool>()
    const edge = new Map<Tool, { row: Tool[]; result: Tool }>()
    const queue = new Set(free)
    let end: Tool | undefined, best = zero
    for (const row of queue) {
      queue.delete(row)
      for (const result of row) for (const call of calls) {
        const old = occupied.get(call)
        if (old?.row === row || (call.id && result.id)) continue
        const cost = add(distance.get(row)!, call, result, 1)
        if (old) {
          const next = add(cost, call, old.result, -1)
          if (!better(next, distance.get(old.row))) continue
          distance.set(old.row, next)
          previous.set(old.row, call)
          queue.add(old.row)
        } else {
          if (!better(cost, best)) continue
          best = cost
          end = call
        }
        edge.set(call, { row, result })
      }
    }
    if (!end) break
    while (end) {
      const match = edge.get(end)!
      occupied.set(end, match)
      free.delete(match.row)
      end = previous.get(match.row)
    }
  }
  for (const [call, { result }] of occupied) pairs.set(result, call)
}

function resolve({ calls, results }: Exchange, claimed: Set<string>, next: () => string) {
  if (calls.every((c) => c.id) && results.every((r) => r.id)) return
  const explicit = group(calls.filter((c) => c.id).reverse(), (c) => c.id)
  const taken = new Set<Tool>()
  const pending = results.filter((r) => {
    if (!r.id || !claimed.has(r.id)) return true
    const call = explicit.get(r.id)?.pop()
    if (call) taken.add(call)
    return false
  })
  const pairs = new Map<Tool, Tool>()
  const byName = group(calls.filter((c) => !taken.has(c)), (c) => c.name)
  const byID = group(pending, (r) => r.id)
  // Lock balanced ID-less runs and unambiguous singletons in linear time.
  for (const [name, list] of group(pending, (r) => r.name)) {
    const candidates = byName.get(name)
    if (!name || candidates?.length !== list.length) continue
    if (list.some((r) => r.id) || candidates.some((c) => c.id)) {
      if (list.length !== 1 ||
        (list[0].id && (candidates[0].id || byID.get(list[0].id)!.length > 1))) continue
    }
    list.forEach((result, i) => {
      pairs.set(result, candidates[i])
      taken.add(candidates[i])
    })
  }
  matchAmbiguous(calls.filter((c) => !taken.has(c)), pending.filter((r) => !pairs.has(r)), pairs)
  for (const result of pending) {
    const call = pairs.get(result)
    if (!call) continue
    call.id = result.id = call.id || result.id || next()
    claimed.add(call.id)
  }
  for (const tool of [...calls, ...results]) {
    const value = asRecord(tool.part[tool.field])!
    if (!tool.id || value.id !== tool.id) tool.part[tool.field] = { ...value, id: tool.id || next() }
  }
}

// normalizeGeminiRequest has already copied each part and canonicalized snake_case.
export function fillClaudeToolIDs(contents: unknown) {
  if (!Array.isArray(contents)) return
  const reserved = new Set<string>(), claimed = new Set<string>()
  const exchanges: Exchange[] = []
  let current: Exchange | undefined
  for (const item of contents) {
    const turn = asRecord(item)
    const role = String(turn?.role ?? "").trim().toLowerCase()
    const calls: Tool[] = [], results: Tool[] = []
    for (const entry of Array.isArray(turn?.parts) ? turn.parts : []) {
      const part = asRecord(entry)
      if (!part) continue
      const call = (!role || role === "model" || role === "assistant") && asRecord(part.functionCall)
      const value = call || ((!role || role === "user" || role === "function") && asRecord(part.functionResponse))
      if (!value) continue
      const id = typeof value.id === "string" ? value.id : ""
      if (id) reserved.add(id)
      if (id && call) claimed.add(id)
      const list = call ? calls : results
      list.push({ part, field: call ? "functionCall" : "functionResponse", name: String(value.name ?? "").trim(), id, index: 0 })
    }
    if (current && calls.length && !results.length && !current.results.length) {
      for (const call of calls) current.calls.push(call)
    } else if (current && results.length && !calls.length) {
      for (const result of results) current.results.push(result)
    } else {
      if (calls.length || results.length) exchanges.push({ calls, results })
      current = calls.length && !results.length ? exchanges.at(-1) : undefined
    }
  }
  let sequence = 0
  const next = () => {
    while (reserved.has(`call_${++sequence}`)) { /* skip existing IDs anywhere in history */ }
    return `call_${sequence}`
  }
  for (const exchange of exchanges) {
    for (const list of [exchange.calls, exchange.results]) list.forEach((tool, index) => { tool.index = index })
    resolve(exchange, claimed, next)
  }
}
