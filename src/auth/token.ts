import type { Deps } from "../deps"
import { accountStopReason, errorInfoReasons, STRICT_DENIAL_REASONS } from "../protocol/errors"

export interface Tokens {
  access: string
  refresh: string
  expires: number
}

export interface TokenResponse extends Tokens {
  scope?: string
  oauthClient?: string
}

export type TokenGrant =
  | { type: "authorization_code"; code: string; redirectURI: string; verifier: string; clientId?: string; clientSecret?: string; oauthClient?: string; scope?: string }
  | { type: "refresh_token"; refreshToken: string; scope?: string; clientId?: string; clientSecret?: string; oauthClient?: string }

export type AuthOptions = { signal?: AbortSignal }
export type AuthFailure = { type: "failed"; error: string }
type JSONRecord = Record<string, unknown>
type Service = "Token endpoint" | "UserInfo" | "Project discovery" | "Project onboarding"
type ErrorKind = "invalid_grant" | "scope" | "unified_scope" | "client" | "transient" | "denied" | "invalid_response" | "aborted"

export class OAuthRequestError extends Error {
  constructor(
    readonly kind: ErrorKind, message: string, readonly status?: number, readonly stopReason?: string,
    readonly terminalGrant = false, readonly responseCode?: number,
  ) {
    super(message)
    this.name = "OAuthRequestError"
  }
}

function responseCodeOf(data: JSONRecord | undefined): number | undefined {
  const error = asRecord(data?.error) ?? asRecord(asRecord(data?.response)?.error)
  const rawCode = error?.code
  if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
    return ({ 3: 400, 5: 404, 7: 403, 8: 429, 12: 501, 13: 500, 14: 503, 16: 401 } as Record<number, number>)[rawCode] ?? rawCode
  }
  const status = asText(error?.status).toUpperCase()
  if (status === "NOT_FOUND") return 404
  if (status === "METHOD_NOT_ALLOWED") return 405
  if (status === "UNIMPLEMENTED") return 501
  return undefined
}

export function authFailure(error: unknown, fallback: string): AuthFailure {
  return { type: "failed", error: error instanceof OAuthRequestError ? error.message : fallback }
}

export function asRecord(value: unknown): JSONRecord | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as JSONRecord : undefined
}

export function asText(value: unknown): string {
  return typeof value === "string" ? value.trim() : ""
}

export function requireActive(signal?: AbortSignal): void {
  if (signal?.aborted) throw new OAuthRequestError("aborted", "OAuth request was cancelled.")
}

export function requireClientId(deps: Deps): string {
  const clientId = deps.oauthClientId.trim()
  if (!clientId) throw new OAuthRequestError("client", "Configure an authorized OAuth client before signing in.")
  return clientId
}

function requestError(service: Service, status: number, code: unknown, data?: unknown): OAuthRequestError {
  const body = JSON.stringify(data ?? (typeof code === "object" ? code : {}))
  const stopReason = accountStopReason(status, body)
  const reasons = errorInfoReasons(body)
  const scopeReason = reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT")
  const unifiedScopeRefusal = ["org_internal", "access_denied", "policy_enforced", "restricted_client",
    "access_not_configured", "admin_policy_enforced", "insufficient_scope_authorize"].includes(String(code).toLowerCase())
  const policy = reasons.some((reason) => STRICT_DENIAL_REASONS.has(reason) && reason !== "INSUFFICIENT_SCOPE")
  const scope = !stopReason && !policy && (scopeReason || code === "invalid_scope" || code === "insufficient_scope")
  const transient = !stopReason && !scope && (status === 408 || status === 429 || status >= 500)
  const kind: ErrorKind = stopReason ? "denied" : !policy && [400, 403].includes(status) && unifiedScopeRefusal ? "unified_scope" : scope ? "scope" : transient ? "transient" :
    service === "Token endpoint" && code === "invalid_grant" ? "invalid_grant" :
      service === "Token endpoint" && (code === "invalid_client" || code === "unauthorized_client" || status === 401) ? "client" : "denied"
  const message = stopReason ? `${service} refused the account.` : scope ? `${service} refused the requested OAuth scope.` :
    transient ? `${service} is temporarily unavailable.` :
      service === "Token endpoint" && code === "invalid_grant" ? "The OAuth grant was rejected by the configured client." :
        service === "Token endpoint" && (code === "invalid_client" || code === "unauthorized_client" || status === 401) ? "The configured OAuth client was not accepted." : `${service} denied the request.`
  return new OAuthRequestError(kind, message, status, stopReason, false, responseCodeOf(data))
}

function terminalGrant(status: number, data: JSONRecord | undefined): boolean {
  if (![400, 401, 403].includes(status) || typeof data?.error !== "string") return false
  const code = data.error.trim().toLowerCase()
  if (["invalid_client", "unauthorized_client", "invalid_rapt", "token_revoked", "refresh_token_revoked", "refresh_token_expired"].includes(code)) return true
  if (code !== "invalid_grant") return false
  if (asText(data.error_subtype).toLowerCase() === "invalid_rapt") return true
  return ["token has been expired or revoked", "refresh token expired", "refresh token revoked", "refresh token has been revoked"]
    .includes(asText(data.error_description).toLowerCase().replace(/\.$/, ""))
}

