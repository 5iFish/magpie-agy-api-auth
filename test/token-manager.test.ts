import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as files from "node:fs/promises"
import { mkdtemp, readdir, rm, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { setImmediate as nextTurn } from "node:timers/promises"
import { OAuthRequestError, type AuthOptions } from "../src/auth/token"
import {
  aicodeExpiresAt, createTokenManager, packRefresh, splitRefresh, TokenExpiredError, type StoredAuth,
} from "../src/auth/token-manager"
import { AICODE_SCOPE, AICODE_SCOPE_COOLDOWN_MS, TOKEN_SAFETY_WINDOW_MS } from "../src/constants"
import { type Deps, userAgentOf } from "../src/deps"
import { readState, stateFile, updateState } from "../src/storage/state"

const owner = "owner@example.test"
const other = "other@example.test"
const hidden = "fixture-must-not-echo"
const hourMs = 3_600_000
type TokenRequest = { form: URLSearchParams; headers: Headers; method: string; receivedAt: number }

let directory: string
let server: ReturnType<typeof Bun.serve>
let deps: Deps
let manager: ReturnType<typeof createTokenManager>
let requests: TokenRequest[]
let reply: (request: TokenRequest) => Response | Promise<Response>

function token(access: string, fields: Record<string, unknown> = {}) {
  return Response.json({ access_token: access, expires_in: 3600, ...fields })
}

function fixture(overrides: Partial<StoredAuth> = {}) {
  let auth: StoredAuth = {
    type: "oauth", accountId: owner, access: "stored-access", expires: Date.now() - 1,
    refresh: "stored-refresh|fixture-project", metadata: { projectId: "fixture-project" }, ...overrides,
  }
  const saved: StoredAuth[] = []
  const getAuth = async () => ({ ...auth })
  const save = async (updated: StoredAuth, expected: StoredAuth): Promise<boolean> => {
    if (expected.type !== auth.type || expected.accountId.toLowerCase() !== auth.accountId.toLowerCase() ||
        expected.refresh !== auth.refresh || expected.access !== auth.access || expected.expires !== auth.expires) {
      return false
    }
    saved.push(updated)
    auth = updated
    return true
  }
  return {
    getAuth, save, saved,
    replace: (patch: Partial<StoredAuth>) => { auth = { ...auth, ...patch } },
    broad: (options?: AuthOptions) => manager.broad(getAuth, save, options),
    aicode: (options?: AuthOptions) => manager.aicode(getAuth, save, auth.accountId, options),
  }
}

beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "agy-token-manager-"))
  requests = []
  reply = ({ form }) => form.has("scope") ? token("scoped", { scope: AICODE_SCOPE }) : token("renewed")
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    if (new URL(request.url).pathname !== "/token") return new Response(null, { status: 404 })
    const record = {
      form: new URLSearchParams(await request.text()), headers: request.headers, method: request.method, receivedAt: Date.now(),
    }
    requests.push(record)
    return reply(record)
  } })
  const tokenURL = new URL("token", server.url).href
  deps = {
    fetch: (input, init) => {
      if (String(input) !== tokenURL || init?.redirect !== "manual") throw new Error("Unexpected fixture request")
      return fetch(input, init)
    },
    now: Date.now, oauthClientId: "fixture-client", oauthClientSecret: "fixture-secret",
    authURL: server.url.href, tokenURL, userInfoURL: server.url.href,
    ccpaBase: server.url.origin, ccpaProdBase: server.url.origin, aicodeBase: server.url.origin,
    userAgent: userAgentOf("token-fixture"), stateDir: directory,
  }
  manager = createTokenManager(deps, directory)
})

afterEach(async () => {
  await server.stop(true)
  await rm(stateFile(directory, owner), { force: true })
  await rm(stateFile(directory, other), { force: true })
  await rmdir(directory)
})

test("the compatibility helpers round-trip packed and bare refresh credentials", () => {
  expect(splitRefresh(packRefresh("refresh", "project"))).toEqual({ refreshToken: "refresh", projectId: "project" })
  expect(packRefresh("refresh", "")).toBe("refresh")
  expect(splitRefresh("refresh")).toEqual({ refreshToken: "refresh", projectId: "" })
})

test("broad returns stored access outside the safety window without requesting or saving", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })

  expect(await auth.broad()).toBe("stored-access")
  expect(requests).toHaveLength(0)
  expect(auth.saved).toHaveLength(0)
  expect(await readdir(directory)).toEqual([])
})

test("concurrent broad calls for one verified account refresh once and save the rotated credential", async () => {
  const auth = fixture({ expires: Date.now() + TOKEN_SAFETY_WINDOW_MS })
  reply = async () => {
    await Bun.sleep(50)
    return token("new-access", { refresh_token: "rotated-refresh" })
  }
  const before = Date.now()
  const caseAlias = async () => ({ ...await auth.getAuth(), accountId: owner.toUpperCase() })

  expect(await Promise.all([auth.broad(), manager.broad(caseAlias, auth.save)])).toEqual(["new-access", "new-access"])
  expect(requests).toHaveLength(1)
  const [request] = requests
  expect(request.method).toBe("POST")
  expect(request.headers.get("user-agent")).not.toBe(deps.userAgent)
  expect(request.headers.get("connection")).not.toBe("close")
  expect(Object.fromEntries(request.form)).toEqual({
    client_id: "fixture-client", client_secret: "fixture-secret", grant_type: "refresh_token", refresh_token: "stored-refresh",
  })
  expect(auth.saved).toHaveLength(1)
  expect(auth.saved[0]).toMatchObject({
    type: "oauth", accountId: owner, access: "new-access", refresh: "rotated-refresh|fixture-project",
    metadata: { projectId: "fixture-project" },
  })
  expect(auth.saved[0].expires).toBeGreaterThanOrEqual(before + hourMs)
  expect(auth.saved[0].expires).toBeLessThanOrEqual(request.receivedAt + hourMs)
  expect(await auth.broad()).toBe("new-access")
  expect(requests).toHaveLength(1)
})

