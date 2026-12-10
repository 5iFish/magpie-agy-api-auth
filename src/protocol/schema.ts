import { isDeepStrictEqual } from "node:util"
import { asRecord } from "../auth/token"
import { conjoinSchema, mergeAllOf, prepareSchema, schemaChildren, schemaMaps, type Schema } from "./schema-local"

type Alternatives = { values: unknown[]; branches: number }
type Strategy = "tool" | "claude-tool" | "response"

const unsupported = new Set(["$schema", "title", "format", "default", "const", "examples", "$id"])
const objectKeys = new Set(["type", "properties", "required"])

function isObjectType(type: unknown): boolean {
  return typeof type === "string" && type.toLowerCase() === "object"
}

function requiredOf(schema: Schema): unknown[] {
  return Array.isArray(schema.required) ? schema.required : []
}

function otherConstraints(schema: Schema): Schema {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => !objectKeys.has(key)))
}

function flattenObjectUnion(schema: Schema, keyword: "anyOf" | "oneOf"): Schema {
  const union = schema[keyword]
  if (!Array.isArray(union) || !union.length || (schema.type !== undefined && !isObjectType(schema.type))) return schema
  const branches = union.map(asRecord)
  if (!branches.every((branch): branch is Schema => branch !== undefined &&
    (isObjectType(branch.type) || (branch.type === undefined && asRecord(branch.properties) !== undefined)))) return schema

  const first = branches[0]
  const constraints = otherConstraints(first)
  if (branches.some((branch) => !isDeepStrictEqual(otherConstraints(branch), constraints)) ||
    Object.entries(constraints).some(([key, value]) => Object.hasOwn(schema, key) && !isDeepStrictEqual(schema[key], value))) return schema

  const options = new Map<string, Alternatives>()
  for (const branch of branches) {
    for (const [name, value] of Object.entries(asRecord(branch.properties) ?? {})) {
      const group: Alternatives = options.get(name) ?? { values: [], branches: 0 }
      if (!group.values.some((option) => isDeepStrictEqual(option, value))) group.values.push(value)
      group.branches++
      options.set(name, group)
    }
  }
  const properties = new Map(Object.entries(asRecord(schema.properties) ?? {}))
  for (const [name, group] of options) {
    const { values } = group
    const alternative = values.length === 1 ? values[0] : { anyOf: values }
    const existing = properties.get(name)
    if (!properties.has(name)) properties.set(name, alternative)
    else if (group.branches === branches.length && !isDeepStrictEqual(existing, alternative)) {
      properties.set(name, { allOf: [existing, alternative] })
    }
  }
  const commonRequired = requiredOf(first).filter((name) => branches.every((branch) => requiredOf(branch).includes(name)))
  const required = [...new Set([...requiredOf(schema), ...commonRequired])]
  const { [keyword]: _union, ...parent } = schema
  return {
    ...constraints, ...parent, type: schema.type ?? first.type ?? "object", properties: Object.fromEntries(properties),
    ...(required.length ? { required } : {}),
  }
}

function withHint(schema: Schema, hint: string): Schema {
  const description = typeof schema.description === "string" ? schema.description : ""
  return { ...schema, description: description ? `${description}. ${hint}` : hint }
}

function typesOf(schema: Schema): string[] {
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : []
  if (types.length) return types.filter((type): type is string => typeof type === "string")
  return asRecord(schema.properties) ? ["object"] : Object.hasOwn(schema, "items") ? ["array"] : []
}

function projectTypes(schema: Schema): Schema {
  if (!Array.isArray(schema.type) || !schema.type.length) return schema
  const types = [...new Set(typesOf(schema))]
  const nonNull = types.filter((type) => type !== "null")
  const type = Object.hasOwn(schema, "items") && nonNull.includes("array") ? "array" :
    asRecord(schema.properties) && nonNull.includes("object") ? "object" : nonNull[0] ?? "null"
  let result: Schema = { ...schema, type }
  if (types.includes("null")) result = { ...result, nullable: true }
  if (types.length > 1) result = withHint(result, `Accepts: ${types.join(" | ")}`)
  return result
}

