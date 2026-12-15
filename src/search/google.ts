import type { ReadHostAuth, scopedHostAuth } from "../auth/host"
import { hostAccountID } from "../auth/host"
import { asRecord, asText, OAuthRequestError, requireActive, splitRefresh } from "../auth/token"
import { TokenExpiredError, type StoredAuth, type TokenManager } from "../auth/token-manager"
import { CCPA_API_VERSION, PROVIDER_ID } from "../constants"
import type { Deps } from "../deps"
import { normalizeModelID, resolveReroute, resolveVariantModel, searchDisabled, supportsNativeWebSearch } from "../models/catalog"
import { readErrorBody, redactErrorBody } from "../protocol/errors"
import { frameCCPA, upstreamProject } from "../protocol/request"
import { unwrapAICodeBody } from "../protocol/response"
import { AccountStoppedError, assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import { readStateForNetwork, type ModelCache } from "../storage/state"
import { upstreamFetch } from "../transport/http"

export interface SearchInput {
  query: string
  count?: number
  key?: string
  url?: string
}

export interface SearchContext {
  directory?: string
  worktree?: string
  abort?: AbortSignal
  getAuth?: ReadHostAuth
}

export interface SearchPage {
  title: string
  url: string
  text: string
  age?: string
}

export class SearchRefusalError extends Error {
  constructor(readonly status: number, message: string, readonly retryAfter = "") {
    super(message)
    this.name = "SearchRefusalError"
  }
}

const DEFAULT_SEARCH_MODEL = "gemini-2.5-flash"
const DEFAULT_SEARCH_COUNT = 6
const MAX_SEARCH_COUNT = 20
const MAX_SNIPPET_LENGTH = 1500
const SEARCH_SYSTEM_PROMPT =
  "You are a web search assistant. Use Google Search to find current, factual pages for the query and summarize what the sources say concisely."

function clampCount(count: number | undefined): number {
  if (typeof count !== "number" || !Number.isFinite(count)) return DEFAULT_SEARCH_COUNT
  return Math.min(MAX_SEARCH_COUNT, Math.max(1, Math.trunc(count)))
}

function searchModelRank(id: string): number {
  const lower = id.toLowerCase()
  if (lower.includes("flash-lite") || lower.includes("flash_lite")) return 0
  if (lower.includes("flash")) return 1
  return 2
}

export function pickSearchModel(catalog?: ModelCache): { model: string; modelEnum: string } {
  const resolve = (raw: string) => {
    const base = resolveReroute(catalog ?? { reroutes: {} }, raw)
    const sent = resolveVariantModel(catalog, base, "")
    const modelEnum = asText(catalog?.modelEnums[sent]) || (sent === base ? asText(catalog?.modelEnums[raw]) : "")
    return { model: sent || base || raw, modelEnum }
  }
  const rankCandidates = (ids: readonly string[]) => ids
    .map(normalizeModelID)
    .filter((id) => {
      const { model } = resolve(id)
      return !searchDisabled(catalog, id) && !searchDisabled(catalog, model) &&
        supportsNativeWebSearch(id, catalog?.models[id]?.modalities.output) &&
        supportsNativeWebSearch(model, catalog?.models[model]?.modalities.output)
    })
    .sort((a, b) => searchModelRank(a) - searchModelRank(b))

  const advertised = rankCandidates(catalog?.webSearchModelIds ?? [])
  if (advertised.length) return resolve(advertised[0])

  const discovered = rankCandidates(
    Object.values(catalog?.models ?? {})
      .filter((model) => model.searches === true || supportsNativeWebSearch(model.id, model.modalities.output))
      .map((model) => model.id),
  )
  if (discovered.length) return resolve(discovered[0])

  const members = rankCandidates(Object.values(catalog?.variantModels ?? {}).flatMap((levels) => Object.values(levels)))
  if (members.length) return resolve(members[0])
  if (catalog && (catalog.searchDisabled?.length || Object.values(catalog.models).some((m) => m.searches === false))) {
    throw new SearchRefusalError(400, "No discovered model allows web search.")
  }
  return resolve(DEFAULT_SEARCH_MODEL)
}

function trimSnippet(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim()
  if (cleaned.length <= MAX_SNIPPET_LENGTH) return cleaned
  return `${cleaned.slice(0, MAX_SNIPPET_LENGTH - 1).trimEnd()}…`
}

function safeHttpUrl(raw: string): string {
  const trimmed = raw.trim()
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : ""
  } catch {
    return ""
  }
}