test("concurrent broad calls never share refresh results across verified accounts", async () => {
  const first = fixture()
  const second = fixture({ accountId: other, refresh: "other-refresh" })
  reply = ({ form }) => token(`access-for-${form.get("refresh_token")}`)

  expect(await Promise.all([first.broad(), second.broad()])).toEqual(["access-for-stored-refresh", "access-for-other-refresh"])
  expect(requests).toHaveLength(2)
  expect(first.saved[0].refresh).toBe("stored-refresh|fixture-project")
  expect(second.saved[0].refresh).toBe("other-refresh")
})

test.each([
  { error: "invalid_grant", error_description: "Token has been expired or revoked." },
  { error: "invalid_grant", error_description: " Refresh token revoked. " },
  { error: "invalid_grant", error_subtype: "invalid_rapt" },
  ...["invalid_client", "unauthorized_client", "invalid_rapt", "token_revoked", "refresh_token_revoked", "refresh_token_expired"].map((error) => ({ error })),
])("explicit terminal OAuth rejection signals expired in either token kind: %j", async (body) => {
  const auth = fixture()
  reply = () => Response.json(body, { status: 400 })

  for (const acquire of [auth.broad, auth.aicode]) {
    const error = await acquire().catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(TokenExpiredError)
    expect(error).toMatchObject({ signIn: "expired", kind: "invalid_grant", status: 400 })
    expect(String(error)).not.toContain("stored-refresh")
  }
  expect(requests).toHaveLength(2)
  expect(auth.saved).toEqual([])
  expect(await readdir(directory)).toEqual([])
})

test.each([
  ["invalid_request", 400, "denied", { error: "invalid_request", error_description: hidden }],
  ["generic invalid_grant", 400, "invalid_grant", { error: "invalid_grant", error_description: hidden }],
  ["quoted revocation diagnostic", 400, "invalid_grant", { error: "invalid_grant", error_description: 'diagnostic: "refresh token revoked"' }],
  ["terminal-shaped success status", 200, "denied", { error: "refresh_token_revoked" }],
  ["policy denial", 403, "denied", { error: { reason: "ACCOUNT_SUSPENDED", message: hidden } }],
  ["rate limit", 429, "transient", { error: hidden }],
  ["service error", 503, "transient", { error: "invalid_grant", error_description: hidden }],
  ["malformed lifetime", 200, "invalid_response", { access_token: hidden, expires_in: "not-a-lifetime" }],
  ["malformed scope", 200, "invalid_response", { access_token: hidden, expires_in: 3600, scope: [AICODE_SCOPE] }],
] as const)("%s (HTTP %i) surfaces as %s without expiry or fallback", async (_label, status, kind, body) => {
  const auth = fixture()
  reply = () => Response.json(body, { status })

  for (const acquire of [auth.broad, auth.aicode]) {
    const error = await acquire().catch((failure: unknown) => failure)
    expect(error).toBeInstanceOf(OAuthRequestError)
    expect(error).not.toBeInstanceOf(TokenExpiredError)
    expect(error).toMatchObject({ kind })
    expect(error).not.toHaveProperty("signIn")
    expect(String(error)).not.toContain(hidden)
  }
  expect(requests.map(({ form }) => form.get("scope"))).toEqual([null, AICODE_SCOPE])
  expect(auth.saved).toEqual([])
  expect(await readdir(directory)).toEqual([])
  reply = ({ form }) => form.has("scope") ? token("scoped", { scope: AICODE_SCOPE }) : token("renewed")
  expect(await auth.broad()).toBe("renewed")
  expect(await auth.aicode()).toEqual({ ok: true, token: "scoped" })
})

