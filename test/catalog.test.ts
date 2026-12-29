import { expect, test } from "bun:test"
import {
  catalogFromAICode, catalogFromCCPA, normalizeModelID, resolveReroute, resolveVariantModel,
  variantModelsFromAICode, variantModelsFromCCPA,
} from "../src/models/catalog"
import type { AICodeModel, CCPAEntry } from "../src/models/discovery"
import { seedModels } from "../src/models/seed"
import type { StoredCatalogModel } from "../src/storage/state"

const carbon: AICodeModel = {
  modelId: "gemini-4-carbon", name: "models/gemini-4-carbon", displayName: "Carbon", baseModelId: "",
  clientModelEnumName: "MODEL_CARBON", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536,
  supportedThinkingLevels: ["MINIMAL", "LOW", "MEDIUM", "HIGH"], supportedFeatures: ["IMAGE_INPUT"],
  modalitiesInput: [], modalitiesOutput: [], disabled: false, unavailable: false,
  supportsAdaptiveThinking: true, generationConfig: null,
}

const ccpaEntry: CCPAEntry = {
  displayName: "Carbon", description: "", inputTokenLimit: 1_048_576, outputTokenLimit: 65_536,
  thinkingLevels: ["THINKING_LEVEL_LOW", "MAX"], supportsAdaptiveThinking: false,
  unavailable: false, enumName: "MODEL_CARBON", inputModalities: ["image"], outputModalities: [],
}

test("AICode normalized capability fields fit the persisted catalog schema", () => {
  const { [carbon.modelId]: result } = catalogFromAICode([carbon], {})
  const expected: StoredCatalogModel = {
    id: "gemini-4-carbon", name: "Carbon", npm: "@ai-sdk/google", reasoning: true, searches: true,
    limit: { context: 1_048_576, output: 65_536 },
    modalities: { input: ["text", "image"], output: ["text"] },
    variants: {
      minimal: { thinkingLevel: "minimal" }, low: { thinkingLevel: "low" },
      medium: { thinkingLevel: "medium" }, high: { thinkingLevel: "high" },
    },
  }
  expect(result).toEqual(expected)
})

test("AICode folds an advertised base's variants together and keeps the base metadata", () => {
  const variant = {
    ...carbon, modelId: "gemini-4-carbon-xhigh", baseModelId: carbon.modelId, displayName: "Boosted Carbon",
    supportedThinkingLevels: [],
    generationConfig: { maxOutputTokens: 32_768, thinkingLevel: "EXTRA_HIGH", thinkingBudget: null, includeThoughts: null },
  }
  const models = catalogFromAICode([variant, carbon], {})
  expect(Object.keys(models)).toEqual(["gemini-4-carbon"])
  expect(models[carbon.modelId].name).toBe("Carbon")
  expect(models[carbon.modelId].variants.xhigh).toEqual({ thinkingLevel: "xhigh" })
})

test("disabled and unavailable entries cannot reappear through duplicate model IDs or variants", () => {
  const disabled = { ...carbon, disabled: true }
  const unavailable = { ...carbon, modelId: "unavailable-model", unavailable: true }
  const variant = { ...carbon, modelId: "gemini-4-carbon-high", baseModelId: carbon.modelId }
  expect(Object.keys(catalogFromAICode([disabled, unavailable, carbon, variant], {}))).not.toContain(carbon.modelId)
  expect(catalogFromAICode([disabled, unavailable], {})).toEqual({})
})

test("image output, generation defaults and recognized thinking names are preserved", () => {
  const model = {
    ...carbon, outputTokenLimit: 0, supportedThinkingLevels: ["UNSPECIFIED", "THINKING_LEVEL_MAX"],
    modalitiesOutput: ["TEXT", "IMAGE"],
    generationConfig: { maxOutputTokens: 8192, thinkingLevel: "THINKING_LEVEL_HIGH", thinkingBudget: null, includeThoughts: null },
  }
  expect(catalogFromAICode([model], {})[carbon.modelId]).toMatchObject({
    limit: { output: 8192 }, modalities: { output: ["text", "image"] },
    variants: { max: { thinkingLevel: "max" }, high: { thinkingLevel: "high" } },
  })
  expect(Object.keys(catalogFromAICode([model], {})[carbon.modelId].variants).sort()).toEqual(["high", "max"])
})

