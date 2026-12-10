import { afterEach, beforeEach, expect, test } from "bun:test"
import { completeImport, parseOAuthJSON, type Imported } from "../src/auth/json-import"
import { type Deps, userAgentOf } from "../src/deps"

const minimal: Imported = { refresh: "fixture-refresh", access: "", expires: 0, accountId: "", projectId: "", paidTier: "" }
const NOW = 1_800_000_000_000

let server: ReturnType<typeof Bun.serve>
let deps: Deps
let requests: string[]
let forms: URLSearchParams[]
let token: Response
let project: Response

beforeEach(() => {
  requests = []
  forms = []
  token = Response.json({ access_token: "verified-access", refresh_token: "rotated-refresh", expires_in: 120 })
  project = Response.json({ cloudaicompanionProject: "found-project", paidTier: { id: "found-tier" } })
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(request) {
    const path = new URL(request.url).pathname
    requests.push(path)
    if (path === "/token") {
      forms.push(new URLSearchParams(await request.text()))
      return token
    }
    if (path === "/userinfo" && request.headers.get("authorization") === "Bearer verified-access") {
      return Response.json({ email: "OWNER@Example.test" })
    }
    if (path === "/v1internal:loadCodeAssist") return project
    return new Response(null, { status: 404 })
  } })
  deps = {
    fetch: (input, init) => {
      if (!String(input).startsWith(server.url.href)) throw new Error("Fixture received a non-loopback URL")
      return fetch(input, init)
    },
    now: () => NOW, oauthClientId: "fixture-client", oauthClientSecret: "fixture-secret",
    authURL: new URL("authorize", server.url).href, tokenURL: new URL("token", server.url).href,
    userInfoURL: new URL("userinfo", server.url).href, ccpaBase: server.url.origin,
    ccpaProdBase: server.url.origin, aicodeBase: server.url.origin, userAgent: userAgentOf(), stateDir: "unused-by-auth",
  }
})

afterEach(async () => server.stop(true))

test("parses a CPA-shaped credential and its ISO expiration without contacting the vendor", () => {
  const parsed = parseOAuthJSON(JSON.stringify({
    refresh_token: "fixture-refresh", access_token: "unverified-access", project_id: "existing-project",
    email: "Owner@Example.test", expired: "2030-01-01T00:00:00Z",
  }))

  expect(parsed).toEqual({ ok: true, value: { ...minimal, access: "unverified-access", accountId: "owner@example.test",
    projectId: "existing-project", expires: 1_893_456_000_000 } })
  expect(requests).toHaveLength(0)
})

test("parses packed refresh and project fields and converts seconds to milliseconds", () => {
  const parsed = parseOAuthJSON('{"refresh":"fixture-refresh|existing-project","expires":1800000000,"accountId":"Owner@Example.test"}')
  expect(parsed).toEqual({ ok: true, value: { ...minimal, accountId: "owner@example.test", projectId: "existing-project", expires: NOW } })
})

test("parses a refresh-token-only object", () => {
  expect(parseOAuthJSON('{"refresh_token":"fixture-refresh"}')).toEqual({ ok: true, value: minimal })
})

test.each(["not JSON", "[]", "null", '{"access_token":"unverified-access"}', '{"refresh":"|existing-project"}'])(
  "refuses unreadable or tokenless input: %s", (text) => {
    expect(parseOAuthJSON(text).ok).toBe(false)
  },
)

test("refuses conflicting supplied account identities", () => {
  const parsed = parseOAuthJSON('{"refresh_token":"fixture-refresh","email":"owner@example.test","accountId":"other@example.test"}')
  expect(parsed.ok).toBe(false)
})

test("completes minimal JSON with the configured client, UserInfo and project discovery", async () => {
  expect(await completeImport(deps, minimal)).toEqual({
    type: "oauth", access: "verified-access", refresh: "rotated-refresh|found-project", expires: NOW + 120_000,
    accountId: "owner@example.test", metadata: { email: "owner@example.test", projectId: "found-project", paidTier: "found-tier", currentTier: "" },
  })
  expect(requests).toEqual(["/token", "/userinfo", "/v1internal:loadCodeAssist"])
  expect(Object.fromEntries(forms[0])).toEqual({
    client_id: "fixture-client", client_secret: "fixture-secret", grant_type: "refresh_token", refresh_token: "fixture-refresh",
  })
})

test("a complete import revalidates project eligibility instead of trusting imported metadata", async () => {
  const parsed = parseOAuthJSON(JSON.stringify({
    refresh: "fixture-refresh", access: "unverified-access", expires: NOW + 10_000_000,
    accountId: "Owner@Example.test", project: "found-project", paidTier: "saved-paid", currentTier: "saved-current",
  }))
  if (!parsed.ok) throw new Error("Expected the complete fixture to parse")

  expect(await completeImport(deps, parsed.value)).toEqual({
    type: "oauth", access: "verified-access", refresh: "rotated-refresh|found-project", expires: NOW + 120_000,
    accountId: "owner@example.test", metadata: { email: "owner@example.test", projectId: "found-project", paidTier: "found-tier", currentTier: "" },
  })
  expect(requests).toEqual(["/token", "/userinfo", "/v1internal:loadCodeAssist"])
})

test("a supplied project cannot bypass upstream eligibility denial", async () => {
  project = Response.json({ cloudaicompanionProject: "found-project", paidTier: { id: "found-tier" },
    projectValidationError: { message: "must-not-echo" } })
  const result = await completeImport(deps, { ...minimal, projectId: "found-project", paidTier: "forged-paid" })
  expect(result).toMatchObject({ type: "failed" })
  expect(JSON.stringify(result)).not.toContain("must-not-echo")
  expect(requests).toEqual(["/token", "/userinfo", "/v1internal:loadCodeAssist"])
})

test("an imported project mismatch cannot bind another project to the verified account", async () => {
  const result = await completeImport(deps, { ...minimal, projectId: "other-project" })
  expect(result).toMatchObject({ type: "failed" })
  expect(requests).toEqual(["/token", "/userinfo", "/v1internal:loadCodeAssist"])
})

test("UserInfo mismatch rejects an otherwise valid complete import", async () => {
  const result = await completeImport(deps, { ...minimal, accountId: "different@example.test", projectId: "existing-project" })

  expect(result).toMatchObject({ type: "failed", error: expect.stringMatching(/does not match/i) })
  expect(JSON.stringify(result)).not.toContain("different@example.test")
  expect(requests).toEqual(["/token", "/userinfo"])
})

test("a refresh token rejected by the configured client is not adopted despite cached access", async () => {
  token = Response.json({ error: "invalid_grant", error_description: "must-not-echo" }, { status: 400 })
  const result = await completeImport(deps, {
    ...minimal, access: "unverified-access", expires: NOW + 10_000_000, accountId: "owner@example.test", projectId: "saved-project",
  })

  expect(result).toMatchObject({ type: "failed", error: expect.stringMatching(/configured client/i) })
  expect(JSON.stringify(result)).not.toContain("must-not-echo")
  expect(requests).toEqual(["/token"])
})

test("a project denial returns no account for the host to save", async () => {
  project = Response.json({ error: { message: "must-not-echo" } }, { status: 403 })

  const result = await completeImport(deps, minimal)
  expect(result).toMatchObject({ type: "failed", error: expect.stringMatching(/denied/i) })
  expect(JSON.stringify(result)).not.toContain("must-not-echo")
  expect(requests).toEqual(["/token", "/userinfo", "/v1internal:loadCodeAssist"])
})
