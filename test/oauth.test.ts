import { afterEach, beforeEach, expect, test } from "bun:test"
import { createServer, type IncomingHttpHeaders, type Server } from "node:http"
import type { AddressInfo } from "node:net"
import { buildAuthURL, buildUnifiedAuthURL, exchangeCode, exchangeUnifiedCode, fetchLoginProject, loadCodeAssist, onboardUser, startLoopbackSignIn, validCloudCodeEndpoint } from "../src/auth/oauth"
import { packRefresh, refreshTokens, splitRefresh } from "../src/auth/token"
import { ACCOUNT_TRACK_HEADER, FLEXIBLE_API_SCOPE, SCOPES, UNIFIED_OAUTH_CLIENT_ID } from "../src/constants"
import { type Deps, userAgentOf } from "../src/deps"

type RequestRecord = {
  path: string
  method: string
  headers: IncomingHttpHeaders
  body: string
}
type Reply = { json: unknown; status?: number; headers?: Record<string, string> }

const NOW = 1_800_000_000_000
const redirectURI = "http://localhost:51121/oauth-callback"
const projectPath = "/v1internal:loadCodeAssist"
const onboardPath = "/v1internal:onboardUser"

let server: Server
let origin: string
let deps: Deps
let requests: RequestRecord[]
let fetchOptions: RequestInit[]
let route: (request: RequestRecord) => Reply

function listen(server: Server, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject)
      resolve()
    })
  })
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })
}

beforeEach(async () => {
  requests = []
  fetchOptions = []
  route = () => ({ status: 404, json: {} })
  server = createServer(async (request, reply) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const record = {
      path: request.url ?? "",
      method: request.method ?? "",
      headers: request.headers,
      body: Buffer.concat(chunks).toString("utf8"),
    }
    requests.push(record)
    const { json, status = 200, headers } = route(record)
    reply.writeHead(status, { "Content-Type": "application/json", ...headers })
    reply.end(JSON.stringify(json))
  })
  await listen(server, 0)
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  deps = {
    fetch: (input, init) => {
      if (!String(input).startsWith(`${origin}/`)) throw new Error("Fixture received a non-loopback URL")
      fetchOptions.push(init ?? {})
      return fetch(input, init)
    },
    now: () => NOW,
    oauthClientId: "fixture-client",
    oauthClientSecret: "fixture-secret",
    authURL: `${origin}/authorize`,
    tokenURL: `${origin}/token`,
    userInfoURL: `${origin}/userinfo`,
    ccpaBase: origin,
    ccpaProdBase: `${origin}/not-used`,
    aicodeBase: `${origin}/not-used`,
    userAgent: userAgentOf(),
    stateDir: "unused-by-auth",
  }
})

afterEach(async () => close(server))

function tokenReply() {
  return { access_token: "issued-access", refresh_token: "issued-refresh", expires_in: 3600 }
}

function browserFixture(request: RequestRecord): Reply {
  if (request.path === "/token") return { json: tokenReply() }
  if (request.path === "/userinfo") return { json: { email: "User@Example.test" } }
  if (request.path === projectPath) return { json: { cloudaicompanionProject: "account-project" } }
  return { status: 404, json: {} }
}

function callbackURL(authURL: string, params: Record<string, string> = {}): URL {
  const query = new URL(authURL).searchParams
  const target = new URL(query.get("redirect_uri")!)
  target.hostname = "127.0.0.1"
  target.search = new URLSearchParams({ state: query.get("state")!, ...params }).toString()
  return target
}

test("the legacy authorization URL requests the exact scopes and offline PKCE consent without the secret", () => {
  const url = new URL(buildAuthURL(deps, "fixture-state", redirectURI, "fixture-challenge"))

  expect(`${url.origin}${url.pathname}`).toBe(deps.authURL)
  expect(Object.fromEntries(url.searchParams)).toEqual({
    client_id: "fixture-client",
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    scope: SCOPES.join(" "),
    redirect_uri: redirectURI,
    state: "fixture-state",
    code_challenge: "fixture-challenge",
    code_challenge_method: "S256",
  })
})