test("CCPA skips unavailable models and projects its advertised levels", () => {
  const result = catalogFromCCPA({ entries: { disabled: { ...ccpaEntry, unavailable: true }, carbon: ccpaEntry }, webSearchModelIds: [] })
  expect(Object.keys(result)).toEqual(["carbon"])
  expect(result.carbon).toMatchObject({
    npm: "@ai-sdk/google", reasoning: true, modalities: { input: ["text", "image"], output: ["text"] },
    variants: { low: { thinkingLevel: "low" }, max: { thinkingLevel: "max" } },
  })
})

test("a known Gemini image model has image output when CCPA only sends input modalities", () => {
  const id = "gemini-3.1-flash-image"
  const result = catalogFromCCPA({ entries: { [id]: { ...ccpaEntry, outputModalities: [], thinkingLevels: [] } }, webSearchModelIds: [] })
  expect(result[id].modalities.output).toEqual(["text", "image"])
  expect(result[id].searches).toBeUndefined()
})

test("native web search is enabled for non-image Gemini models and omitted for Claude and image models", () => {
  const ccpa = catalogFromCCPA({
    entries: {
      "gemini-3.8-flash": { ...ccpaEntry, displayName: "Gemini 3.8 Flash" },
      "gemini-nano-banana-3": { ...ccpaEntry, displayName: "Nano Banana 3" },
      "claude-sonnet-5-5": { ...ccpaEntry, displayName: "Claude Sonnet 5.5" },
    },
    webSearchModelIds: [],
  })
  expect(ccpa["gemini-3.8-flash"].searches).toBe(true)
  expect(ccpa["gemini-nano-banana-3"].searches).toBeUndefined()
  expect(ccpa["claude-sonnet-5-5"].searches).toBeUndefined()
  expect(seedModels()["gemini-4-carbon"].searches).toBe(true)
  expect(seedModels()["gemini-4-hydrogen"].searches).toBe(true)
})

test("reroutes normalize model names and stop on cycles or self references", () => {
  expect(normalizeModelID(" Models/Gemini-4-Carbon ")).toBe("gemini-4-carbon")
  expect(resolveReroute({ reroutes: { old: "Models/Mid", mid: "Carbon" } }, " OLD ")).toBe("carbon")
  expect(resolveReroute({ reroutes: { old: "mid", mid: "old" } }, "OLD")).toBe("old")
  expect(resolveReroute({ reroutes: { old: "old" } }, "old")).toBe("old")
  expect(resolveReroute({ reroutes: {} }, "constructor")).toBe("constructor")
})

test("deprecated aliases inherit only an available target grant", () => {
  const target = catalogFromCCPA({
    entries: { target: { ...ccpaEntry, displayName: "Target" } }, webSearchModelIds: [],
    reroutes: { legacy: "target", unavailable: "hidden" },
  })
  expect(target.target.former).toEqual(["legacy"])
  expect(target.legacy).toBeUndefined()

  const blocked = catalogFromCCPA({
    entries: { hidden: { ...ccpaEntry, unavailable: true } }, webSearchModelIds: [],
    reroutes: { unavailable: "hidden" },
  })
  expect(blocked.hidden).toBeUndefined()
  expect(blocked.unavailable).toBeUndefined()
})

test("seeds are reasoning models with the Google SDK and do not share mutable defaults", () => {
  const models = seedModels()
  expect(Object.keys(models)).toEqual(["gemini-4-carbon", "gemini-4-hydrogen"])
  for (const model of Object.values(models)) expect(model).toMatchObject({ npm: "@ai-sdk/google", reasoning: true })
  models["gemini-4-carbon"].variants.low.thinkingLevel = "changed"
  expect(seedModels()["gemini-4-carbon"].variants.low.thinkingLevel).toBe("low")
})

test("CCPA merges flat thinking-level siblings without groupedModels and preserves standalone -max models", () => {
  const raw = {
    entries: {
      "gemini-3.1-pro-high": { ...ccpaEntry, displayName: "Gemini 3.1 Pro (High)", outputTokenLimit: 0, thinkingLevels: [], enumName: "M_HIGH" },
      "gemini-3.1-pro-low": { ...ccpaEntry, displayName: "Gemini 3.1 Pro (Low)", outputTokenLimit: 0, thinkingLevels: [], enumName: "M_LOW" },
      "qwen-max": { ...ccpaEntry, displayName: "Qwen Max", thinkingLevels: [], enumName: "M_QWEN" },
    },
    webSearchModelIds: [],
  }
  const models = catalogFromCCPA(raw)
  expect(Object.keys(models).sort()).toEqual(["gemini-3.1-pro", "qwen-max"])
  expect(models["gemini-3.1-pro"].name).toBe("Gemini 3.1 Pro")
  expect(Object.keys(models["gemini-3.1-pro"].variants)).toEqual(["low", "high"])
  expect(models["gemini-3.1-pro"].former?.sort()).toEqual(["gemini-3.1-pro-high", "gemini-3.1-pro-low"])
  expect(variantModelsFromCCPA(raw)).toEqual({
    "gemini-3.1-pro": { high: "gemini-3.1-pro-high", low: "gemini-3.1-pro-low" },
  })
})