export function extractSearchPages(payload: unknown, limit: number): SearchPage[] {
  const root = asRecord(payload)
  const candidates = Array.isArray(root?.candidates) ? root.candidates : []
  const first = asRecord(candidates[0])
  if (!first) return []

  const content = asRecord(first.content)
  const answerText = Array.isArray(content?.parts)
    ? content.parts
        .map(asRecord)
        .filter((part): part is Record<string, unknown> => !!part && part.thought !== true && typeof part.text === "string")
        .map((part) => (part.text as string).trim())
        .filter(Boolean)
        .join("\n")
    : ""

  const grounding = asRecord(first.groundingMetadata)
  const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : []
  const supports = Array.isArray(grounding?.groundingSupports) ? grounding.groundingSupports : []

  const snippetsByChunk = new Map<number, string[]>()
  for (const rawSupport of supports) {
    const support = asRecord(rawSupport)
    const segmentText = asText(asRecord(support?.segment)?.text)
    const indices = Array.isArray(support?.groundingChunkIndices) ? support.groundingChunkIndices : []
    if (!segmentText || !indices.length) continue
    for (const index of indices) {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0) continue
      const list = snippetsByChunk.get(index) ?? []
      if (!list.includes(segmentText)) list.push(segmentText)
      snippetsByChunk.set(index, list)
    }
  }

  const pages: SearchPage[] = []
  const seen = new Set<string>()
  for (let i = 0; i < chunks.length && pages.length < limit; i++) {
    const web = asRecord(asRecord(chunks[i])?.web)
    const url = safeHttpUrl(asText(web?.uri))
    if (!url || seen.has(url)) continue
    seen.add(url)
    const title = asText(web?.title) || url
    const chunkSnippets = snippetsByChunk.get(i)?.join(" ") ?? ""
    pages.push({ title, url, text: trimSnippet(chunkSnippets || answerText) })
  }

  if (pages.length || !answerText) return pages

  const mdLinks = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g
  for (const match of answerText.matchAll(mdLinks)) {
    if (pages.length >= limit) break
    const url = safeHttpUrl(match[2])
    if (!url || seen.has(url)) continue
    seen.add(url)
    pages.push({ title: match[1].trim() || url, url, text: trimSnippet(answerText) })
  }
  if (pages.length) return pages

  const bareUrls = /https?:\/\/[^\s<>"')\]]+/g
  for (const match of answerText.matchAll(bareUrls)) {
    if (pages.length >= limit) break
    const url = safeHttpUrl(match[0].replace(/[.,;:!?]+$/, ""))
    if (!url || seen.has(url)) continue
    seen.add(url)
    pages.push({ title: url, url, text: trimSnippet(answerText) })
  }
  return pages
}

function inBandStatus(error: Record<string, unknown>): number {
  const code = typeof error.code === "number" && Number.isInteger(error.code) ? error.code : 0
  if (code >= 400 && code < 600) return code
  const status = asText(error.status).toUpperCase()
  if (status === "UNAUTHENTICATED") return 401
  if (status === "PERMISSION_DENIED") return 403
  if (status === "RESOURCE_EXHAUSTED") return 429
  return 502
}