test("Unified authorization uses the flexible-api scope and Unified client", () => {
  const url = new URL(buildUnifiedAuthURL(deps, "fixture-state", redirectURI, "fixture-challenge"))
  expect(url.searchParams.get("client_id")).toBe(UNIFIED_OAUTH_CLIENT_ID)
  expect(url.searchParams.get("scope")).toBe(FLEXIBLE_API_SCOPE)
})

test("code exchange uses the configured client, verifier and request-time expiration", async () => {
  route = () => ({ json: tokenReply() })
  const signal = new AbortController().signal

  expect(await exchangeCode(deps, "fixture-code", redirectURI, "fixture-verifier", signal)).toEqual({
    access: "issued-access", refresh: "issued-refresh", expires: NOW + 3_600_000,
  })
  expect(requests[0]).toMatchObject({
    path: "/token", method: "POST", headers: {
      "content-type": "application/x-www-form-urlencoded",
    },
  })
  expect(requests[0].headers.connection).not.toBe("close")
  expect(Object.fromEntries(new URLSearchParams(requests[0].body))).toEqual({
    client_id: "fixture-client", client_secret: "fixture-secret", grant_type: "authorization_code",
    code: "fixture-code", redirect_uri: redirectURI, code_verifier: "fixture-verifier",
  })
  expect(new Headers(fetchOptions[0].headers).has("User-Agent")).toBe(false)
  expect(new Headers(fetchOptions[0].headers).has("Accept")).toBe(false)
  expect(fetchOptions[0].signal).toBe(signal)
  expect(fetchOptions[0].redirect).toBe("manual")
})

test("code exchange omits the client secret when none is configured", async () => {
  route = () => ({ json: tokenReply() })
  const publicClient = { ...deps, oauthClientSecret: "" }

  await exchangeCode(publicClient, "fixture-code", redirectURI, "fixture-verifier")

  expect(new URLSearchParams(requests[0].body).has("client_secret")).toBe(false)
})

test("refresh omits the client secret when none is configured", async () => {
  route = () => ({ json: tokenReply() })
  const publicClient = { ...deps, oauthClientSecret: "" }

  await refreshTokens(publicClient, "fixture-refresh")

  expect(new URLSearchParams(requests[0].body).has("client_secret")).toBe(false)
})

test("refresh reports returned scope and retains the verified token if none is rotated", async () => {
  route = () => ({ json: { access_token: "renewed-access", expires_in: 60, scope: "granted-scope" } })

  expect(await refreshTokens(deps, "existing-refresh", { scope: "requested-scope" })).toEqual({
    access: "renewed-access", refresh: "existing-refresh", expires: NOW + 60_000, scope: "granted-scope",
  })
  expect(Object.fromEntries(new URLSearchParams(requests[0].body))).toEqual({
    client_id: "fixture-client", client_secret: "fixture-secret", grant_type: "refresh_token",
    refresh_token: "existing-refresh", scope: "requested-scope",
  })
  expect(requests[0].headers["user-agent"]).toBe(userAgentOf())
})

test("Unified exchange records explicit scopes, falls back only for scope refusal, and selects the matching client", async () => {
  let call = 0
  route = () => {
    call++
    return call === 1 ? { json: { access_token: "narrow-access", refresh_token: "unified-refresh", expires_in: 3600, scope: FLEXIBLE_API_SCOPE } }
      : { json: { access_token: "unified-access", refresh_token: "unified-refresh", expires_in: 3600, scope: SCOPES.join(" ") } }
  }
  const tokens = await exchangeUnifiedCode(deps, "fixture-code", redirectURI, "fixture-verifier")
  expect(tokens).toMatchObject({ access: "unified-access", refresh: "unified-refresh", oauthClient: "unified" })
  expect(Object.fromEntries(new URLSearchParams(requests[0].body))).toMatchObject({
    client_id: UNIFIED_OAUTH_CLIENT_ID, grant_type: "authorization_code",
  })
  expect(new URLSearchParams(requests[1].body).get("scope")).toBe(SCOPES.join(" "))
  expect(tokens.scope).toContain("/auth/cloud-platform")
  expect(validCloudCodeEndpoint("https://daily-cloudcode-pa.googleapis.com:443/")).toBe("https://daily-cloudcode-pa.googleapis.com")
  expect(validCloudCodeEndpoint("https://cloudcode-pa.googleapis.com:8443")).toBe("")
  expect(validCloudCodeEndpoint("https://cloudcode-pa-regional.googleapis.com")).toBe("")
  expect(validCloudCodeEndpoint("https://cloudcode-pa.googleapis.com.")).toBe("")
  expect(validCloudCodeEndpoint("https://cloudcode-pa.googleapis.com.evil.example")).toBe("")
})