function projectUnion(schema: Schema, keyword: "anyOf" | "oneOf"): Schema {
  const union = schema[keyword]
  if (!Array.isArray(union) || !union.length) return schema
  const flattened = flattenObjectUnion(schema, keyword)
  if (flattened !== schema) return cleanSchema(flattened, "claude-tool") as Schema
  const branches = union.filter((value) => value !== false).map((value) => value === true ? {} : asRecord(value))
  if (!branches.length || branches.some((branch) => !branch)) return schema
  const candidates = branches as Schema[]
  const types = [...new Set(candidates.flatMap(typesOf))]
  const nonNull = candidates.filter((branch) => branch.type !== "null")
  const score = (branch: Schema) => {
    const types = typesOf(branch)
    return types.includes("object") ? 3 : types.includes("array") ? 2 : types.some((type) => type !== "null") ? 1 : 0
  }
  const selected = nonNull.reduce<Schema | undefined>((best, branch) => !best || score(branch) > score(best) ? branch : best, undefined) ?? { type: "null" }
  const nullable = types.includes("null") || candidates.some((branch) => branch.nullable === true)
  const { [keyword]: _union, ...parent } = schema
  let result = conjoinSchema(nullable ? { ...selected, nullable: true } : selected, parent) as Schema
  if (typeof selected.description === "string" && typeof parent.description === "string" && selected.description !== parent.description) {
    result = withHint(result, selected.description)
  }
  if (types.length > 1) result = withHint(result, `Accepts: ${types.join(" | ")}`)
  else if (candidates.length > 1) result = withHint(result, `Alternative ${keyword} constraints are advisory.`)
  return result
}

function cleanSchema(value: unknown, strategy: Strategy): unknown {
  if (Array.isArray(value)) return value.map((item) => cleanSchema(item, strategy))
  const schema = asRecord(value)
  if (!schema) return value
  let clean = Object.fromEntries(Object.entries(schema).filter(([key]) =>
    !unsupported.has(key) && (key !== "additionalProperties" || strategy === "response")).map(([key, child]) => {
    const map = schemaMaps.has(key) && asRecord(child)
    if (map) return [key, Object.fromEntries(Object.entries(map).map(([name, entry]) => [name, cleanSchema(entry, strategy)]))]
    if (schemaChildren.has(key)) return [key, cleanSchema(child, strategy)]
    if (key === "required" && Array.isArray(child)) return [key, [...new Set(child)]]
    return [key, child]
  }))
  if (Object.hasOwn(schema, "const")) clean.enum = Array.isArray(schema.enum) ?
    schema.enum.filter((value) => isDeepStrictEqual(value, schema.const)) : [schema.const]
  const merged = mergeAllOf(clean)
  if (!asRecord(merged)) return merged
  clean = merged as Schema
  return strategy === "claude-tool" ? projectTypes(projectUnion(projectUnion(clean, "anyOf"), "oneOf")) : clean
}

function sanitizeSchema(value: unknown, strategy: Strategy): unknown {
  return prepareSchema(cleanSchema(prepareSchema(value), strategy), false)
}

export function sanitizeToolSchemas<Body>(body: Body, { flattenUnions }: { flattenUnions: boolean }): Body {
  const request = asRecord(body)
  if (!request) return body
  const clean = { ...request }
  if (Array.isArray(request.tools)) clean.tools = request.tools.map((tool: unknown) => {
    const record = asRecord(tool)
    if (!Array.isArray(record?.functionDeclarations)) return tool
    return { ...record, functionDeclarations: record.functionDeclarations.map((declaration: unknown) => {
      const entry = asRecord(declaration)
      if (!entry) return declaration
      const clean = { ...entry }
      for (const alias of ["parametersJsonSchema", "parameters_json_schema"]) {
        if (!Object.hasOwn(clean, alias)) continue
        const candidate = clean[alias]
        const hasParams = Object.hasOwn(clean, "parameters")
        const params = clean.parameters
        const keepParams = asRecord(params) !== undefined || candidate === null ||
          (hasParams && params !== null && asRecord(candidate) === undefined)
        if (!keepParams) clean.parameters = candidate
        delete clean[alias]
      }
      if (Object.hasOwn(clean, "parameters")) clean.parameters = sanitizeSchema(clean.parameters, flattenUnions ? "claude-tool" : "tool")
      return clean
    }) }
  })
  const config = asRecord(request.generationConfig)
  if (config) {
    const generation = { ...config }
    for (const key of ["responseSchema", "responseJsonSchema"]) {
      if (Object.hasOwn(generation, key)) generation[key] = sanitizeSchema(generation[key], "response")
    }
    clean.generationConfig = generation
  }
  return clean as Body
}
