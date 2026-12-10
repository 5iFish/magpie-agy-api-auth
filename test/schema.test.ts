import { expect, test } from "bun:test"
import { sanitizeToolSchemas } from "../src/protocol/schema"

function clean(parameters: unknown, flattenUnions = false) {
  const body = { tools: [{ functionDeclarations: [{ name: "search", parameters }] }] }
  return sanitizeToolSchemas(body, { flattenUnions }).tools[0].functionDeclarations[0].parameters
}

function response(schema: unknown, flattenUnions = true): any {
  return sanitizeToolSchemas({ generationConfig: { responseJsonSchema: schema } }, { flattenUnions }).generationConfig.responseJsonSchema
}

function expectSafeFailure(run: () => unknown, reason: RegExp) {
  let error: unknown
  try { run() } catch (caught) { error = caught }
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toMatch(reason)
  expect(String(error)).not.toContain("private-schema")
  expect(JSON.stringify(error)).not.toContain("private-schema")
}

test("schema cleaning removes unsupported keywords without deleting identically named properties", () => {
  const parameters = JSON.parse(`{
    "type":"object","$schema":"uri","additionalProperties":false,"title":"Document","format":"f",
    "default":1,"examples":[],"$id":"id",
    "properties":{"title":{"type":"string","format":"x"},"format":{"type":"string"},
    "__proto__":{"type":"integer"},"default":{"items":{"properties":{"$ref":{"type":"string","title":"x"}}}}},
    "required":["title","title","format"]
  }`)
  expect(clean(parameters)).toEqual(JSON.parse(`{
    "type":"object","properties":{"title":{"type":"string"},"format":{"type":"string"},
    "__proto__":{"type":"integer"},"default":{"items":{"properties":{"$ref":{"type":"string"}}}}},
    "required":["title","format"]
  }`))
  expect(parameters.title).toBe("Document")
})

test("both response schemas are cleaned while call arguments and schema literal values stay intact", () => {
  const args = { title: "keep", format: "keep", default: 7 }
  const literal = { title: "preserve the value", format: "not a keyword here" }
  const body = {
    contents: [{ parts: [{ functionCall: { name: "search", args } }] }],
    generationConfig: {
      responseSchema: { items: { type: "string", title: "drop" } },
      responseJsonSchema: { properties: { result: { enum: [literal], examples: [literal] } } },
    },
  }
  expect(sanitizeToolSchemas(body, { flattenUnions: true })).toEqual({
    contents: body.contents,
    generationConfig: {
      responseSchema: { items: { type: "string" } },
      responseJsonSchema: { properties: { result: { enum: [literal] } } },
    },
  })
})

test.each(["anyOf", "oneOf"])("object %s exposes both branches without making their exclusive fields mandatory", (keyword) => {
  const type = { type: "string", enum: ["a", "b"] }
  const parameters = {
    type: "object", description: "Retain this", properties: { base: { type: "integer", minimum: 0 } }, required: ["base"],
    [keyword]: [
      { properties: { common: type, left: { type: "string", maxLength: 8 } }, required: ["left", "common"] },
      { properties: { common: type, right: { type: "boolean" } }, required: ["right", "common"] },
    ],
  }
  expect(clean(parameters, true)).toEqual({
    type: "object", description: "Retain this", required: ["base", "common"],
    properties: { ...parameters.properties, ...parameters[keyword][0].properties, ...parameters[keyword][1].properties },
  })
  expect(clean(parameters)).toEqual(parameters)
})

test("Claude primitive unions use the first equally strong branch with an accepts hint", () => {
  const alternatives = [{ type: "string", enum: ["one"] }, { type: "integer", minimum: 2 }]
  expect(clean({ anyOf: alternatives })).toEqual({ anyOf: alternatives })
  const projected = clean({ anyOf: alternatives }, true) as Record<string, unknown>
  expect(projected.type).toBe("string")
  expect(projected.enum).toEqual(["one"])
  expect(projected.anyOf).toBeUndefined()
  expect(projected.description).toContain("Accepts: string | integer")
  const nested = clean({ anyOf: alternatives.map((value) => ({ type: "object", properties: { value } })) }, true) as any
  expect(nested.properties.value.type).toBe("string")
  expect(nested.properties.value.anyOf).toBeUndefined()
  expect(nested.properties.value.description).toContain("Accepts: string | integer")
})