test("dynamic onboarding endpoint is used only after validation and receives Unified account track", async () => {
  const seen: { url: string; headers: Headers; body?: string }[] = []
  deps.fetch = async (input, init) => {
    seen.push({ url: String(input), headers: new Headers(init?.headers), body: init?.body as string | undefined })
    return Response.json({ done: true, response: { cloudaicompanionProject: "new-project" } })
  }
  expect(await onboardUser(deps, "fixture-access", "fixture-tier", undefined, { oauth_client: "unified" },
    "https://eu-cloudcode-pa.googleapis.com")).toBe("new-project")
  expect(seen[0].url).toBe("https://eu-cloudcode-pa.googleapis.com/v1internal:onboardUser")
  expect(seen[0].headers.get(ACCOUNT_TRACK_HEADER)).toBe("consumer")
  expect(JSON.parse(seen[0].body!)).toEqual({ tierId: "fixture-tier", metadata: { ideType: "ANTIGRAVITY" } })
})

test.each([404, 405, 501] as const)("dynamic onboarding HTTP %i falls back to the daily endpoint", async (status) => {
  const seen: string[] = []
  deps.fetch = async (input, init) => {
    const url = String(input)
    seen.push(url)
    if (url === "https://regional-cloudcode-pa.googleapis.com/v1internal:onboardUser") {
      return new Response(JSON.stringify({ error: { code: status } }), { status, headers: { "Content-Type": "application/json" } })
    }
    if (url === `${origin}/v1internal:onboardUser`) return Response.json({ done: true, response: { cloudaicompanionProject: "daily-project" } })
    throw new Error(`unexpected fixture URL: ${url}`)
  }
  expect(await onboardUser(deps, "fixture-access", "fixture-tier", undefined, { oauth_client: "unified" },
    "https://regional-cloudcode-pa.googleapis.com")).toBe("daily-project")
  expect(seen).toEqual([
    "https://regional-cloudcode-pa.googleapis.com/v1internal:onboardUser",
    `${origin}/v1internal:onboardUser`,
  ])
})

test("dynamic onboarding in-band unsupported RPC falls back once, but other errors do not", async () => {
  const seen: string[] = []
  deps.fetch = async (input) => {
    const url = String(input)
    seen.push(url)
    if (url === "https://regional-cloudcode-pa.googleapis.com/v1internal:onboardUser") {
      return Response.json({ error: { code: 12, status: "UNIMPLEMENTED" } })
    }
    if (url === `${origin}/v1internal:onboardUser`) return Response.json({ done: true, response: { cloudaicompanionProject: "daily-project" } })
    throw new Error(`unexpected fixture URL: ${url}`)
  }
  expect(await onboardUser(deps, "fixture-access", "fixture-tier", undefined, { oauth_client: "unified" },
    "https://regional-cloudcode-pa.googleapis.com")).toBe("daily-project")
  expect(seen).toHaveLength(2)

  deps.fetch = async (input) => {
    seen.push(String(input))
    return Response.json({ error: { code: 403, status: "PERMISSION_DENIED" } })
  }
  await expect(onboardUser(deps, "fixture-access", "fixture-tier", undefined, { oauth_client: "unified" },
    "https://regional-cloudcode-pa.googleapis.com")).rejects.toMatchObject({ status: 200, responseCode: 403 })
  expect(seen).toHaveLength(3)
})