test.each([
  [400, { error: "invalid_scope" }],
  [403, { error: "insufficient_scope" }],
  [403, { error: { code: 403, details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT", domain: "googleapis.com" }] } }],
  [200, { error: { code: 7, status: "PERMISSION_DENIED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } }],
] as const)("explicit scope rejection at HTTP %i cools down one account for an hour", async (status, body) => {
  const auth = fixture()
  reply = () => Response.json(body, { status })
  const before = Date.now()
  const result = await auth.aicode()
  expect(result).toMatchObject({ ok: false, reason: "scope-missing" })
  const state = await readState(directory, owner)
  expect(state.aicodeCooldownUntil).toBeGreaterThanOrEqual(before + 3_600_000)
  expect(await auth.aicode()).toEqual({ ok: false, reason: "cooldown", until: state.aicodeCooldownUntil })
  expect(requests).toHaveLength(1)
  expect(auth.saved).toEqual([])
})

test("AICode cache entries within the five-minute safety window are not reused", async () => {
  const auth = fixture()
  let now = Date.now()
  deps.now = () => now
  reply = () => token(`scoped-${requests.length}`, { scope: AICODE_SCOPE })
  const first = await auth.aicode()
  now += 3_600_000 - 300_000
  const second = await auth.aicode()
  expect(first.ok && second.ok && first.token !== second.token).toBe(true)
  expect(requests).toHaveLength(2)
})

test("short freshly minted AICode tokens are usable once but never cached", async () => {
  const auth = fixture()
  reply = () => token(`scoped-${requests.length}`, { scope: AICODE_SCOPE, expires_in: 60 })
  expect((await auth.aicode()).ok).toBe(true)
  expect((await auth.aicode()).ok).toBe(true)
  expect(requests).toHaveLength(2)
})

test("a malformed stored refresh is not an upstream invalid_grant", async () => {
  const auth = fixture({ refresh: "|fixture-project" })

  await expect(auth.broad()).rejects.toMatchObject({ kind: "invalid_response" })
  await expect(auth.aicode()).rejects.toMatchObject({ kind: "invalid_response" })
  expect(requests).toEqual([])
})

test("exact AICode scope is shared once per account and neither token field is persisted", async () => {
  const auth = fixture()
  const second = fixture({ accountId: other, refresh: "other-refresh" })
  reply = ({ form }) => token(`scoped-for-${form.get("refresh_token")}`, { scope: AICODE_SCOPE, refresh_token: "scoped-rotation" })
  const result = { ok: true, token: "scoped-for-stored-refresh" }

  expect(await Promise.all([auth.aicode(), auth.aicode(), second.aicode()])).toEqual([
    result, result, { ok: true, token: "scoped-for-other-refresh" },
  ])
  expect(await auth.aicode()).toEqual(result)
  expect(requests).toHaveLength(2)
  expect(requests.every(({ form }) => form.get("scope") === AICODE_SCOPE)).toBe(true)
  expect(auth.saved).toEqual([])
  expect(second.saved).toEqual([])
  expect(await readdir(directory)).toEqual([])

  const cold = createTokenManager(deps, directory)
  expect(await cold.aicode(auth.getAuth, auth.save, owner)).toEqual(result)
  expect(requests).toHaveLength(3)
  expect((await auth.getAuth()).refresh).toBe("stored-refresh|fixture-project")
})

test.each([
  ["absent", {}],
  ["different", { scope: "different-scope" }],
  ["multiple", { scope: `${AICODE_SCOPE} other-scope` }],
  ["not exact", { scope: `${AICODE_SCOPE} ` }],
] as const)("a successful grant with %s scope stores only a one-hour cooldown", async (_label, scope) => {
  const auth = fixture()
  const creditsUnavailableUntil = Date.now() + 10_000
  reply = async () => {
    await updateState(directory, owner, () => ({ creditsUnavailableUntil }))
    return token("not-narrow", scope)
  }
  const before = Date.now()

  const result = await auth.aicode()
  expect(result).toMatchObject({ ok: false, reason: "scope-missing" })
  if (result.ok) throw new Error("Expected missing AICode scope")
  expect(result.until).toBeGreaterThanOrEqual(before + AICODE_SCOPE_COOLDOWN_MS)
  expect(result.until).toBeLessThanOrEqual(Date.now() + AICODE_SCOPE_COOLDOWN_MS)
  expect(await readState(directory, owner)).toEqual({ version: 1, aicodeCooldownUntil: result.until, creditsUnavailableUntil })
  expect(auth.saved).toEqual([])
})

test("a persisted cooldown is account scoped and bypasses the token endpoint", async () => {
  const auth = fixture()
  const second = fixture({ accountId: other, refresh: "other-refresh" })
  const until = Date.now() + hourMs
  await updateState(directory, owner, () => ({ aicodeCooldownUntil: until }))

  expect(await auth.aicode()).toEqual({ ok: false, reason: "cooldown", until })
  manager.invalidate(owner, "aicode")
  expect(await auth.aicode()).toEqual({ ok: false, reason: "cooldown", until })
  expect(requests).toEqual([])
  expect(await second.aicode()).toEqual({ ok: true, token: "scoped" })
  expect(requests[0].form.get("refresh_token")).toBe("other-refresh")
})

test("the AICode cache deadline is capped at 24 hours from request start and never extended", () => {
  const requestedAt = Date.now()

  expect(aicodeExpiresAt(requestedAt, requestedAt + 72 * hourMs)).toBe(requestedAt + 24 * hourMs)
  expect(aicodeExpiresAt(requestedAt, requestedAt + hourMs)).toBe(requestedAt + hourMs)
})

test("elapsed request time counts against the AICode token lifetime", async () => {
  const auth = fixture()
  reply = async () => {
    await Bun.sleep(150)
    return token("already-expired", { scope: AICODE_SCOPE, expires_in: 0.05 })
  }

  await expect(auth.aicode()).rejects.toMatchObject({ kind: "invalid_response" })
  expect(await readdir(directory)).toEqual([])
  reply = () => token("usable", { scope: AICODE_SCOPE })
  expect(await auth.aicode()).toEqual({ ok: true, token: "usable" })
  expect(requests).toHaveLength(2)
})

test("elapsed AICode cache entries refresh only on the next live call", async () => {
  const auth = fixture()
  reply = () => token(`short-scope-${requests.length}`, { scope: AICODE_SCOPE, expires_in: 1 })

  expect(await auth.aicode()).toEqual({ ok: true, token: "short-scope-1" })
  await Bun.sleep(1050)
  expect(requests).toHaveLength(1)
  expect(await auth.aicode()).toEqual({ ok: true, token: "short-scope-2" })
  expect(requests).toHaveLength(2)
})

test("a requested account must match the verified account before reading cached tokens", async () => {
  const auth = fixture()
  const second = fixture({ accountId: other })
  await second.aicode()

  await expect(manager.aicode(auth.getAuth, auth.save, other)).rejects.toMatchObject({ kind: "denied" })
  expect(requests).toHaveLength(1)
})

test("a replacement login cannot use scoped access from a previous login with the same refresh credential", async () => {
  const auth = fixture()
  reply = () => token(`scoped-${requests.length}`, { scope: AICODE_SCOPE })
  expect(await auth.aicode()).toEqual({ ok: true, token: "scoped-1" })

  auth.replace({ access: "signed-in-again", expires: Date.now() + hourMs })

  expect(await auth.aicode()).toEqual({ ok: true, token: "scoped-2" })
  expect(requests).toHaveLength(2)
})

test("a replacement login checks scope again without inheriting the old login's cooldown", async () => {
  const auth = fixture()
  reply = () => token("no-scope")
  expect(await auth.aicode()).toMatchObject({ ok: false, reason: "scope-missing" })
  expect((await readState(directory, owner)).aicodeCooldownUntil).toBeGreaterThan(Date.now())
  await updateState(directory, other, () => ({ aicodeCooldownUntil: 42 }))

  auth.replace({ refresh: "replacement-refresh|new-project" })
  reply = () => Response.json({ error: "access_denied" }, { status: 403 })
  await expect(auth.aicode()).rejects.toMatchObject({ kind: "denied" })
  expect(requests[1].form.get("refresh_token")).toBe("replacement-refresh")
  expect((await readState(directory, owner)).aicodeCooldownUntil).toBe(0)
  expect((await readState(directory, other)).aicodeCooldownUntil).toBe(42)
})

test.each(["rotated result", "invalid_grant"])("an old broad flight's %s cannot affect a new login", async (outcome) => {
  const auth = fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  reply = async () => {
    started.resolve()
    await release.promise
    return outcome === "invalid_grant" ? Response.json({ error: "invalid_grant" }, { status: 400 })
      : token("old-result", { refresh_token: "old-rotation" })
  }
  const pending = auth.broad().catch((failure: unknown) => failure)

  try {
    await started.promise
    auth.replace({ access: "new-login", refresh: "new-refresh", expires: Date.now() + hourMs })
  } finally {
    release.resolve()
  }

  expect(await pending).toMatchObject({ kind: "denied" })
  expect(await pending).not.toHaveProperty("signIn")
  expect(await auth.broad()).toBe("new-login")
  expect(auth.saved).toEqual([])
  expect(requests).toHaveLength(1)
})

test("an old scoped response cannot set cooldown for a replacement login", async () => {
  const auth = fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  reply = async ({ form }) => {
    if (form.get("refresh_token") === "replacement") return token("replacement-scope", { scope: AICODE_SCOPE })
    started.resolve()
    await release.promise
    return token("old-no-scope")
  }
  const pending = auth.aicode().catch((failure: unknown) => failure)

  try {
    await started.promise
    auth.replace({ refresh: "replacement" })
    expect(await auth.aicode()).toEqual({ ok: true, token: "replacement-scope" })
  } finally {
    release.resolve()
  }

  expect(await pending).toMatchObject({ kind: "denied" })
  expect((await readState(directory, owner)).aicodeCooldownUntil).toBe(0)
  expect(await auth.aicode()).toEqual({ ok: true, token: "replacement-scope" })
  expect(requests).toHaveLength(2)
})

test("scoped minting waits for an active broad rotation and uses the saved raw refresh", async () => {
  const auth = fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  reply = async ({ form }) => {
    if (form.has("scope")) return token(`scope-for-${form.get("refresh_token")}`, { scope: AICODE_SCOPE })
    started.resolve()
    await release.promise
    return token("renewed", { refresh_token: "rotated-refresh" })
  }
  const broad = auth.broad()
  await started.promise
  const scoped = auth.aicode()
  release.resolve()

  expect(await broad).toBe("renewed")
  expect(await scoped).toEqual({ ok: true, token: "scope-for-rotated-refresh" })
  expect((await auth.getAuth()).refresh).toBe("rotated-refresh|fixture-project")
  expect(requests).toHaveLength(2)
})

test.each([
  ["invalid_grant", () => Response.json({ error: "invalid_grant" }, { status: 400 })],
  ["exact scope", () => token("superseded-scoped", { scope: AICODE_SCOPE })],
  ["missing scope", () => token("superseded-no-scope")],
  ["different scope", () => token("superseded-other-scope", { scope: "other-scope" })],
] as const)("a scoped response with %s cannot affect the rotated login", async (_label, scopedReply) => {
  const auth = fixture()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  reply = async ({ form }) => {
    if (!form.has("scope")) return token("renewed", { refresh_token: "rotated-refresh" })
    started.resolve()
    await release.promise
    return scopedReply()
  }
  const scoped = auth.aicode().catch((failure: unknown) => failure)

  try {
    await started.promise
    expect(await auth.broad()).toBe("renewed")
  } finally {
    release.resolve()
  }

  expect(await scoped).toMatchObject({ kind: "denied" })
  expect(await scoped).not.toHaveProperty("signIn")
  expect((await auth.getAuth()).refresh).toBe("rotated-refresh|fixture-project")
  expect(await readdir(directory)).toEqual([])
  expect(requests).toHaveLength(2)
})

test("scope-missing cannot start cooldown if refresh rotates while the state write is queued", async () => {
  const auth = fixture()
  const stateStarted = Promise.withResolvers<void>()
  const releaseState = Promise.withResolvers<void>()
  const checkedResponse = Promise.withResolvers<void>()
  const creditsUnavailableUntil = Date.now() + 1000
  const stateWrite = updateState(directory, owner, async () => {
    stateStarted.resolve()
    await releaseState.promise
    return { creditsUnavailableUntil }
  })
  reply = ({ form }) => form.has("scope") ? token("no-exact-scope")
    : token("renewed", { refresh_token: "rotated-refresh" })
  const getAuth = async () => {
    const current = await auth.getAuth()
    if (requests.some(({ form }) => form.has("scope"))) checkedResponse.resolve()
    return current
  }
  const scoped = manager.aicode(getAuth, auth.save, owner).catch((failure: unknown) => failure)

  try {
    await Promise.all([stateStarted.promise, checkedResponse.promise])
    expect(await auth.broad()).toBe("renewed")
  } finally {
    releaseState.resolve()
  }

  await stateWrite
  expect(await scoped).toMatchObject({ kind: "denied" })
  expect(await readState(directory, owner)).toEqual({ version: 1, aicodeCooldownUntil: 0, creditsUnavailableUntil })
  expect(requests).toHaveLength(2)
})

function deferOwnerRename() {
  const renameStarted = Promise.withResolvers<void>()
  const resumeRename = Promise.withResolvers<void>()
  const ownerState = stateFile(directory, owner)
  const rename = files.rename
  const deferredRename = spyOn(files, "rename").mockImplementation(async (source, target) => {
    if (target === ownerState) {
      renameStarted.resolve()
      await resumeRename.promise
    }
    await rename(source, target)
  })
  return {
    started: renameStarted.promise, resume: resumeRename.resolve,
    restore: () => {
      resumeRename.resolve()
      deferredRename.mockRestore()
    },
  }
}

test("a scoped cooldown rename and broad rotation serialize only their account commits", async () => {
  const auth = fixture()
  const independent = fixture({ accountId: other, refresh: "other-refresh" })
  const rename = deferOwnerRename()
  const broadResponseRead = Promise.withResolvers<void>()
  reply = ({ form }) => {
    if (form.has("scope")) return token("no-exact-scope")
    if (form.get("refresh_token") === "other-refresh") return token("other-renewed")
    return token("owner-renewed", { refresh_token: "rotated-refresh" })
  }
  const getBroadAuth = async () => {
    const current = await auth.getAuth()
    if (requests.some(({ form }) => !form.has("scope") && form.get("refresh_token") === "stored-refresh")) {
      broadResponseRead.resolve()
    }
    return current
  }
  const scoped = auth.aicode().catch((failure: unknown) => failure)

  try {
    await rename.started
    const broad = manager.broad(getBroadAuth, auth.save).catch((failure: unknown) => failure)
    await broadResponseRead.promise
    const otherAccess = await independent.broad()
    const committedBeforeRename = auth.saved.length
    rename.resume()
    const [scopedResult, broadAccess] = await Promise.all([scoped, broad])

    expect(otherAccess).toBe("other-renewed")
    expect(committedBeforeRename).toBe(0)
    expect(scopedResult).toMatchObject({ ok: false, reason: "scope-missing" })
    expect(broadAccess).toBe("owner-renewed")
    const { aicodeCooldownUntil } = await readState(directory, owner)
    expect(aicodeCooldownUntil).toBeGreaterThan(Date.now())
    expect(await auth.aicode()).toEqual({ ok: false, reason: "cooldown", until: aicodeCooldownUntil })
    expect(requests).toHaveLength(3)
  } finally {
    rename.restore()
  }
})

test("an accepted broad rotation survives cancellation of its last waiter while the cooldown rename is blocked", async () => {
  const auth = fixture()
  const expected = await auth.getAuth()
  const rename = deferOwnerRename()
  const controller = new AbortController()
  const responseRead = Promise.withResolvers<void>()
  const compared: StoredAuth[] = []
  let rotated = false
  reply = ({ form }) => {
    if (form.has("scope")) return token("no-exact-scope")
    if (rotated) return Response.json({ error: "invalid_grant" }, { status: 400 })
    rotated = true
    return token("accepted-access", { refresh_token: "rotated-refresh" })
  }
  const getAuth = async () => {
    const snapshot = await auth.getAuth()
    if (rotated) responseRead.resolve()
    return snapshot
  }
  const compareAndSave = async (next: StoredAuth, previous: StoredAuth) => {
    compared.push(previous)
    return auth.save(next, previous)
  }
  const scoped = auth.aicode().catch((failure: unknown) => failure)

  try {
    await rename.started
    const cancelled = manager.broad(getAuth, compareAndSave, { signal: controller.signal }).catch((failure: unknown) => failure)
    await responseRead.promise
    await nextTurn()
    controller.abort()
    expect(await cancelled).toMatchObject({ kind: "aborted" })
    expect(auth.saved).toEqual([])

    const joined = auth.broad().catch((failure: unknown) => failure)
    await nextTurn()
    rename.resume()
    const [scopedResult, access] = await Promise.all([scoped, joined])

    expect(scopedResult).toMatchObject({ ok: false, reason: "scope-missing" })
    expect(access).toBe("accepted-access")
    expect(compared).toEqual([expected])
    expect(auth.saved).toHaveLength(1)
    expect((await auth.getAuth()).refresh).toBe("rotated-refresh|fixture-project")
    expect(await auth.broad()).toBe("accepted-access")
    expect(requests.filter(({ form }) => !form.has("scope")).map(({ form }) => form.get("refresh_token"))).toEqual(["stored-refresh"])
  } finally {
    rename.restore()
  }
})

test("compare-and-save rejects a broad result if the host replaces the login while saving is blocked", async () => {
  const auth = fixture()
  const original = await auth.getAuth()
  const saveStarted = Promise.withResolvers<StoredAuth>()
  const releaseSave = Promise.withResolvers<void>()
  reply = () => token("obsolete-result", { refresh_token: "obsolete-rotation" })
  const pending = manager.broad(auth.getAuth, async (next: StoredAuth, expected: StoredAuth) => {
    saveStarted.resolve(expected)
    await releaseSave.promise
    return auth.save(next, expected)
  }).catch((failure: unknown) => failure)

  const replacement = { ...original, access: "replacement-access", refresh: "replacement-refresh", expires: Date.now() + hourMs }
  const expected = await saveStarted.promise
  try {
    auth.replace(replacement)
  } finally {
    releaseSave.resolve()
  }

  const result = await pending
  expect(result).toMatchObject({ kind: "denied" })
  expect(result).not.toHaveProperty("signIn")
  expect(expected).toEqual(original)
  expect(await auth.getAuth()).toEqual(replacement)
  expect(await auth.broad()).toBe(replacement.access)
  expect(auth.saved).toEqual([])
  expect(requests).toHaveLength(1)
})

test("a delayed read of a replaced login cannot return old access or split the new flight", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  const readStarted = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  const newRequest = Promise.withResolvers<void>()
  const releaseRequest = Promise.withResolvers<void>()
  reply = async () => {
    newRequest.resolve()
    await releaseRequest.promise
    return token("replacement-renewed")
  }
  expect(await auth.broad()).toBe("stored-access")
  const delayed = manager.broad(async () => {
    const captured = await auth.getAuth()
    readStarted.resolve()
    await releaseRead.promise
    return captured
  }, auth.save).catch((failure: unknown) => failure)

  await readStarted.promise
  auth.replace({ access: "new-stored", refresh: "new-refresh", expires: Date.now() - 1 })
  const current = auth.broad().catch((failure: unknown) => failure)
  await newRequest.promise
  releaseRead.resolve()
  const stale = await delayed
  const joined = auth.broad().catch((failure: unknown) => failure)
  releaseRequest.resolve()
  const results = await Promise.all([current, joined])

  expect(stale).toMatchObject({ kind: "denied" })
  expect(results).toEqual(["replacement-renewed", "replacement-renewed"])
  expect(requests).toHaveLength(1)
  expect(auth.saved).toHaveLength(1)
})

test("a delayed read started second cannot undo a replacement observed while it was pending", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  const firstRead = Promise.withResolvers<void>()
  const secondRead = Promise.withResolvers<void>()
  const resumeFirst = Promise.withResolvers<void>()
  const resumeSecond = Promise.withResolvers<void>()
  await auth.broad()
  const live = manager.broad(async () => {
    firstRead.resolve()
    await resumeFirst.promise
    return auth.getAuth()
  }, auth.save).catch((failure: unknown) => failure)
  await firstRead.promise

  const delayed = manager.broad(async () => {
    const previous = await auth.getAuth()
    secondRead.resolve()
    await resumeSecond.promise
    return previous
  }, auth.save).catch((failure: unknown) => failure)
  await secondRead.promise
  auth.replace({ access: "latest-login-access", refresh: "latest-login-refresh" })
  resumeFirst.resolve()
  const current = await live
  resumeSecond.resolve()

  expect(current).toBe("latest-login-access")
  expect(await delayed).toMatchObject({ kind: "denied" })
  expect(requests).toHaveLength(0)
})

test("an old observation started during save cannot reinstate the pre-rotation login", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  const saveStarted = Promise.withResolvers<void>()
  const releaseSave = Promise.withResolvers<void>()
  const readStarted = Promise.withResolvers<void>()
  const releaseRead = Promise.withResolvers<void>()
  reply = () => token("renewed", { refresh_token: "rotated-refresh" })
  await auth.broad()
  manager.invalidate(owner, "broad", "stored-access")
  const rotating = manager.broad(auth.getAuth, async (next, expected) => {
    saveStarted.resolve()
    await releaseSave.promise
    return auth.save(next, expected)
  }).catch((failure: unknown) => failure)

  await saveStarted.promise
  const delayed = manager.broad(async () => {
    const captured = await auth.getAuth()
    readStarted.resolve()
    await releaseRead.promise
    return captured
  }, auth.save).catch((failure: unknown) => failure)
  await readStarted.promise
  releaseSave.resolve()
  const rotated = await rotating
  releaseRead.resolve()

  expect(await delayed).toMatchObject({ kind: "denied" })
  expect(rotated).toBe("renewed")
  expect(await auth.broad()).toBe("renewed")
  expect(requests).toHaveLength(1)
})

test("broad keeps a saved rotation but never returns access that expired while saving", async () => {
  const auth = fixture()
  const saveStarted = Promise.withResolvers<number>()
  const releaseSave = Promise.withResolvers<void>()
  reply = () => token("short-lived-access", { refresh_token: "short-lived-rotation", expires_in: 1 })
  const pending = manager.broad(auth.getAuth, async (next, expected) => {
    saveStarted.resolve(next.expires)
    await releaseSave.promise
    return auth.save(next, expected)
  }).catch((failure: unknown) => failure)

  const expires = await saveStarted.promise
  try {
    await Bun.sleep(Math.max(0, expires - Date.now() + 25))
  } finally {
    releaseSave.resolve()
  }

  const result = await pending
  expect(result).toMatchObject({ kind: "invalid_response" })
  expect(result).not.toHaveProperty("signIn")
  expect(auth.saved).toHaveLength(1)
  expect((await auth.getAuth()).refresh).toBe("short-lived-rotation|fixture-project")
  reply = () => token("next-usable-access")
  expect(await auth.broad()).toBe("next-usable-access")
  expect(requests[1].form.get("refresh_token")).toBe("short-lived-rotation")
  expect(requests).toHaveLength(2)
})

test("matching-token broad invalidation forces one shared refresh and keeps other tokens", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  const second = fixture({ accountId: other, access: "other-access", expires: Date.now() + hourMs })
  reply = ({ form }) => form.has("scope") ? token(`scoped-${requests.length}`, { scope: AICODE_SCOPE })
    : token("renewed", { refresh_token: "rotated-refresh" })
  await auth.broad()
  await second.broad()
  await auth.aicode()
  await second.aicode()
  manager.invalidate(owner, "broad", "unrelated-token")
  expect(await auth.broad()).toBe("stored-access")
  manager.invalidate(owner.toUpperCase(), "broad", "stored-access")
  manager.invalidate(owner, "broad", "stored-access")

  expect(await Promise.all([auth.broad(), auth.broad()])).toEqual(["renewed", "renewed"])
  manager.invalidate(owner, "broad", "stored-access")
  expect(await auth.broad()).toBe("renewed")
  expect(await auth.aicode()).toEqual({ ok: true, token: "scoped-1" })
  expect(await second.broad()).toBe("other-access")
  expect(await second.aicode()).toEqual({ ok: true, token: "scoped-2" })
  expect(requests).toHaveLength(3)
  expect(auth.saved).toHaveLength(1)
})

test("matching-token scoped invalidation refreshes only that account and ignores a late old-token failure", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  const second = fixture({ accountId: other })
  reply = () => token(`scoped-${requests.length}`, { scope: AICODE_SCOPE })
  await auth.broad()
  await auth.aicode()
  await second.aicode()
  manager.invalidate(owner, "aicode", "scoped-1")

  expect(await Promise.all([auth.aicode(), auth.aicode()])).toEqual([
    { ok: true, token: "scoped-3" }, { ok: true, token: "scoped-3" },
  ])
  manager.invalidate(owner, "aicode", "scoped-1")
  expect(await auth.aicode()).toEqual({ ok: true, token: "scoped-3" })
  expect(await second.aicode()).toEqual({ ok: true, token: "scoped-2" })
  expect(await auth.broad()).toBe("stored-access")
  expect(requests).toHaveLength(3)
  expect(auth.saved).toEqual([])
})

test("broad invalidation without a token does not follow a replacement login", async () => {
  const auth = fixture({ expires: Date.now() + hourMs })
  await auth.broad()
  manager.invalidate(owner, "broad")
  auth.replace({ refresh: "new-login-refresh" })

  expect(await auth.broad()).toBe("stored-access")
  expect(requests).toEqual([])
})

test("aborting one waiter does not cancel the same verified account's shared refresh", async () => {
  const auth = fixture()
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  reply = async () => {
    started.resolve()
    await release.promise
    return token("renewed")
  }
  const cancelled = auth.broad({ signal: controller.signal }).catch((failure: unknown) => failure)
  const active = auth.broad()

  try {
    await started.promise
    controller.abort(new Error(hidden))
    const error = await cancelled
    expect(error).toMatchObject({ kind: "aborted" })
    expect(String(error)).not.toContain(hidden)
  } finally {
    release.resolve()
  }

  expect(await active).toBe("renewed")
  expect(requests).toHaveLength(1)
})

test("a started broad exchange preserves its rotation when its only waiter cancels during body reading", async () => {
  const auth = fixture()
  const bodyStarted = Promise.withResolvers<void>()
  const releaseBody = Promise.withResolvers<void>()
  const controller = new AbortController()
  const signals: AbortSignal[] = []
  let exchanges = 0
  deps.fetch = async (_input, init) => {
    exchanges++
    signals.push(init!.signal!)
    const response = token("renewed", { refresh_token: "new-rotation" })
    response.json = async () => {
      bodyStarted.resolve()
      await releaseBody.promise
      return { access_token: "renewed", refresh_token: "new-rotation", expires_in: 3600 }
    }
    return response
  }
  const abandoned = auth.broad({ signal: controller.signal }).catch((error) => error)
  await bodyStarted.promise
  controller.abort()
  expect(await abandoned).toMatchObject({ kind: "aborted" })
  releaseBody.resolve()
  await nextTurn()
  const access = await auth.broad()
  expect(access).toBe("renewed")
  expect(signals[0].aborted).toBe(false)
  expect(exchanges).toBe(1)
  expect(auth.saved).toHaveLength(1)
  expect((await auth.getAuth()).refresh).toBe("new-rotation|fixture-project")
})

test("broad acquisition has one thirty-second deadline covering the response body", async () => {
  const auth = fixture()
  const timeout = AbortSignal.timeout.bind(AbortSignal)
  const deadlines: number[] = []
  const timed = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    deadlines.push(ms)
    return timeout(20)
  })
  const controller = new AbortController()
  const safety = setTimeout(() => controller.abort(), 200)
  deps.fetch = async (_input, init) => {
    const response = token("unused")
    response.json = () => new Promise((_resolve, reject) => {
      const signal = init?.signal
      if (signal?.aborted) reject(new Error("aborted fixture"))
      else signal?.addEventListener("abort", () => reject(new Error("aborted fixture")), { once: true })
    })
    return response
  }
  try {
    const error = await auth.broad({ signal: controller.signal }).catch((error) => error)
    expect(error).toMatchObject({ kind: "transient" })
    expect(deadlines).toEqual([30_000])
    expect(controller.signal.aborted).toBe(false)
    expect(auth.saved).toEqual([])
  } finally {
    clearTimeout(safety)
    timed.mockRestore()
  }
})

