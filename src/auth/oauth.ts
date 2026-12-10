import { createServer, type Server, type ServerResponse } from "node:http"
import { setTimeout as sleep } from "node:timers/promises"
import { CCPA_API_VERSION, OAUTH_CALLBACK_PATH, OAUTH_CALLBACK_PORT, SCOPES } from "../constants"
import type { Deps } from "../deps"
import { AccountStoppedError, assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import { AccountStateUnavailableError } from "../storage/state"
import { generatePKCE } from "./pkce"
import {
  asRecord, asText, authFailure, OAuthRequestError, packRefresh, requestJSON, requestToken, requireActive, requireClientId,
  type AuthFailure, type AuthOptions, type Tokens,
} from "./token"

export type { Tokens } from "./token"

interface ProjectDetails {
  projectId: string
  paidTier: string
  currentTier: string
}

export interface LoginResult extends Tokens {
  type: "oauth"
  accountId: string
  metadata: ProjectDetails & { email: string }
}

type Delivery = { code: string } | AuthFailure
type LoopbackOptions = AuthOptions & { timeoutMs?: number }

interface SignInSession {
  url: string
  instructions: string
  method: "auto"
  callback: (input?: undefined, options?: AuthOptions) => Promise<LoginResult | AuthFailure>
}

export function buildAuthURL(deps: Deps, state: string, redirectURI: string, challenge: string): string {
  const clientId = requireClientId(deps)
  let url: URL
  try {
    url = new URL(deps.authURL)
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error()
  } catch {
    throw new OAuthRequestError("client", "The OAuth authorization URL is invalid.")
  }
  for (const [key, value] of Object.entries({
    client_id: clientId, response_type: "code", access_type: "offline", prompt: "consent", scope: SCOPES.join(" "),
    redirect_uri: redirectURI, state, code_challenge: challenge, code_challenge_method: "S256",
  })) url.searchParams.set(key, value)
  return url.href
}

export async function exchangeCode(deps: Deps, code: string, redirectURI: string, verifier: string, signal?: AbortSignal): Promise<Tokens> {
  const { access, refresh, expires } = await requestToken(deps, { type: "authorization_code", code, redirectURI, verifier }, signal)
  return { access, refresh, expires }
}

export async function fetchUserInfo(deps: Deps, access: string, signal?: AbortSignal): Promise<string> {
  const info = await requestJSON(deps, "UserInfo", deps.userInfoURL, {
    method: "GET", headers: { Authorization: `Bearer ${access}` },
  }, signal)
  const email = asText(info.email).toLowerCase()
  if (!email || info.verified_email === false) {
    throw new OAuthRequestError("denied", "UserInfo did not provide a verified account email.")
  }
  return email
}

function codeAssistBase(deps: Deps): string {
  return `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}`
}

function projectIdOf(value: unknown): string {
  return asText(value) || asText(asRecord(value)?.id)
}

export async function loadCodeAssist(
  deps: Deps, access: string, project?: string, signal?: AbortSignal,
): Promise<ProjectDetails & { raw: Record<string, unknown> }> {
  const raw = await requestJSON(deps, "Project discovery", `${codeAssistBase(deps)}:loadCodeAssist`, {
    method: "POST", headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      metadata: { ideType: "ANTIGRAVITY" },
      mode: "FULL_ELIGIBILITY_CHECK",
      ...(project ? { cloudaicompanionProject: project } : {}),
    }),
  }, signal)
  return {
    raw,
    projectId: projectIdOf(raw.cloudaicompanionProject),
    paidTier: asText(asRecord(raw.paidTier)?.id),
    currentTier: asText(asRecord(raw.currentTier)?.id),
  }
}

export async function onboardUser(deps: Deps, access: string, tierId: string, signal?: AbortSignal): Promise<string> {
  const base = codeAssistBase(deps)
  const authorization = { Authorization: `Bearer ${access}` }
  let operation = await requestJSON(deps, "Project onboarding", `${base}:onboardUser`, {
    method: "POST", headers: { ...authorization, "Content-Type": "application/json" },
    body: JSON.stringify({ tierId, metadata: { ideType: "ANTIGRAVITY" } }),
  }, signal)
  const name = asText(operation.name)
  for (let attempts = 0; operation.done !== true && attempts < 30; attempts++) {
    if (!/^operations\/[\w-]+(?:\/[\w-]+)*$/.test(name)) {
      throw new OAuthRequestError("invalid_response", "Project onboarding returned an invalid operation name.")
    }
    try {
      await sleep(1000, undefined, { signal })
    } catch {
      requireActive(signal)
      throw new OAuthRequestError("transient", "Project onboarding polling was interrupted.")
    }
    operation = await requestJSON(deps, "Project onboarding", `${base}/${name}`, { method: "GET", headers: authorization }, signal)
  }
  if (operation.done !== true) throw new OAuthRequestError("transient", "Project onboarding did not complete in time.")
  const projectId = projectIdOf(asRecord(operation.response)?.cloudaicompanionProject)
  if (!projectId) throw new OAuthRequestError("denied", "Project onboarding did not grant an account project.")
  return projectId
}