test("packed refresh and project fields round-trip and bare tokens stay bare", () => {
  expect(packRefresh("fixture-refresh", "fixture-project")).toBe("fixture-refresh|fixture-project")
  expect(splitRefresh("fixture-refresh|fixture-project")).toEqual({ refreshToken: "fixture-refresh", projectId: "fixture-project" })
  expect(packRefresh("fixture-refresh", "")).toBe("fixture-refresh")
  expect(splitRefresh("fixture-refresh")).toEqual({ refreshToken: "fixture-refresh", projectId: "" })
})

test.each([
  [400, "invalid_grant", "invalid_grant"],
  [400, "invalid_scope", "scope"],
  [401, "invalid_client", "client"],
  [400, "unauthorized_client", "client"],
  [429, "unexpected-body-field", "transient"],
  [503, "invalid_grant", "transient"],
] as const)("token HTTP %i with %s has error kind %s without its body", async (status, code, kind) => {
  route = () => ({ status, json: { error: code, error_description: "must-not-echo" } })

  const error = await refreshTokens(deps, "fixture-refresh").catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ kind, status })
  expect(String(error)).not.toContain("must-not-echo")
  expect(String(error)).not.toContain("unexpected-body-field")
})

test("a network failure is transient and does not expose the thrown message", async () => {
  deps.fetch = async () => { throw new Error("must-not-echo") }

  const error = await refreshTokens(deps, "fixture-refresh").catch((error: unknown) => error)
  expect(error).toMatchObject({ kind: "transient" })
  expect(String(error)).not.toContain("must-not-echo")
})

test("credential-bearing requests do not follow redirects even on loopback", async () => {
  route = () => ({ status: 307, headers: { Location: `${origin}/unexpected` }, json: {} })

  await expect(refreshTokens(deps, "fixture-refresh")).rejects.toThrow()
  await expect(loadCodeAssist(deps, "fixture-access")).rejects.toThrow()
  expect(requests.map((request) => request.path)).toEqual(["/token", projectPath])
})

test("project discovery sends ANTIGRAVITY ideType metadata and resolves paidTier on pass 2 when absent", async () => {
  route = () => ({ json: {
    cloudaicompanionProject: "account-project", paidTier: { id: "paid-tier" }, currentTier: { id: "current-tier" },
  } })

  expect(await fetchLoginProject(deps, "fixture-access")).toEqual({
    projectId: "account-project", paidTier: "paid-tier", currentTier: "current-tier",
  })
  expect(requests).toHaveLength(1)
  expect(requests[0]).toMatchObject({ path: projectPath, method: "POST", headers: {
    authorization: "Bearer fixture-access", "user-agent": deps.userAgent,
  } })
  expect(requests[0].headers.connection).not.toBe("close")
  expect(requests[0].headers["user-agent"]).toBe(userAgentOf())
  expect(JSON.parse(requests[0].body)).toEqual({
    metadata: { ideType: "ANTIGRAVITY" },
    mode: "FULL_ELIGIBILITY_CHECK",
  })

  requests = []
  route = (request) => {
    const body = JSON.parse(request.body)
    if (!body.cloudaicompanionProject) {
      return { json: { cloudaicompanionProject: "account-project", currentTier: { id: "free-tier" } } }
    }
    return { json: { cloudaicompanionProject: "account-project", paidTier: { id: "g1-pro-tier" }, currentTier: { id: "free-tier" } } }
  }
  expect(await fetchLoginProject(deps, "fixture-access")).toEqual({
    projectId: "account-project", paidTier: "g1-pro-tier", currentTier: "free-tier",
  })
  expect(requests).toHaveLength(2)
  expect(JSON.parse(requests[1].body)).toEqual({
    metadata: { ideType: "ANTIGRAVITY" },
    mode: "FULL_ELIGIBILITY_CHECK",
    cloudaicompanionProject: "account-project",
  })
})

