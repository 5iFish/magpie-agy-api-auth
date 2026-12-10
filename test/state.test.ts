import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, readdir, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import * as storage from "../src/storage/state"
import {
  accountKeyOf,
  emptyState,
  lockLegacyRenewal,
  lockQuotaReset,
  readState,
  stateFile,
  updateState,
  writeState,
  type AccountState,
  type ModelCache,
  type QuotaSnapshot,
  type StoredCatalogModel,
} from "../src/storage/state"

const accountId = "a@b.com"
const filename = "fb98d44ad7501a95.json"
const unknownState: AccountState = {
  version: 1,
  aicodeCooldownUntil: 0,
  creditsUnavailableUntil: 0,
}
const sampleModel = {
  id: "sample",
  name: "Sample model",
  npm: "@example/sdk",
  reasoning: true,
  limit: { context: 131_072, output: 8192 },
  modalities: { input: ["text", "image"], output: ["text"] },
  variants: {
    budget: { thinkingLevel: "high" },
    effort: { reasoningEffort: "medium" },
  },
  free: false,
  tag: "sample-tag",
} satisfies StoredCatalogModel
const model: ModelCache = {
  models: { sample: sampleModel },
  modelEnums: { sample: "MODEL_SAMPLE" },
  reroutes: { legacy: "sample" },
  userTier: "sample-tier",
  experiences: { chat: "sample-experience" },
  fetchedAt: 100,
  source: "aicode",
}
const quota: QuotaSnapshot = {
  windows: [{
    name: "Sample window",
    used: null,
    resetsAt: "2026-12-09T00:00:00Z",
    span: 3600,
    models: ["sample"],
    family: "sample-family",
    pool: "sample-pool",
    display: "Sample quota",
  }],
  resets: [{
    resetId: "sample-reset",
    label: "Sample reset",
    expireTime: "2026-12-10T00:00:00Z",
    claimable: true,
    ineligibleReason: "",
    remainingCount: 1,
    bucketIds: ["sample-bucket"],
  }],
  creditAmount: 50,
  creditMin: 5,
  creditsUsable: true,
  plan: "sample-plan",
  fetchedAt: 100,
  creditsCheckedAt: 90,
  passiveExhaustedAt: 0,
}

let directory: string
let stateDir: string

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-state-"))
  stateDir = path.join(directory, "State")
})

afterEach(async () => {
  if ((await readdir(directory)).some((entry) => entry.toLowerCase() === "state")) {
    await rm(path.join(stateDir, filename), { force: true })
    await rmdir(stateDir)
  }
  await rmdir(directory)
})

test("readState leaves a missing state directory untouched", async () => {
  expect(await readState(stateDir, accountId)).toEqual(unknownState)
  expect(await readdir(directory)).toEqual([])
})

const unknownSnapshots = [
  ["invalid JSON", "{not json"],
  ["unsupported version", '{"version":2,"aicodeCooldownUntil":1234}'],
]

test.each(unknownSnapshots)("readState treats %s as unknown without replacing the file", async (_label, contents) => {
  await mkdir(stateDir)
  const file = stateFile(stateDir, accountId)
  await writeFile(file, contents)

  expect(await readState(stateDir, accountId)).toEqual(unknownState)
  expect(await readFile(file, "utf8")).toBe(contents)
})

test.each(unknownSnapshots)("updates cannot overwrite %s and erase a possible account stop", async (_label, contents) => {
  await mkdir(stateDir)
  const file = stateFile(stateDir, accountId)
  await writeFile(file, contents)
  let called = false
  await expect(updateState(stateDir, accountId, () => {
    called = true
    return { creditsUnavailableUntil: 42 }
  })).rejects.toThrow("Account state is unavailable. Network access is blocked.")
  expect(called).toBe(false)
  await expect(writeState(stateDir, accountId, emptyState())).rejects.toThrow("Account state is unavailable. Network access is blocked.")
  expect(await readFile(file, "utf8")).toBe(contents)
})

