import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtemp, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import type { Deps } from "../src/deps"
import * as credits from "../src/quota/credits"
import { readState, stateFile, updateState, type ModelCache, type QuotaSnapshot } from "../src/storage/state"

const accountId = "owner@example.test"
const project = "test-project"
const start = 1_800_000_000_000
let directory: string
let deps: Deps
let now: number
let requests: number
const identity = { accountId, project, resetRevision: 0 }
const quota = (): QuotaSnapshot => ({ project, windows: [], resets: [], creditAmount: 1200, creditMin: 100,
  creditsUsable: true, creditsCheckedAt: start, fetchedAt: start, passiveExhaustedAt: 0, plan: "Test" })
const catalog = (id: string): ModelCache => ({ source: "aicode", fetchedAt: start, userTier: "paid", modelEnums: {}, reroutes: {},
  experiences: { [id]: "exp/test" }, paidTierVerified: true, models: { [id]: { id, name: id, npm: "@ai-sdk/google", reasoning: true,
    limit: { context: 1000, output: 500 }, modalities: { input: ["text"], output: ["text"] }, variants: {} } } })
const session = () => ({ ...identity, token: "test-scoped", active: async () => true })

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-credit-"))
  now = start
  requests = 0
  deps = { stateDir: directory, now: () => now, aicodeBase: "https://quota.invalid", userAgent: "test",
    tokenURL: "https://token.invalid", authURL: "https://auth.invalid", userInfoURL: "https://identity.invalid",
    ccpaBase: "https://ccpa.invalid", ccpaProdBase: "https://ccpa.invalid", oauthClientId: "test-client", oauthClientSecret: "",
    fetch: async () => { requests++; return Response.json({ availableCredits: [{ creditType: "GOOGLE_ONE_AI", creditAmount: 1200, minimumUsableCreditAmount: 100 }] }) } }
})
afterEach(async () => {
  await rm(stateFile(directory, accountId), { force: true })
  await rmdir(directory)
})

test.each([
  ["claude-sonnet-4", true], ["models/CLAUDE-opus-4", true], ["anthropic/claude-sonnet-4", true],
  ["fable-5", true], ["opus-4", true], ["sonnet-4", true], ["haiku-4", true],
  ["gemini-4", false], ["not-claude-model", false], ["anthropic/gemini-4", false], ["", false],
])("Credits family eligibility for %s is %s", (model, allowed) => {
  expect(credits.isCreditsModel(model as string)).toBe(allowed as boolean)
})

test.each(["gemini-4", "claude-sonnet-4"])("final Credits gate permits only resolved Claude-family model %s", async (id) => {
  await updateState(directory, accountId, () => ({ quota: quota(), model: catalog(id) }))
  expect(credits.canSpendCredits(deps, identity, { requestedModel: id, model: id, experience: "exp/test" })).toBe(id.startsWith("claude-"))
})

test("a known insufficient Credits response clears positive cache and cools down across restarts", async () => {
  await updateState(directory, accountId, () => ({ quota: quota(), model: catalog("claude-sonnet-4") }))
  await credits.recordCreditsUnavailable(deps, { ...identity, observedCreditsCheckedAt: start })
  const state = await readState(directory, accountId)
  expect(state).toMatchObject({ creditsUnavailableProject: project, creditsUnavailableUntil: start + 600_000,
    quota: { creditsUsable: false, creditAmount: 1200 } })
  expect(await credits.createCreditsProbe(deps)(session())).toBe(false)
  now += 600_000
  expect(await credits.createCreditsProbe(deps)(session())).toBe(true)
  expect(requests).toBe(1)
})

test("negative cooldown takes precedence over a stale positive balance", async () => {
  await updateState(directory, accountId, () => ({ quota: quota(), model: catalog("claude-sonnet-4"),
    creditsUnavailableUntil: start + 600_000, creditsUnavailableProject: project }))
  expect(await credits.createCreditsProbe(deps)(session())).toBe(false)
  expect(credits.canSpendCredits(deps, identity, { requestedModel: "claude-sonnet-4", model: "claude-sonnet-4", experience: "exp/test" })).toBe(false)
  expect(requests).toBe(0)
})

test.each(["project", "revision", "pending reset", "newer balance"])("late Credits denial cannot invalidate %s", async (change) => {
  const current = quota()
  if (change === "project") current.project = "replacement-project"
  if (change === "newer balance") { current.creditsCheckedAt = start + 1; current.fetchedAt = start + 1 }
  now += 2
  await updateState(directory, accountId, () => ({ quota: current,
    quotaResetRevision: change === "revision" ? 1 : 0,
    quotaResetGuards: change === "pending reset" ? [{ project, resetId: "reset", expireTime: "", maxRemaining: 0, confirmed: false, pending: true }] : [],
  }))
  await credits.recordCreditsUnavailable(deps, { ...identity, observedCreditsCheckedAt: start })
  expect(await readState(directory, accountId)).toMatchObject({ creditsUnavailableUntil: 0, quota: { creditsUsable: true } })
})

test("a negative result recorded while a positive probe waits wins over that probe", async () => {
  const reached = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const fetch = deps.fetch
  deps.fetch = async (input, init) => { reached.resolve(); await release.promise; return fetch(input, init) }
  await updateState(directory, accountId, () => ({ quota: quota() }))
  now += 600_000
  const result = credits.createCreditsProbe(deps)(session())
  try {
    await reached.promise
    await credits.recordCreditsUnavailable(deps, { ...identity, observedCreditsCheckedAt: start })
  } finally { release.resolve() }
  expect(await result).toBe(false)
  expect((await readState(directory, accountId)).quota?.creditsUsable).toBe(false)
})

test.each(["stop", "corrupt"])("Credits probe fails closed for %s state before active callback or network", async (kind) => {
  await writeFile(stateFile(directory, accountId), kind === "corrupt" ? "{invalid" : JSON.stringify({
    version: 1, aicodeCooldownUntil: 0, creditsUnavailableUntil: 0, accountStop: { reason: "TOS_VIOLATION", stoppedAt: start },
  }))
  let activeCalls = 0
  const result = await credits.createCreditsProbe(deps)({ ...session(), active: async () => { activeCalls++; return true } }).catch(() => false)
  expect(result).toBe(false)
  expect(activeCalls).toBe(0)
  expect(requests).toBe(0)
})

test("probe never publishes balance after supplied active callback reports a login replacement", async () => {
  let active = true
  deps.fetch = async () => { requests++; active = false; return Response.json({ availableCredits: [{ creditType: 1, creditAmount: 1200, minimumUsableCreditAmount: 100 }] }) }
  expect(await credits.createCreditsProbe(deps)({ ...session(), active: async () => active })).toBe(false)
  expect((await readState(directory, accountId)).quota).toBeUndefined()
  expect(requests).toBe(1)
})
