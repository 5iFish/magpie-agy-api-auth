import { expect, test } from "bun:test"
import { rm, rmdir } from "node:fs/promises"
import path from "node:path"
import { AICODE_API_VERSION, AICODE_BASE, CCPA_API_VERSION, CCPA_DAILY_BASE, STATE_DIR, TOKEN_ENDPOINT } from "../src/constants"
import { defaultDeps, userAgentOf, type Fetch } from "../src/deps"
import { AgyPlugin } from "../src/index"
import { optionSpecs, optionValue } from "../src/options"
import { stateFile, updateState } from "../src/storage/state"
import { accountId, cachedQuota, ccpaQuotaPath, ccpaSummaryPath, provider, quotaFixture, quotaPath } from "./fixtures/quota"

test("the host entry declares the two valid keys, defaults and localized words", async () => {
  const plugin = await AgyPlugin({ directory: "unused", client: {} })
  const definitions = plugin.auth.options
  expect(definitions).toEqual(optionSpecs())
  expect(Object.fromEntries(definitions.map((item) => [item.key, item.default]))).toEqual({
    "auto-poll-usage": true, "use-credits-fallback": false,
  })
  for (const item of definitions) {
    expect(item.key).toMatch(/^[a-z0-9_-]{1,40}$/)
    for (const locale of ["zh", "zh-TW"]) {
      expect(item.labels?.[locale]).toBeTruthy()
      expect(item.descriptions?.[locale]).toBeTruthy()
    }
  }
  const poll = definitions.find((item) => item.key === "auto-poll-usage")!
  expect(poll.placement).toBe("top")
  expect(poll.confirm).toBeTruthy()
  expect(poll.confirms?.zh).toBeTruthy()
  expect(poll.confirms?.["zh-TW"]).toBeTruthy()
})

test("optionValue reads live host booleans and only uses legacy or default values when missing", () => {
  const values: Record<string, unknown> = { "auto-poll-usage": false, autoPollUsage: true }
  const host = { option: (provider: string, key: string) => provider === "agy-cpa" ? values[key] : undefined }
  expect(optionValue(host, "auto-poll-usage", true)).toBe(false)
  delete values["auto-poll-usage"]
  expect(optionValue(host, "auto-poll-usage", false)).toBe(true)
  values.autoPollUsage = "false"
  expect(optionValue(host, "auto-poll-usage", true)).toBe(true)
  expect(optionValue({}, "auto-poll-usage", false)).toBe(false)
})

test("defaultDeps aligns with CPA USE_AICODE env (v1internal by default)", () => {
  const previous = process.env.USE_AICODE
  try {
    delete process.env.USE_AICODE
    expect(defaultDeps("unused").useAICode).toBe(false)
    process.env.USE_AICODE = "false"
    expect(defaultDeps("unused").useAICode).toBe(false)
    process.env.USE_AICODE = "true"
    expect(defaultDeps("unused").useAICode).toBe(true)
    process.env.USE_AICODE = "1"
    expect(defaultDeps("unused").useAICode).toBe(true)
  } finally {
    if (previous === undefined) delete process.env.USE_AICODE
    else process.env.USE_AICODE = previous
  }
})

test("neither package nor provider options can replace the configured endpoint or identity", async () => {
  const untrusted = { aicodeBaseURL: "https://redirect.invalid", ccpaBaseURL: "https://redirect.invalid", userAgent: "other-client" }
  const plugin = await AgyPlugin({ directory: "unused", client: {}, magpie: { options: () => untrusted } }, untrusted)
  const loader = await plugin.auth.loader(async () => undefined)
  expect(loader.baseURL).toBe("https://aicode.googleapis.com/v1alpha")
})

test.each([
  { label: "a longer package interval wins", minutes: 45, environment: "10", age: 20, polls: false },
  { label: "a shorter package interval wins", minutes: 15, environment: "45", age: 20, polls: true },
  { label: "zero package interval refreshes immediately", minutes: 0, environment: "45", age: 1, polls: true },
  { label: "a short package interval overrides a longer env interval", minutes: 1, environment: "45", age: 2, polls: true },
  { label: "a negative package interval clamps to zero", minutes: -5, environment: "45", age: 1, polls: true },
  { label: "a numeric string falls back to the environment", minutes: "60", environment: "10", age: 20, polls: true },
  { label: "a nonfinite number falls back to the environment", minutes: Infinity, environment: "45", age: 20, polls: false },
])("factory pollCooldownMinutes: $label", async ({ minutes, environment, age, polls }) => {
  const fixture = await quotaFixture()
  const directory = path.join(fixture.directory, STATE_DIR)
  const now = Date.now()
  fixture.setAuth({ expires: now + 3_600_000 })
  const nativeFetch = globalThis.fetch
  const urls = new Map([
    [TOKEN_ENDPOINT, fixture.deps.tokenURL],
    [`${AICODE_BASE}/${AICODE_API_VERSION}:fetchQuotaStatus`, new URL(quotaPath, fixture.deps.aicodeBase).href],
    [`${CCPA_DAILY_BASE}/${CCPA_API_VERSION}:retrieveUserQuota`, new URL(ccpaQuotaPath, fixture.deps.ccpaBase).href],
    [`${CCPA_DAILY_BASE}/${CCPA_API_VERSION}:retrieveUserQuotaSummary`, new URL(ccpaSummaryPath, fixture.deps.ccpaBase).href],
  ])
  const agents: (string | null)[] = []
  const route: Fetch = (input, init) => {
    const loopback = urls.get(input instanceof Request ? input.url : String(input))
    if (!loopback) throw new Error("Unexpected endpoint")
    agents.push(new Headers(init?.headers).get("User-Agent"))
    return nativeFetch(loopback, init)
  }
  const env = { AGY_CPA_POLL_COOLDOWN_MINUTES: environment, AGY_CPA_OAUTH_CLIENT_ID: "fixture-poll-client", AGY_CPA_OAUTH_CLIENT_SECRET: "" }
  const previous = Object.fromEntries(Object.keys(env).map((key) => [key, process.env[key]]))
  try {
    await updateState(directory, accountId, () => ({ quota: cachedQuota({ source: "ccpa", fetchedAt: now - age * 60_000 }) }))
    Object.assign(process.env, env)
    globalThis.fetch = Object.assign(route, { preconnect: () => {} })
    const plugin = await AgyPlugin({ directory: fixture.directory, client: fixture.client, magpie: {
      option: (id: string, key: string) => id === provider.id && key === "auto-poll-usage" ? true : undefined,
      options: () => ({ pollCooldownMinutes: 240 }),
    } }, { pollCooldownMinutes: minutes, aicodeBaseURL: "https://alternate.invalid", userAgent: "other-client" })
    const usage = await plugin.auth.usage(fixture.getAuth, provider)
    expect(usage.error).toBeUndefined()
    expect(fixture.hits).toEqual(polls ? [ccpaQuotaPath, ccpaSummaryPath] : [])
    expect(agents).toEqual(polls ? [userAgentOf(), userAgentOf()] : [])
  } finally {
    globalThis.fetch = nativeFetch
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(stateFile(directory, accountId), { force: true })
    await rmdir(directory)
    await fixture.dispose()
  }
})