test("unexpected read errors are tolerated for reads but abort updates before the callback", async () => {
  const target = stateFile(stateDir, accountId)
  await mkdir(target, { recursive: true })
  try {
    const [readResult] = await Promise.allSettled([readFile(target, "utf8")])
    if (readResult.status !== "rejected") throw new Error("Expected reading a directory as a snapshot to fail")
    expect(readResult.reason.code).not.toBe("ENOENT")
    expect(await readState(stateDir, accountId)).toEqual(unknownState)

    let updaterCalls = 0
    const [updateResult] = await Promise.allSettled([
      updateState(stateDir, accountId, () => {
        updaterCalls++
        return { creditsUnavailableUntil: 42 }
      }),
    ])

    expect(updaterCalls).toBe(0)
    expect(updateResult).toMatchObject({ status: "rejected", reason: {
      message: "Account state is unavailable. Network access is blocked.",
    } })
    expect(await readdir(stateDir)).toEqual([filename])
  } finally {
    await rmdir(target)
  }
})

test("writeState replaces the account snapshot and leaves no temporary file", async () => {
  await writeState(stateDir, accountId, emptyState())
  const snapshot = { ...unknownState, model, quota, aicodeCooldownUntil: 1234 }
  await writeState(stateDir, accountId, snapshot)

  expect(await readState(stateDir, accountId)).toEqual(snapshot)
  expect(await readdir(stateDir)).toEqual([filename])
})

test("a normalized model retains every field after an unrelated quota patch", async () => {
  await writeState(stateDir, accountId, { ...unknownState, model })
  const storedModel: StoredCatalogModel | undefined = (await readState(stateDir, accountId)).model?.models.sample
  expect(storedModel).toEqual(sampleModel)

  await updateState(stateDir, accountId, () => ({ quota }))

  expect(await readState(stateDir, accountId)).toEqual({ ...unknownState, model, quota })
})

test("writeState preserves model and variant IDs even when they look like credential names", async () => {
  const models = {
    "redact-password": {
      ...sampleModel,
      id: "redact-password",
      variants: {
        "redact-password": { thinkingLevel: "high" },
        "x-api-key": { reasoningEffort: "medium" },
      },
    },
    password: { ...sampleModel, id: "password" },
  } satisfies ModelCache["models"]

  await writeState(stateDir, accountId, { ...unknownState, model: { ...model, models } })

  expect((await readState(stateDir, accountId)).model?.models).toEqual(models)
})

test("writeState retains a valid empty default variant", async () => {
  const variants = { ...sampleModel.variants, default: {} }
  const models = { sample: { ...sampleModel, variants } }
  await writeState(stateDir, accountId, { ...unknownState, model: { ...model, models } })

  expect((await readState(stateDir, accountId)).model?.models.sample.variants).toEqual(variants)
})

test("writeState removes its temporary file if replacement fails", async () => {
  const target = stateFile(stateDir, accountId)
  await mkdir(target, { recursive: true })
  try {
    await expect(writeState(stateDir, accountId, emptyState())).rejects.toThrow()
    expect(await readdir(stateDir)).toEqual([filename])
  } finally {
    await rmdir(target)
  }
})

test("the filename is the first 16 hex characters of the lowercase account hash", () => {
  expect(accountKeyOf("A@B.com")).toBe("fb98d44ad7501a95")
  expect(accountKeyOf(accountId)).toBe("fb98d44ad7501a95")
  expect(stateFile(stateDir, "A@B.com")).toBe(path.join(stateDir, filename))
})

test("writeState keeps only declared model fields, including in nested model options", async () => {
  const extraFields = { "x-api-key": "fixture-only", headers: { "x-api-key": "fixture-only" } }
  const mistakenState = {
    ...unknownState,
    oauthClientId: "dummy-client-id",
    oauthClientSecret: "dummy-client-secret",
    access_token: "dummy-access-token",
    refreshToken: "dummy-refresh-token",
    unrelatedField: "not part of AccountState",
    model: {
      ...model,
      ...extraFields,
      models: {
        sample: {
          ...sampleModel,
          ...extraFields,
          refresh_token: "dummy-nested-token",
          limit: { ...sampleModel.limit, ...extraFields },
          modalities: { ...sampleModel.modalities, ...extraFields },
          variants: { ...sampleModel.variants, budget: { ...sampleModel.variants.budget, ...extraFields } },
        },
      },
    },
  }

  await writeState(stateDir, accountId, mistakenState)

  const stored = JSON.parse(await readFile(stateFile(stateDir, accountId), "utf8"))
  expect(stored).toEqual({ ...unknownState, model })
})