test.each(["broad", "aicode"] as const)("failed broad persistence is retried before another %s exchange", async (nextKind) => {
  const auth = fixture()
  let writes = 0
  let locked = false
  manager = createTokenManager(deps, directory, async (_key, work) => {
    expect(locked).toBe(false)
    locked = true
    try { return await work() } finally { locked = false }
  })
  reply = ({ form }) => form.has("scope") ? token("scoped", { scope: AICODE_SCOPE })
    : requests.length === 1 ? token("renewed", { refresh_token: "new-rotation" })
    : Response.json({ error: "invalid_grant", error_description: "Refresh token revoked." }, { status: 400 })
  const save = async (next: StoredAuth, expected: StoredAuth) => {
    expect(locked).toBe(true)
    if (++writes === 1) throw new Error(hidden)
    return auth.save(next, expected)
  }
  const failed = await manager.broad(auth.getAuth, save).catch((error) => error)
  expect(failed).toMatchObject({ kind: "transient" })
  expect(String(failed)).not.toContain(hidden)
  if (nextKind === "broad") expect(await manager.broad(auth.getAuth, save)).toBe("renewed")
  else expect(await manager.aicode(auth.getAuth, save, owner)).toEqual({ ok: true, token: "scoped" })
  expect(writes).toBe(2)
  expect(requests.filter(({ form }) => !form.has("scope"))).toHaveLength(1)
  if (nextKind === "aicode") expect(requests[1].form.get("refresh_token")).toBe("new-rotation")
  expect((await auth.getAuth()).refresh).toBe("new-rotation|fixture-project")
})

