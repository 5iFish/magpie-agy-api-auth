import { isDeepStrictEqual } from "node:util"
import { asText, OAuthRequestError, requireActive } from "../auth/token"
import { CREDITS_FRESH_MS } from "../constants"
import type { Deps } from "../deps"
import { resolveReroute, resolveVariantModel } from "../models/catalog"
import { quotaForProject, readPublishedStateSync, readStateForNetwork, updateState, type AccountState, type QuotaSnapshot, type QuotaWindowState } from "../storage/state"
import { assertAccountActive } from "../storage/account-guard"
import { freshCreditUsability, snapshotFromStatus } from "./adapter"
import { fetchQuotaStatus, type QuotaStatus } from "./fetcher"

type ProbeSession = {
  accountId: string
  token: string
  project: string
  resetRevision: number
  active: (signal?: AbortSignal) => Promise<boolean>
}
type ProbeFlight = { controller: AbortController; result: Promise<boolean>; waiters: number }

function balanceDecision(state: AccountState, project: string, now: number): boolean | undefined {
  return state.creditsUnavailableProject === project && state.creditsUnavailableUntil > now
    ? false : freshCreditUsability(quotaForProject(state, project), now)
}

function eligibleState(state: AccountState, resetRevision: number, now: number): boolean {
  return !state.accountStop && (state.quotaResetRevision ?? 0) === resetRevision && !(state.aicodeCooldownUntil > now) &&
    !state.quotaResetGuards?.some((guard) => guard.pending)
}

type PaidRoute = { mode?: "aicode" | "ccpa"; requestedModel: string; model: string; sentModel?: string; effort?: string; experience: string }

export function isCreditsModel(id: string): boolean {
  const key = modelKey(id)
  return /^(?:anthropic\/)?(?:claude|fable|opus|sonnet|haiku)-/.test(key)
}

export async function recordCreditsUnavailable(
  deps: Deps,
  identity: Pick<ProbeSession, "accountId" | "project" | "resetRevision"> & { observedCreditsCheckedAt?: number },
  signal?: AbortSignal,
): Promise<boolean> {
  requireActive(signal)
  await assertAccountActive(deps, identity.accountId)
  await readStateForNetwork(deps.stateDir, identity.accountId)
  let recorded = false
  await updateState(deps.stateDir, identity.accountId, (state) => {
    requireActive(signal)
    const current = quotaForProject(state, identity.project)
    if (!current || !eligibleState(state, identity.resetRevision, deps.now()) ||
      identity.observedCreditsCheckedAt !== undefined &&
        (current.creditsCheckedAt > identity.observedCreditsCheckedAt || current.fetchedAt > identity.observedCreditsCheckedAt)) return {}
    recorded = true
    return {
      quota: { ...state.quota!, creditsUsable: false },
      creditsUnavailableProject: identity.project,
      creditsUnavailableUntil: deps.now() + CREDITS_FRESH_MS,
    }
  })
  await assertAccountActive(deps, identity.accountId)
  return recorded
}

export function canSpendCredits(deps: Deps, { accountId, project, resetRevision }: Pick<ProbeSession, "accountId" | "project" | "resetRevision">, route: PaidRoute): boolean {
  const latest = readPublishedStateSync(deps.stateDir, accountId)
  const now = deps.now()
  const catalog = latest.model
  const mode = route.mode ?? "aicode"
  if (mode === "aicode" ? catalog?.source !== "aicode" : catalog?.source !== "ccpa" && catalog?.source !== "aicode") return false
  if (resolveReroute(catalog, route.requestedModel) !== route.model || catalog.models[route.model]?.id !== route.model) return false
  const resolved = route.sentModel ?? resolveVariantModel(catalog, route.model, route.effort ?? "")
  if (!isCreditsModel(resolved)) return false
  if (mode === "aicode") {
    const experience = asText(catalog.experiences[resolved]) || asText(catalog.experiences[route.model])
    if (experience !== route.experience) return false
  }
  return eligibleState(latest, resetRevision, now) && balanceDecision(latest, project, now) === true
}

function lastQuotaRead(snapshot: QuotaSnapshot | undefined) {
  if (!snapshot) return
  const { windows: _windows, passiveExhaustedAt: _passive, ...read } = snapshot
  return read
}

