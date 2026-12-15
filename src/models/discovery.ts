import { asRecord, asText, OAuthRequestError, requireActive } from "../auth/token"
import { splitRefresh, type CompareAndSaveAuth, type StoredAuth, type TokenManager } from "../auth/token-manager"
import { AICODE_API_VERSION, CCPA_API_VERSION } from "../constants"
import type { Deps } from "../deps"
import { quotaProjectOf, userProjectHeaderOf } from "../quota/fetcher"
import { assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import {
  aicodeModelID, catalogFromAICode, catalogFromCCPA, enabledAICodeModels, normalizeModality, normalizeModelID, normalizeThinkingLevel,
  variantModelsFromAICode, variantModelsFromCCPA, type CatalogModel,
} from "./catalog"

export interface AICodeModel {
  modelId: string
  name: string
  displayName: string
  baseModelId: string
  clientModelEnumName: string
  inputTokenLimit: number
  outputTokenLimit: number
  supportedThinkingLevels: string[]
  supportedFeatures: string[]
  modalitiesInput: string[]
  modalitiesOutput: string[]
  disabled: boolean
  unavailable: boolean
  searches?: boolean
  supportsAdaptiveThinking: boolean
  generationConfig: { maxOutputTokens: number; thinkingLevel: string; thinkingBudget: number | null; includeThoughts: boolean | null } | null
}

interface Aliases {
  reservedAliases?: string[]
  reroutes?: Record<string, string>
  deprecatedEnums?: Record<string, string>
}

interface AICodeConfig extends Aliases {
  models: AICodeModel[]
  experiences: Record<string, string>
  userTier: string
  paidTierVerified: boolean
}

export interface Discovered {
  project?: string
  models: Record<string, CatalogModel>
  modelEnums: Record<string, string>
  reroutes: Record<string, string>
  userTier: string
  experiences: Record<string, string>
  nativeFamilies?: string[]
  searchDisabled?: string[]
  variantModels?: Record<string, Record<string, string>>
  outputLimits?: Record<string, number>
  webSearchModelIds?: string[]
  paidTierVerified?: boolean
  source: "aicode" | "ccpa"
}

export interface CCPAEntry {
  displayName: string
  description: string
  inputTokenLimit: number
  outputTokenLimit: number
  thinkingLevels: string[]
  searches?: boolean
  supportsAdaptiveThinking: boolean
  unavailable: boolean
  enumName: string
  inputModalities: string[]
  outputModalities: string[]
}

export interface CCPARaw extends Aliases {
  entries: Record<string, CCPAEntry>
  webSearchModelIds: string[]
  thinkingGroups?: Record<string, string[]>
}

type JSONRecord = Record<string, unknown>
type Service = "AICode fetchConfig" | "AICode fetchLicenses" | "CCPA fetchAvailableModels"

const maxBodyBytes = 8 * 1024 * 1024
const localProjectIDs = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"])
const aicodeThinking = ["", "MINIMAL", "LOW", "MEDIUM", "HIGH", "EXTRA_HIGH", "XHIGH"]
const ccpaThinking = ["", "low", "medium", "high", "minimal", "xhigh", "max", "xhigh"]
const aicodeFeatures = [
  "", "IMAGE_INPUT", "IMAGE_OUTPUT", "JSON_SCHEMA_OUTPUT", "BROWSE_AS_A_TOOL", "SEARCH_AS_A_TOOL", "TOP_P",
  "AUDIO_INPUT", "AUDIO_OUTPUT", "CODE_EXECUTION", "FUNCTION_CALLING", "THINKING", "THINKING_LEVEL", "VIDEO_INPUT", "DOCUMENT_INPUT",
]
const unavailableRouteBodies = new Map([
  [404, ["", "not found", "404 page not found"]],
  [405, ["", "method not allowed"]],
  [501, ["", "not implemented"]],
])

export class CatalogRequestError extends Error {
  constructor(message: string, readonly routeUnavailable = false) {
    super(message)
    this.name = "CatalogRequestError"
  }
}

function invalidResponse(service: Service): CatalogRequestError {
  return new CatalogRequestError(`${service} returned an invalid catalog response.`)
}

async function readBody(response: Response, service: Service, signal?: AbortSignal): Promise<string> {
  const oversized = () => new CatalogRequestError(`${service} response exceeds 8 MiB.`)
  if (Number(response.headers.get("content-length")) > maxBodyBytes) {
    void response.body?.cancel().catch(() => {})
    throw oversized()
  }
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  const parts: string[] = []
  let bytes = 0
  let finished = false
  try {
    for (;;) {
      requireActive(signal)
      const { value, done } = await reader.read()
      if (done) {
        finished = true
        parts.push(decoder.decode())
        return parts.join("")
      }
      bytes += value.byteLength
      if (bytes > maxBodyBytes) throw oversized()
      parts.push(decoder.decode(value, { stream: true }))
    }
  } catch (error) {
    requireActive(signal)
    if (error instanceof CatalogRequestError) throw error
    throw invalidResponse(service)
  } finally {
    if (!finished) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

async function requestCatalog(
  deps: Deps, service: Service, url: string, token: string, init: RequestInit, signal?: AbortSignal, accountId?: string,
): Promise<JSONRecord> {
  requireActive(signal)
  if (accountId) await assertAccountActive(deps, accountId)
  requireActive(signal)
  let response: Response
  try {
    const headers = new Headers(init.headers)
    headers.set("Authorization", `Bearer ${token}`)
    headers.set("User-Agent", deps.userAgent)
    headers.set("Accept", "application/json")
    response = await deps.fetch(url, { ...init, headers, signal, redirect: "manual" })
  } catch {
    requireActive(signal)
    throw new CatalogRequestError(`${service} could not be reached.`)
  }
  const { status } = response
  const body = await readBody(response, service, signal)
  requireActive(signal)
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body)
    await assertAccountActive(deps, accountId)
  }
  if (response.redirected || response.headers.has("WWW-Authenticate") || (!response.ok && !unavailableRouteBodies.has(status))) {
    throw new CatalogRequestError(`${service} failed (HTTP ${status}).`)
  }
  if (!response.ok) {
    const unavailable = unavailableRouteBodies.get(status)?.includes(body.trim().toLowerCase()) === true
    throw new CatalogRequestError(`${service} failed (HTTP ${status}).`, unavailable)
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(body)
  } catch {
    throw invalidResponse(service)
  }
  const record = asRecord(parsed)
  if (!record) throw invalidResponse(service)
  if (record.error != null || asRecord(record.response)?.error != null) throw new CatalogRequestError(`${service} returned an upstream error.`)
  return record
}

function snakeCase(key: string): string {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)
}