const loginMetadataID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/
const knownTierDenials = new Set([
  "DASHER_USER", "INELIGIBLE_ACCOUNT", "NON_USER_ACCOUNT", "RESTRICTED_AGE", "RESTRICTED_NETWORK",
  "UNKNOWN_LOCATION", "UNSUPPORTED_CLIENT", "UNSUPPORTED_LOCATION", "VALIDATION_REQUIRED",
])

function loginDenied(): OAuthRequestError {
  return new OAuthRequestError("denied", "Project or account eligibility verification failed.")
}

function requireLoginProject(projectId: string): void {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
    ["default-cli-project", "outside-of-project", "agy-sobi-project"].includes(projectId)) throw loginDenied()
}

function loginTier(raw: Record<string, unknown>, ...keys: string[]): string {
  for (const key of keys) {
    const id = asRecord(raw[key])?.id
    if (typeof id === "string" && loginMetadataID.test(id)) return id
  }
  return ""
}

function selectedLoginTier(raw: Record<string, unknown>): string {
  const tier = loginTier(raw, "paidTier", "paid_tier") || loginTier(raw, "currentTier", "current_tier")
  if (tier) return tier
  for (const key of ["allowedTiers", "allowed_tiers"]) {
    const tiers = raw[key]
    if (!Array.isArray(tiers)) continue
    for (const entry of tiers) {
      const item = asRecord(entry)
      if ((item?.isDefault === true || item?.is_default === true) && typeof item.id === "string" && loginMetadataID.test(item.id)) return item.id
    }
  }
  return ""
}

function validateLoginEligibility(raw: Record<string, unknown>, selected: string): void {
  if (raw.projectValidationError != null || raw.project_validation_error != null) throw loginDenied()
  for (const key of ["ineligibleTiers", "ineligible_tiers"]) {
    if (!Object.hasOwn(raw, key)) continue
    const tiers = raw[key]
    if (!Array.isArray(tiers)) throw loginDenied()
    for (const entry of tiers) {
      const item = asRecord(entry)
      let id = ""
      for (const field of ["tierId", "tier_id"]) {
        if (!item || !Object.hasOwn(item, field)) continue
        const value = item[field]
        if (typeof value !== "string" || !loginMetadataID.test(value) || id && id !== value) throw loginDenied()
        id = value
      }
      if (!selected || !id || id.toLowerCase() === selected.toLowerCase()) throw loginDenied()
      let reason = ""
      for (const field of ["reasonCode", "reason_code"]) {
        if (!item || !Object.hasOwn(item, field)) continue
        const value = item[field]
        if (typeof value !== "string" || !knownTierDenials.has(value) || reason && reason !== value) throw loginDenied()
        reason = value
      }
      if (!reason) throw loginDenied()
    }
  }
}

export async function fetchLoginProject(deps: Deps, access: string, signal?: AbortSignal): Promise<ProjectDetails> {
  const first = await loadCodeAssist(deps, access, undefined, signal)
  const tier = selectedLoginTier(first.raw)
  validateLoginEligibility(first.raw, tier)
  const project = { projectId: first.projectId, paidTier: loginTier(first.raw, "paidTier", "paid_tier"), currentTier: loginTier(first.raw, "currentTier", "current_tier") }
  if (!project.projectId) {
    if (!tier) throw loginDenied()
    project.projectId = await onboardUser(deps, access, tier, signal)
    requireLoginProject(project.projectId)
    return project
  }
  requireLoginProject(project.projectId)
  if (project.paidTier) return project

  const second = await loadCodeAssist(deps, access, project.projectId, signal)
  const secondTier = selectedLoginTier(second.raw) || tier
  if (secondTier !== tier) validateLoginEligibility(first.raw, secondTier)
  validateLoginEligibility(second.raw, secondTier)
  if (second.projectId && second.projectId !== project.projectId) throw loginDenied()
  return {
    projectId: project.projectId,
    paidTier: loginTier(second.raw, "paidTier", "paid_tier"),
    currentTier: loginTier(second.raw, "currentTier", "current_tier") || project.currentTier,
  }
}

export function loginResult(tokens: Tokens, accountId: string, project: ProjectDetails): LoginResult {
  return {
    type: "oauth", access: tokens.access, expires: tokens.expires, refresh: packRefresh(tokens.refresh, project.projectId),
    accountId, metadata: { email: accountId, ...project },
  }
}

function bindLoopback(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    function onError(error: Error) {
      server.off("listening", onListening)
      reject(error)
    }
    function onListening() {
      server.off("error", onError)
      const address = server.address()
      if (address && typeof address !== "string") resolve(address.port)
      else reject(new Error())
    }
    server.once("error", onError)
    server.once("listening", onListening)
    server.listen(port, "127.0.0.1")
  })
}

