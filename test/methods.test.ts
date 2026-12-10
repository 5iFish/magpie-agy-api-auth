import { afterEach, beforeEach, expect, test } from "bun:test"
import { buildAuthHook } from "../src/auth/methods"
import { type Deps, userAgentOf } from "../src/deps"
import { AgyPlugin } from "../src/index"

const validJSON = '{"refresh_token":"fixture-refresh","project_id":"found-project"}'
let server: ReturnType<typeof Bun.serve>
let deps: Deps
let paths: string[]

beforeEach(() => {
  paths = []
  server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const path = new URL(request.url).pathname
    paths.push(path)
    if (path === "/token") return Response.json({ access_token: "issued-access", refresh_token: "issued-refresh", expires_in: 60 })
    if (path === "/userinfo") return Response.json({ email: "Test@Example.test" })
    if (path === "/v1internal:loadCodeAssist") return Response.json({ cloudaicompanionProject: "found-project" })
    return new Response(null, { status: 404 })
  } })
  deps = {
    fetch: (input, init) => {
      if (!String(input).startsWith(server.url.href)) throw new Error("Fixture received a non-loopback URL")
      return fetch(input, init)
    },
    now: () => 1_800_000_000_000, oauthClientId: "fixture-client", oauthClientSecret: "fixture-secret",
    authURL: new URL("authorize", server.url).href, tokenURL: new URL("token", server.url).href,
    userInfoURL: new URL("userinfo", server.url).href, ccpaBase: server.url.origin,
    ccpaProdBase: server.url.origin, aicodeBase: server.url.origin, userAgent: userAgentOf(), stateDir: "unused-by-auth",
  }
})

afterEach(async () => server.stop(true))

test("the factory registers auth methods without refresh or keep-alive", async () => {
  const { auth, provider } = await AgyPlugin({ directory: "workspace", client: {} })

  expect(auth).toMatchObject({ provider: "agy-cpa", keepAlive: false })
  expect("refresh" in auth).toBe(false)
  expect(auth.methods.map(({ type }) => type)).toEqual(["oauth", "api"])
  const models = { sample: { label: "Sample model" } }
  expect(await provider.models({ models })).toBe(models)
})

test("same matches a verified account case-insensitively and abstains on missing identity", () => {
  const { same } = buildAuthHook(deps, {})

  expect(same({ accountId: "A@B.test" }, { accountId: "a@b.test" })).toBe(true)
  expect(same({ accountId: "a@b.test" }, { accountId: "other@b.test" })).toBe(false)
  expect(same({}, {})).toBeUndefined()
})

test("paste is keyless, masks the JSON and returns a host success", async () => {
  const paste = buildAuthHook(deps, {}).methods[1]

  expect(paste).toMatchObject({ type: "api", keyless: true, prompts: [{ key: "json", type: "password" }] })
  expect(paste.prompts[0].validate(validJSON)).toBeUndefined()
  expect(paste.prompts[0].validate("fixture invalid text")).toBe("Not a readable OAuth JSON")
  expect(paths).toEqual([])
  expect(await paste.authorize({ json: validJSON })).toMatchObject({ type: "success", accountId: "test@example.test" })
})

test("browser auto callbacks return a host success", async () => {
  const browser = buildAuthHook(deps, {}).methods[0]
  const controller = new AbortController()
  try {
    const session = await browser.authorize(undefined, { signal: controller.signal })
    if ("type" in session) throw new Error("Expected a loopback session")
    expect(session.method).toBe("auto")

    const { searchParams } = new URL(session.url)
    const target = new URL(searchParams.get("redirect_uri")!)
    target.hostname = "127.0.0.1"
    target.searchParams.set("code", "fixture-code")
    target.searchParams.set("state", searchParams.get("state")!)
    expect((await fetch(target)).ok).toBe(true)
    expect(await session.callback(undefined, { signal: controller.signal })).toMatchObject({
      type: "success", accountId: "test@example.test", refresh: "issued-refresh|found-project",
    })
  } finally {
    controller.abort()
  }
})

test("file import returns one normalized result per input in order", async () => {
  const hook = buildAuthHook(deps, {})
  expect(await hook.import([validJSON, "not JSON"])).toEqual([
    expect.objectContaining({ type: "success", accountId: "test@example.test" }),
    expect.objectContaining({ type: "failed" }),
  ])
  expect(hook.importFroms.zh).toBeTruthy()
  expect(hook.importFroms["zh-TW"]).toBeTruthy()
})

test("an already-aborted host signal prevents authorize and file import from making requests", async () => {
  const hook = buildAuthHook(deps, {})
  const signal = AbortSignal.abort(new Error("must-not-echo"))

  expect(await hook.methods[0].authorize(undefined, { signal })).toMatchObject({ type: "failed" })
  expect(await hook.methods[1].authorize({ json: validJSON }, { signal })).toMatchObject({ type: "failed" })
  expect(await hook.import([validJSON], { signal })).toEqual([expect.objectContaining({ type: "failed" })])
  expect(paths).toEqual([])
})
