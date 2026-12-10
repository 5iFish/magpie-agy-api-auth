import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as files from "node:fs/promises"
import { mkdtemp, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { clearStoredAccountStop, emptyState, readState, stateFile, updateState } from "../src/storage/state"

const guardURL = new URL("../src/storage/account-guard.ts", import.meta.url).href
const guard = await import(guardURL).catch(() => undefined)
const owner = "guard@example.test"
const other = "other@example.test"
const now = 1_800_000_000_000
const errorInfo = "type.googleapis.com/google.rpc.ErrorInfo"
const denial = (reason = "TOS_VIOLATION") => JSON.stringify({ error: { details: [{ "@type": errorInfo, reason }] } })
let directory: string
let deps: { stateDir: string; now: () => number }

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-account-guard-"))
  deps = { stateDir: directory, now: () => now }
})
afterEach(async () => {
  await rm(stateFile(directory, owner), { force: true })
  await rm(stateFile(directory, other), { force: true })
  await rmdir(directory)
})

test("a trusted suspension persists across fresh imports and account casing, but not across accounts", async () => {
  expect(guard).toBeDefined()
  await guard.assertAccountActive(deps, owner)
  expect(await guard.recordAccountDenial(deps, owner, 200, denial())).toBe(true)
  expect((await readState(directory, owner)).accountStop).toEqual({ reason: "TOS_VIOLATION", stoppedAt: now })
  const restarted = await import(`${guardURL}?restart=${crypto.randomUUID()}`)
  await expect(restarted.assertAccountActive(deps, owner.toUpperCase())).rejects.toMatchObject({
    name: "AccountStoppedError", reason: "TOS_VIOLATION",
  })
  await restarted.assertAccountActive(deps, other)
  await updateState(directory, owner, () => ({ creditsUnavailableProject: "replacement-project", aicodeCooldownUntil: 0 }))
  await expect(restarted.assertAccountActive(deps, owner)).rejects.toBeInstanceOf(restarted.AccountStoppedError)
})

test("ordinary permission denials and untyped reasons do not permanently stop an account", async () => {
  expect(guard).toBeDefined()
  for (const body of [denial("PERMISSION_DENIED"), denial("PROJECT_DISABLED"), denial("INSUFFICIENT_CREDITS"),
    JSON.stringify({ error: { details: [{ reason: "TOS_VIOLATION" }] } }), "TOS_VIOLATION"]) {
    expect(await guard.recordAccountDenial(deps, owner, 403, body)).toBe(false)
  }
  await guard.assertAccountActive(deps, owner)
  expect(await readState(directory, owner)).toEqual(emptyState())
})

test("recording a denial stores only a canonical reason and never upstream raw data", async () => {
  expect(guard).toBeDefined()
  const body = JSON.stringify([{ candidates: [] }, { response: { error: { message: "private-body", details: [{
    "@type": errorInfo, reason: "ACCESS_TOKEN_EXPIRED", metadata: { service_suspended_enforcement_id: "private-enforcement", access_token: "private-value" },
  }] } } }])
  expect(await guard.recordAccountDenial(deps, owner, 401, body)).toBe(true)
  const state = await readFile(stateFile(directory, owner), "utf8")
  expect(JSON.parse(state).accountStop).toEqual({ reason: "SERVICE_SUSPENDED", stoppedAt: now })
  expect(state).not.toContain("private-")
  const failure = await guard.assertAccountActive(deps, owner).catch((error: unknown) => error)
  expect(String(failure)).not.toContain("private-")
  expect(String(failure)).not.toContain(directory)
})

test("explicit offline clearing removes only the stop and preserves cached account data", async () => {
  expect(guard).toBeDefined()
  await updateState(directory, owner, () => ({ creditsUnavailableUntil: 42, quotaResetRevision: 3 }))
  await guard.recordAccountDenial(deps, owner, 403, denial())
  await guard.clearAccountStop(deps, owner)
  await guard.assertAccountActive(deps, owner)
  expect(await readState(directory, owner)).toEqual({ ...emptyState(), creditsUnavailableUntil: 42, quotaResetRevision: 3 })
})

