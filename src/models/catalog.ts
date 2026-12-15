import type { ModelCache, StoredCatalogModel } from "../storage/state"
import type { AICodeModel, CCPARaw } from "./discovery"

export interface CatalogModel extends StoredCatalogModel {
  npm: "@ai-sdk/google"
}

const thinkingOrder = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
const thinkingLevels = new Set<string>(thinkingOrder)
const defaultVariantPriority = ["medium", "high", "low", "minimal", "xhigh", "max"] as const
const geminiPriority = ["high", "medium", "xhigh", "low", "max", "minimal", "tiered"]
const modalities = new Set(["text", "image", "audio", "video", "document"])
const imageModels = new Set([
  "gemini-nano-banana-3", "gemini-2.5-flash-image", "gemini-3-pro-image", "gemini-3-pro-image-preview",
  "gemini-3.1-flash-image", "gemini-3.1-flash-image-preview",
])

export function supportsNativeWebSearch(id: string, outputModalities: readonly string[] = []): boolean {
  const key = normalizeModelID(id)
  if (!key || !key.includes("gemini")) return false
  if (imageModels.has(key) || /(?:^|-)image(?:-|$)|^imagen(?:-|$)|nano-banana/i.test(key)) return false
  return !outputModalities.some((modality) => normalizeModality(modality) === "image")
}

export function searchDisabled(catalog: ModelCache | undefined, id: string) {
  if (!catalog) return false
  if (catalog.searchDisabled?.includes(id) || catalog.models[id]?.searches === false) return true
  const split = splitThinkingSuffix(id)
  if (!split || catalog.variantModels?.[split.base]?.[split.level] !== id) return false
  return catalog.searchDisabled?.includes(split.base) ||
    (catalog.models[split.base]?.searches === false && !catalog.searchDisabled?.length)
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
  if (/^gemini-.+-tiered$/.test(id)) return { base: id.slice(0, -7), level: "tiered" }
  const match = /^(.*?)-(minimal|low|medium|high|xhigh|extra_high|extra-high|max)$/.exec(id)
  if (!match || !match[1] || match[1].endsWith("-tiered") || match[1] === "gemini") return undefined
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
  const searches = explicitSearch ?? supportsNativeWebSearch(id, output)
  return {
    id, name: name || id, npm: "@ai-sdk/google", reasoning: reasoning || Object.keys(variants).length > 0, limit,
    modalities: { input: modelModalities(capabilities.input), output }, variants,
    ...(cleanedFormer?.length ? { former: [...new Set(cleanedFormer)] } : {}),
    ...(searches || explicitSearch === false ? { searches } : {}),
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
      ...(details.searches === undefined && backup.searches === true ? { searches: true } : {}),
    },
  })
}

type Aliases = { reservedAliases?: string[]; reroutes?: Record<string, string> }

function finishCatalog(catalog: Map<string, CatalogDraft>, { reroutes = {} }: Aliases) {
  const byID = new Map<string, CatalogModel>()
  for (const { model } of catalog.values()) {
    byID.set(model.id, model)
    for (const id of model.former ?? []) byID.set(id, model)
  }
  for (const alias of Object.keys(reroutes)) {
    if (byID.has(alias)) continue
    const model = byID.get(resolveReroute({ reroutes }, alias))
    if (model) (model.former ??= []).push(alias)
  }
  return Object.fromEntries(Array.from(catalog, ([id, { model }]) => [id, model]))
}

function priority(id: string) {
  const split = splitThinkingSuffix(id)
  return split && id.startsWith("gemini-") ? geminiPriority.indexOf(split.level) : -1
}

