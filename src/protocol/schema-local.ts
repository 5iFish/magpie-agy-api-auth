import { isDeepStrictEqual } from "node:util"
import { asRecord } from "../auth/token"

export type Schema = Record<string, unknown>
export const schemaMaps = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies"])
export const schemaChildren = new Set([
  "items", "prefixItems", "additionalItems", "additionalProperties", "contains", "propertyNames", "anyOf", "oneOf", "allOf", "not",
  "if", "then", "else", "unevaluatedItems", "unevaluatedProperties", "contentSchema",
])
const annotations = new Set(["title", "description", "default", "example", "examples", "$comment", "deprecated", "readOnly", "writeOnly"])
const scopedPairs = [
  ["additionalProperties", "properties"], ["additionalProperties", "patternProperties"], ["additionalProperties", "additionalProperties"],
  ["items", "prefixItems"], ["items", "additionalItems"], ["contains", "contains"], ["contains", "minContains"], ["contains", "maxContains"],
  ["if", "then"], ["if", "else"], ["nullable", "type"],
]

// Moving adjacent assertions across an applicator can change what they evaluate, even when equal.
export function mergeSchemas(target: Schema, siblings: Schema): Schema | undefined {
  const assertions = (schema: Schema) => Object.keys(schema).some((key) => !annotations.has(key))
  if (["unevaluatedProperties", "unevaluatedItems"].some((key) =>
    (Object.hasOwn(target, key) && assertions(siblings)) || (Object.hasOwn(siblings, key) && assertions(target)))) return
  if (scopedPairs.some(([left, right]) =>
    (Object.hasOwn(target, left) && Object.hasOwn(siblings, right)) ||
    (Object.hasOwn(siblings, left) && Object.hasOwn(target, right)))) return
  const result = new Map(Object.entries(target))
  for (const [key, value] of Object.entries(siblings)) {
    const previous = result.get(key)
    if (!result.has(key) || annotations.has(key) || isDeepStrictEqual(previous, value)) result.set(key, value)
    else if (key === "required" && Array.isArray(previous) && Array.isArray(value)) result.set(key, [...new Set([...previous, ...value])])
    else if (key === "properties" && asRecord(previous) && asRecord(value)) {
      const properties = new Map(Object.entries(previous as Schema))
      for (const [name, property] of Object.entries(value as Schema)) {
        if (properties.has(name) && !isDeepStrictEqual(properties.get(name), property)) return
        properties.set(name, property)
      }
      result.set(key, Object.fromEntries(properties))
    } else return
  }
  return Object.fromEntries(result)
}

export function conjoinSchema(target: unknown, siblings: Schema): unknown {
  if (target === false) return false
  if (target === true) return siblings
  return mergeSchemas(target as Schema, siblings) ?? {
    ...siblings, allOf: [target, ...(Array.isArray(siblings.allOf) ? siblings.allOf : [])],
  }
}

export function mergeAllOf(schema: Schema): unknown {
  if (!Array.isArray(schema.allOf) || !schema.allOf.length) return schema
  const { allOf, ...parent } = schema
  let result = parent
  for (const value of allOf) {
    if (value === false) return false
    if (value === true) continue
    const branch = asRecord(value)
    if (!branch) return schema
    const merged = mergeSchemas(result, branch)
    if (!merged) return schema
    result = merged
  }
  return result
}

function resolvePointer(root: unknown, reference: unknown): unknown {
  const invalid = () => new Error("Schema reference is invalid or unsupported.")
  if (typeof reference !== "string" || !reference.startsWith("#")) throw invalid()
  let pointer: string
  try { pointer = decodeURIComponent(reference.slice(1)) } catch { throw invalid() }
  if (pointer !== "" && !pointer.startsWith("/")) throw invalid()
  let value = root
  for (const token of pointer === "" ? [] : pointer.slice(1).split("/")) {
    if (/~(?:[^01]|$)/.test(token)) throw invalid()
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~")
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key)) throw invalid()
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key)) throw invalid()
    value = (value as Schema)[key]
  }
  if (!asRecord(value) && typeof value !== "boolean") throw invalid()
  return value
}

// Each schema has a fresh budget; every reference copy and literal counts, not unused definitions.
export function prepareSchema(root: unknown, inline = true): unknown {
  let nodes = 8_192
  let bytes = 256 * 1024
  const active = new Set<object>()
  const charge = (size: number) => {
    bytes -= size
    if (bytes < 0) throw new Error("Schema byte budget exceeded.")
  }
  const string = (value: string) => {
    if (value.length > bytes) throw new Error("Schema byte budget exceeded.")
    charge(Buffer.byteLength(JSON.stringify(value), "utf8"))
  }
  function visit(value: unknown, depth: number, context: "schema" | "map" | "literal"): unknown {
    if (depth > 64) throw new Error("Schema depth limit exceeded.")
    if (--nodes < 0) throw new Error("Schema node budget exceeded.")
    if (typeof value === "string") { string(value); return value }
    if (value === null || typeof value !== "object") { charge(String(value).length); return value }
    if (active.has(value)) throw new Error("Schema contains a cyclic reference.")
    active.add(value)
    try {
      charge(2)
      if (Array.isArray(value)) return value.map((child) => { charge(1); return visit(child, depth + 1, context) })
      const result: [string, unknown][] = []
      const schema = value as Schema
      for (const [key, child] of Object.entries(schema)) {
        if (context === "schema" && (key === "$defs" || key === "definitions")) continue
        string(key)
        charge(2)
        if (context === "schema" && key === "$ref") { string(typeof child === "string" ? child : ""); continue }
        const next = context === "map" ? "schema" : context === "schema" && schemaMaps.has(key) ? "map" :
          context === "schema" && schemaChildren.has(key) ? "schema" : "literal"
        result.push([key, visit(child, depth + 1, next)])
      }
      const siblings = Object.fromEntries(result)
      if (context !== "schema" || !Object.hasOwn(schema, "$ref")) return siblings
      return conjoinSchema(visit(resolvePointer(root, schema.$ref), depth + 1, "schema"), siblings)
    } finally { active.delete(value) }
  }
  return visit(root, 0, inline ? "schema" : "literal")
}