test("writeState removes exact normalized credential names from all auxiliary maps", async () => {
  const mistaken = {
    ...unknownState,
    model: {
      ...model,
      experiences: {
        ...model.experiences,
        "chat-image.v2": "image-experience",
        "x-api-key": "fixture-only",
        X_GOOG_API_KEY: "fixture-only",
        Cookie: "fixture-only",
        invalid: { nested: "not a string" },
      },
      reroutes: {
        ...model.reroutes,
        "redact-password": "sample",
        "Set_Cookie": "fixture-only",
        "OAuth.refresh_token": "fixture-only",
        "X-Auth.Token": "fixture-only",
        invalid: ["sample"],
      },
      modelEnums: {
        ...model.modelEnums,
        "Proxy-Authorization": "fixture-only",
        oauthClientSecret: "fixture-only",
        "AGY/CPA.OAuth.Client_ID": "fixture-only",
        invalid: false,
      },
    },
  }

  await writeState(stateDir, accountId, mistaken as unknown as AccountState)

  const stored = JSON.parse(await readFile(stateFile(stateDir, accountId), "utf8"))
  expect(stored).toEqual({
    ...unknownState,
    model: {
      ...model,
      experiences: { ...model.experiences, "chat-image.v2": "image-experience" },
      reroutes: { ...model.reroutes, "redact-password": "sample" },
    },
  })
})

test("writeState projects quota and scalar fields without relying on a global key filter", async () => {
  const extraFields = { Cookie: "fixture-only", headers: { "Set-Cookie": "fixture-only" } }
  const expectedQuota: QuotaSnapshot = {
    ...quota,
    windows: quota.windows.map(({ display: _display, ...window }) => ({
      ...window,
      aside: false,
      credits: true,
      balance: 0,
      unit: "sample-unit",
    })),
  }
  const mistaken = {
    ...unknownState,
    model: { ...model, userTier: extraFields },
    quota: {
      ...expectedQuota,
      ...extraFields,
      windows: expectedQuota.windows.map((window) => ({ ...window, ...extraFields, display: extraFields })),
      resets: quota.resets.map((reset) => ({ ...reset, ...extraFields })),
    },
    aicodeCooldownUntil: extraFields,
    creditsUnavailableUntil: 42,
  }

  await writeState(stateDir, accountId, mistaken as unknown as AccountState)

  const stored = JSON.parse(await readFile(stateFile(stateDir, accountId), "utf8"))
  expect(stored).toEqual({ ...unknownState, quota: expectedQuota, creditsUnavailableUntil: 42 })
})

test("writeState drops incomplete models and rejects wrong types in model fields", async () => {
  const unexpectedObject = { "x-api-key": "fixture-only" }
  const { free: _free, tag: _tag, ...requiredFields } = sampleModel
  const wrongOptionalFields = {
    ...requiredFields,
    variants: {
      ...sampleModel.variants,
      budget: { thinkingLevel: unexpectedObject, reasoningEffort: "medium" },
      invalid: unexpectedObject,
      nonObject: "not a variant",
    },
    free: 1,
    tag: unexpectedObject,
  }
  const mistaken = {
    ...unknownState,
    model: {
      ...model,
      models: {
        sample: wrongOptionalFields,
        labelOnly: { label: "Not a catalog entry" },
        incomplete: { id: "incomplete", name: "Incomplete model" },
        badName: { ...requiredFields, name: unexpectedObject },
        badNpm: { ...requiredFields, npm: ["@example/sdk"] },
        badReasoning: { ...requiredFields, reasoning: "true" },
        badLimit: { ...requiredFields, limit: { context: 8192, output: unexpectedObject } },
        badModalities: { ...requiredFields, modalities: { input: ["text", unexpectedObject], output: ["text"] } },
        badVariants: { ...requiredFields, variants: "not a variants map" },
        nonObject: "not a model",
      },
    },
  }

  await writeState(stateDir, accountId, mistaken as unknown as AccountState)

  expect(await readState(stateDir, accountId)).toEqual({
    ...unknownState,
    model: {
      ...model,
      models: {
        sample: {
          ...requiredFields,
          variants: { ...sampleModel.variants, budget: { reasoningEffort: "medium" } },
        },
      },
    },
  })
})