function aicodeVariantGroups(models: AICodeModel[], aliases: Aliases): Map<string, { id: string; level: string }> {
  const blocked = new Set(models.filter((model) => model.disabled || model.unavailable).map(aicodeModelID))
  blocked.delete("")
  for (const id of aliases.reservedAliases ?? Object.keys(aliases.reroutes ?? {})) blocked.add(id)
  const enabled = enabledAICodeModels(models)
  const enabledIDs = new Set(enabled.map(aicodeModelID))
  // Only explicit AICode groups with usable limits constrain their family.
  const limited = new Set(enabled.filter((m) => (m.outputTokenLimit || m.generationConfig?.maxOutputTokens || 0) > 0).map(aicodeModelID))
  const declared = new Set<string>()
  for (const model of enabled) {
    const id = aicodeModelID(model)
    const split = splitThinkingSuffix(id)
    if (split && split.base === normalizeModelID(model.baseModelId) && limited.has(id)) declared.add(id)
    for (const raw of model.supportedThinkingLevels) {
      const member = `${id}-${normalizeThinkingLevel(raw)}`
      if (limited.has(member)) declared.add(member)
    }
  }
  const constrained = new Set([...declared].map((id) => splitThinkingSuffix(id)?.base))
  const groups = new Map<string, { id: string; level: string }>()
  const siblingsByBase = new Map<string, Map<string, string>>()

  for (const model of enabled) {
    const upstreamID = aicodeModelID(model)
    const split = splitThinkingSuffix(upstreamID)
    if (split && split.base.startsWith("gemini-") && constrained.has(split.base) && !declared.has(upstreamID)) continue
    const base = normalizeModelID(model.baseModelId)
    const suffix = base && upstreamID.startsWith(`${base}-`) ? upstreamID.slice(base.length + 1) : ""
    const explicitLevel = normalizeThinkingLevel(suffix)
    if (explicitLevel && upstreamID !== base && !blocked.has(base)) {
      groups.set(upstreamID, { id: base, level: explicitLevel })
      continue
    }
    if (!split || blocked.has(split.base)) continue
    const siblings = siblingsByBase.get(split.base) ?? new Map<string, string>()
    if (!siblings.has(split.level)) siblings.set(split.level, upstreamID)
    siblingsByBase.set(split.base, siblings)
  }

  for (const [base, siblings] of siblingsByBase) {
    if (!base.startsWith("gemini-") && !enabledIDs.has(base) && siblings.size < 2) continue
    for (const [level, memberID] of siblings) {
      if (!groups.has(memberID)) groups.set(memberID, { id: base, level })
    }
  }
  return groups
}

export function catalogFromAICode(models: AICodeModel[], _experiences: Record<string, string>, aliases: Aliases = {}): Record<string, CatalogModel> {
  const groups = aicodeVariantGroups(models, aliases)
  const catalog = new Map<string, CatalogDraft>()
  const enabled = enabledAICodeModels(models)
  const disabledSearch = new Set(enabled.filter((m) => m.searches === false).map(aicodeModelID))
  for (const model of enabled.sort((a, b) => priority(aicodeModelID(a)) - priority(aicodeModelID(b)))) {
    const upstreamID = aicodeModelID(model)
    const group = groups.get(upstreamID)
    const id = group?.id ?? upstreamID
    const level = group?.level ?? ""
    const displayName = group ? (stripThinkingLabel(model.displayName, level) || id) : (model.displayName || id)
    const levels = group && id.startsWith("gemini-") && level !== "tiered" ? [level] :
      [level, ...model.supportedThinkingLevels, model.generationConfig?.thinkingLevel ?? ""]
    const featureModalities = (direction: string) => model.supportedFeatures.map((feature) => feature.toUpperCase())
      .filter((feature) => feature.endsWith(direction)).map((feature) => feature.slice(0, -direction.length))
    addModel(catalog, toModel(id, displayName, {
      context: model.inputTokenLimit, output: model.outputTokenLimit || model.generationConfig?.maxOutputTokens || 0,
    }, {
      input: [...model.modalitiesInput, ...featureModalities("_INPUT")],
      output: [...model.modalitiesOutput, ...featureModalities("_OUTPUT")],
    }, levels,
    model.supportsAdaptiveThinking || model.supportedFeatures.some((feature) => /^THINKING(?:_LEVEL)?$/i.test(feature)),
    group ? [upstreamID] : undefined,
    disabledSearch.has(id) || disabledSearch.has(upstreamID) ? false :
      model.searches ?? (model.supportedFeatures.some((feature) => /^SEARCH_AS_A_TOOL$/i.test(feature)) || undefined)),
    upstreamID === id)
  }
  return finishCatalog(catalog, aliases)
}

