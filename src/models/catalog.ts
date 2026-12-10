import type { StoredCatalogModel } from "../storage/state"
import type { AICodeModel, CCPARaw } from "./discovery"

export interface CatalogModel extends StoredCatalogModel {
  npm: "@ai-sdk/google"
}

const thinkingOrder = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
const thinkingLevels = new Set<string>(thinkingOrder)
const defaultVariantPriority = ["medium", "high", "low", "minimal", "xhigh", "max"] as const
const modalities = new Set(["text", "image", "audio", "video", "document"])
const imageModels = new Set([
  "gemini-2.5-flash-image", "gemini-3-pro-image", "gemini-3-pro-image-preview",
  "gemini-3.1-flash-image", "gemini-3.1-flash-image-preview",
])

export function supportsNativeWebSearch(id: string, outputModalities: readonly string[] = []): boolean {
  const key = normalizeModelID(id)
  if (!key || !key.includes("gemini")) return false
  if (imageModels.has(key) || /(?:^|-)image(?:-|$)|^imagen(?:-|$)|nano-banana/i.test(key)) return false
  return !outputModalities.some((modality) => normalizeModality(modality) === "image")
}

export function normalizeModelID(id: string): string {
  const normalized = id.trim().toLowerCase().replace(/^models\//, "")
  return /^[a-z0-9._-]{1,256}$/.test(normalized) ? normalized : ""
}

export function resolveReroute({ reroutes }: { reroutes: Record<string, string> }, id: string): string {
  const start = normalizeModelID(id)
  const visited = new Set<string>()
  let current = start
  while (Object.hasOwn(reroutes, current)) {
    if (visited.has(current)) return start
    visited.add(current)
    const next = normalizeModelID(reroutes[current])
    if (!next) return current
    current = next
  }
  return current
}

export function normalizeThinkingLevel(level: string): string {
  const normalized = level.trim().toLowerCase().replace(/^thinking_level_/, "")
  if (normalized === "extra_high" || normalized === "extra-high") return "xhigh"
  return thinkingLevels.has(normalized) ? normalized : ""
}

function splitThinkingSuffix(id: string): { base: string; level: string } | undefined {
  const match = /^(.*)-(minimal|low|medium|high|xhigh|extra_high|extra-high|max)$/.exec(id)
  if (!match || !match[1]) return undefined
  const level = normalizeThinkingLevel(match[2])
  return level ? { base: match[1], level } : undefined
}

function stripThinkingLabel(name: string, level: string): string {
  const trimmed = name.trim()
  if (!trimmed || !level) return trimmed
  const labelPattern = level === "xhigh" ? "(?:extra[\\s_-]*high|xhigh)" : level
  const stripped = trimmed
    .replace(new RegExp(`\\s*(?:[\\(\\[【]\\s*${labelPattern}\\s*[\\)\\]】]|[-–—·:/]\\s*${labelPattern}|\\s+${labelPattern})$`, "i"), "")
    .trim()
  return stripped || trimmed
}

function sortVariants(variants: Record<string, { thinkingLevel?: string; reasoningEffort?: string }>) {
  const keys = Object.keys(variants).sort((a, b) => {
    const ai = thinkingOrder.indexOf(a as (typeof thinkingOrder)[number])
    const bi = thinkingOrder.indexOf(b as (typeof thinkingOrder)[number])
    if (ai !== -1 && bi !== -1) return ai - bi
    if (ai !== -1) return -1
    if (bi !== -1) return 1
    return a.localeCompare(b)
  })
  return Object.fromEntries(keys.map((key) => [key, variants[key]]))
}

export function aicodeModelID(model: AICodeModel): string {
  return normalizeModelID(model.modelId) || normalizeModelID(model.name)
}

export function enabledAICodeModels(models: AICodeModel[]): AICodeModel[] {
  const blocked = new Set(models.filter((model) => model.disabled || model.unavailable).map(aicodeModelID))
  blocked.delete("")
  return models.filter((model) => aicodeModelID(model) && !model.disabled && !model.unavailable &&
    !blocked.has(aicodeModelID(model)) && !blocked.has(normalizeModelID(model.baseModelId)))
}

export function normalizeModality(value: string): string {
  const name = value.toLowerCase().trim()
  const kind = name === "application/pdf" ? "document" : name.split("/", 1)[0]
  return modalities.has(kind) ? kind : ""
}

function modelModalities(values: string[]): string[] {
  return [...new Set(["text", ...values.map(normalizeModality).filter(Boolean)])]
}

function toModel(
  id: string, name: string, limit: CatalogModel["limit"], capabilities: CatalogModel["modalities"],
  levels: string[], reasoning: boolean, former?: string[], explicitSearch?: boolean,
): CatalogModel {
  const variants = sortVariants(Object.fromEntries(levels.map(normalizeThinkingLevel).filter(Boolean)
    .map((level) => [level, { thinkingLevel: level }])))
  const output = modelModalities(capabilities.output)
  if (!capabilities.output.length && imageModels.has(id)) output.push("image")
  const cleanedFormer = former?.filter((entry) => entry && entry !== id)
  const searches = explicitSearch === true || supportsNativeWebSearch(id, output)
  return {
    id, name: name || id, npm: "@ai-sdk/google", reasoning: reasoning || Object.keys(variants).length > 0, limit,
    modalities: { input: modelModalities(capabilities.input), output }, variants,
    ...(cleanedFormer?.length ? { former: [...new Set(cleanedFormer)] } : {}),
    ...(searches ? { searches: true } : {}),
  }
}

type CatalogDraft = { model: CatalogModel; primary: boolean }

function addModel(catalog: Map<string, CatalogDraft>, model: CatalogModel, primary: boolean): void {
  const previous = catalog.get(model.id)
  if (!previous) {
    catalog.set(model.id, { model, primary })
    return
  }
  const [details, backup] = primary && !previous.primary ? [model, previous.model] : [previous.model, model]
  const sameKind = primary === previous.primary
  const mergedFormer = [...new Set([...(previous.model.former ?? []), ...(model.former ?? [])])]
  catalog.set(model.id, {
    primary: primary || previous.primary,
    model: {
      ...details, name: sameKind && details.name === model.id ? backup.name : details.name,
      limit: { context: details.limit.context || backup.limit.context, output: details.limit.output || backup.limit.output },
      modalities: sameKind ? {
        input: modelModalities([...details.modalities.input, ...backup.modalities.input]),
        output: modelModalities([...details.modalities.output, ...backup.modalities.output]),
      } : details.modalities,
      reasoning: details.reasoning || backup.reasoning, variants: sortVariants({ ...details.variants, ...backup.variants }),
      ...(mergedFormer.length ? { former: mergedFormer } : {}),
      ...(details.searches || backup.searches ? { searches: true } : {}),
    },
  })
}

function aicodeVariantGroups(models: AICodeModel[]): Map<string, { id: string; level: string }> {
  const blocked = new Set(models.filter((model) => model.disabled || model.unavailable).map(aicodeModelID))
  blocked.delete("")
  const enabled = enabledAICodeModels(models)
  const enabledIDs = new Set(enabled.map(aicodeModelID))
  const groups = new Map<string, { id: string; level: string }>()
  const siblingsByBase = new Map<string, Map<string, string>>()

  for (const model of enabled) {
    const upstreamID = aicodeModelID(model)
    const base = normalizeModelID(model.baseModelId)
    const suffix = base && upstreamID.startsWith(`${base}-`) ? upstreamID.slice(base.length + 1) : ""
    const explicitLevel = normalizeThinkingLevel(suffix)
    if (explicitLevel && upstreamID !== base && !blocked.has(base)) {
      groups.set(upstreamID, { id: base, level: explicitLevel })
      continue
    }
    const split = splitThinkingSuffix(upstreamID)
    if (!split || blocked.has(split.base)) continue
    const siblings = siblingsByBase.get(split.base) ?? new Map<string, string>()
    if (!siblings.has(split.level)) siblings.set(split.level, upstreamID)
    siblingsByBase.set(split.base, siblings)
  }

  for (const [base, siblings] of siblingsByBase) {
    if (!enabledIDs.has(base) && siblings.size < 2) continue
    for (const [level, memberID] of siblings) {
      if (!groups.has(memberID)) groups.set(memberID, { id: base, level })
    }
  }
  return groups
}

export function catalogFromAICode(models: AICodeModel[], _experiences: Record<string, string>): Record<string, CatalogModel> {
  const groups = aicodeVariantGroups(models)
  const catalog = new Map<string, CatalogDraft>()
  for (const model of enabledAICodeModels(models)) {
    const upstreamID = aicodeModelID(model)
    const group = groups.get(upstreamID)
    const id = group?.id ?? upstreamID
    const level = group?.level ?? ""
    const displayName = group ? (stripThinkingLabel(model.displayName, level) || id) : (model.displayName || id)
    const featureModalities = (direction: string) => model.supportedFeatures.map((feature) => feature.toUpperCase())
      .filter((feature) => feature.endsWith(direction)).map((feature) => feature.slice(0, -direction.length))
    addModel(catalog, toModel(id, displayName, {
      context: model.inputTokenLimit, output: model.outputTokenLimit || model.generationConfig?.maxOutputTokens || 0,
    }, {
      input: [...model.modalitiesInput, ...featureModalities("_INPUT")],
      output: [...model.modalitiesOutput, ...featureModalities("_OUTPUT")],
    }, [level, ...model.supportedThinkingLevels, model.generationConfig?.thinkingLevel ?? ""],
    model.supportsAdaptiveThinking || model.supportedFeatures.some((feature) => /^THINKING(?:_LEVEL)?$/i.test(feature)),
    group ? [upstreamID] : undefined,
    model.supportedFeatures.some((feature) => /^SEARCH_AS_A_TOOL$/i.test(feature))),
    upstreamID === id)
  }
  return Object.fromEntries(Array.from(catalog, ([id, { model }]) => [id, model]))
}

export function variantModelsFromAICode(models: AICodeModel[]): Record<string, Record<string, string>> {
  const grouped = new Map<string, Record<string, string>>()
  for (const [upstreamID, { id: base, level }] of aicodeVariantGroups(models)) {
    const table = grouped.get(base) ?? {}
    if (!table[level]) table[level] = upstreamID
    grouped.set(base, table)
  }
  return Object.fromEntries(grouped)
}

function ccpaVariantGroups(raw: CCPARaw): {
  entries: Map<string, CCPARaw["entries"][string]>
  groups: Map<string, { id: string; level: string }>
} {
  const entries = new Map(Object.entries(raw.entries).map(([id, entry]) => [normalizeModelID(id), entry]))
  const groups = new Map<string, { id: string; level: string }>()
  for (const [key, levels] of Object.entries(raw.thinkingGroups ?? {})) {
    const id = normalizeModelID(key)
    if (!id || entries.get(id)?.unavailable) continue
    for (const suffix of levels) {
      const level = normalizeThinkingLevel(suffix)
      const memberID = `${id}-${level}`
      const member = entries.get(memberID)
      if (level && member && !member.unavailable) groups.set(memberID, { id, level })
    }
  }

  const siblingsByBase = new Map<string, Map<string, string>>()
  for (const [upstreamID, entry] of entries) {
    if (!upstreamID || entry.unavailable || groups.has(upstreamID)) continue
    const split = splitThinkingSuffix(upstreamID)
    if (!split || entries.get(split.base)?.unavailable) continue
    const siblings = siblingsByBase.get(split.base) ?? new Map<string, string>()
    if (!siblings.has(split.level)) siblings.set(split.level, upstreamID)
    siblingsByBase.set(split.base, siblings)
  }

  for (const [base, siblings] of siblingsByBase) {
    const baseEntry = entries.get(base)
    const hasBase = !!baseEntry && !baseEntry.unavailable
    if (!hasBase && siblings.size < 2) continue
    for (const [level, memberID] of siblings) {
      if (!groups.has(memberID)) groups.set(memberID, { id: base, level })
    }
  }
  return { entries, groups }
}

export function catalogFromCCPA(raw: CCPARaw): Record<string, CatalogModel> {
  const { entries, groups } = ccpaVariantGroups(raw)
  const webSearchIds = new Set(raw.webSearchModelIds.map(normalizeModelID).filter(Boolean))
  const catalog = new Map<string, CatalogDraft>()
  for (const [upstreamID, entry] of entries) {
    if (!upstreamID || entry.unavailable) continue
    const group = groups.get(upstreamID)
    const id = group?.id ?? upstreamID
    const displayName = group ? (stripThinkingLabel(entry.displayName, group.level) || id) : (entry.displayName || id)
    addModel(catalog, toModel(id, displayName, { context: entry.inputTokenLimit, output: entry.outputTokenLimit }, {
      input: entry.inputModalities, output: entry.outputModalities,
    }, [...entry.thinkingLevels, group?.level ?? ""], entry.supportsAdaptiveThinking,
    group ? [upstreamID] : undefined, webSearchIds.has(upstreamID) || webSearchIds.has(id)), !group)
  }
  return Object.fromEntries(Array.from(catalog, ([id, { model }]) => [id, model]))
}

export function variantModelsFromCCPA(raw: CCPARaw): Record<string, Record<string, string>> {
  const { groups } = ccpaVariantGroups(raw)
  const grouped = new Map<string, Record<string, string>>()
  for (const [memberID, { id, level }] of groups) {
    const table = grouped.get(id) ?? {}
    if (!table[level]) table[level] = memberID
    grouped.set(id, table)
  }
  return Object.fromEntries(grouped)
}

function pickFallbackVariant(variants: Record<string, string>, requestedLevel: string): string | undefined {
  const available = Object.keys(variants)
  if (!available.length) return undefined
  if (requestedLevel) {
    const targetIdx = thinkingOrder.indexOf(requestedLevel as (typeof thinkingOrder)[number])
    if (targetIdx !== -1) {
      let bestLevel = ""
      let bestDist = Infinity
      for (const candidate of available) {
        const idx = thinkingOrder.indexOf(candidate as (typeof thinkingOrder)[number])
        if (idx === -1) continue
        const dist = Math.abs(idx - targetIdx)
        if (dist < bestDist || (dist === bestDist && idx > thinkingOrder.indexOf(bestLevel as (typeof thinkingOrder)[number]))) {
          bestDist = dist
          bestLevel = candidate
        }
      }
      if (bestLevel) return variants[bestLevel]
    }
  }
  for (const preferred of defaultVariantPriority) {
    if (variants[preferred]) return variants[preferred]
  }
  return variants[available[0]]
}

export function resolveVariantModel(
  catalog: {
    variantModels?: Record<string, Record<string, string>>
    modelEnums?: Record<string, string>
    experiences?: Record<string, string>
    outputLimits?: Record<string, number>
    models?: Record<string, { variants?: Record<string, unknown> }>
  } | undefined,
  model: string,
  effort: string,
): string {
  if (!catalog) return model
  const level = normalizeThinkingLevel(effort)
  const variants = catalog.variantModels?.[model]
  if (level) {
    const explicit = variants?.[level]
    if (explicit) return explicit
    const candidate = `${model}-${level}`
    if (catalog.models?.[model]?.variants?.[level] !== undefined &&
      (Object.hasOwn(catalog.modelEnums ?? {}, candidate) || Object.hasOwn(catalog.experiences ?? {}, candidate))) {
      return candidate
    }
  }
  if (variants && Object.keys(variants).length > 0 &&
    !Object.hasOwn(catalog.modelEnums ?? {}, model) && !Object.hasOwn(catalog.outputLimits ?? {}, model)) {
    return pickFallbackVariant(variants, level) ?? model
  }
  return model
}