test("a save which committed before throwing is recognized without replaying refresh or save", async () => {
  const auth = fixture()
  reply = () => token("renewed", { refresh_token: "new-rotation" })
  let writes = 0
  const save = async (next: StoredAuth, expected: StoredAuth) => {
    writes++
    await auth.save(next, expected)
    throw new Error(hidden)
  }
  const identity = await manager.identity?.(auth.getAuth)
  expect(identity).toEqual(expect.any(String))
  await expect(manager.broad(auth.getAuth, save)).rejects.toMatchObject({ kind: "transient" })
  expect(await manager.broad(auth.getAuth, save)).toBe("renewed")
  expect(await manager.identity?.(auth.getAuth)).toBe(identity)
  expect(requests).toHaveLength(1)
  expect(writes).toBe(1)
})

test("pending broad credentials cannot overwrite a replacement login", async () => {
  const auth = fixture()
  reply = () => token("renewed", { refresh_token: "new-rotation" })
  let writes = 0
  const save = async () => { writes++; throw new Error(hidden) }
  await expect(manager.broad(auth.getAuth, save)).rejects.toMatchObject({ kind: "transient" })
  auth.replace({ access: "replacement", refresh: "replacement-refresh", expires: Date.now() + hourMs })
  expect(await manager.broad(auth.getAuth, save)).toBe("replacement")
  expect(writes).toBe(1)
  expect(requests).toHaveLength(1)
})

