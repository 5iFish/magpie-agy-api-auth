import { afterEach, beforeEach, expect, test } from "bun:test"
import { access, readFile } from "node:fs/promises"
import type { StoredAuth } from "../src/auth/token-manager"
import { CCPA_API_VERSION } from "../src/constants"
import { createPlugin } from "../src/plugin"
import { stateFile } from "../src/storage/state"
import { accountId, claimPath, otherId, provider, quotaFixture, quotaPath, start } from "./fixtures/quota"

const generatePath = `/${CCPA_API_VERSION}:generateContent`
const reply = { candidates: [{ content: { parts: [{ text: "legacy reply" }] } }] }
let fixture: Awaited<ReturnType<typeof quotaFixture>>
let writes: number

beforeEach(async () => {
  fixture = await quotaFixture()
  writes = 0
})
afterEach(async () => { await fixture.dispose() })

function legacyHooks({ stub = false, aicode = false, nativeFailure = false, autoPoll = false } = {}) {
  const client = { auth: {
    ...(stub ? { async lock() { return { data: undefined } } } : {}),
    ...(nativeFailure ? { async lock() { throw new Error("Native renewal lock failed") } } : {}),
    async set({ path, body }: { path: { id: string }; body: StoredAuth }) {
      expect(path.id).toBe(provider.id)
      writes++
      await fixture.client.auth.set({ body })
    },
  } }
  return createPlugin({ directory: fixture.directory, client, magpie: {
    cardActions: true,
    option: (_id: string, key: string) => key === "auto-poll-usage" ? autoPoll : undefined,
  } }, { ...fixture.deps, useAICode: aicode }).auth
}

const body = JSON.stringify({ contents: [{ role: "user", parts: [{ text: "hello" }] }] })
async function generate(hooks: ReturnType<typeof legacyHooks>, getAuth = fixture.getAuth) {
  const loader = await hooks.loader(getAuth, provider)
  return loader.fetch("https://gateway.invalid/models/gemini-test:generateContent", { method: "POST", body })
}

test.each([false, true])("legacy inference uses the live getter without exchanging a fresh broad token (stub %s)", async (stub) => {
  fixture.handle((request, route) => {
    expect(route).toBe(generatePath)
    expect(request.headers.get("authorization")).toBe("Bearer dummy-broad")
    return Response.json({ response: reply })
  })
  const response = await generate(legacyHooks({ stub }))
  expect(response.status).toBe(200)
  expect(await response.json()).toEqual(reply)
  expect(fixture.hits).toEqual([generatePath])
  expect(writes).toBe(0)
})

test("independent legacy managers share the account file lock and save one rotation", async () => {
  fixture.setAuth({ expires: start - 1 })
  const exchanging = Promise.withResolvers<void>()
  const resume = Promise.withResolvers<void>()
  const renewalFile = `${stateFile(fixture.directory, accountId)}.renew-lock`
  fixture.handle(async (request, route) => {
    if (route === "/token") {
      exchanging.resolve()
      await resume.promise
      expect(new URLSearchParams(await request.text()).get("refresh_token")).toBe("dummy-refresh")
      const lockOwner = JSON.parse(await readFile(renewalFile, "utf8"))
      expect(lockOwner).toMatchObject({ pid: process.pid, host: expect.any(String), at: expect.any(Number) })
      expect(JSON.stringify(lockOwner)).not.toContain("dummy-")
      return Response.json({ access_token: "legacy-access", refresh_token: "legacy-refresh", expires_in: 3600 })
    }
    expect(request.headers.get("authorization")).toBe("Bearer legacy-access")
    return Response.json({ response: reply })
  })

  const first = generate(legacyHooks({ stub: true }))
  try {
    await Promise.race([exchanging.promise, first])
    await access(renewalFile)
    const reading = Promise.withResolvers<void>()
    let reads = 0
    const second = generate(legacyHooks(), async () => {
      const live = await fixture.getAuth()
      if (++reads === 2) reading.resolve()
      return live
    })
    try {
      await Promise.race([reading.promise, second])
    } finally {
      resume.resolve()
    }
    expect((await Promise.all([first, second])).map((response) => response.status)).toEqual([200, 200])
    expect(fixture.hits).toEqual(["/token", generatePath, generatePath])
    expect(writes).toBe(1)
    expect((await fixture.getAuth()).refresh).toBe("legacy-refresh|test-quota-project")
    await expect(access(renewalFile)).rejects.toMatchObject({ code: "ENOENT" })
  } finally {
    resume.resolve()
    await first.catch(() => {})
  }
})

test("legacy cached Usage stays offline and explicit actions can read quota and claim one reset", async () => {
  const hooks = legacyHooks({ stub: true, aicode: true })
  expect((await hooks.usage(fixture.getAuth, provider)).actions?.map(({ id }) => id)).toEqual(["refresh-quota"])
  expect(fixture.hits).toEqual([])

  await hooks.action(fixture.getAuth, provider, { id: "refresh-quota" })
  const card = await hooks.usage(fixture.getAuth, provider)
  expect(card.actions?.map(({ id }) => id)).toContain("reset")
  expect(card.windows[0]?.used).toBe(75)
  await hooks.action(fixture.getAuth, provider, { id: "reset" })
  expect(fixture.hits).toEqual(["/token", quotaPath, claimPath, quotaPath])
  expect(writes).toBe(0)
})

test("a native renewal lock error does not enable the legacy path", async () => {
  await expect(generate(legacyHooks({ nativeFailure: true }))).rejects.toThrow("Could not read the stored OAuth login.")
  expect(fixture.hits).toEqual([])
  expect(writes).toBe(0)
})

test("legacy inference rejects a getter that now reads a different account", async () => {
  const loader = await legacyHooks({ stub: true }).loader(fixture.getAuth, provider)
  fixture.setAuth({ accountId: otherId })
  await expect(loader.fetch("https://gateway.invalid/models/gemini-test:generateContent", { method: "POST", body })).rejects.toThrow("Could not read the stored OAuth login.")
  expect(fixture.hits).toEqual([])
  expect(writes).toBe(0)
})

test("legacy renewal never overwrites a login replaced during its exchange", async () => {
  fixture.setAuth({ expires: start - 1 })
  fixture.handle(() => {
    fixture.setAuth({ access: "new-login-access", refresh: "new-login-refresh|test-quota-project", expires: start + 3_600_000 })
    return Response.json({ access_token: "obsolete-access", refresh_token: "obsolete-refresh", expires_in: 3600 })
  })
  await expect(generate(legacyHooks())).rejects.toThrow(/login changed/i)
  expect(fixture.hits).toEqual(["/token"])
  expect(writes).toBe(0)
  expect((await fixture.getAuth()).access).toBe("new-login-access")
})