test("concurrent updateState patches see prior updates and preserve model and quota", async () => {
  await writeState(stateDir, accountId, { ...unknownState, model, quota })

  await Promise.all([
    updateState(stateDir, "A@B.com", async () => {
      await Bun.sleep(25)
      return { aicodeCooldownUntil: 100 }
    }),
    updateState(stateDir, accountId, (state) => ({
      creditsUnavailableUntil: state.aicodeCooldownUntil + 100,
    })),
  ])

  expect(await readState(stateDir, accountId)).toEqual({
    ...unknownState,
    model,
    quota,
    aicodeCooldownUntil: 100,
    creditsUnavailableUntil: 200,
  })
})

test.skipIf(process.platform !== "win32")("Windows path aliases queue together without changing path casing", async () => {
  const alias = path.join(directory, "STATE")
  await writeState(stateDir, accountId, { ...unknownState, aicodeCooldownUntil: 10 })
  expect(await readState(alias, accountId)).toEqual({ ...unknownState, aicodeCooldownUntil: 10 })

  await Promise.all([
    updateState(stateDir, accountId, async () => {
      await Bun.sleep(50)
      return { aicodeCooldownUntil: 100 }
    }),
    updateState(alias, accountId, (state) => ({
      creditsUnavailableUntil: state.aicodeCooldownUntil + 1,
    })),
  ])

  expect(await readState(stateDir, accountId)).toEqual({
    ...unknownState,
    aicodeCooldownUntil: 100,
    creditsUnavailableUntil: 101,
  })
  expect(await readdir(directory)).toEqual(["State"])
})

test("a rejected updater does not prevent queued updates from writing", async () => {
  const failed = updateState(stateDir, accountId, () => {
    throw new Error("sample updater failure")
  })
  const queued = updateState(stateDir, accountId, () => ({ creditsUnavailableUntil: 42 }))

  await expect(failed).rejects.toThrow("sample updater failure")
  await queued
  expect(await readState(stateDir, accountId)).toEqual({ ...unknownState, creditsUnavailableUntil: 42 })
})

test("stale locks from dead same-host processes or expired remote hosts are automatically reclaimed", async () => {
  await mkdir(stateDir, { recursive: true })
  const base = path.resolve(stateFile(stateDir, accountId))
  const writeLock = `${base}.write-lock`
  const resetLock = `${base}.reset-lock`
  const renewLock = `${base}.renew-lock`
  // Dead PID on same host (omitted host matches local host) is immediately reclaimed.
  await writeFile(writeLock, JSON.stringify({ pid: 999_999_999, at: Date.now(), token: "dead-write" }))
  await writeState(stateDir, accountId, { ...unknownState, aicodeCooldownUntil: 77 })
  expect((await readState(stateDir, accountId)).aicodeCooldownUntil).toBe(77)

  // Aged lock from another host is reclaimed once past stale threshold.
  await writeFile(resetLock, JSON.stringify({ pid: 1, host: "other-pod", at: Date.now() - 300_000, token: "old-reset" }))
  const releaseReset = await lockQuotaReset(stateDir, accountId)
  expect(releaseReset).toBeDefined()
  // Live lock held by this process is NOT stolen.
  expect(await lockQuotaReset(stateDir, accountId)).toBeUndefined()
  await releaseReset!()

  await writeFile(renewLock, JSON.stringify({ pid: 1, host: "other-pod", at: Date.now() - 120_000, token: "old-renew" }))
  const releaseRenew = await lockLegacyRenewal(stateDir, accountId)
  await releaseRenew()
})

test("network state reads distinguish a missing file from corrupt or unsupported state", async () => {
  expect(storage.readStateForNetwork).toBeFunction()
  expect(await storage.readStateForNetwork(stateDir, accountId)).toEqual(unknownState)
  expect(await readdir(directory)).toEqual([])
  await mkdir(stateDir)
  for (const contents of ["{not json", '{"version":2}', "null", "[]", '{"version":1}',
    JSON.stringify({ ...unknownState, accountStop: { reason: "raw secret text", stoppedAt: 100 } }),
    JSON.stringify({ ...unknownState, accountStop: { reason: "TOS_VIOLATION", stoppedAt: -1 } }),
  ]) {
    await writeFile(stateFile(stateDir, accountId), contents)
    await expect(storage.readStateForNetwork(stateDir, accountId)).rejects.toThrow("Account state is unavailable. Network access is blocked.")
    expect(await readFile(stateFile(stateDir, accountId), "utf8")).toBe(contents)
  }
})