function loopbackReply(response: ServerResponse, status: number, message: string): void {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff", Connection: "close", ...(status === 405 ? { Allow: "GET" } : {}),
  })
  response.end(message)
}

export async function startLoopbackSignIn(
  deps: Deps, _inputs?: Record<string, string>, { signal, timeoutMs = 300_000 }: LoopbackOptions = {},
): Promise<SignInSession> {
  requireActive(signal)
  requireClientId(deps)
  const { state, verifier, challenge } = generatePKCE()
  const deadline = AbortSignal.timeout(timeoutMs)
  const sessionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
  const cancelled = (): AuthFailure => ({
    type: "failed", error: deadline.aborted ? "OAuth sign-in timed out." : "OAuth sign-in was cancelled.",
  })
  let delivered = false
  let resolveDelivery!: (result: Delivery) => void
  const delivery = new Promise<Delivery>((resolve) => { resolveDelivery = resolve })
  const stopWaiting = () => finish(cancelled())
  const server = createServer((request, response) => {
    const target = request.url ?? ""
    if (target.split("?", 1)[0] !== OAUTH_CALLBACK_PATH) return loopbackReply(response, 404, "Not found.")
    if (request.method !== "GET") return loopbackReply(response, 405, "Only GET is accepted.")
    if (delivered || sessionSignal.aborted) return loopbackReply(response, 410, "This sign-in is closed.")

    const query = new URLSearchParams(target.slice(OAUTH_CALLBACK_PATH.length + 1))
    const states = query.getAll("state")
    if (states.length !== 1 || states[0] !== state) return loopbackReply(response, 400, "Invalid OAuth state.")
    const codes = query.getAll("code")
    const errors = query.getAll("error")
    const code = codes[0]
    const denied = errors.length === 1 && !!errors[0] && codes.length === 0
    if (!denied && (codes.length !== 1 || !code || errors.length)) {
      return loopbackReply(response, 400, "Invalid OAuth callback.")
    }
    finish(denied ? { type: "failed", error: "OAuth authorization was denied." } : { code }, response)
    loopbackReply(response, 200, "OAuth callback received. Return to Magpie to continue.")
  })

  function finish(result: Delivery, response?: ServerResponse): void {
    if (delivered) return
    delivered = true
    sessionSignal.removeEventListener("abort", stopWaiting)
    server.close()
    if (response) response.once("close", () => server.closeAllConnections())
    else server.closeAllConnections()
    resolveDelivery(result)
  }

  let redirectURI: string
  let url: string
  try {
    let port: number
    try {
      port = await bindLoopback(server, OAUTH_CALLBACK_PORT)
    } catch (error) {
      if (asRecord(error)?.code !== "EADDRINUSE") throw error
      port = await bindLoopback(server, 0)
    }
    if (sessionSignal.aborted) throw new OAuthRequestError("aborted", cancelled().error)
    redirectURI = `http://localhost:${port}${OAUTH_CALLBACK_PATH}`
    url = buildAuthURL(deps, state, redirectURI, challenge)
    sessionSignal.addEventListener("abort", stopWaiting, { once: true })
  } catch (error) {
    if (server.listening) finish(cancelled())
    if (error instanceof OAuthRequestError) throw error
    throw new OAuthRequestError("transient", "Could not start the OAuth loopback listener.")
  }

  async function complete(callbackSignal?: AbortSignal): Promise<LoginResult | AuthFailure> {
    const requestSignal = callbackSignal ? AbortSignal.any([sessionSignal, callbackSignal]) : sessionSignal
    if (requestSignal.aborted) stopWaiting()
    else callbackSignal?.addEventListener("abort", stopWaiting, { once: true })
    let verifiedAccount = ""
    try {
      const result = await delivery
      if (requestSignal.aborted) return cancelled()
      if ("type" in result) return result
      const tokens = await exchangeCode(deps, result.code, redirectURI, verifier, requestSignal)
      const accountId = await fetchUserInfo(deps, tokens.access, requestSignal)
      verifiedAccount = accountId
      await assertAccountActive(deps, accountId)
      const project = await fetchLoginProject(deps, tokens.access, requestSignal)
      requireActive(requestSignal)
      return loginResult(tokens, accountId, project)
    } catch (error) {
      if (verifiedAccount && error instanceof OAuthRequestError && error.stopReason) {
        await recordAccountDenial(deps, verifiedAccount, error.status ?? 403, JSON.stringify({ error: { details: [{
          "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: error.stopReason,
        }] } })).catch(() => {})
      }
      if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError) return { type: "failed", error: error.message }
      return requestSignal.aborted ? cancelled() : authFailure(error, "OAuth sign-in failed.")
    } finally {
      callbackSignal?.removeEventListener("abort", stopWaiting)
    }
  }

  let completion: Promise<LoginResult | AuthFailure> | undefined
  return {
    url, method: "auto", instructions: "Sign in in your browser. If it cannot reach Magpie, paste the callback URL into Magpie.",
    callback: (_input, options) => completion ??= complete(options?.signal),
  }
}