test.each([
  ["project validation", { projectValidationError: { message: "must-not-echo" } }],
  ["snake project validation", { project_validation_error: "must-not-echo" }],
  ["selected tier", { ineligibleTiers: [{ tierId: "paid-tier", reasonCode: "INELIGIBLE_ACCOUNT" }] }],
  ["unidentified tier", { ineligibleTiers: [{ reasonCode: "INELIGIBLE_ACCOUNT" }] }],
  ["malformed tier list", { ineligibleTiers: {} }],
  ["unknown rejection", { ineligibleTiers: [{ tierId: "other-tier", reasonCode: "UNKNOWN_DENIAL" }] }],
] as const)("login rejects %s even beside a project and paid tier", async (_name, denial) => {
  route = () => ({ json: { cloudaicompanionProject: "account-project", paidTier: { id: "paid-tier" }, ...denial } })
  const error = await fetchLoginProject(deps, "fixture-access").catch((error: unknown) => error)
  expect(error).toMatchObject({ kind: "denied" })
  expect(String(error)).not.toContain("must-not-echo")
  expect(requests.map(({ path }) => path)).toEqual([projectPath])
})

test("an ineligible default tier never reaches onboarding", async () => {
  route = ({ path }) => path === projectPath ? { json: {
    allowedTiers: [{ id: "free-tier", isDefault: true }],
    ineligibleTiers: [{ tierId: "free-tier", reasonCode: "INELIGIBLE_ACCOUNT" }],
  } } : { json: { done: true, response: { cloudaicompanionProject: "new-project" } } }
  await expect(fetchLoginProject(deps, "fixture-access")).rejects.toMatchObject({ kind: "denied" })
  expect(requests.map(({ path }) => path)).toEqual([projectPath])
})

test("onboarding does not select an arbitrary non-default tier", async () => {
  route = ({ path }) => path === projectPath ? { json: { allowedTiers: [{ id: "optional-tier" }] } }
    : { json: { done: true, response: { cloudaicompanionProject: "new-project" } } }
  await expect(fetchLoginProject(deps, "fixture-access")).rejects.toMatchObject({ kind: "denied" })
  expect(requests.map(({ path }) => path)).toEqual([projectPath])
})

test.each(["default-cli-project", "outside-of-project", "agy-sobi-project", "projects/account-project", "bad"])(
  "login refuses invalid project %s", async (project) => {
    route = () => ({ json: { cloudaicompanionProject: project, paidTier: { id: "paid-tier" } } })
    await expect(fetchLoginProject(deps, "fixture-access")).rejects.toMatchObject({ kind: "denied" })
  },
)

test.each([
  ["in-band rejection", 200, { error: { code: 403, status: "PERMISSION_DENIED", message: "must-not-echo" } }],
  ["unavailable", 503, { error: "must-not-echo" }],
  ["different project", 200, { cloudaicompanionProject: "other-project", paidTier: { id: "paid-tier" } }],
  ["second eligibility rejection", 200, { cloudaicompanionProject: "account-project", projectValidationError: "must-not-echo" }],
] as const)("second login discovery cannot ignore %s", async (_name, status, json) => {
  route = () => requests.length === 1
    ? { json: { cloudaicompanionProject: "account-project", currentTier: { id: "free-tier" } } }
    : { status, json }
  const error = await fetchLoginProject(deps, "fixture-access").catch((error: unknown) => error)
  expect(error).toBeInstanceOf(Error)
  expect(String(error)).not.toContain("must-not-echo")
  expect(requests.map(({ path }) => path)).toEqual([projectPath, projectPath])
})

test("a second tier selection rechecks the first eligibility response", async () => {
  route = () => requests.length === 1 ? { json: {
    cloudaicompanionProject: "account-project", currentTier: { id: "free-tier" },
    ineligibleTiers: [{ tierId: "paid-tier", reasonCode: "INELIGIBLE_ACCOUNT" }],
  } } : { json: { cloudaicompanionProject: "account-project", paidTier: { id: "paid-tier" } } }
  await expect(fetchLoginProject(deps, "fixture-access")).rejects.toMatchObject({ kind: "denied" })
})

