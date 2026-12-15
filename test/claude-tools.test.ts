import { expect, test } from "bun:test"
import { frameAICode, frameCCPA, type FrameInput } from "../src/protocol/request"

const input: FrameInput = {
  gemini: {}, model: "claude-sonnet-5-5", modelEnum: "", project: "", sessionId: "", requestType: "agent",
  experience: "", userTier: "", credits: false, effort: "", stream: false,
}
const call = (name: string, id?: unknown) => ({ functionCall: { name, id, args: { id: "data" } } })
const result = (name: string, id?: unknown) => ({ functionResponse: { name, id, response: { id: "data" } } })
const turns = (calls: unknown[], results: unknown[]) => [{ role: "model", parts: calls }, { role: "user", parts: results }]
const ids = (contents: any) => contents.map(({ parts }: any) => parts.map((part: any) => (part.functionCall ?? part.functionResponse)?.id))

for (const mode of ["ccpa", "aicode", "stream", "count"]) {
  test(`${mode} pairs consecutive parallel Claude calls by name and reserves explicit IDs across turns`, () => {
    const contents = [
      { role: "assistant", parts: [call("a"), call("b", " A ")] },
      { role: "model", parts: [{ function_call: { name: "a", id: null } }] },
      { role: "function", parts: [{ function_response: { name: "b" } }, result("a")] },
      { role: "user", parts: [result("a", "B")] },
      ...turns([call("b", 5), call("c", "call_1")], [result("b", ""), result("c", "call_1")]),
    ]
    const original = structuredClone(contents)
    const gemini = mode === "count" ? { generate_content_request: { contents } } : { contents }
    const frame = { ...input, gemini, countTokens: mode === "count", stream: mode === "stream" }
    const request = mode === "aicode" ? frameAICode(frame).body : frameCCPA(frame).body.request
    expect(ids(request.contents)).toEqual([["call_2", " A "], ["B"], [" A ", "call_2"], ["B"], ["call_3", "call_1"], ["call_3", "call_1"]])
    expect(JSON.stringify(request.contents)).toContain('"args":{"id":"data"}')
    expect(JSON.stringify(request.contents)).toContain('"response":{"id":"data"}')
    expect(contents).toEqual(original)
  })
}

test("partial IDs reserve exact matches before FIFO, including anonymous or duplicate results", () => {
  const contents = [
    ...turns([call("a", "A"), call("a", "B")], [result("a"), result("a", "A")]),
    ...turns([call("a"), call("a"), call("a", "C")], [result("a"), result("a"), result("", "D")]),
    ...turns([call("x"), call("y")], [result("y", "E"), result("x", "E"), result("x")]),
    ...turns([call("a")], [result("a", "A")]),
  ]
  const framed = frameCCPA({ ...input, gemini: { contents } }).body.request
  expect(ids(framed.contents)).toEqual([
    ["A", "B"], ["B", "A"], ["call_1", "D", "C"], ["call_1", "C", "D"],
    ["call_2", "E"], ["E", "E", "call_2"], ["call_3"], ["A"],
  ])
})

test("Claude aliases isolate orphans at text boundaries and preserve whitespace and wrong-role parts", () => {
  const contents = [
    { role: "model", parts: [call("a")] }, { role: "user", parts: [{ text: "break" }] },
    { role: "user", parts: [result("a"), call("invalid")] }, ...turns([call("a", " ")], [result("a")]),
  ]
  const frame = (model: string) => frameAICode({ ...input, model, gemini: { contents } }).body.contents
  expect(ids(frame("opus-5-5"))).toEqual([["call_1"], [undefined], ["call_2", undefined], [" "], [" "]])
  expect(frame("gemini-4-neon")).toEqual(contents)
})

test("large same-name parallel calls keep FIFO without a size threshold", () => {
  const batch = Array.from({ length: 1000 })
  const contents = turns(batch.map(() => call("a")), batch.map(() => result("a")))
  const [calls, results] = ids(frameCCPA({ ...input, gemini: { contents } }).body.request.contents)
  expect(new Set(calls).size).toBe(1000)
  expect(calls).toEqual(results)
})

test("duplicate response IDs match at most one parallel call", () => {
  const contents = turns([call("a"), call("a")], [result("a", "same"), result("a", "same")])
  const actual = frameCCPA({ ...input, gemini: { contents } }).body.request.contents
  const [calls, results] = ids(actual)
  expect(calls).toEqual(["same", "call_1"])
  expect(results).toEqual(["same", "same"])
})
