import { mkdtemp, rm, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { StoredAuth } from "../../src/auth/token-manager"
import { AICODE_SCOPE, PROVIDER_ID } from "../../src/constants"
import { type Deps, userAgentOf } from "../../src/deps"
import { createPlugin } from "../../src/plugin"
import { stateFile, updateState, type BankedReset, type QuotaSnapshot } from "../../src/storage/state"

export const accountId = "owner@example.test"
export const otherId = "other@example.test"
export const start = Date.parse("2026-12-08T12:00:00Z")
export const quotaPath = "/v1alpha:fetchQuotaStatus"
export const claimPath = "/v1alpha:claimBankedQuotaReset"
export const ccpaQuotaPath = "/v1internal:retrieveUserQuota"
export const ccpaSummaryPath = "/v1internal:retrieveUserQuotaSummary"
export const resetTime = "2026-12-09T00:00:00Z"
export const provider = { id: PROVIDER_ID }

export function bankedReset(resetId = "r-1", overrides: Partial<BankedReset> = {}): BankedReset {
  return {
    resetId, label: "5 hours", expireTime: resetTime, claimable: true,
    remainingCount: 1, bucketIds: ["FIVE_HOUR"], ineligibleReason: "", ...overrides,
  }
}

export const consumerStatus = {
  buckets: [{ remainingFraction: 0.25, resetTime, quotaType: 1, model: { modelId: "gemini-test", displayName: "Gemini Test" } }],
  quotaSummary: {
    description: "Test plan",
    groups: [{ displayName: "Shared pool", buckets: [
      { bucketId: "five", window: "FIVE_HOUR", refreshWindowLabel: "5 hours", remainingFraction: 0, resetTime },
      { bucketId: "week", window: "WEEKLY", refreshWindowLabel: "Weekly", remainingAmount: "45", resetTime },
    ] }],
    bankedResets: [{ ...bankedReset(), label: undefined, displayLabel: "5 hours", remainingCount: "1" }],
  },
  availableCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: "1200", minimumUsableCreditAmount: 100 }],
}

export function cachedQuota(overrides: Partial<QuotaSnapshot> = {}): QuotaSnapshot {
  return {
    windows: [{ name: "5 hours", used: 75, resetsAt: resetTime, span: 18_000, models: ["gemini-test"], family: "Gemini", pool: "" }],
    project: "test-quota-project", source: "aicode", resets: [], creditAmount: 1200, creditMin: 100, creditsUsable: true, plan: "Test plan",
    fetchedAt: start, creditsCheckedAt: start, passiveExhaustedAt: 0, ...overrides,
  }
}

export async function quotaFixture(overrides: { useAICode?: boolean } = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), "agy-quota-"))
  let now = start
  let current: StoredAuth = {
    type: "oauth", accountId, access: "dummy-broad", refresh: "dummy-refresh|test-quota-project", expires: start + 24 * 3_600_000,
  }
  const hits: string[] = []
  let locks = 0
  const reply = (route: string) => {
    if (route === "/token") return Response.json({ access_token: "dummy-scoped", scope: AICODE_SCOPE, expires_in: 3600 })
    if (route === quotaPath) return Response.json(consumerStatus)
    if (route === claimPath) return new Response(null, { status: 204 })
    if (route === ccpaQuotaPath) return Response.json({
      buckets: [
        { modelId: "gemini-4-carbon-high", remainingFraction: 0.28, resetTime, tokenType: "WTUS" },
        { modelId: "gemini-4-carbon-low", remainingFraction: 0.28, resetTime, tokenType: "WTUS" },
        { modelId: "claude-opus-5-5-high", remainingFraction: 1, resetTime, tokenType: "WTUS" },
        { modelId: "claude-opus-5-5-low", remainingFraction: 1, resetTime, tokenType: "WTUS" },
        { modelId: "tab_flash_lite_preview", remainingFraction: 1, tokenType: "WTUS" },
      ],
    })
    if (route === ccpaSummaryPath) return Response.json({
      groups: [
        {
          displayName: "Gemini Models",
          description: "Models within this group: Gemini 4 Carbon",
          buckets: [
            { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.3, resetTime: "2026-12-13T06:46:00Z" },
            { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 0.28, resetTime },
          ],
        },
        {
          displayName: "Claude and GPT models",
          description: "Models within this group: Claude Opus 5.5",
          buckets: [
            { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 1 },
            { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1 },
          ],
        },
      ],
      description: "Within each group, models share a weekly limit and a 5-hour limit. Quota is consumed proportionally to the cost of the tokens.",
    })
    return new Response(null, { status: 404 })
  }
  let handle = (_request: Request, route: string): Response | Promise<Response> => reply(route)
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const route = new URL(request.url).pathname
    hits.push(route)
    return handle(request, route)
  } })
  const deps: Deps = {
    fetch: (input, init) => {
      if (new URL(String(input)).origin !== server.url.origin) throw new Error("Expected a loopback URL")
      return fetch(input, init)
    },
    now: () => now, oauthClientId: "dummy-client", oauthClientSecret: "", tokenURL: new URL("token", server.url).href,
    authURL: server.url.href, userInfoURL: server.url.href, ccpaBase: server.url.origin, ccpaProdBase: server.url.origin,
    aicodeBase: server.url.href, userAgent: userAgentOf("quota-test"), stateDir: directory,
    useAICode: overrides.useAICode ?? true,
  }
  const getAuth = async () => structuredClone(current)
  const client = { auth: {
    async lock(_opts: { path: { id: string } }, work: (stored: StoredAuth) => Promise<void>) {
      locks++
      await work(await getAuth())
    },
    async set({ body }: { body: StoredAuth }) { current = structuredClone(body) },
  } }
  return {
    client, deps, directory, getAuth, hits, reply, lockReads: () => locks,
    advance: (ms: number) => { now += ms },
    setAuth: (auth: Partial<StoredAuth>) => { current = { ...current, ...auth } },
    handle: (next: typeof handle) => { handle = next },
    hooks: (options: Record<string, boolean> = {}, cardActions = true) => createPlugin({ directory, client, magpie: {
      cardActions, option: (providerId: string, key: string) => providerId === PROVIDER_ID ? options[key] : undefined,
    } }, deps).auth,
    seed: (quota: QuotaSnapshot, owner = accountId) => updateState(directory, owner, () => ({ quota })),
    async dispose() {
      await server.stop(true)
      await rm(stateFile(directory, accountId), { force: true })
      await rm(stateFile(directory, otherId), { force: true })
      await rmdir(directory)
    },
  }
}