test("known rejection of another tier permits the explicitly selected tier", async () => {
  route = () => ({ json: {
    cloudaicompanionProject: "account-project", paid_tier: { id: "paid-tier" }, current_tier: { id: "free-tier" },
    ineligible_tiers: [{ tier_id: "other-tier", reason_code: "VALIDATION_REQUIRED" }],
  } })
  expect(await fetchLoginProject(deps, "fixture-access")).toEqual({ projectId: "account-project", paidTier: "paid-tier", currentTier: "free-tier" })
  expect(requests).toHaveLength(1)
})

test("onboarding uses only a provider-allowed tier with ANTIGRAVITY metadata and polls its operation", async () => {
  route = ({ path }) => {
    if (path === projectPath) return { json: { allowedTiers: [{ id: "allowed-tier" }, { id: "default-tier", isDefault: true }] } }
    if (path === onboardPath) return { json: { name: "operations/fixture" } }
    return { json: { done: true, response: { cloudaicompanionProject: { id: "new-project" } } } }
  }

  expect((await fetchLoginProject(deps, "fixture-access")).projectId).toBe("new-project")
  expect(requests.map(({ method, path }) => [method, path])).toEqual([
    ["POST", projectPath], ["POST", onboardPath], ["GET", "/v1internal/operations/fixture"],
  ])
  expect(JSON.parse(requests[1].body)).toEqual({ tierId: "default-tier", metadata: { ideType: "ANTIGRAVITY" } })
})

test.each([200, 403])("project denial (HTTP %i) does not trigger onboarding or a fallback endpoint", async (status) => {
  route = () => ({ status, json: { error: { message: "must-not-echo" }, allowedTiers: [{ id: "allowed-tier" }] } })

  const error = await fetchLoginProject(deps, "fixture-access").catch((error: unknown) => error)
  expect(error).toMatchObject({ kind: "denied" })
  expect(String(error)).not.toContain("must-not-echo")
  expect(requests.map((request) => request.path)).toEqual([projectPath])
})

test("no allowed tier means no automatic onboarding", async () => {
  route = () => ({ json: { ineligibleTiers: [{ id: "disallowed-tier" }] } })

  await expect(fetchLoginProject(deps, "fixture-access")).rejects.toThrow()
  expect(requests.map((request) => request.path)).toEqual([projectPath])
})

test("an operation name cannot redirect a bearer token outside the operations path", async () => {
  route = ({ path }) => path === projectPath
    ? { json: { allowedTiers: [{ id: "allowed-tier", isDefault: true }] } }
    : { json: { name: "operations/../../unexpected" } }

  await expect(fetchLoginProject(deps, "fixture-access")).rejects.toThrow()
  expect(requests.map((request) => request.path)).toEqual([projectPath, onboardPath])
})

test("a callback replayed before the host waits is exchanged once on the actual fallback port", async () => {
  route = browserFixture
  const blocker = createServer()
  await listen(blocker, 51121)
  const controller = new AbortController()
  try {
    const session = await startLoopbackSignIn(deps, undefined, { signal: controller.signal })
    const advertised = new URL(new URL(session.url).searchParams.get("redirect_uri")!)
    expect(advertised.hostname).toBe("localhost")
    expect(advertised.port).not.toBe("51121")
    expect(advertised.pathname).toBe("/oauth-callback")
    expect(session.method).toBe("auto")

    const target = callbackURL(session.url, { code: "fixture-code" })
    const response = await fetch(target)
    expect(response.ok).toBe(true)
    expect(response.headers.get("cache-control")).toBe("no-store")
    expect(await response.text()).not.toContain("fixture-code")
    await expect(fetch(target)).rejects.toThrow()
    expect(requests).toHaveLength(0)

    expect(await session.callback()).toEqual({
      type: "oauth", accountId: "user@example.test", access: "issued-access", refresh: "issued-refresh|account-project",
      expires: NOW + 3_600_000, metadata: { email: "user@example.test", projectId: "account-project", paidTier: "", currentTier: "",
        oauth_client: "unified", scope: SCOPES.join(" "), aicode_scope_granted: true },
    })
    expect(requests.map(({ path }) => path)).toEqual(["/token", "/token", "/userinfo", projectPath, projectPath])
    expect(new URLSearchParams(requests[0].body).get("redirect_uri")).toBe(advertised.href)
    expect(requests[2].headers.authorization).toBe("Bearer issued-access")
  } finally {
    controller.abort()
    await close(blocker)
  }
})