export function variantModelsFromAICode(models: AICodeModel[], aliases: Aliases = {}): Record<string, Record<string, string>> {
  const grouped = new Map<string, Record<string, string>>()
  for (const [upstreamID, { id: base, level }] of aicodeVariantGroups(models, aliases)) {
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
  const reserved = new Set(raw.reservedAliases ?? Object.keys(raw.reroutes ?? {}))
  for (const [key, levels] of Object.entries(raw.thinkingGroups ?? {})) {
    const id = normalizeModelID(key)
    if (!id || reserved.has(id) || entries.get(id)?.unavailable) continue
    for (const suffix of levels) {
      const level = normalizeThinkingLevel(suffix)
      const memberID = `${id}-${level}`
      const member = entries.get(memberID)
      if (level && member && !member.unavailable && member.outputTokenLimit > 0) groups.set(memberID, { id, level })
    }
  }

  const siblingsByBase = new Map<string, Map<string, string>>()
  for (const [upstreamID, entry] of entries) {
    if (!upstreamID || entry.unavailable || groups.has(upstreamID)) continue
    const split = splitThinkingSuffix(upstreamID)
    if (!split || reserved.has(split.base) || entries.get(split.base)?.unavailable ||
      Object.hasOwn(raw.thinkingGroups ?? {}, split.base)) continue
    const siblings = siblingsByBase.get(split.base) ?? new Map<string, string>()
    if (!siblings.has(split.level)) siblings.set(split.level, upstreamID)
    siblingsByBase.set(split.base, siblings)
  }

  for (const [base, siblings] of siblingsByBase) {
    const baseEntry = entries.get(base)
    const hasBase = !!baseEntry && !baseEntry.unavailable
    if (!base.startsWith("gemini-") && !hasBase && siblings.size < 2) continue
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
  for (const [upstreamID, entry] of [...entries].sort(([a], [b]) => priority(a) - priority(b))) {
    if (!upstreamID || entry.unavailable) continue
    const group = groups.get(upstreamID)
    const id = group?.id ?? upstreamID
    const displayName = group ? (stripThinkingLabel(entry.displayName, group.level) || id) : (entry.displayName || id)
    const levels = group && id.startsWith("gemini-") && group.level !== "tiered" ? [group.level] :
      [...entry.thinkingLevels, group?.level ?? ""]
    addModel(catalog, toModel(id, displayName, { context: entry.inputTokenLimit, output: entry.outputTokenLimit }, {
      input: entry.inputModalities, output: entry.outputModalities,
    }, levels, entry.supportsAdaptiveThinking,
    group ? [upstreamID] : undefined,
    entry.searches === false || entries.get(id)?.searches === false ? false :
      entry.searches ?? (webSearchIds.has(upstreamID) || webSearchIds.has(id) || undefined)), !group)
  }
  return finishCatalog(catalog, raw)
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
    nativeFamilies?: string[]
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
  if (variants && model.startsWith("gemini-")) {
    if (level && variants[level]) return variants[level]
    if (catalog.nativeFamilies?.includes(model) || Object.hasOwn(catalog.modelEnums ?? {}, model) ||
      Object.hasOwn(catalog.outputLimits ?? {}, model)) return model
    for (const suffix of geminiPriority) if (variants[suffix]) return variants[suffix]
    return model
  }
  // Older caches had no nativeFamilies marker. Only they need the enum heuristic.
  if (model.startsWith("gemini-") && catalog.nativeFamilies !== undefined) return model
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