const modelKey = (model: string) => model.toLowerCase().replace(/^models\//, "")
const windowKey = (window: QuotaWindowState) => JSON.stringify([window.pool, window.name, window.span, window.models.map(modelKey).sort()])

function mergeWindows(current: QuotaSnapshot, observed: QuotaSnapshot): QuotaWindowState[] {
  const windows = [...current.windows]
  const indexes = new Map(windows.map((window, index) => [windowKey(window), index]))
  const depleted = current.passiveExhaustedAt >= current.fetchedAt && current.passiveExhaustedAt > 0
    ? new Set(current.windows.filter(({ used }) => used === 100).flatMap(({ models }) => models.map(modelKey))) : new Set<string>()
  for (const window of observed.windows) {
    const key = windowKey(window)
    const index = indexes.get(key)
    if (window.models.some((model) => depleted.has(modelKey(model)))) {
      if (index !== undefined && !windows[index].resetsAt && window.resetsAt) windows[index] = { ...windows[index], resetsAt: window.resetsAt }
    } else if (index !== undefined) windows[index] = window
    else { indexes.set(key, windows.length); windows.push(window) }
  }
  return windows
}

async function waitForProbe(flight: ProbeFlight, signal?: AbortSignal): Promise<boolean> {
  requireActive(signal)
  flight.waiters++
  let onAbort: (() => void) | undefined
  try {
    if (!signal) return await flight.result
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "The quota request was cancelled."))
      signal.addEventListener("abort", onAbort, { once: true })
    })
    const result = await Promise.race([flight.result, cancelled])
    requireActive(signal)
    return result
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort)
    if (--flight.waiters === 0 && signal?.aborted) flight.controller.abort()
  }
}

export function createCreditsProbe(deps: Deps) {
  const flights = new Map<string, ProbeFlight>()

  async function probe(session: ProbeSession, signal: AbortSignal): Promise<boolean> {
    const { accountId, token, project, active } = session
    const before = await readStateForNetwork(deps.stateDir, accountId)
    await assertAccountActive(deps, accountId)
    if (!eligibleState(before, session.resetRevision, deps.now()) || !await active(signal)) return false
    const cached = balanceDecision(before, project, deps.now())
    if (cached !== undefined) return cached
    let status: QuotaStatus | undefined
    try { status = await fetchQuotaStatus(deps, token, project, signal, accountId) } catch { requireActive(signal) }
    await assertAccountActive(deps, accountId)
    if (!await active(signal)) return false

    let confirmed = false
    await updateState(deps.stateDir, accountId, (state) => {
      requireActive(signal)
      const now = deps.now()
      if (!eligibleState(state, session.resetRevision, now) || !isDeepStrictEqual(state.quotaResetGuards ?? [], before.quotaResetGuards ?? []) ||
        !isDeepStrictEqual(lastQuotaRead(state.quota), lastQuotaRead(before.quota)) || state.creditsUnavailableUntil !== before.creditsUnavailableUntil ||
        state.creditsUnavailableProject !== before.creditsUnavailableProject) return {}

      const observed = status && snapshotFromStatus(status, now)
      const current = quotaForProject(state, project)
      const verified = observed && status?.creditsVerified === true
      confirmed = verified === true && observed?.creditsUsable === true
      const cooldown = { creditsUnavailableUntil: confirmed ? 0 : now + CREDITS_FRESH_MS, creditsUnavailableProject: project }
      if (!observed) return cooldown
      if (!current) return verified ? { ...cooldown, quota: { ...observed, project, resets: [] } } : cooldown

      const canMergeWindows = observed.windows.length > 0 && isDeepStrictEqual(current.windows, before.quota?.windows)
      const quota = {
        ...current, ...(canMergeWindows ? { windows: mergeWindows(current, observed), fetchedAt: observed.fetchedAt } : {}),
        plan: observed.plan || current.plan || state.model?.userTier || "",
        ...(verified ? { creditAmount: observed.creditAmount, creditMin: observed.creditMin,
          creditsUsable: observed.creditsUsable, creditsCheckedAt: observed.creditsCheckedAt } : {}),
      }
      return { quota, ...cooldown }
    })
    return confirmed
  }

  return async (session: ProbeSession, signal?: AbortSignal): Promise<boolean> => {
    const { accountId, project, active } = session
    const before = await readStateForNetwork(deps.stateDir, accountId)
    await assertAccountActive(deps, accountId)
    if (!eligibleState(before, session.resetRevision, deps.now()) || !await active(signal)) return false
    const cached = balanceDecision(before, project, deps.now())
    if (cached !== undefined) return cached
    const key = JSON.stringify([accountId, project])
    let flight = flights.get(key)
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController()
      const started: ProbeFlight = {
        controller, waiters: 0, result: Promise.resolve().then(() => probe(session, controller.signal)).catch(() => false).finally(() => {
          if (flights.get(key) === started) flights.delete(key)
        }),
      }
      flights.set(key, started)
      flight = started
    }
    return waitForProbe(flight, signal)
  }
}