test("a late ordinary update cannot clear a concurrently recorded account refusal", async () => {
  expect(guard).toBeDefined()
  await Promise.all([
    guard.recordAccountDenial(deps, owner, 403, denial("ACCOUNT_DISABLED")),
    updateState(directory, owner, () => ({ ...emptyState(), accountStop: undefined, creditsUnavailableUntil: 42 })),
  ])
  await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ reason: "ACCOUNT_DISABLED" })
  expect((await readState(directory, owner)).creditsUnavailableUntil).toBe(42)
})

function interceptOwnerWrite(beforeRename: () => Promise<void>) {
  const rename = files.rename
  const targetFile = stateFile(directory, owner)
  return spyOn(files, "rename").mockImplementation(async (source, target) => {
    if (target === targetFile) await beforeRename()
    return rename(source, target)
  })
}

async function failWrite(): Promise<never> {
  throw Object.assign(new Error("private-write-failure"), { code: "ENOSPC" })
}

test("a failed stop write blocks normalized account and directory aliases, but not other accounts or directories", async () => {
  await updateState(directory, owner, () => ({ creditsUnavailableUntil: 42 }))
  const before = await readFile(stateFile(directory, owner), "utf8")
  const writing = interceptOwnerWrite(failWrite)
  try {
    await expect(guard.recordAccountDenial(deps, owner, 403, denial())).rejects.toMatchObject({
      name: "AccountStateUnavailableError", message: "Account state is unavailable. Network access is blocked.",
    })
  } finally { writing.mockRestore() }
  expect(await readFile(stateFile(directory, owner), "utf8")).toBe(before)

  const aliases = [directory, `${directory}${path.sep}.`, path.relative(process.cwd(), directory)]
  if (process.platform === "win32") aliases.push(directory.toUpperCase())
  for (const stateDir of aliases) {
    await expect(guard.assertAccountActive({ stateDir }, ` ${owner.toUpperCase()} `)).rejects.toMatchObject({
      name: "AccountStoppedError", reason: "TOS_VIOLATION",
    })
  }
  await guard.assertAccountActive(deps, other)
  await guard.assertAccountActive({ stateDir: path.join(directory, "independent-state") }, owner)
  await guard.clearAccountStop(deps, ` ${owner.toUpperCase()} `)
  await guard.assertAccountActive(deps, owner)
  expect(await readFile(stateFile(directory, owner), "utf8")).toBe(before)
})

test("a denial blocks admission before its stop write completes", async () => {
  await updateState(directory, owner, () => ({ creditsUnavailableUntil: 42 }))
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const writing = interceptOwnerWrite(async () => { started.resolve(); await resume.promise })
  const saving = guard.recordAccountDenial(deps, owner, 403, denial())
  try {
    await started.promise
    expect((await readState(directory, owner)).accountStop).toBeUndefined()
    await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ name: "AccountStoppedError" })
  } finally {
    resume.resolve()
    try { await saving } finally { writing.mockRestore() }
  }
})

test("a successful retry hands the stop to disk so an external clear releases admission", async () => {
  const writing = interceptOwnerWrite(failWrite)
  try {
    await expect(guard.recordAccountDenial(deps, owner, 403, denial())).rejects.toMatchObject({ name: "AccountStateUnavailableError" })
  } finally { writing.mockRestore() }
  await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ name: "AccountStoppedError" })
  await guard.recordAccountDenial(deps, ` ${owner.toUpperCase()} `, 403, denial())
  expect((await readState(directory, owner)).accountStop).toEqual({ reason: "TOS_VIOLATION", stoppedAt: now })
  // Bypass this guard's memory, as an explicit clear in another process would.
  await clearStoredAccountStop(directory, owner)
  await guard.assertAccountActive(deps, owner)
})