function field(record: JSONRecord | undefined, key: string): unknown {
  return record?.[key] ?? record?.[snakeCase(key)]
}

function list(value: unknown, service: Service): unknown[] {
  if (value == null) return []
  if (!Array.isArray(value)) throw invalidResponse(service)
  return value
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map(asText).filter(Boolean) : []
}

function int32(value: unknown): number | null {
  const integer = typeof value === "number" ? value : /^-?\d+$/.test(asText(value)) ? Number(value) : NaN
  return Number.isInteger(integer) && integer >= -2_147_483_648 && integer <= 2_147_483_647 ? integer : null
}

function limit(value: unknown): number {
  return Math.max(int32(value) ?? 0, 0)
}

function enumName(value: unknown, table: string[]): string {
  const number = int32(value)
  return number === null ? asText(value) : table[number] ?? ""
}

function enumList(value: unknown, table: string[]): string[] {
  return Array.isArray(value) ? value.map((entry) => enumName(entry, table)).filter(Boolean) : []
}

function unavailable(record: JSONRecord): boolean {
  const flagged = (key: string, allowed: boolean) => [key, snakeCase(key)]
    .some((name) => record[name] != null && record[name] !== allowed)
  const visibility = asText(record.visibility).toUpperCase()
  return ["disabled", "unavailable", "isInternal", "internal", "internalOnly"].some((key) => flagged(key, false)) ||
    ["authorized", "available", "enabled", "isEnabled", "public", "isPublic"].some((key) => flagged(key, true)) ||
    (visibility !== "" && visibility !== "PUBLIC" && visibility !== "AUTHORIZED")
}

function projectOf(value: string): string {
  const project = value.trim()
  return localProjectIDs.has(project.toLowerCase()) ? "" : project
}

