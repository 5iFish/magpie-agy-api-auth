import type { Deps } from "../deps"
import { AccountStoppedError } from "../storage/account-guard"
import { AccountStateUnavailableError } from "../storage/state"
import { parseClaimQuotaStatus, QuotaRequestError, requestQuota, type QuotaStatus } from "./fetcher"

type ClaimResult = { ok: true; status: QuotaStatus | null } | { ok: false; error: string; uncertain?: true }

export async function claimBankedReset(
  deps: Deps, token: string, quotaProject: string, resetId: string, requestId: string, signal?: AbortSignal, accountId?: string,
): Promise<ClaimResult> {
  if (signal?.aborted) return { ok: false, error: "The quota reset was cancelled before it was sent." }
  if (!resetId.trim() || !requestId.trim()) return { ok: false, error: "A reset ID and request ID are required." }
  try {
    const body = await requestQuota(deps, token, quotaProject, signal, { resetId, requestId }, accountId)
    return { ok: true, status: parseClaimQuotaStatus(body) }
  } catch (error) {
    if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError) return { ok: false, error: error.message }
    if (error instanceof QuotaRequestError && error.refused) return { ok: false, error: error.message }
    const detail = error instanceof QuotaRequestError ? ` ${error.message}` : ""
    return { ok: false, uncertain: true, error: `The quota reset could not be confirmed. Refresh quota before taking another action.${detail}` }
  }
}
