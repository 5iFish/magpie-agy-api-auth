import path from "node:path"
import type { Deps } from "../deps"
import { ACCOUNT_STOP_REASONS, accountStopReason } from "../protocol/errors"
import { AccountStateUnavailableError, clearStoredAccountStop, readStateForNetwork, updateState } from "./state"

// Once a stop is persisted, disk owns it so another process can explicitly clear it.
const unpersistedStops = new Map<string, { reason: string }>()

function stopKey(stateDir: string, accountId: string): string {
  const directory = path.resolve(stateDir)
  return JSON.stringify([process.platform === "win32" ? directory.toLowerCase() : directory, accountId])
}

export class AccountStoppedError extends Error {
  readonly reason: string

  constructor(reason: string) {
    super("This account is stopped after an upstream account denial. Explicitly resume it before making network requests.")
    this.name = "AccountStoppedError"
    this.reason = ACCOUNT_STOP_REASONS.has(reason) ? reason : "ACCOUNT_SUSPENDED"
  }
}

export async function assertAccountActive(deps: Pick<Deps, "stateDir">, accountId: string): Promise<void> {
  accountId = accountId.trim().toLowerCase()
  const key = stopKey(deps.stateDir, accountId)
  const pending = unpersistedStops.get(key)
  if (pending) throw new AccountStoppedError(pending.reason)
  const state = await readStateForNetwork(deps.stateDir, accountId)
  const reason = unpersistedStops.get(key)?.reason ?? state.accountStop?.reason
  if (reason) throw new AccountStoppedError(reason)
}

export async function recordAccountDenial(
  deps: Pick<Deps, "stateDir" | "now">, accountId: string, status: number, body: string,
): Promise<boolean> {
  const reason = accountStopReason(status, body)
  if (!reason) return false
  accountId = accountId.trim().toLowerCase()
  const key = stopKey(deps.stateDir, accountId)
  const stop = { reason }
  unpersistedStops.set(key, stop)
  try {
    await updateState(deps.stateDir, accountId, () => ({ accountStop: { reason, stoppedAt: deps.now() } }))
    // An older completion must not discard a newer denial that has not been saved.
    if (unpersistedStops.get(key) === stop) unpersistedStops.delete(key)
  } catch { throw new AccountStateUnavailableError() }
  return true
}

export async function clearAccountStop(deps: Pick<Deps, "stateDir">, accountId: string): Promise<void> {
  accountId = accountId.trim().toLowerCase()
  const key = stopKey(deps.stateDir, accountId)
  const stop = unpersistedStops.get(key)
  try {
    await clearStoredAccountStop(deps.stateDir, accountId)
    if (unpersistedStops.get(key) === stop) unpersistedStops.delete(key)
  } catch { throw new AccountStateUnavailableError() }
}