test("a branch-only constraint cannot narrow a property already declared by the parent", () => {
  const value = { type: "string", enum: ["red", "blue"] }
  const left = { type: "string", enum: ["red"] }
  const right = { type: "boolean" }
  expect(clean({
    type: "object", properties: { value }, required: ["value"],
    anyOf: [{ properties: { value: left } }, { properties: { flag: right } }],
  }, true)).toEqual({ type: "object", properties: { value, flag: right }, required: ["value"] })
})

test("parametersJsonSchema is renamed onto parameters and cleaned without overwriting an existing object parameters field", () => {
  const raw = {
    tools: [{
      functionDeclarations: [
        { name: "from_pjs", parametersJsonSchema: { type: "object", title: "Drop", properties: { q: { type: "string", format: "x" } } } },
        {
          name: "keep_params",
          parameters: { type: "object", title: "Drop", properties: { keep: { type: "integer" } } },
          parametersJsonSchema: { type: "object", properties: { ignored: { type: "string" } } },
        },
      ],
    }],
  }
  expect(sanitizeToolSchemas(raw, { flattenUnions: false })).toEqual({
    tools: [{
      functionDeclarations: [
        { name: "from_pjs", parameters: { type: "object", properties: { q: { type: "string" } } } },
        { name: "keep_params", parameters: { type: "object", properties: { keep: { type: "integer" } } } },
      ],
    }],
  })
})

test.each(["$defs", "definitions"])("local references inline %s before removing definitions", (container) => {
  const schema = {
    [container]: {
      leaf: { type: "string", const: "ready" },
      result: { type: "object", properties: { status: { $ref: `#/${container}/leaf` } }, required: ["status"] },
      unused: { $ref: "https://private-schema.invalid/unused" },
    },
    type: "object", properties: { first: { $ref: `#/${container}/result` }, second: { $ref: `#/${container}/result` } },
  }
  const before = JSON.stringify(schema)
  const expected = { type: "object", properties: { status: { type: "string", enum: ["ready"] } }, required: ["status"] }
  const result = clean(schema) as any
  expect(result).toEqual({ type: "object", properties: { first: expected, second: expected } })
  expect(response(schema)).toEqual(result)
  expect(result.properties.first).not.toBe(result.properties.second)
  expect(JSON.stringify(schema)).toBe(before)
})

test("root references support escaped and URI-encoded JSON Pointer tokens and array indices", () => {
  const schema = JSON.parse(`{
    "$defs":{"a/b~c d":{"anyOf":[{"type":"integer","minimum":4}]},"__proto__":{"type":"boolean"}},
    "$ref":"#/$defs/a~1b~0c%20d/anyOf/0","description":"local"
  }`)
  expect(clean(schema)).toEqual({ type: "integer", minimum: 4, description: "local" })
  expect(response({ ...schema, $ref: "#/$defs/__proto__" })).toEqual({ type: "boolean", description: "local" })
})

test("references and definitions inside literal enum values are not interpreted as schema", () => {
  const literal = { $ref: "https://private-schema.invalid/data", $defs: { key: 1 }, const: 2, title: "data" }
  const schema = { $defs: { value: { enum: [literal] } }, properties: { $ref: { $ref: "#/$defs/value" } } }
  expect(clean(schema)).toEqual({ properties: { $ref: { enum: [literal] } } })
})

