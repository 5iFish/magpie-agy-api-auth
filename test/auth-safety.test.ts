import { afterEach, beforeEach, expect, test } from "bun:test"
import { createTokenManager, type StoredAuth } from "../src/auth/token-manager"
import { refreshTokens } from "../src/auth/token"
import { completeImport } from "../src/auth/json-import"
import { AccountStoppedError, recordAccountDenial } from "../src/storage/account-guard"
import { quotaFixture, accountId } from "./fixtures/quota"

let fixture: Awaited<ReturnType<typeof quotaFixture>>
beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })
const detail = (reason: string) => ({ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason })
const stopped = JSON.stringify({ error: { details: [detail("ACCOUNT_SUSPENDED")] } })

test("an explicit import cannot bypass an existing account stop or automatically recheck its project", async () => {
  await recordAccountDenial(fixture.deps, accountId, 403, stopped)
  const calls: string[] = []
  fixture.deps.fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (url === fixture.deps.tokenURL) return Response.json({ access_token: "synthetic-access", expires_in: 3600 })
    if (url === fixture.deps.userInfoURL) return Response.json({ email: accountId })
    return Response.json({ cloudaicompanionProject: "fixture-project", paidTier: { id: "g1-pro-tier" } })
  }
  const result = await completeImport(fixture.deps, { accountId, access: "", refresh: "synthetic-refresh", expires: 0, projectId: "", paidTier: "" })
  expect(result.type).toBe("failed")
  expect(calls.some((url) => url.includes("loadCodeAssist"))).toBe(false)
})

test.each([200, 400])("account suspension takes priority over successful or revoked OAuth data at HTTP %i", async (status) => {

  fixture.deps.fetch = async () => Response.json({
    ...(status === 200 ? { access_token: "synthetic", expires_in: 3600 } : { error: "invalid_grant", error_description: "Refresh token revoked." }),
    details: [detail("ACCOUNT_SUSPENDED")],
  }, { status })
  const error = await refreshTokens(fixture.deps, "synthetic-refresh").catch((error) => error)
  expect(error).toMatchObject({ kind: "denied", stopReason: "ACCOUNT_SUSPENDED" })
  expect(error.terminalGrant).toBe(false)
})

test("a scope error accompanied by policy denial cannot become a scope fallback", async () => {
  fixture.deps.fetch = async () => Response.json({ error: { code: 7, status: "PERMISSION_DENIED",
    details: [detail("ACCESS_TOKEN_SCOPE_INSUFFICIENT"), detail("AI_POLICY_REQUIRED")],
  } }, { status: 403 })
  const tm = createTokenManager(fixture.deps, fixture.directory)
  await expect(tm.aicode(fixture.getAuth, async () => false, accountId)).rejects.toMatchObject({ kind: "denied" })
})

test("a rejected broad request from a mixed-case stored login renews only its own grant", async () => {
  fixture.setAuth({ accountId: accountId.toUpperCase() })
  const original = await fixture.getAuth()
  let exchanges = 0
  fixture.deps.fetch = async () => {
    exchanges++
    return Response.json({ access_token: `${original.access}-case`, expires_in: 3600 })
  }
  const tm = createTokenManager(fixture.deps, fixture.directory)
  const renewed = await tm.retryBroad(original, fixture.getAuth, async (next) => {
    await fixture.client.auth.set({ body: next })
    return true
  })
  expect(renewed.accountId).toBe(accountId)
  expect(renewed.access).toBe(`${original.access}-case`)
  expect(exchanges).toBe(1)
})

test("a rotated grant survives a temporary host read failure before persistence", async () => {
  fixture.setAuth({ expires: 1 })
  let exchanges = 0
  let failRead = false
  fixture.deps.fetch = async () => {
    exchanges++
    failRead = true
    return Response.json({ access_token: "synthetic-new-access", refresh_token: "synthetic-new-refresh", expires_in: 3600 })
  }
  const getAuth = async () => {
    if (failRead) { failRead = false; throw new Error("private host diagnostic") }
    return fixture.getAuth()
  }
  const save = async (next: StoredAuth) => { await fixture.client.auth.set({ body: next }); return true }
  const tm = createTokenManager(fixture.deps, fixture.directory)
  await expect(tm.broad(getAuth, save)).rejects.toMatchObject({ kind: "transient" })
  expect(await tm.broad(getAuth, save)).toBe("synthetic-new-access")
  expect(exchanges).toBe(1)
})

test("every waiter on a pending credential save still observes a concurrent account stop", async () => {
  fixture.setAuth({ expires: 1 })
  fixture.deps.fetch = async () => Response.json({ access_token: "synthetic-new-access", refresh_token: "synthetic-new-refresh", expires_in: 3600 })
  const tm = createTokenManager(fixture.deps, fixture.directory)
  let writes = 0
  const saving = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const save = async (next: StoredAuth) => {
    if (++writes === 1) throw new Error("synthetic temporary write failure")
    saving.resolve()
    await release.promise
    await fixture.client.auth.set({ body: next })
    return true
  }
  await expect(tm.broad(fixture.getAuth, save)).rejects.toMatchObject({ kind: "transient" })
  await recordAccountDenial(fixture.deps, accountId, 403, stopped)
  const first = tm.broad(fixture.getAuth, save).catch((error) => error)
  await saving.promise
  const read = Promise.withResolvers<void>()
  const second = tm.broad(async () => { const result = await fixture.getAuth(); read.resolve(); return result }, save).catch((error) => error)
  await read.promise
  release.resolve()
  const results = await Promise.all([first, second])
  for (const result of results) expect(result).toBeInstanceOf(AccountStoppedError)
  expect(writes).toBe(2)
})