function aicodeGet(deps: Deps, operation: "fetchConfig" | "fetchLicenses", token: string, project: string, signal?: AbortSignal, accountId?: string) {
  const headers: Record<string, string> = {}
  const quotaProject = userProjectHeaderOf(project)
  if (quotaProject) headers["X-Goog-User-Project"] = quotaProject
  return requestCatalog(deps, `AICode ${operation}`, `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}:${operation}`,
    token, { method: "GET", headers }, signal, accountId)
}

export async function fetchAICodeLicenses(deps: Deps, token: string, quotaProject: string, signal?: AbortSignal, accountId?: string): Promise<{ userTier: string }> {
  const data = await aicodeGet(deps, "fetchLicenses", token, quotaProject, signal, accountId)
  const tiers = list(data.licenses, "AICode fetchLicenses").map((item) => {
    const license = asRecord(item)
    if (!license) throw invalidResponse("AICode fetchLicenses")
    return asText(field(license, "userTier"))
  })
  return { userTier: tiers.find(Boolean) || asText(field(data, "userTier")) }
}

function searchCapability(data: JSONRecord) {
  const value = field(data, "supportsWebSearch") ?? data.searches
  return typeof value === "boolean" ? { searches: value } : {}
}

function parseAICodeModel(data: JSONRecord): AICodeModel {
  const name = asText(data.name) || asText(field(data, "modelName"))
  const generation = asRecord(field(data, "generationConfig"))
  const thinking = asRecord(field(generation, "thinkingConfig")) ?? generation
  const includeThoughts = field(thinking, "includeThoughts")
  return {
    ...searchCapability(data),
    modelId: normalizeModelID(asText(field(data, "modelId")) || name), name,
    displayName: asText(field(data, "displayName")), baseModelId: asText(field(data, "baseModelId")),
    clientModelEnumName: asText(field(data, "clientModelEnumName")),
    inputTokenLimit: limit(field(data, "inputTokenLimit")), outputTokenLimit: limit(field(data, "outputTokenLimit")),
    supportedThinkingLevels: enumList(field(data, "supportedThinkingLevels"), aicodeThinking),
    supportedFeatures: enumList(field(data, "supportedFeatures"), aicodeFeatures),
    modalitiesInput: [...textList(field(data, "modalitiesInput")), ...textList(field(data, "agySupportedMimeTypes"))],
    modalitiesOutput: textList(field(data, "modalitiesOutput")), disabled: data.disabled === true,
    unavailable: unavailable(data), supportsAdaptiveThinking: field(data, "supportsAdaptiveThinking") === true,
    generationConfig: generation ? {
      maxOutputTokens: limit(field(generation, "maxOutputTokens")),
      thinkingLevel: enumName(field(thinking, "thinkingLevel"), aicodeThinking),
      thinkingBudget: int32(field(thinking, "thinkingBudget")), includeThoughts: typeof includeThoughts === "boolean" ? includeThoughts : null,
    } : null,
  }
}

function parseAliases(data: JSONRecord, blocked: Set<string>): Aliases {
  const reroutes = new Map<string, string>()
  const reserved = new Set<string>()
  const deprecatedEnums = new Map<string, string>()
  const add = (key: string, target: string, modelEnum = "") => {
    const alias = normalizeModelID(key)
    const id = normalizeModelID(target)
    if (!alias || !id || alias === id || blocked.has(alias)) return
    if (blocked.has(id)) { reserved.add(alias); return }
    reroutes.set(alias, id)
    if (modelEnum) deprecatedEnums.set(alias, modelEnum)
  }
  for (const [alias, target] of Object.entries(asRecord(field(data, "deprecatedModelReroutes")) ?? {})) add(alias, asText(target))
  for (const [alias, value] of Object.entries(asRecord(field(data, "deprecatedModelIds")) ?? {})) {
    const entry = asRecord(value)
    add(alias, asText(field(entry, "newModelId")), asText(field(entry, "newModelEnum")))
  }
  return {
    ...(reserved.size ? { reservedAliases: [...reserved, ...reroutes.keys()] } : {}),
    ...(reroutes.size ? { reroutes: Object.fromEntries(reroutes) } : {}),
    ...(deprecatedEnums.size ? { deprecatedEnums: Object.fromEntries(deprecatedEnums) } : {}),
  }
}

