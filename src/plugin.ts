import { hostAccountID, HostRenewalLockUnavailable, scopedHostAuth, storedOAuthFor, type ReadHostAuth } from "./auth/host"
import { buildLoader } from "./auth/loader"
import { buildAuthHook } from "./auth/methods"
import { asRecord, OAuthRequestError, requireActive } from "./auth/token"
import { createTokenManager } from "./auth/token-manager"
import { AICODE_API_VERSION, PROVIDER_ID, PROVIDER_NAME } from "./constants"
import type { Deps } from "./deps"
import { CatalogRequestError, discover, discoverAICodeWithSnapshot, discoverCCPAWithAccess, type Discovered } from "./models/discovery"
import { assertAccountActive, AccountStoppedError } from "./storage/account-guard"
import { seedModels } from "./models/seed"
import { optionSpecs, optionValue } from "./options"
import { createQuotaHooks } from "./quota/hooks"
import { buildSearchHook } from "./search/google"
import { readState, readStateForNetwork, updateState, type StoredCatalogModel } from "./storage/state"

export type PluginInput = { directory: string; magpie?: unknown; client: unknown }
type ListOptions = { auth?: unknown; refresh?: boolean; signal?: AbortSignal }
type ModelTable = Record<string, StoredCatalogModel>
type ModelFlight = { controller: AbortController; result: Promise<ModelTable>; waiters: number; refreshWaiters: number }
const fellBack = Symbol.for("magpie.fellBack")
const fellBackWhy = Symbol.for("magpie.fellBackWhy")

function fallback<Model>(models: Record<string, Model>, reason: string): Record<string, Model> {
  return Object.defineProperties({ ...models }, {
    [fellBack]: { value: true }, [fellBackWhy]: { value: reason },
  })
}

async function waitForModels(flight: ModelFlight, refresh: boolean, signal?: AbortSignal): Promise<ModelTable> {
  requireActive(signal)
  flight.waiters++
  if (refresh) flight.refreshWaiters++
  let waiting = true
  const leave = () => {
    if (!waiting) return
    waiting = false
    if (refresh) flight.refreshWaiters--
    if (--flight.waiters === 0 && signal?.aborted) flight.controller.abort()
  }
  let onAbort: (() => void) | undefined
  try {
    if (!signal) return await flight.result
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => {
        reject(new OAuthRequestError("aborted", "Model discovery was cancelled."))
        leave()
      }
      signal.addEventListener("abort", onAbort, { once: true })
    })
    const result = await Promise.race([flight.result, cancelled])
    requireActive(signal)
    return result
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    leave()
  }
}

export const createPlugin = (input: PluginInput, deps: Deps, packageOptions?: unknown) => {
  const authFor = (accountId: string, read?: ReadHostAuth) => scopedHostAuth(input.client, accountId, { stateDir: deps.stateDir, read })
  const tm = createTokenManager(deps, deps.stateDir, (accountId, work) => authFor(accountId).renew(work))
  const flights = new Map<string, ModelFlight>()
  const magpie = input.magpie as { cardActions?: boolean } | null | undefined
  const requestedMinutes = asRecord(packageOptions)?.pollCooldownMinutes
  const pollMinutes = typeof requestedMinutes === "number" && Number.isFinite(requestedMinutes * 60_000) ? requestedMinutes : undefined
  const preferAICode = () => deps.useAICode === true
  const useCreditsFallback = () => optionValue(magpie, "use-credits-fallback", false)

  return {
    config: async (config: { provider?: Record<string, unknown> }) => {
      config.provider ??= {}
      const previous = asRecord(config.provider[PROVIDER_ID])
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME, api: `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}`,
        ...previous, npm: "@ai-sdk/google", models: { ...seedModels(), ...asRecord(previous?.models) },
      }
    },
    auth: {
      ...buildAuthHook(deps, input.magpie),
      loader: buildLoader(deps, tm, { preferAICode, useCreditsFallback }, authFor),
      ...createQuotaHooks(deps, tm, input.client, () => ({
        autoPollUsage: optionValue(magpie, "auto-poll-usage", true),
        creditsFallback: useCreditsFallback(), cardActions: magpie?.cardActions === true,
      }), pollMinutes),
      options: optionSpecs(),
    },
    search: buildSearchHook(deps, tm, authFor),
    provider: {
      id: PROVIDER_ID,
      models: async <Model>({ models }: { models: Record<string, Model> }, { auth, refresh, signal }: ListOptions = {}) => {
        const accountId = hostAccountID(auth)
        if (!accountId) return models
        let state
        try {
          state = refresh === true ? await readStateForNetwork(deps.stateDir, accountId) : await readState(deps.stateDir, accountId)
          if (refresh === true) await assertAccountActive(deps, accountId)
        } catch (error) {
          const cached = await readState(deps.stateDir, accountId)
          const reason = error instanceof Error ? error.message : "Could not discover models for this account."
          return fallback<Model | StoredCatalogModel>(cached.model?.models ?? models, reason)
        }
        if (refresh !== true) return state.model?.models ?? models
        try {
          requireActive(signal)
          let flight = flights.get(accountId)
          if (!flight || flight.controller.signal.aborted) {
            const controller = new AbortController()
            const run = async () => {
              const { signal } = controller
              requireActive(signal)
              await assertAccountActive(deps, accountId)
              const { getAuth, save } = authFor(accountId)
              const useAICode = preferAICode()
              let found: Discovered | undefined
              try { await getAuth() } catch (error) {
                const snapshot = storedOAuthFor(auth, accountId)
                if (!(error instanceof HostRenewalLockUnavailable) || !started.refreshWaiters || !snapshot) throw error
                requireActive(signal)
                if (useAICode) found = await discoverAICodeWithSnapshot(deps, tm, snapshot, accountId, signal)
                if (!found) {
                  if (!snapshot.access.trim() || snapshot.expires <= deps.now()) throw error
                  found = await discoverCCPAWithAccess(deps, snapshot, signal)
                }
              }
              requireActive(signal)
              await assertAccountActive(deps, accountId)
              const discovered = found ?? await discover(deps, tm, getAuth, save, accountId, { preferAICode: useAICode, signal })
              await updateState(deps.stateDir, accountId, (state) => {
                requireActive(signal)
                if (state.accountStop) throw new AccountStoppedError(state.accountStop.reason)
                return { model: { ...discovered, fetchedAt: deps.now() } }
              })
              return discovered.models
            }
            const started: ModelFlight = {
              controller, waiters: 0, refreshWaiters: 0, result: Promise.resolve().then(run).finally(() => {
                if (flights.get(accountId) === started) flights.delete(accountId)
              }),
            }
            flights.set(accountId, started)
            flight = started
          }
          return await waitForModels(flight, refresh === true, signal)
        } catch (error) {
          const current = await readState(deps.stateDir, accountId)
          const reason = error instanceof CatalogRequestError || error instanceof OAuthRequestError
            ? error.message : "Could not discover models for this account."
          return fallback<Model | StoredCatalogModel>(current.model?.models ?? state.model?.models ?? models, reason)
        }
      },
    },
  }
}