test("AICode merges flat thinking-level siblings even when baseModelId is absent", () => {
  const low: AICodeModel = { ...carbon, modelId: "gemini-3.1-pro-low", name: "models/gemini-3.1-pro-low", displayName: "Gemini 3.1 Pro - Low", baseModelId: "", supportedThinkingLevels: [] }
  const high: AICodeModel = { ...carbon, modelId: "gemini-3.1-pro-high", name: "models/gemini-3.1-pro-high", displayName: "Gemini 3.1 Pro - High", baseModelId: "", supportedThinkingLevels: [] }
  const models = catalogFromAICode([high, low], {})
  expect(Object.keys(models)).toEqual(["gemini-3.1-pro"])
  expect(models["gemini-3.1-pro"].name).toBe("Gemini 3.1 Pro")
  expect(Object.keys(models["gemini-3.1-pro"].variants)).toEqual(["low", "high"])
  expect(variantModelsFromAICode([high, low])).toEqual({
    "gemini-3.1-pro": { high: "gemini-3.1-pro-high", low: "gemini-3.1-pro-low" },
  })
})

test("resolveVariantModel routes exact, fallback, and real base models cleanly", () => {
  const virtualGroup = {
    variantModels: { "gemini-3.1-pro": { low: "gemini-3.1-pro-low", high: "gemini-3.1-pro-high" } },
    modelEnums: { "gemini-3.1-pro-low": "M_LOW", "gemini-3.1-pro-high": "M_HIGH" },
    outputLimits: { "gemini-3.1-pro-low": 65536, "gemini-3.1-pro-high": 65536 },
  }
  expect(resolveVariantModel(virtualGroup, "gemini-3.1-pro", "low")).toBe("gemini-3.1-pro-low")
  expect(resolveVariantModel(virtualGroup, "gemini-3.1-pro", "high")).toBe("gemini-3.1-pro-high")
  expect(resolveVariantModel(virtualGroup, "gemini-3.1-pro", "")).toBe("gemini-3.1-pro-high")
  expect(resolveVariantModel(virtualGroup, "gemini-3.1-pro", "medium")).toBe("gemini-3.1-pro-high")

  const realBase = {
    ...virtualGroup,
    modelEnums: { ...virtualGroup.modelEnums, "gemini-3.1-pro": "M_BASE" },
  }
  expect(resolveVariantModel(realBase, "gemini-3.1-pro", "")).toBe("gemini-3.1-pro")
  expect(resolveVariantModel(realBase, "gemini-3.1-pro", "low")).toBe("gemini-3.1-pro-low")
})

test("an authoritative catalog never infers missing Gemini members from enums alone", () => {
  const catalog = { nativeFamilies: [], modelEnums: { "gemini-native-high": "M_HIGH" }, models: { "gemini-native": { variants: { high: {} } } } }
  expect(resolveVariantModel(catalog, "gemini-native", "high")).toBe("gemini-native")
  const native = { ...catalog, nativeFamilies: ["gemini-native"], variantModels: { "gemini-native": { low: "gemini-native-low" } } }
  expect(resolveVariantModel(native, "gemini-native", "")).toBe("gemini-native")
  expect(resolveVariantModel(native, "gemini-native-low", "high")).toBe("gemini-native-low")
})

test("AICode excludes zero-limit siblings when an explicit thinking group has a usable member", () => {
  const entry = { ...carbon, baseModelId: "gemini-example", supportedThinkingLevels: [] }
  const members = [{ ...entry, modelId: "gemini-example-high", outputTokenLimit: 0 }, { ...entry, modelId: "gemini-example-low" }]
  expect(variantModelsFromAICode(members)).toEqual({ "gemini-example": { low: "gemini-example-low" } })
  expect(catalogFromAICode(members, {})["gemini-example-high"]).toBeDefined()
})