async function loadAICodeConfig(
  deps: Deps, token: string, quotaProject: string, signal?: AbortSignal, checkLogin?: () => Promise<void>, accountId?: string,
): Promise<AICodeConfig> {
  const data = await aicodeGet(deps, "fetchConfig", token, quotaProject, signal, accountId)
  const modelList = field(data, "availableModels")
  const experienceList = field(data, "availableExperiences")
  if (modelList == null && experienceList == null) throw invalidResponse("AICode fetchConfig")
  const models = list(modelList, "AICode fetchConfig").map((item) => {
    const model = asRecord(item)
    if (!model) throw invalidResponse("AICode fetchConfig")
    return parseAICodeModel(model)
  })
  const experienceRows = list(experienceList, "AICode fetchConfig").map((item) => {
    const experience = asRecord(item)
    if (!experience) throw invalidResponse("AICode fetchConfig")
    const surface = asRecord(field(experience, "surfaceConfig"))
    const details = asRecord(experience.model)
    const name = asText(experience.name)
    const disabled = unavailable(experience) || (surface !== undefined && unavailable(surface))
    if (!details) return { name, disabled, model: undefined }
    const model = parseAICodeModel(details)
    model.clientModelEnumName = asText(field(surface, "clientModelEnumName")) ||
      asText(field(experience, "clientModelEnumName")) || model.clientModelEnumName
    model.unavailable ||= disabled
    models.push(model)
    return { name, disabled: model.disabled || model.unavailable, model }
  })

  const enabled = new Set(enabledAICodeModels(models).map(aicodeModelID))
  const blocked = new Set(models.map(aicodeModelID).filter((id) => id && !enabled.has(id)))
  const disabledExperiences = new Set(experienceRows.filter(({ disabled }) => disabled).map(({ name }) => name))
  const experiences = new Map<string, string>()
  const setExperience = (key: string, name: string) => {
    const id = normalizeModelID(key)
    if (id && name && !blocked.has(id) && !disabledExperiences.has(name) && !experiences.has(id)) experiences.set(id, name)
  }
  const experienceKeys: ((model: AICodeModel) => string)[] = [
    aicodeModelID, (model) => model.name, (model) => model.baseModelId, (model) => model.clientModelEnumName,
  ]
  for (const keyOf of experienceKeys) {
    for (const { name, disabled, model } of experienceRows) {
      if (model && !disabled && enabled.has(aicodeModelID(model))) setExperience(keyOf(model), name)
    }
  }
  for (const [id, name] of Object.entries(asRecord(field(data, "modelToExperience")) ?? {})) setExperience(id, asText(name))
  let userTier = asText(field(data, "userTier"))
  let paidTierVerified = false
  if (enabled.size) {
    await checkLogin?.()
    const licensedTier = (await fetchAICodeLicenses(deps, token, quotaProject, signal, accountId)).userTier
    userTier = licensedTier || userTier
    paidTierVerified = paidTier(licensedTier)
  }
  return { models, experiences: Object.fromEntries(experiences), userTier, paidTierVerified, ...parseAliases(data, blocked) }
}

export function fetchAICodeConfig(deps: Deps, token: string, quotaProject: string, signal?: AbortSignal, accountId?: string): Promise<AICodeConfig> {
  return loadAICodeConfig(deps, token, quotaProject, signal, undefined, accountId)
}