test("a failed explicit clear retains an unpersisted stop until clearing succeeds", async () => {
  await updateState(directory, owner, () => ({ creditsUnavailableUntil: 42 }))
  const writing = interceptOwnerWrite(failWrite)
  try {
    await expect(guard.recordAccountDenial(deps, owner, 403, denial())).rejects.toMatchObject({ name: "AccountStateUnavailableError" })
  } finally { writing.mockRestore() }
  const open = files.open
  const writeLock = `${path.resolve(stateFile(directory, owner))}.write-lock`
  const locking = spyOn(files, "open").mockImplementation(async (file, flags, mode) => {
    if (file === writeLock) return failWrite()
    return open(file, flags, mode)
  })
  try {
    await expect(guard.clearAccountStop(deps, owner)).rejects.toMatchObject({ name: "AccountStateUnavailableError" })
  } finally { locking.mockRestore() }
  expect((await readState(directory, owner)).accountStop).toBeUndefined()
  await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ name: "AccountStoppedError" })
  await guard.clearAccountStop(deps, owner)
  await guard.assertAccountActive(deps, owner)
})

test("a late successful stop write cannot discard a newer failed denial", async () => {
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let writes = 0
  const writing = interceptOwnerWrite(async () => {
    if (++writes > 1) return failWrite()
    started.resolve()
    await resume.promise
  })
  const first = guard.recordAccountDenial(deps, owner, 403, denial())
  try {
    await started.promise
    const second = guard.recordAccountDenial(deps, owner, 403, denial("ACCOUNT_DISABLED")).catch((error: unknown) => error)
    resume.resolve()
    await first
    expect(await second).toMatchObject({ name: "AccountStateUnavailableError" })
  } finally {
    resume.resolve()
    try { await first } finally { writing.mockRestore() }
  }
  // Bypass this guard's memory, as an explicit clear in another process would.
  await clearStoredAccountStop(directory, owner)
  await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ name: "AccountStoppedError", reason: "ACCOUNT_DISABLED" })
  await guard.clearAccountStop(deps, owner)
  await guard.assertAccountActive(deps, owner)
})

test("a successful clear cannot discard a denial received while clearing", async () => {
  await guard.recordAccountDenial(deps, owner, 403, denial())
  const started = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  let writes = 0
  const writing = interceptOwnerWrite(async () => {
    if (++writes > 1) return failWrite()
    started.resolve()
    await resume.promise
  })
  const clearing = guard.clearAccountStop(deps, owner)
  try {
    await started.promise
    const saving = guard.recordAccountDenial(deps, owner, 403, denial("ACCOUNT_DISABLED")).catch((error: unknown) => error)
    resume.resolve()
    await clearing
    expect(await saving).toMatchObject({ name: "AccountStateUnavailableError" })
  } finally {
    resume.resolve()
    try { await clearing } finally { writing.mockRestore() }
  }
  expect((await readState(directory, owner)).accountStop).toBeUndefined()
  await expect(guard.assertAccountActive(deps, owner)).rejects.toMatchObject({ name: "AccountStoppedError", reason: "ACCOUNT_DISABLED" })
  await guard.clearAccountStop(deps, owner)
  await guard.assertAccountActive(deps, owner)
})

test.each(["{private-broken", '{"version":2}', JSON.stringify({ ...emptyState(), accountStop: { reason: "private-body", stoppedAt: now } })])(
  "corrupt state blocks assertions, denial writes and explicit clear without overwriting the file (%s)", async (contents) => {
    expect(guard).toBeDefined()
    await writeFile(stateFile(directory, owner), contents)
    for (const operation of [() => guard.assertAccountActive(deps, owner),
      () => guard.recordAccountDenial(deps, owner, 403, denial()), () => guard.clearAccountStop(deps, owner)]) {
      await expect(operation()).rejects.toMatchObject({ name: "AccountStateUnavailableError",
        message: "Account state is unavailable. Network access is blocked." })
      expect(await readFile(stateFile(directory, owner), "utf8")).toBe(contents)
    }
  },
)
