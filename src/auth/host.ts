import { AsyncLocalStorage } from "node:async_hooks"
import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import { PROVIDER_ID } from "../constants"
import { lockLegacyRenewal, stateFile } from "../storage/state"
import { asRecord, asText, OAuthRequestError } from "./token"
import { splitRefresh, type CompareAndSaveAuth, type StoredAuth } from "./token-manager"

type AuthPath = { path: { id: string } }
type HostAuth = {
  lock?: (opts: AuthPath, work: (stored: unknown) => Promise<void>) => Promise<unknown>
  set?: (opts: AuthPath & { body: StoredAuth }) => Promise<unknown>
}
export type ReadHostAuth = () => Promise<unknown>
type LegacyHostAuth = { stateDir: string; read?: ReadHostAuth }
const legacyRenewal = new AsyncLocalStorage<{ key: string; active: boolean }>()

export class HostRenewalLockUnavailable extends OAuthRequestError {
  constructor() {
    super("denied", "This Magpie host has no renewal lock. Model refresh requires a current token and the CCPA route, or a newer host.")
  }
}

export function hostAccountID(value: unknown): string {
  const auth = asRecord(value)
  return auth?.type === "oauth" ? asText(auth.accountId).toLowerCase() : ""
}

export function storedOAuthFor(value: unknown, accountID: string): StoredAuth | undefined {
  const auth = asRecord(value)
  if (auth && hostAccountID(auth) === accountID && typeof auth.access === "string" &&
    typeof auth.refresh === "string" && splitRefresh(auth.refresh).refreshToken.trim() && Number.isFinite(auth.expires)) {
    return value as StoredAuth
  }
}

export function scopedHostAuth(client: unknown, accountID: string, legacy?: LegacyHostAuth) {
  const host = (client as { auth?: HostAuth } | null | undefined)?.auth
  const accountPath = { path: { id: PROVIDER_ID } }
  const legacyFile = legacy && path.resolve(stateFile(legacy.stateDir, accountID))
  const legacyKey = process.platform === "win32" ? legacyFile?.toLowerCase() : legacyFile
  const matches = (stored: StoredAuth | undefined, expected: StoredAuth) => stored !== undefined &&
    hostAccountID(expected) === accountID && isDeepStrictEqual({ ...stored, accountId: accountID }, { ...expected, accountId: accountID })

  async function underHostLock<Result>(work: (auth: StoredAuth | undefined) => Promise<Result>) {
    if (typeof host?.set !== "function") throw new OAuthRequestError("denied", "The host does not support saving an OAuth login.")
    if (typeof host.lock !== "function") return undefined
    let result: { value: Result } | undefined
    let invoked = false
    await host.lock(accountPath, async (stored) => {
      invoked = true
      result = { value: await work(storedOAuthFor(stored, accountID)) }
    })
    if (invoked && !result) throw new OAuthRequestError("transient", "The host renewal callback did not complete.")
    return result
  }

  async function readLegacy() {
    if (!legacy?.read) throw new HostRenewalLockUnavailable()
    return storedOAuthFor(await legacy.read(), accountID)
  }

  const save: CompareAndSaveAuth = async (next, expected) => {
    const storeIfCurrent = async (stored: StoredAuth | undefined) => {
      if (!matches(stored, expected) || hostAccountID(next) !== accountID) return false
      await host!.set!({ ...accountPath, body: next })
      return true
    }
    const native = await underHostLock(storeIfCurrent)
    if (native) return native.value && (await underHostLock(async (stored) => matches(stored, next)))?.value === true

    const held = legacyRenewal.getStore()
    if (!held?.active || held.key !== legacyKey) throw new OAuthRequestError("denied", "A legacy OAuth write requires the account renewal lock.")
    return await storeIfCurrent(await readLegacy()) && matches(await readLegacy(), next)
  }

  return {
    async getAuth() {
      const native = await underHostLock(async (auth) => auth)
      const auth = native ? native.value : await readLegacy()
      if (!auth) throw new OAuthRequestError("denied", "The requested account no longer has a matching OAuth login.")
      return auth
    },
    save,
    async renew<Result>(work: () => Promise<Result>): Promise<Result> {
      const native = await underHostLock(work)
      if (native) return native.value
      if (!legacy || !legacyKey) throw new HostRenewalLockUnavailable()

      const release = await lockLegacyRenewal(legacy.stateDir, accountID).catch(() => {
        throw new OAuthRequestError("transient", "Could not acquire the local account renewal lock. Retry after the other host finishes.")
      })
      const held = { key: legacyKey, active: true }
      try { return await legacyRenewal.run(held, work) } finally {
        held.active = false
        await release()
      }
    },
  }
}