export async function fetchCCPAAvailableModels(deps: Deps, token: string, project: string, signal?: AbortSignal, accountId?: string): Promise<CCPARaw> {
  const service = "CCPA fetchAvailableModels"
  const projectID = projectOf(project)
  const data = await requestCatalog(deps, service, `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}:fetchAvailableModels`, token, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(projectID ? { project: projectID } : {}),
  }, signal, accountId)
  const wireModels = asRecord(data.models)
  if (!wireModels) throw invalidResponse(service)
  const entries = new Map<string, CCPAEntry>()
  for (const [key, value] of Object.entries(wireModels)) {
    const id = normalizeModelID(key)
    const entry = asRecord(value)
    if (!id || !entry || entries.get(id)?.unavailable) continue
    const mimeTypes = asRecord(field(entry, "supportedMimeTypes")) ?? {}
    const wireLevel = field(entry, "thinkingLevel")
    const thinkingLevel = normalizeThinkingLevel(int32(wireLevel) === 100 ? "xhigh" : enumName(wireLevel, ccpaThinking))
    entries.set(id, {
      ...searchCapability(entry),
      displayName: asText(field(entry, "displayName")), description: asText(entry.description),
      inputTokenLimit: limit(field(entry, "maxTokens") ?? field(entry, "inputTokenLimit")),
      outputTokenLimit: limit(field(entry, "maxOutputTokens") ?? field(entry, "outputTokenLimit")),
      thinkingLevels: [...new Set([...enumList(field(entry, "thinkingLevels"), ccpaThinking).map(normalizeThinkingLevel), thinkingLevel].filter(Boolean))],
      supportsAdaptiveThinking: field(entry, "supportsAdaptiveThinking") === true, unavailable: unavailable(entry),
      enumName: asText(entry.model) || asText(field(entry, "enumName")),
      inputModalities: [...new Set([
        ...Object.keys(mimeTypes).filter((mime) => mimeTypes[mime] === true).map(normalizeModality).filter(Boolean),
        ...textList(field(entry, "inputModalities")),
      ])],
      outputModalities: textList(field(entry, "outputModalities")),
    })
  }
  const blocked = new Set([...entries].filter(([, entry]) => entry.unavailable).map(([id]) => id))
  const thinkingGroups = new Map<string, string[]>()
  for (const [key, entry] of Object.entries(asRecord(field(data, "groupedModels")) ?? {})) {
    const id = normalizeModelID(key)
    const levels = field(asRecord(entry), "supportedThinkingLevels")
    if (!id || !Array.isArray(levels)) continue
    thinkingGroups.set(id, levels.map((item) => normalizeThinkingLevel(asText(field(asRecord(item), "thinkingSuffix")))).filter(Boolean))
  }
  return {
    entries: Object.fromEntries(entries),
    webSearchModelIds: [...new Set(textList(field(data, "webSearchModelIds")).map(normalizeModelID).filter((id) => id && !blocked.has(id)))],
    ...(thinkingGroups.size ? { thinkingGroups: Object.fromEntries(thinkingGroups) } : {}),
    ...parseAliases(data, blocked),
  }
}

const authProject = (auth: StoredAuth) => splitRefresh(auth.refresh).projectId || asText(auth.metadata?.projectId)
const paidTier = (value: string) => value.trim() !== "" && !/(?:^|[-_])free(?:[-_]|$)/i.test(value)

function aicodeOutputLimits(models: AICodeModel[]): Record<string, number> {
  const limits = new Map<string, number>()
  for (const model of enabledAICodeModels(models)) {
    const id = aicodeModelID(model)
    const value = model.outputTokenLimit || model.generationConfig?.maxOutputTokens || 0
    if (value > 0 && !limits.has(id)) limits.set(id, value)
  }
  return Object.fromEntries(limits)
}

function familyHints(variants: Record<string, Record<string, string>>, entries: [string, { searches?: boolean }][]) {
  const nativeFamilies = entries.map(([id]) => id).filter((id) => Object.hasOwn(variants, id))
  const searchDisabled = entries.filter(([, entry]) => entry.searches === false).map(([id]) => id)
  return {
    nativeFamilies,
    ...(searchDisabled.length ? { searchDisabled } : {}),
  }
}

export async function discoverCCPAWithAccess(deps: Deps, auth: StoredAuth, signal?: AbortSignal): Promise<Discovered> {
  await assertAccountActive(deps, auth.accountId)
  const raw = await fetchCCPAAvailableModels(deps, auth.access, authProject(auth), signal, auth.accountId)
  const variantModels = variantModelsFromCCPA(raw)
  return {
    project: quotaProjectOf(auth),
    ...familyHints(variantModels, Object.entries(raw.entries)),
    models: catalogFromCCPA(raw), modelEnums: Object.fromEntries([
      ...Object.entries(raw.deprecatedEnums ?? {}),
      ...Object.entries(raw.entries).filter(([, entry]) => !entry.unavailable && entry.enumName).map(([id, entry]) => [id, entry.enumName]),
    ]),
    reroutes: raw.reroutes ?? {}, experiences: {},
    ...(Object.keys(variantModels).length ? { variantModels } : {}),
    ...(raw.webSearchModelIds.length ? { webSearchModelIds: raw.webSearchModelIds } : {}),
    userTier: asText(auth.metadata?.paidTier) || asText(auth.metadata?.currentTier), source: "ccpa",
    paidTierVerified: paidTier(asText(auth.metadata?.paidTier)),
    outputLimits: Object.fromEntries(Object.entries(raw.entries).filter(([, entry]) => !entry.unavailable && entry.outputTokenLimit > 0)
      .map(([id, entry]) => [id, entry.outputTokenLimit])),
  }
}