test.each([
  { target: { type: "string", minLength: 5 }, sibling: { minLength: 1 } },
  { target: { type: "string", enum: ["a", "b"] }, sibling: { enum: ["b", "c"] } },
  { target: { type: "string" }, sibling: { type: "integer" } },
])("conflicting reference assertions stay conjunctive: %j", ({ target, sibling }) => {
  const schema = { $defs: { value: target }, $ref: "#/$defs/value", ...sibling }
  expect(clean(schema)).toEqual({ ...sibling, allOf: [target] })
  expect(response(schema)).toEqual({ ...sibling, allOf: [target] })
})

test("reference annotations can override descriptions without losing target constraints", () => {
  expect(clean({ $defs: { value: { type: "string", minLength: 5, description: "base" } }, $ref: "#/$defs/value", description: "local" }))
    .toEqual({ type: "string", minLength: 5, description: "local" })
})

test.each([
  { target: { type: "object", properties: { a: { type: "string" } }, additionalProperties: false }, sibling: { properties: { b: { type: "string" } } } },
  { target: { type: "object", properties: { a: { type: "string" } } }, sibling: { additionalProperties: false } },
  { target: { type: "array", contains: { type: "integer" } }, sibling: { minContains: 0 } },
  { target: { type: "array", prefixItems: [{ type: "string" }] }, sibling: { items: { type: "integer" } } },
  { target: { type: "object", unevaluatedProperties: false }, sibling: { properties: { b: { type: "string" } } } },
])("reference siblings retain keyword evaluation scopes: %j", ({ target, sibling }) => {
  expect(response({ $defs: { value: target }, $ref: "#/$defs/value", ...sibling })).toEqual({ ...sibling, allOf: [target] })
})

test.each(["ready", 0, false, null, { $ref: "literal", const: "data" }])("const is a singleton enum without rewriting its literal: %j", (value) => {
  expect(clean({ const: value })).toEqual({ enum: [value] })
  expect(response({ const: value })).toEqual({ enum: [value] })
})

test("const intersects an existing enum instead of widening either assertion", () => {
  expect(clean({ const: "a", enum: ["a", "b"] })).toEqual({ enum: ["a"] })
  expect(response({ const: { a: 1 }, enum: [{ a: 2 }] })).toEqual({ enum: [] })
})

test.each(["responseSchema", "responseJsonSchema"])("%s preserves closed objects and exclusive response alternatives on Claude routes", (key) => {
  const schema = {
    type: "object", additionalProperties: false,
    properties: { left: { type: "string", enum: ["a", "b"], nullable: true }, right: { type: "integer", enum: [1, 2] } },
    oneOf: [{ required: ["left"] }, { required: ["right"] }],
  }
  const body = { generationConfig: { [key]: schema } }
  for (const flattenUnions of [false, true]) expect(sanitizeToolSchemas(body, { flattenUnions })).toEqual(body)
  const objectUnion = { oneOf: [
    { type: "object", properties: { left: { type: "string" } }, required: ["left"], additionalProperties: false },
    { type: "object", properties: { right: { type: "integer" } }, required: ["right"], additionalProperties: false },
  ] }
  expect(sanitizeToolSchemas({ generationConfig: { [key]: objectUnion } }, { flattenUnions: true }).generationConfig[key]).toEqual(objectUnion)
})

test.each(["anyOf", "oneOf"])("response %s and type arrays are never projected to one non-null alternative", (keyword) => {
  const schema = { [keyword]: [{ type: "string", enum: ["a"] }, { type: "integer", minimum: 2 }, { type: "null" }] }
  expect(response(schema)).toEqual(schema)
  expect(response({ type: ["string", "integer", "null"] })).toEqual({ type: ["string", "integer", "null"] })
  expect(response({ [keyword]: [{ type: "string" }, { type: "null" }] })).toEqual({ [keyword]: [{ type: "string" }, { type: "null" }] })
})