export async function requestJSON(
  deps: Deps, service: Service, url: string, init: RequestInit, signal?: AbortSignal,
): Promise<JSONRecord> {
  requireActive(signal)
  let response: Response
  try {
    const headers = new Headers(init.headers)
    if (service !== "Token endpoint") {
      headers.set("Accept", "application/json")
      headers.set("User-Agent", deps.userAgent)
    }
    response = await deps.fetch(url, { ...init, headers, redirect: "manual", signal })
  } catch {
    requireActive(signal)
    throw new OAuthRequestError("transient", `${service} could not be reached.`)
  }
  const { status } = response
  if (response.redirected || (status >= 300 && status < 400)) {
    void response.body?.cancel().catch(() => {})
    throw new OAuthRequestError("denied", `${service} returned an unexpected redirect.`, status)
  }
  let data: JSONRecord | undefined
  try {
    data = asRecord(await response.json())
  } catch {
    requireActive(signal)
  }
  requireActive(signal)
  const nested = asRecord(asRecord(data?.response)?.error)
  const stop = accountStopReason(status, JSON.stringify(data ?? {}))
  if (stop) throw new OAuthRequestError("denied", `${service} refused the account.`, status, stop)
  const rootReasons = errorInfoReasons(JSON.stringify(data ?? {}))
  if (!response.ok || data?.error || nested || rootReasons.some((reason) => STRICT_DENIAL_REASONS.has(reason) || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
    if (service === "Token endpoint" && terminalGrant(status, data)) {
      const client = data?.error === "invalid_client" || data?.error === "unauthorized_client"
    throw new OAuthRequestError(client ? "client" : "invalid_grant", "The OAuth grant is no longer valid. Sign in again.", status, undefined, true)
    }
    throw requestError(service, status, data?.error ?? nested, data)
  }
  if (!data) throw new OAuthRequestError("invalid_response", `${service} returned an invalid response.`, status)
  return data
}

export async function requestToken(deps: Deps, grant: TokenGrant, signal?: AbortSignal): Promise<TokenResponse> {
  requireActive(signal)
  const clientId = grant.clientId?.trim() || requireClientId(deps)
  const clientSecret = grant.clientSecret ?? deps.oauthClientSecret
  const form = new URLSearchParams({ client_id: clientId, grant_type: grant.type })
  if (clientSecret) form.set("client_secret", clientSecret)
  if (grant.type === "authorization_code") {
    form.set("code", grant.code)
    form.set("redirect_uri", grant.redirectURI)
    form.set("code_verifier", grant.verifier)
    if (grant.scope) form.set("scope", grant.scope)
  } else {
    if (!grant.refreshToken.trim() || grant.refreshToken.includes("|")) {
      throw new OAuthRequestError("invalid_grant", "A raw OAuth refresh token is required.")
    }
    form.set("refresh_token", grant.refreshToken)
    if (grant.scope) form.set("scope", grant.scope)
  }
  const started = deps.now()
  const data = await requestJSON(deps, "Token endpoint", deps.tokenURL, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", ...(grant.type === "refresh_token" && grant.scope ? { "User-Agent": deps.userAgent } : {}) }, body: form.toString(),
  }, signal).catch((error: unknown) => {
    if (error instanceof OAuthRequestError && error.kind === "unified_scope" && grant.oauthClient !== "unified") {
      throw new OAuthRequestError("denied", "Token endpoint denied the request.", error.status)
    }
    throw error
  })
  const access = asText(data.access_token)
  const refresh = asText(data.refresh_token) || (grant.type === "refresh_token" ? grant.refreshToken : "")
  const lifetime = typeof data.expires_in === "number" ? data.expires_in : Number(asText(data.expires_in))
  const expires = started + lifetime * 1000
  const { scope } = data
  if (scope !== undefined && typeof scope !== "string") {
    throw new OAuthRequestError("invalid_response", "Token endpoint returned an invalid OAuth scope.")
  }
  if (!access || !refresh || refresh.includes("|") || !Number.isFinite(expires) || expires <= started) {
    throw new OAuthRequestError("invalid_response", "Token endpoint returned incomplete OAuth credentials.")
  }
  const grantedScope = scope === undefined && grant.oauthClient === "unified" ? grant.scope : scope
  return { access, refresh, expires, ...(grantedScope === undefined ? {} : { scope: grantedScope }), ...(grant.oauthClient ? { oauthClient: grant.oauthClient } : {}) }
}

export function refreshTokens(
  deps: Deps, refreshToken: string, { signal, scope }: AuthOptions & { scope?: string } = {},
): Promise<TokenResponse> {
  return requestToken(deps, { type: "refresh_token", refreshToken, scope }, signal)
}

export function refreshTokensForMetadata(
  deps: Deps, refreshToken: string, metadata: Record<string, unknown> | undefined,
  { signal, scope }: AuthOptions & { scope?: string } = {},
): Promise<TokenResponse> {
  const unified = metadata?.oauth_client === "unified"
  const clientId = unified ? deps.unifiedOAuthClientId : undefined
  const clientSecret = unified ? deps.unifiedOAuthClientSecret : undefined
  return requestToken(deps, { type: "refresh_token", refreshToken, scope, clientId, clientSecret, oauthClient: unified ? "unified" : undefined }, signal)
}

export function splitRefresh(packed: string): { refreshToken: string; projectId: string } {
  const separator = packed.indexOf("|")
  return separator === -1
    ? { refreshToken: packed, projectId: "" }
    : { refreshToken: packed.slice(0, separator), projectId: packed.slice(separator + 1) }
}

export function packRefresh(refreshToken: string, projectId: string): string {
  return projectId ? `${refreshToken}|${projectId}` : refreshToken
}