function aicodeCatalog(config: AICodeConfig, auth: StoredAuth): Discovered {
  const modelEnums = new Map<string, string>()
  for (const model of enabledAICodeModels(config.models)) {
    const id = aicodeModelID(model)
    if (model.clientModelEnumName && !modelEnums.has(id)) modelEnums.set(id, model.clientModelEnumName)
  }
  const variantModels = variantModelsFromAICode(config.models, config)
  return {
    project: quotaProjectOf(auth),
    ...familyHints(variantModels, enabledAICodeModels(config.models).map((m) => [aicodeModelID(m), m])),
    models: catalogFromAICode(config.models, config.experiences, config), modelEnums: { ...config.deprecatedEnums, ...Object.fromEntries(modelEnums) },
    reroutes: config.reroutes ?? {}, experiences: config.experiences,
    ...(Object.keys(variantModels).length ? { variantModels } : {}),
    userTier: config.userTier, source: "aicode", paidTierVerified: config.paidTierVerified, outputLimits: aicodeOutputLimits(config.models),
  }
}

export async function discoverAICodeWithSnapshot(
  deps: Deps, tm: TokenManager, auth: StoredAuth, accountId: string, signal?: AbortSignal,
): Promise<Discovered | undefined> {
  await assertAccountActive(deps, accountId)
  const scoped = await tm.aicode(async () => auth, async () => false, accountId, { signal })
  requireActive(signal)
  if (!scoped.ok) {
    if (scoped.reason === "cooldown" || scoped.reason === "scope-missing") return undefined
    throw new CatalogRequestError("AICode access is not available.")
  }
  try {
    const config = await loadAICodeConfig(deps, scoped.token, authProject(auth), signal, undefined, accountId)
    return aicodeCatalog(config, auth)
  } catch (error) {
    requireActive(signal)
    if (error instanceof CatalogRequestError && error.routeUnavailable) return undefined
    throw error
  }
}

export async function discover(
  deps: Deps, tm: TokenManager, getAuth: () => Promise<StoredAuth>, save: CompareAndSaveAuth, accountId: string,
  { preferAICode = true, signal }: { preferAICode?: boolean; signal?: AbortSignal } = {},
): Promise<Discovered> {
  const changed = () => new OAuthRequestError("denied", "The stored OAuth login changed during model discovery.")
  const readVerified = async () => {
    await assertAccountActive(deps, accountId)
    const auth = await getAuth()
    if (auth.type !== "oauth" || asText(auth.accountId).toLowerCase() !== accountId.trim().toLowerCase()) throw changed()
    return auth
  }
  const read = async () => {
    requireActive(signal)
    const auth = await readVerified()
    requireActive(signal)
    return auth
  }
  const checkLogin = (expected: StoredAuth) => async () => {
    const live = await read()
    if (live.access !== expected.access || live.refresh !== expected.refresh || live.expires !== expected.expires) throw changed()
  }
  const initiallyStored = await read()
  if (preferAICode) {
    let observed = initiallyStored
    const scoped = await tm.aicode(async () => observed = await readVerified(), save, accountId, { signal })
    requireActive(signal)
    if (scoped.ok) {
      const check = checkLogin(observed)
      await check()
      try {
        const config = await loadAICodeConfig(deps, scoped.token, authProject(observed), signal, check, accountId)
        await check()
        return aicodeCatalog(config, observed)
      } catch (error) {
        requireActive(signal)
        if (!(error instanceof CatalogRequestError && error.routeUnavailable)) throw error
        await check()
      }
    } else if (scoped.reason !== "cooldown" && scoped.reason !== "scope-missing") {
      throw new CatalogRequestError("AICode access is not available.")
    }
  }

  const broad = await tm.broad(readVerified, save, { signal })
  const auth = await read()
  if (auth.access !== broad) throw changed()
  const models = await discoverCCPAWithAccess(deps, auth, signal)
  await checkLogin(auth)()
  return models
}