test("opaque login identity survives own rotation but changes on replacement", async () => {
  const auth = fixture()
  const identity = await manager.identity?.(auth.getAuth)
  expect(identity).toMatch(/^[0-9a-f-]{36}$/)
  expect(identity).not.toContain("stored-refresh")
  reply = () => token("renewed", { refresh_token: "new-rotation" })
  await auth.broad()
  expect(await manager.identity?.(auth.getAuth)).toBe(identity)
  auth.replace({ access: "replacement", refresh: "replacement-refresh", expires: Date.now() + hourMs })
  expect(await manager.identity?.(auth.getAuth)).not.toBe(identity)
})

test("a sole aborted scoped waiter cancels live fetch and does not poison the next call", async () => {
  const auth = fixture()
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const signals: (AbortSignal | null | undefined)[] = []
  const fetchLoopback = deps.fetch
  deps.fetch = (input, init) => {
    signals.push(init?.signal)
    return fetchLoopback(input, init)
  }
  reply = async () => {
    if (requests.length === 1) {
      started.resolve()
      await release.promise
      return token("aborted-response")
    }
    return token("scoped", { scope: AICODE_SCOPE })
  }
  const cancelled = auth.aicode({ signal: controller.signal }).catch((failure: unknown) => failure)

  try {
    await started.promise
    controller.abort()
    expect(await cancelled).toMatchObject({ kind: "aborted" })
    expect(signals[0]?.aborted).toBe(true)
    expect(await auth.aicode()).toEqual({ ok: true, token: "scoped" })
  } finally {
    release.resolve()
  }

  expect(requests).toHaveLength(2)
  expect(await readdir(directory)).toEqual([])
})

test("transient broad refresh failure clears the shared flight and recovers only on demand", async () => {
  const login = fixture()
  reply = () => new Response("unavailable", { status: 503 })
  const attempts = await Promise.allSettled([login.broad(), login.broad()])
  expect(attempts.map((attempt) => attempt.status)).toEqual(["rejected", "rejected"])
  expect(requests).toHaveLength(1)
  expect(login.saved).toHaveLength(0)
  reply = () => token("recovered")
  expect(await login.broad()).toBe("recovered")
  expect(await login.broad()).toBe("recovered")
  expect(login.saved).toHaveLength(1)
  expect(requests).toHaveLength(2)
})