test("allOf merges disjoint properties and unions required names when no scopes conflict", () => {
  const schema = {
    type: "object", required: ["base"], properties: { base: { type: "boolean" } },
    allOf: [{ properties: { a: { type: "string" } }, required: ["a"] }, { properties: { b: { type: "integer" } }, required: ["a", "b"] }],
  }
  const expected = { type: "object", properties: { base: { type: "boolean" }, a: { type: "string" }, b: { type: "integer" } }, required: ["base", "a", "b"] }
  expect(clean(schema, true)).toEqual(expected)
  expect(response(schema)).toEqual(expected)
})

test("allOf conflicts and closed-object scopes are not flattened by response cleaning", () => {
  for (const schema of [
    { allOf: [{ type: "string", minLength: 5 }, { type: "string", minLength: 1 }] },
    { allOf: [{ properties: { a: { type: "string" } }, additionalProperties: false }, { properties: { b: { type: "string" } } }] },
    { type: "object", additionalProperties: false, allOf: [{ properties: { a: { type: "string" } } }] },
    { allOf: [{ properties: { a: { type: "string" } } }, { properties: { a: { type: "integer" } } }] },
  ]) expect(response(schema)).toEqual(schema)
})

test.each(["anyOf", "oneOf"])("Claude %s selects object before array before scalar and preserves nullability", (keyword) => {
  const schema = { description: "Input", [keyword]: [
    { type: "string" }, { type: "array", items: { type: "integer" } },
    { type: "object", properties: { name: { type: "string" } }, required: ["name"] }, { type: "null" },
  ] }
  const projected = clean(schema, true) as any
  expect(projected.type).toBe("object")
  expect(projected.properties).toEqual({ name: { type: "string" } })
  expect(projected.required).toEqual(["name"])
  expect(projected.nullable).toBe(true)
  expect(projected[keyword]).toBeUndefined()
  expect(projected.description).toContain("Input")
  expect(projected.description).toContain("Accepts: string | array | object | null")
  const array = clean({ [keyword]: [{ type: "boolean" }, { type: "array", items: { type: "integer" } }] }, true) as any
  expect(array.type).toBe("array")
  expect(array.items).toEqual({ type: "integer" })
})

test("Claude nullable unions keep required fields and do not erase sibling assertions", () => {
  const schema = { type: "object", required: ["value"], properties: {
    value: { minLength: 5, anyOf: [{ type: "string", minLength: 1 }, { type: "null" }] },
  } }
  const projected = clean(schema, true) as any
  expect(projected.required).toEqual(["value"])
  expect(projected.properties.value.minLength).toBe(5)
  expect(projected.properties.value.allOf).toEqual([{ type: "string", minLength: 1, nullable: true }])
  expect(projected.properties.value.anyOf).toBeUndefined()
})

test("Claude type arrays prefer declared container shape and describe discarded scalar alternatives", () => {
  const result = clean({ type: ["string", "array", "null"], items: { type: "integer" } }, true) as any
  expect(result.type).toBe("array")
  expect(result.items).toEqual({ type: "integer" })
  expect(result.nullable).toBe(true)
  expect(result.description).toContain("string | array")
  expect(clean({ type: ["string", "null"] }, true)).toMatchObject({ type: "string", nullable: true })
})

test.each([
  "https://private-schema.invalid/schema", "file:///private-schema", "#/$defs/private-schema", "#private-schema",
  "#/$defs/bad~2private-schema", "#/$defs/%private-schema", "#/constructor", "#/allOf/01",
])("unresolvable or non-local references fail without including schema data: %s", ($ref) => {
  expectSafeFailure(() => clean({ $ref, description: "private-schema", allOf: [{ type: "string" }, { type: "integer" }] }), /schema.*reference/i)
})

test("references to non-schema values are not silently converted to unconstrained schemas", () => {
  expectSafeFailure(() => clean({ description: "private-schema", $ref: "#/description" }), /schema.*reference/i)
  expect(clean({ $defs: { never: false }, $ref: "#/$defs/never" })).toBe(false)
  expect(clean({ $defs: { any: true }, $ref: "#/$defs/any", type: "string" })).toEqual({ type: "string" })
})