test("wrong path, method and state do not consume the loopback session", async () => {
  const controller = new AbortController()
  try {
    const session = await startLoopbackSignIn(deps, {}, { signal: controller.signal })
    const correct = callbackURL(session.url, { error: "access_denied" })
    const badPath = new URL(correct)
    badPath.pathname = "/not-the-callback"
    const badState = callbackURL(session.url, { state: "wrong-state", code: "fixture-code" })
    const duplicateState = new URL(correct)
    duplicateState.searchParams.append("state", "second-state")
    const statuses = await Promise.all([
      fetch(badPath), fetch(correct, { method: "POST" }), fetch(badState), fetch(duplicateState),
    ])
    expect(statuses.map(({ status }) => status)).toEqual([404, 405, 400, 400])

    const waiting = session.callback()
    expect(await Promise.race([waiting, Bun.sleep(25).then(() => "waiting")])).toBe("waiting")
    expect((await fetch(correct)).status).toBe(200)
    expect(await waiting).toMatchObject({ type: "failed", error: expect.stringMatching(/denied/i) })
    expect(requests).toHaveLength(0)
  } finally {
    controller.abort()
  }
})

test("early provider denial closes the listener without echoing its description", async () => {
  const controller = new AbortController()
  try {
    const session = await startLoopbackSignIn(deps, undefined, { signal: controller.signal })
    const target = callbackURL(session.url, { error: "access_denied", error_description: "must-not-echo" })
    expect(await (await fetch(target)).text()).not.toContain("must-not-echo")
    await expect(fetch(target)).rejects.toThrow()
    const result = await session.callback()
    expect(result).toMatchObject({ type: "failed", error: expect.stringMatching(/denied/i) })
    expect(JSON.stringify(result)).not.toContain("must-not-echo")
  } finally {
    controller.abort()
  }
})

test("an authorize abort before the host waits closes the listener", async () => {
  const controller = new AbortController()
  const session = await startLoopbackSignIn(deps, undefined, { signal: controller.signal })
  controller.abort(new Error("must-not-echo"))

  await expect(fetch(callbackURL(session.url))).rejects.toThrow()
  const result = await session.callback()
  expect(result).toMatchObject({ type: "failed", error: expect.stringMatching(/cancelled/i) })
  expect(JSON.stringify(result)).not.toContain("must-not-echo")
})

test("a callback abort closes a listener that is still waiting", async () => {
  const session = await startLoopbackSignIn(deps, undefined, { timeoutMs: 1000 })
  const controller = new AbortController()
  const waiting = session.callback(undefined, { signal: controller.signal })
  controller.abort()

  expect(await waiting).toMatchObject({ type: "failed", error: expect.stringMatching(/cancelled/i) })
  await expect(fetch(callbackURL(session.url))).rejects.toThrow()
  expect(requests).toHaveLength(0)
})

test("an unclaimed sign-in times out and closes the listener without a callback promise rejection", async () => {
  const session = await startLoopbackSignIn(deps, undefined, { timeoutMs: 40 })
  await Bun.sleep(80)

  await expect(fetch(callbackURL(session.url))).rejects.toThrow()
  expect(await session.callback()).toMatchObject({ type: "failed", error: expect.stringMatching(/timed out/i) })
})
