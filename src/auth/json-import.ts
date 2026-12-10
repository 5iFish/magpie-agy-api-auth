import type { Deps } from "../deps"
import { AccountStoppedError, assertAccountActive, recordAccountDenial } from "../storage/account-guard"
import { AccountStateUnavailableError } from "../storage/state"
import { fetchLoginProject, fetchUserInfo, loginResult, type LoginResult } from "./oauth"
import { asRecord, asText, authFailure, OAuthRequestError, refreshTokens, requireActive, splitRefresh, type AuthFailure, type AuthOptions } from "./token"

export interface Imported {
  refresh: string
  access: string
  expires: number
  accountId: string
  projectId: string
  paidTier: string
  currentTier?: string
}

export function parseOAuthJSON(text: string): { ok: true; value: Imported } | { ok: false; error: string } {
  let data: Record<string, unknown> | undefined
  try {
    data = asRecord(JSON.parse(text))
  } catch {
    return { ok: false, error: "not JSON" }
  }
  const { refreshToken, projectId } = splitRefresh(asText(data?.refresh))
  const raw = asText(data?.refresh_token)
  const refresh = raw || refreshToken.trim()
  if (!refresh) return { ok: false, error: "no refresh token" }
  if (refresh.includes("|") || (raw && refreshToken && raw !== refreshToken)) {
    return { ok: false, error: "conflicting or invalid refresh token fields" }
  }

  const email = asText(data?.email).toLowerCase()
  const accountId = asText(data?.accountId).toLowerCase()
  if (email && accountId && email !== accountId) return { ok: false, error: "conflicting account identities" }

  const expires = data?.expires
  const expirationMs = typeof expires === "number" && expires > 0
    ? expires * (expires < 1e11 ? 1000 : 1)
    : Date.parse(asText(data?.expired))
  const currentTier = asText(data?.currentTier) || asText(data?.current_tier)
  return { ok: true, value: {
    refresh, access: asText(data?.access_token) || asText(data?.access),
    expires: Number.isFinite(expirationMs) ? expirationMs : 0, accountId: accountId || email,
    projectId: asText(data?.project_id) || asText(data?.projectId) || asText(data?.project) || projectId.trim(),
    paidTier: asText(data?.paidTier) || asText(data?.paid_tier), ...(currentTier ? { currentTier } : {}),
  } }
}

export async function completeImport(
  deps: Deps, imported: Imported, { signal }: AuthOptions = {},
): Promise<LoginResult | AuthFailure> {
  let verifiedAccount = ""
  try {
    const tokens = await refreshTokens(deps, imported.refresh, { signal })
    const accountId = await fetchUserInfo(deps, tokens.access, signal)
    verifiedAccount = accountId
    if (imported.accountId && imported.accountId.trim().toLowerCase() !== accountId) {
      return { type: "failed", error: "The supplied account identity does not match UserInfo." }
    }
    await assertAccountActive(deps, accountId)
    const project = await fetchLoginProject(deps, tokens.access, signal)
    if (imported.projectId && imported.projectId !== project.projectId) {
      return { type: "failed", error: "The supplied project does not match the verified account project." }
    }
    requireActive(signal)
    return loginResult(tokens, accountId, project)
  } catch (error) {
    if (verifiedAccount && error instanceof OAuthRequestError && error.stopReason) {
      await recordAccountDenial(deps, verifiedAccount, error.status ?? 403, JSON.stringify({ error: { details: [{
        "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: error.stopReason,
      }] } })).catch(() => {})
    }
    if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError) return { type: "failed", error: error.message }
    return authFailure(error, "OAuth import failed.")
  }
}