test("cyclic local references fail safely for both tool and response schemas", () => {
  for (const schema of [
    { $ref: "#", description: "private-schema" },
    { $defs: { a: { $ref: "#/$defs/b" }, b: { $ref: "#/$defs/a" } }, $ref: "#/$defs/a" },
  ]) {
    expectSafeFailure(() => clean(schema), /schema.*cycl/i)
    expectSafeFailure(() => response(schema), /schema.*cycl/i)
  }
})

test("local reference depth has a bounded failure instead of overflowing the call stack", () => {
  const $defs: Record<string, unknown> = { end: { type: "string" } }
  for (let index = 0; index < 160; index++) $defs[`n${index}`] = { $ref: index === 159 ? "#/$defs/end" : `#/$defs/n${index + 1}` }
  expectSafeFailure(() => clean({ $defs, $ref: "#/$defs/n0" }), /schema.*(depth|limit)/i)
})

test("reference expansion has a node budget even for compact shared-definition fan-out", () => {
  const $defs: Record<string, unknown> = { n0: { type: "string" } }
  for (let index = 1; index < 16; index++) $defs[`n${index}`] = { properties: { a: { $ref: `#/$defs/n${index - 1}` }, b: { $ref: `#/$defs/n${index - 1}` } } }
  expectSafeFailure(() => clean({ $defs, $ref: "#/$defs/n15" }), /schema.*(node|budget|limit)/i)
})

test("reference expansion counts UTF-8 description bytes across repeated copies", () => {
  const schema = {
    $defs: { leaf: { type: "string", description: "界".repeat(12_000) } },
    properties: Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`p${index}`, { $ref: "#/$defs/leaf" }])),
  }
  expectSafeFailure(() => clean(schema), /schema.*(byte|budget|limit)/i)
})

test("ordinary schema depth and oversized literals cannot bypass expansion limits", () => {
  let schema: unknown = { type: "string" }
  for (let index = 0; index < 160; index++) schema = { items: schema }
  expectSafeFailure(() => clean(schema), /schema.*(depth|limit)/i)
  expectSafeFailure(() => clean({ enum: ["private-schema".repeat(30_000)] }), /schema.*(byte|budget|limit)/i)
})

test.each([
  { target: { type: "string", nullable: true }, sibling: { type: "string" } },
  { target: { type: "array", items: [{ type: "string" }] }, sibling: { additionalItems: false } },
])("reference siblings cannot inherit nullable or draft-07 tuple scopes: %j", ({ target, sibling }) => {
  expect(response({ $defs: { value: target }, $ref: "#/$defs/value", ...sibling })).toEqual({ ...sibling, allOf: [target] })
})

test("Claude projection retains both branch guidance and the parent description", () => {
  const result = clean({ description: "Input", oneOf: [
    { type: ["string", "array"], items: { type: "integer" }, description: "Ordered identifiers" },
    { type: "boolean" }, { type: "null" },
  ] }, true) as any
  expect(result.type).toBe("array")
  expect(result.description).toContain("Input")
  expect(result.description).toContain("Ordered identifiers")
  expect(result.description).toContain("string | array")
  expect(result.nullable).toBe(true)
})

test("projecting Claude nullable type arrays does not add a type or discard conjunctions in responses", () => {
  const schema = { type: ["string", "null"], allOf: [{ enum: ["ready", null] }], description: "State" }
  expect(response(schema)).toEqual({ type: ["string", "null"], enum: ["ready", null], description: "State" })
  const result = clean(schema, true) as any
  expect(result.type).toBe("string")
  expect(result.enum).toEqual(["ready", null])
  expect(result.nullable).toBe(true)
})

test("Claude nullable projection does not make a non-null sibling type nullable", () => {
  const result = clean({ type: "string", anyOf: [{ type: "string" }, { type: "null" }] }, true) as any
  expect(result.type).toBe("string")
  expect(result.nullable).toBeUndefined()
  expect(result.allOf).toEqual([{ type: "string", nullable: true }])
  expect(result.anyOf).toBeUndefined()
})