export function buildSearchHook(
  deps: Deps,
  tm: TokenManager,
  scopeAuth: (accountId: string, read?: ReadHostAuth) => ReturnType<typeof scopedHostAuth>,
) {
  const ccpa = `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}`

  return {
    google: {
      name: "Antigravity (Google Search)",
      auth: PROVIDER_ID,
      async execute({ query, count }: SearchInput, ctx?: SearchContext): Promise<SearchPage[]> {
        const signal = ctx?.abort
        requireActive(signal)
        const trimmed = asText(query)
        if (!trimmed) return []
        const limit = clampCount(count)
        if (!ctx?.getAuth) throw new Error(`not signed in to ${PROVIDER_ID}`)

        const initialAuth = await ctx.getAuth()
        requireActive(signal)
        const accountId = hostAccountID(initialAuth)
        if (!accountId) throw new Error(`not signed in to ${PROVIDER_ID}`)

        try {
          await assertAccountActive(deps, accountId)
        } catch (error) {
          if (error instanceof AccountStoppedError) throw new SearchRefusalError(403, error.message)
          throw error
        }

        const state = await readStateForNetwork(deps.stateDir, accountId)
        requireActive(signal)
        const { model, modelEnum } = pickSearchModel(state.model)
        const authorization = scopeAuth(accountId, ctx.getAuth)
        const readCurrent = async () => {
          try {
            return await authorization.getAuth()
          } catch {
            requireActive(signal)
            throw new OAuthRequestError("transient", "Could not read the stored OAuth login.")
          }
        }

        let token: string
        let auth: StoredAuth
        try {
          token = await tm.broad(readCurrent, authorization.save, { signal })
          auth = await readCurrent()
        } catch (error) {
          if (error instanceof TokenExpiredError) throw new SearchRefusalError(401, error.message)
          throw error
        }
        requireActive(signal)
        if (auth.access !== token) throw new Error("The stored OAuth login changed during search.")

        const credentials = new Set([
          deps.oauthClientId, deps.oauthClientSecret, token, auth.access, auth.refresh, splitRefresh(auth.refresh).refreshToken,
        ])
        const redact = (raw: string) => redactErrorBody(raw, credentials)
        const project = upstreamProject(splitRefresh(auth.refresh).projectId || asText(auth.metadata?.projectId))
        const gemini = {
          systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: trimmed }] }],
          tools: [{ googleSearch: {} }],
          generationConfig: { maxOutputTokens: 2048 },
        }
        const framed = frameCCPA({
          gemini, model, modelEnum, project, sessionId: "", requestType: "web_search",
          experience: "", userTier: "", credits: false, effort: "", stream: false,
        })
        const url = `${ccpa}:generateContent`
        const body = JSON.stringify(framed.body)
        let authRetried = false

        for (;;) {
          requireActive(signal)
          let response: Response
          try {
            response = await upstreamFetch(deps, url, {
              method: "POST", body,
              headers: { ...framed.headers, Authorization: `Bearer ${token}` },
              signal,
            })
          } catch {
            requireActive(signal)
            throw new Error("Antigravity Google Search could not be reached.")
          }

          if (response.status === 401 && !response.redirected && !authRetried) {
            authRetried = true
            await response.body?.cancel().catch(() => {})
            try {
              auth = await tm.retryBroad(auth, readCurrent, authorization.save, { signal })
              token = auth.access
              credentials.add(token)
              credentials.add(auth.refresh)
              credentials.add(splitRefresh(auth.refresh).refreshToken)
            } catch (error) {
              if (error instanceof TokenExpiredError) throw new SearchRefusalError(401, error.message)
              throw error
            }
            continue
          }

          if (response.ok && !response.redirected && !response.headers.has("WWW-Authenticate")) {
            const raw = await response.text()
            requireActive(signal)
            await recordAccountDenial(deps, accountId, response.status, raw)
            try {
              await assertAccountActive(deps, accountId)
            } catch (error) {
              if (error instanceof AccountStoppedError) throw new SearchRefusalError(403, error.message)
              throw error
            }
            const unwrapped = unwrapAICodeBody(raw, undefined, redact)
            let parsed: unknown
            try {
              parsed = JSON.parse(unwrapped)
            } catch {
              throw new Error("Antigravity Google Search returned an invalid response.")
            }
            const inBand = asRecord(asRecord(parsed)?.error)
            if (inBand) {
              throw new SearchRefusalError(inBandStatus(inBand), "Antigravity Google Search returned an upstream error.")
            }
            return extractSearchPages(parsed, limit)
          }

          const raw = await readErrorBody(response, signal) ?? ""
          requireActive(signal)
          await recordAccountDenial(deps, accountId, response.status, raw)
          try {
            await assertAccountActive(deps, accountId)
          } catch (error) {
            if (error instanceof AccountStoppedError) throw new SearchRefusalError(403, error.message)
            throw error
          }
          const status = response.redirected ? 502 : response.status
          throw new SearchRefusalError(
            status,
            `Antigravity Google Search failed (HTTP ${response.status}).`,
            response.headers.get("retry-after") ?? "",
          )
        }
      },
    },
  }
}
