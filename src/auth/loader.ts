import { createHash } from "node:crypto"
import { setTimeout as sleep } from "node:timers/promises"
import { isDeepStrictEqual } from "node:util"
import { ACCOUNT_TRACK_CONSUMER, ACCOUNT_TRACK_HEADER, AICODE_API_VERSION, CCPA_API_VERSION } from "../constants"
import type { Deps } from "../deps"
import { normalizeModelID, resolveReroute, resolveVariantModel, searchDisabled } from "../models/catalog"
import { classify, errorInfoReasons, readErrorBody, redactErrorBody, safeErrorResponse } from "../protocol/errors"
import { createAgentEnvelopeCache } from "../protocol/envelope"
import { frameAICode, frameCCPA, normalizeGeminiRequest, pickRequestType, requestThinkingLevel, requiresV1InternalRoute, upstreamProject } from "../protocol/request"
import { inBandStatus, rewriteSSE, unwrapAICodeBody } from "../protocol/response"
import { sanitizeToolSchemas } from "../protocol/schema"
import { createSignatureReplay } from "../protocol/signature"
import { applyPassiveExhaustion } from "../quota/adapter"
import { canSpendCredits, createCreditsProbe, isCreditsModel, recordCreditsUnavailable } from "../quota/credits"
import { quotaProjectOf, userProjectHeaderOf } from "../quota/fetcher"
import { AccountStoppedError, assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import { AccountStateUnavailableError, quotaForProject, readPublishedStateSync, readStateForNetwork, updateState, type AccountState, type ModelCache } from "../storage/state"
import { upstreamFetch } from "../transport/http"
import { hostAccountID, type ReadHostAuth, type scopedHostAuth } from "./host"
import { asRecord, asText, OAuthRequestError, requireActive, splitRefresh } from "./token"
import { TokenExpiredError, type StoredAuth, type TokenManager } from "./token-manager"

export interface LoaderOptions { preferAICode: () => boolean; useCreditsFallback: () => boolean }
const signInHeader = "X-Magpie-Sign-In"
const sentModelHeader = "X-Magpie-Sent-Model"

function geminiRoute(raw: string) {
  let url: URL
  try { url = new URL(raw) } catch { return }
  const match = /\/models\/([A-Za-z0-9._-]{1,256}):(streamGenerateContent|generateContent|countTokens)$/.exec(url.pathname)
  if (!match || (url.protocol !== "https:" && url.protocol !== "http:")) return
  const model = normalizeModelID(match[1])
  const countTokens = match[2] === "countTokens"
  const stream = !countTokens && (match[2] === "streamGenerateContent" || url.searchParams.get("alt") === "sse")
  return { model, countTokens, stream, action: countTokens ? "countTokens" : stream ? "streamGenerateContent" : "generateContent" }
}

function problem(status: number, message: string): Response {
  return Response.json({ error: { code: status, message } }, { status })
}

function replyHeaders(response: Response, stream: boolean, sentModel: string): Headers {
  const headers = new Headers(response.headers)
  for (const name of ["content-length", "content-encoding", "content-range", "content-md5", "etag", "digest", "connection", "transfer-encoding"]) {
    headers.delete(name)
  }
  headers.delete(signInHeader)
  headers.delete(sentModelHeader)
  headers.set("Content-Type", stream ? "text/event-stream" : "application/json")
  if (sentModel) headers.set(sentModelHeader, sentModel)
  return headers
}

function withQuotaProject(url: string): boolean {
  const host = new URL(url).hostname.replace(/\.$/, "")
  const google = host === "googleapis.com" || host.endsWith(".googleapis.com")
  return !google || /^aicode[.-]/.test(host)
}

function projectOf(auth: StoredAuth): string {
  return upstreamProject(splitRefresh(auth.refresh).projectId || asText(auth.metadata?.projectId))
}

function isVerifiedPaidTier(tier: string): boolean {
  const trimmed = tier.trim()
  return trimmed !== "" && trimmed.toLowerCase() !== "free-tier"
}

function paidTierOf(auth: unknown, catalog: ModelCache | undefined): string {
  const meta = asRecord(asRecord(auth)?.metadata)
  const currentProject = quotaProjectOf(auth)
  const catalogMatchesProject = catalog?.project !== undefined && catalog.project === currentProject
  const catalogTier = catalog?.source === "aicode" && catalog.paidTierVerified === true && catalogMatchesProject
    ? asText(catalog.userTier) : ""
  const loginTier = asText(meta?.paidTier) || asText(meta?.paid_tier)
  return [catalogTier, loginTier].find(isVerifiedPaidTier) ?? ""
}

function activeQuotaCooldownUntil(state: AccountState, project: string, models: readonly string[], now: number): number {
  const quota = quotaForProject(state, project)
  if (!quota) return 0
  const targets = new Set(models.map((id) => normalizeModelID(id)).filter(Boolean))
  if (!targets.size) return 0
  let latest = 0
  for (const window of quota.windows) {
    if (window.used === null || window.used < 100 || !window.resetsAt) continue
    if (!window.models.some((id) => targets.has(normalizeModelID(id)))) continue
    const resetMs = Date.parse(window.resetsAt)
    if (Number.isFinite(resetMs) && resetMs > now && resetMs > latest) latest = resetMs
  }
  return latest
}

function cooldownResponse(resetMs: number, now: number): Response {
  const retryAfter = Math.max(1, Math.ceil((resetMs - now) / 1000))
  return Response.json(
    { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted; waiting for upstream reset window." } },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  )
}

function guardFailure(error: unknown): Response | undefined {
  if (error instanceof AccountStoppedError) return problem(403, error.message)
  if (error instanceof AccountStateUnavailableError) return problem(503, error.message)
}

const creditsRefusals = new Set(["INSUFFICIENT_G1_CREDITS_BALANCE", "INSUFFICIENT_CREDITS", "CREDITS_EXHAUSTED"])

export function buildLoader(deps: Deps, tm: TokenManager, opts: LoaderOptions, scopeAuth: (accountId: string, read?: ReadHostAuth) => ReturnType<typeof scopedHostAuth>) {
  const signatures = createSignatureReplay(deps.now)
  const envelopes = createAgentEnvelopeCache(deps.now)
  const confirmCredits = createCreditsProbe(deps)
  const aicode = `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}`
  const ccpa = `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}`

  return async (getAuth: ReadHostAuth, _provider?: unknown) => {
    const initialAuth = await getAuth()
    const accountId = hostAccountID(initialAuth)
    const authorization = accountId ? scopeAuth(accountId, getAuth) : undefined
    async function fetchForAccount(rawURL: string, init: RequestInit): Promise<Response> {
        const signal = init.signal ?? undefined
        requireActive(signal)
        const route = geminiRoute(rawURL)
        if (!route) return problem(400, "A Gemini model and action are required in the request path.")
        if (init.method && init.method.toUpperCase() !== "POST") return problem(405, "Gemini requests must use POST.")
        let gemini: Record<string, unknown> | undefined
        try { gemini = asRecord(await new Response(init.body).json()) } catch { requireActive(signal) }
        requireActive(signal)
        if (!gemini || Object.hasOwn(gemini, "request")) return problem(400, "The request body must be a bare Gemini object.")
        try { gemini = normalizeGeminiRequest(gemini, { countTokens: route.countTokens, model: route.model }) }
        catch { return problem(400, "The Gemini request contains invalid or conflicting fields.") }
        if (!authorization) return problem(401, "A verified OAuth login is required.")

        await assertAccountActive(deps, accountId)
        const incoming = new Headers(init.headers)
        const sessionId = incoming.get("x-magpie-session") ?? ""
        const requestedEffort = incoming.get("x-magpie-effort") ?? ""
        const hasFallback = incoming.get("x-magpie-fallback") === "1"
        const state = await readStateForNetwork(deps.stateDir, accountId)
        const { model: catalog, quotaResetRevision: resetRevision = 0 } = state
        const model = resolveReroute(catalog ?? { reroutes: {} }, route.model)
        let effort = asText(catalog?.models[model]?.variants?.[requestedEffort]?.thinkingLevel) || requestedEffort
        let effectiveLevel = requestThinkingLevel(gemini, effort)
        const sentModel = resolveVariantModel(catalog, model, effectiveLevel)
        const switched = model.startsWith("gemini-") && sentModel !== model
        if (switched && effectiveLevel) {
          const resolved = Object.entries(catalog?.variantModels?.[model] ?? {}).find(([, id]) => id === sentModel)?.[0]
          if (resolved === "tiered") {
            const levels = catalog?.models[model]?.variants ?? {}
            if (Object.keys(levels).length && !Object.hasOwn(levels, effectiveLevel)) return problem(400, "Unsupported tiered thinking level.")
          } else if (resolved && resolved !== effectiveLevel) {
            effectiveLevel = effort = resolved
            const config = asRecord(gemini.generationConfig)
            const thinking = asRecord(config?.thinkingConfig)
            if (thinking) gemini.generationConfig = { ...config, thinkingConfig: { ...thinking, thinkingLevel: resolved } }
          }
        }
        if (searchDisabled(catalog, sentModel) && Array.isArray(gemini.tools) && gemini.tools.some((tool) =>
          asRecord(tool)?.googleSearch != null || asRecord(tool)?.googleSearchRetrieval != null)) {
          return problem(400, "Web search is disabled for the selected model.")
        }
        const modelEnum = asText(catalog?.modelEnums[sentModel]) || (switched ? "" :
          asText(catalog?.modelEnums[model]) || asText(catalog?.modelEnums[route.model]))
        const mustUseCCPA = route.countTokens || requiresV1InternalRoute(gemini, effort)
        try { gemini = sanitizeToolSchemas(gemini, { flattenUnions: isCreditsModel(sentModel) }) }
        catch { return problem(400, "The request contains an invalid or unsupported schema.") }

        let observed: StoredAuth | undefined
        const readCurrent = async () => {
          try { return await authorization.getAuth() } catch {
            requireActive(signal)
            throw new OAuthRequestError("transient", "Could not read the stored OAuth login.")
          }
        }
        const live = async () => observed = await readCurrent()
        const { save } = authorization
        const before = await live()
        const beforeQuotaProject = quotaProjectOf(before)
        const wantAICode = opts.preferAICode() && !mustUseCCPA && paidTierOf(before, catalog) !== ""
        const cooldownUntil = route.countTokens ? 0 : activeQuotaCooldownUntil(state, beforeQuotaProject, [route.model, model, sentModel], deps.now())
        const aicodeExperience = asText(catalog?.experiences[sentModel]) || (switched ? "" : asText(catalog?.experiences[model]))
        const creditsCatalogEligible = (activeMode: "aicode" | "ccpa") => activeMode === "aicode"
          ? catalog?.source === "aicode" && catalog.models[model]?.id === model && !!aicodeExperience
          : (catalog?.source === "ccpa" || catalog?.source === "aicode") && catalog.models[model]?.id === model
        const plannedMode: "aicode" | "ccpa" = wantAICode ? "aicode" : "ccpa"
        const canProbePaidDuringCooldown = cooldownUntil > 0 && !route.countTokens && opts.useCreditsFallback() &&
          isCreditsModel(sentModel) && creditsCatalogEligible(plannedMode) && !(state.aicodeCooldownUntil > deps.now()) &&
          !(state.creditsUnavailableProject === beforeQuotaProject && state.creditsUnavailableUntil > deps.now()) &&
          !state.quotaResetGuards?.some((guard) => guard.pending)
        if (cooldownUntil > 0 && !canProbePaidDuringCooldown) return cooldownResponse(cooldownUntil, deps.now())

        const scoped = wantAICode ? await tm.aicode(live, save, accountId, { signal }) : undefined
        if (cooldownUntil > 0 && wantAICode && !scoped?.ok) return cooldownResponse(cooldownUntil, deps.now())
        let mode: "aicode" | "ccpa" = scoped?.ok ? "aicode" : "ccpa"
        let token = scoped?.ok ? scoped.token : await tm.broad(live, save, { signal })
        const changed = () => new OAuthRequestError("denied", "The stored OAuth login changed during inference.")
        const verifiedAuth = async (usedToken: string, activeMode: "aicode" | "ccpa") => {
          requireActive(signal)
          const current = await readCurrent()
          requireActive(signal)
          if (activeMode === "aicode" ? !isDeepStrictEqual(observed, current) : current.access !== usedToken) throw changed()
          return current
        }
        let auth = await verifiedAuth(token, mode)
        if (mode === "aicode" && !paidTierOf(auth, catalog)) {
          if (cooldownUntil > 0) return cooldownResponse(cooldownUntil, deps.now())
          mode = "ccpa"
          token = await tm.broad(live, save, { signal })
          auth = await verifiedAuth(token, "ccpa")
        }
        const sameLogin = async (currentSignal?: AbortSignal) => {
          requireActive(currentSignal)
          try {
            const current = await readCurrent()
            requireActive(currentSignal)
            return isDeepStrictEqual(auth, current)
          } catch { requireActive(currentSignal); return false }
        }
        const sameProjectAccount = async (currentSignal?: AbortSignal) => {
          requireActive(currentSignal)
          try {
            const current = await readCurrent()
            requireActive(currentSignal)
            return current.accountId.trim().toLowerCase() === accountId.trim().toLowerCase() && quotaProjectOf(current) === quotaProject
          } catch { requireActive(currentSignal); return false }
        }
        const credentials = new Set([deps.oauthClientId, deps.oauthClientSecret])
        const rememberCredentials = () => {
          for (const value of [token, auth.access, auth.refresh, splitRefresh(auth.refresh).refreshToken]) credentials.add(value)
        }
        rememberCredentials()

        const quotaProject = quotaProjectOf(auth)
        const project = mode === "aicode" ? quotaProject : projectOf(auth)
        const experience = mode === "aicode" ? aicodeExperience : ""
        const selector = mode === "aicode" ? experience : modelEnum
        const scope = sessionId && !route.countTokens ? [accountId, sessionId,
          incoming.get("x-magpie-subagent") ?? "", incoming.get("x-magpie-parent-subagent") ?? "",
          route.model, sentModel, mode, selector, project,
        ] : undefined
        const generation = await tm.identity?.(live, { signal }) ?? createHash("sha256").update(auth.refresh).digest("hex")
        const identity = { accountKey: `${accountId}\u0000${generation}`, model: sentModel }
        const clean = signatures.apply(gemini, scope, identity)
        const requestType = pickRequestType(sentModel, effort, clean)
        const envelope = route.countTokens || !["agent", "custom_agent"].includes(requestType) ? undefined : envelopes.begin({
          accountId: identity.accountKey,
          sessionId: sessionId ? JSON.stringify([sessionId, incoming.get("x-magpie-subagent") ?? "", incoming.get("x-magpie-parent-subagent") ?? ""]) : "",
          model: sentModel, modelEnum, requestType,
          contents: clean.contents, labels: clean.labels, now: deps.now(),
        })
        const outputLimit = switched && !effectiveLevel ? undefined :
          catalog?.outputLimits?.[sentModel] ?? (switched ? undefined : catalog?.models[model]?.limit.output)
        const frame = {
          gemini: clean, model: sentModel, modelEnum, project, sessionId, requestType, envelope,
          experience, userTier: "", verifiedUserTier: paidTierOf(auth, catalog),
          maxOutputTokens: outputLimit, credits: false, effort, stream: route.stream, countTokens: route.countTokens,
        }
        const framed = (mode === "aicode" ? frameAICode : frameCCPA)(frame)
        const baseBody = JSON.stringify(framed.body)
        const url = `${mode === "aicode" ? aicode : ccpa}:${route.action}${route.stream ? "?alt=sse" : ""}`
        const requestProject = project && withQuotaProject(url) ? userProjectHeaderOf(project) : ""
        const headers = { ...framed.headers, ...(requestProject ? { "X-Goog-User-Project": requestProject } : {}) }
        const unified = auth.metadata?.oauth_client === "unified"
        const ccpaHost = (() => {
          try {
            const host = new URL(deps.ccpaBase).hostname.toLowerCase().replace(/\.$/, "")
            return host === "cloudcode-pa.googleapis.com" || host.startsWith("cloudcode-pa-") || host.endsWith("-cloudcode-pa.googleapis.com") ||
              host.endsWith(".cloudcode-pa.googleapis.com") || host.endsWith("-cloudcode-pa.sandbox.googleapis.com") ||
              host.endsWith(".cloudcode-pa.sandbox.googleapis.com")
          } catch { return false }
        })()
        if (unified && mode === "ccpa" && ccpaHost) headers[ACCOUNT_TRACK_HEADER] = auth.metadata?.account_track === "business" ? "business" : ACCOUNT_TRACK_CONSUMER
        let authRetried = false
        let capacityRetries = 0
        let paid = false
        let previousFailure: (() => Response) | undefined
        let observedCreditsCheckedAt: number | undefined
        const creditsEnabled = () => (mode === "ccpa" || opts.preferAICode()) && opts.useCreditsFallback()
        const creditsProjectMatched = mode === "aicode"
          ? project === quotaProject && requestProject === userProjectHeaderOf(quotaProject)
          : !!quotaProject && project === quotaProject
        const acquireCreditsToken = async (): Promise<string | undefined> => {
          if (mode === "aicode") return token
          const pinned = auth
          const scopedForCredits = await tm.aicode(async () => {
            const current = await readCurrent()
            if (!isDeepStrictEqual(current, pinned)) throw changed()
            return current
          }, save, accountId, { signal })
          if (!scopedForCredits.ok) return undefined
          credentials.add(scopedForCredits.token)
          return scopedForCredits.token
        }
        if (cooldownUntil > 0) {
          const quotaIdentity = { accountId, project: quotaProject, resetRevision }
          const creditsToken = creditsProjectMatched && creditsCatalogEligible(mode) && creditsEnabled()
            ? await acquireCreditsToken() : undefined
          const confirmed = !!creditsToken && creditsEnabled() && await confirmCredits({
            ...quotaIdentity, token: creditsToken,
            active: async (currentSignal) => creditsEnabled() && await sameLogin(currentSignal) && creditsEnabled(),
          }, signal)
          if (!confirmed || !await sameLogin(signal) || !creditsEnabled() || !canSpendCredits(deps, quotaIdentity, {
            mode, requestedModel: route.model, model, sentModel, effort: effectiveLevel, experience,
          })) return cooldownResponse(cooldownUntil, deps.now())
          paid = true
          previousFailure = () => cooldownResponse(cooldownUntil, deps.now())
        }
        const observeDenial = async (status: number, raw: string) => {
          await recordAccountDenial(deps, accountId, status, raw)
        }
        const recordPassiveExhaustion = async (decision: { resetTime: string; model: string }) => {
          const reported = normalizeModelID(decision.model)
          const exhausted = reported && (reported === route.model || Object.hasOwn(catalog?.models ?? {}, reported)) ? reported : model
          await updateState(deps.stateDir, accountId, (state) => {
            requireActive(signal)
            if ((state.quotaResetRevision ?? 0) !== resetRevision || state.quotaResetGuards?.some((guard) => guard.pending)) return {}
            const quota = quotaForProject(state, quotaProject)
            if (state.quota && !quota) return {}
            return { quota: { ...applyPassiveExhaustion(quota, exhausted, decision.resetTime, deps.now()), project: quotaProject } }
          })
        }
        const observeInBandError = async (status: number, raw: string) => {
          await observeDenial(status, raw)
          if (route.countTokens) return
          let parsed: Record<string, unknown> | undefined
          try { parsed = asRecord(JSON.parse(raw)) } catch {}
          const errObj = asRecord(parsed?.error) ?? asRecord(asRecord(parsed?.response)?.error)
          if (errObj && inBandStatus(errObj) === 429) {
            const decision = classify(429, raw, new Headers(), deps.now())
            if (decision.kind === "exhausted" && await sameProjectAccount(signal)) {
              await recordPassiveExhaustion(decision).catch(() => {})
            }
          }
        }
        while (true) {
          requireActive(signal)
          await assertAccountActive(deps, accountId)
          if (paid) {
            if (!await sameLogin(signal) || !creditsEnabled() ||
              !canSpendCredits(deps, { accountId, project: quotaProject, resetRevision }, {
                mode, requestedModel: route.model, model, sentModel, effort: effectiveLevel, experience,
              })) return previousFailure!()
            observedCreditsCheckedAt = quotaForProject(readPublishedStateSync(deps.stateDir, accountId), quotaProject)?.creditsCheckedAt
          }
          const body = paid ? JSON.stringify((mode === "aicode" ? frameAICode : frameCCPA)({ ...frame, credits: true }).body) : baseBody
          let response: Response
          try {
            response = await upstreamFetch(deps, url, { method: "POST", body, headers: { ...headers, Authorization: `Bearer ${token}` }, signal })
          } catch {
            requireActive(signal)
            throw new OAuthRequestError("transient", "The inference endpoint could not be reached.")
          }
          if (signal?.aborted) {
            void response.body?.cancel().catch(() => {})
            requireActive(signal)
          }
          if (response.ok && !response.redirected && !response.headers.has("www-authenticate")) {
            if (!response.body) {
              const outHeaders = new Headers(response.headers)
              outHeaders.delete(signInHeader)
              outHeaders.delete(sentModelHeader)
              if (sentModel) outHeaders.set(sentModelHeader, sentModel)
              return new Response(null, { status: response.status, statusText: response.statusText, headers: outHeaders })
            }
            const stream = route.stream && !/\bjson\b/i.test(response.headers.get("content-type") ?? "")
            const observer = signatures.createResponseObserver(scope, identity)
            const redact = (body: string) => redactErrorBody(body, credentials)
            const options = { status: response.status, statusText: response.statusText, headers: replyHeaders(response, stream, sentModel) }
            if (stream) return new Response(rewriteSSE(response.body, observer, signal, redact, (raw) => observeInBandError(response.status, raw)), options)
            const raw = await response.text()
            requireActive(signal)
            await observeInBandError(response.status, raw)
            return new Response(unwrapAICodeBody(raw, observer, redact), options)
          }

          const raw = await readErrorBody(response, signal)
          requireActive(signal)
          if (response.status === 400 && raw && /does not match with tool call context|tool type.*does not match/i.test(raw)) {
            signatures.invalidate(scope, identity)
          }
          const failure = (signIn: "kept" | "expired" = "kept") => {
            const safe = safeErrorResponse(response, raw, credentials)
            if (response.status === 401) safe.headers.set(signInHeader, signIn)
            return safe
          }
          previousFailure = failure
          if (raw !== undefined && !response.redirected && !response.headers.has("location")) {
            await observeDenial(response.status, raw)
            if (paid && errorInfoReasons(raw).some((reason) => creditsRefusals.has(reason)) && await sameLogin(signal)) {
              await recordCreditsUnavailable(deps, { accountId, project: quotaProject, resetRevision, observedCreditsCheckedAt }, signal)
            }
          }
          if (paid || raw === undefined || response.redirected || response.headers.has("location") ||
            response.status !== 401 && response.status !== 429) return failure()

          const decision = classify(response.status, raw, response.headers, deps.now())
          if (decision.kind === "auth" && decision.refresh && !authRetried) {
            authRetried = true
            try {
              if (mode === "ccpa") {
                auth = await tm.retryBroad(auth, authorization.getAuth, save, { signal })
                token = auth.access
              } else {
                const pinned = auth
                const retryAuth = async () => {
                  const current = await readCurrent()
                  if (!isDeepStrictEqual(current, pinned)) throw changed()
                  return current
                }
                await retryAuth()
                requireActive(signal)
                tm.invalidate(accountId, "aicode", token)
                const refreshed = await tm.aicode(retryAuth, save, accountId, { signal })
                if (!refreshed.ok) return failure()
                credentials.add(refreshed.token)
                const current = await readCurrent()
                requireActive(signal)
                if (!isDeepStrictEqual(current, pinned)) return failure()
                auth = current
                token = refreshed.token
              }
              rememberCredentials()
              continue
            } catch (error) {
              requireActive(signal)
              return failure(error instanceof TokenExpiredError ? "expired" : "kept")
            }
          }
          if (decision.kind === "retry" && !hasFallback && capacityRetries < 2) {
            try { await sleep(decision.delayMs, undefined, { signal }) } catch { requireActive(signal); return failure() }
            if (!await sameLogin(signal)) return failure()
            capacityRetries++
            continue
          }
          if (decision.kind === "exhausted" && await sameProjectAccount(signal)) {
            try {
              await recordPassiveExhaustion(decision)
              const quotaIdentity = { accountId, project: quotaProject, resetRevision }
              const eligible = await sameLogin(signal) && isCreditsModel(sentModel) && creditsProjectMatched &&
                creditsCatalogEligible(mode) && !route.countTokens && creditsEnabled()
              const creditsToken = eligible ? await acquireCreditsToken() : undefined
              if (creditsToken && creditsEnabled() && await confirmCredits({
                ...quotaIdentity, token: creditsToken,
                active: async (currentSignal) => creditsEnabled() && await sameLogin(currentSignal) && creditsEnabled(),
              }, signal)) {
                observedCreditsCheckedAt = quotaForProject(await readStateForNetwork(deps.stateDir, accountId), quotaProject)?.creditsCheckedAt
                const current = await readCurrent()
                requireActive(signal)
                if (isDeepStrictEqual(auth, current) && creditsEnabled() && canSpendCredits(deps, quotaIdentity, {
                  mode, requestedModel: route.model, model, sentModel, effort: effectiveLevel, experience,
                })) {
                  paid = true
                  continue
                }
              }
            } catch { requireActive(signal) }
          }
          return failure()
        }
    }

    return {
      apiKey: "", baseURL: aicode,
      async fetch(rawURL: string, init: RequestInit = {}) {
        try { return await fetchForAccount(rawURL, init) } catch (error) {
          const failure = guardFailure(error)
          if (failure) return failure
          throw error
        }
      },
    }
  }
}