test("network state read errors are fixed and do not expose filesystem paths", async () => {
  expect(storage.readStateForNetwork).toBeFunction()
  const target = stateFile(stateDir, accountId)
  await mkdir(target, { recursive: true })
  try {
    await expect(storage.readStateForNetwork(stateDir, accountId)).rejects.toMatchObject({
      name: "AccountStateUnavailableError", message: "Account state is unavailable. Network access is blocked.",
    })
  } finally { await rmdir(target) }
})

test("account-stop projection keeps only an allowlisted reason and timestamp on disk and read", async () => {
  const accountStop = { reason: "SERVICE_SUSPENDED", stoppedAt: 100, rawBody: "private-response", token: "private-value" }
  await writeState(stateDir, accountId, { ...unknownState, accountStop } as AccountState)
  const expected = { reason: "SERVICE_SUSPENDED", stoppedAt: 100 }
  expect((await readState(stateDir, accountId)).accountStop).toEqual(expected)
  expect(JSON.parse(await readFile(stateFile(stateDir, accountId), "utf8")).accountStop).toEqual(expected)
  await writeFile(stateFile(stateDir, accountId), JSON.stringify({ ...unknownState, accountStop }))
  expect((await readState(stateDir, accountId)).accountStop).toEqual(expected)
  expect((await storage.readStateForNetwork(stateDir, accountId)).accountStop).toEqual(expected)
})

test.each(["PERMISSION_DENIED", "raw secret text"])("state writes reject non-account stop reason %s rather than persisting raw data", async (reason) => {
  await expect(writeState(stateDir, accountId, { ...unknownState, accountStop: { reason, stoppedAt: 100 } } as AccountState))
    .rejects.toThrow("Account state is unavailable. Network access is blocked.")
  expect(await readState(stateDir, accountId)).toEqual(unknownState)
})

test("stale cache replacements and late quota patches cannot erase an existing account stop", async () => {
  const accountStop = { reason: "ACCOUNT_DISABLED", stoppedAt: 100 }
  await writeState(stateDir, accountId, { ...unknownState, model, accountStop } as AccountState)
  await updateState(stateDir, accountId, () => ({ quota }))
  expect((await readState(stateDir, accountId)).accountStop).toEqual(accountStop)
  await writeState(stateDir, accountId, { ...unknownState, model, quota })
  expect((await readState(stateDir, accountId)).accountStop).toEqual(accountStop)
  await updateState(stateDir, accountId, () => ({ ...unknownState, accountStop: undefined }))
  expect((await readState(stateDir, accountId)).accountStop).toEqual(accountStop)
})

test("verified paid tier and per-variant output limits survive projection without trusting unknown tier sources", async () => {
  const catalog = { ...model, paidTierVerified: true, outputLimits: { sample: 1024, "sample-high": 32768, invalid: -1, infinite: Infinity,
    nested: { private: "not a limit" }, "access_token": 123 } }
  await writeState(stateDir, accountId, { ...unknownState, model: catalog } as AccountState)
  expect((await readState(stateDir, accountId)).model).toMatchObject({ paidTierVerified: true, outputLimits: { sample: 1024, "sample-high": 32768 } })
  expect((await readState(stateDir, accountId)).model?.outputLimits).toEqual({ sample: 1024, "sample-high": 32768 })
  await writeState(stateDir, accountId, { ...unknownState, model: { ...model, paidTierVerified: "true" } } as unknown as AccountState)
  expect((await readState(stateDir, accountId)).model?.paidTierVerified).toBeUndefined()
})

test("variantModels map persists cleanly through state projection", async () => {
  const withVariants: ModelCache = {
    ...model,
    variantModels: { sample: { low: "sample-low", high: "sample-high" } },
  }
  await writeState(stateDir, accountId, { ...unknownState, model: withVariants })
  expect((await readState(stateDir, accountId)).model?.variantModels).toEqual({
    sample: { low: "sample-low", high: "sample-high" },
  })
})
