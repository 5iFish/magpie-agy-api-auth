import { expect, test } from "bun:test"
import path from "node:path"
import * as constants from "../src/constants"
import { defaultDeps, userAgentOf, type Fetch } from "../src/deps"
import { AgyPlugin } from "../src/index"

function withEnvironment<Result>(environment: Record<string, string>, run: () => Result): Result {
  const previous = process.env
  try {
    process.env = environment
    return run()
  } finally {
    process.env = previous
  }
}

test("the public package and display names change without moving saved agy-cpa accounts", async () => {
  const manifest = await Bun.file(new URL("../package.json", import.meta.url)).json()
  expect(constants.PROVIDER_ID).toBe("agy-cpa")
  expect(constants.STATE_DIR).toBe("agy-cpa-state")
  expect(constants.PROVIDER_NAME).toBe("Antigravity (Code Assist API)")
  expect(constants.PACKAGE_NAME).toBe("magpie-agy-api-auth")
  expect(manifest.name).toBe(constants.PACKAGE_NAME)
  expect(manifest.description).toContain("对话客户端需安装并使用 Antigravity CLI（agy）")
  expect(manifest.description).toContain("Magpie 插件宿主无需安装 agy")
  expect(manifest.repository).toEqual({
    type: "git",
    url: "git+https://github.com/5iFish/magpie-agy-api-auth.git",
  })
  expect(manifest.keywords).toContain("magpie-plugin")
  expect(manifest.magpie.name).toBe("Antigravity (Code Assist API) — Unofficial")
  expect(manifest.magpie.summary.en).toContain("not reviewed or endorsed by Magpie")
  expect(manifest.magpie.summary.zh).toContain("未经 Magpie 项目审核或背书")
  expect(manifest.magpie.icon).toBe("https://raw.githubusercontent.com/yetone/magpie/main/site/public/icons/antigravity-color.svg")
})

test("default OAuth scopes match Antigravity CPA", () => {
  expect(constants.AICODE_SCOPE).toBe("https://www.googleapis.com/auth/aicode")
  expect(constants.SCOPES).toEqual([
    "https://www.googleapis.com/auth/cloud-platform",
    "https://www.googleapis.com/auth/userinfo.email",
    "https://www.googleapis.com/auth/userinfo.profile",
    "https://www.googleapis.com/auth/aicode",
    "https://www.googleapis.com/auth/cclog",
    "https://www.googleapis.com/auth/experimentsandconfigs",
  ])
})

test("cooldown defaults allow immediate live refresh on Magpie usage reads", () => {
  expect(constants.MIN_POLL_COOLDOWN_MIN).toBe(0)
  expect(constants.DEFAULT_POLL_COOLDOWN_MIN).toBe(0)
})

test("defaultDeps uses the documented public URLs and local state directory", () => {
  const deps = withEnvironment({}, () => defaultDeps("workspace"))

  expect(deps).toMatchObject({
    authURL: "https://accounts.google.com/o/oauth2/v2/auth",
    tokenURL: "https://oauth2.googleapis.com/token",
    userInfoURL: "https://www.googleapis.com/oauth2/v2/userinfo?alt=json",
    ccpaBase: "https://daily-cloudcode-pa.googleapis.com",
    ccpaProdBase: "https://cloudcode-pa.googleapis.com",
    aicodeBase: "https://aicode.googleapis.com",
    stateDir: path.join("workspace", "agy-cpa-state"),
    userAgent: `antigravity/hub/${constants.DEFAULT_UA_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=${constants.DEFAULT_UA_CL})`,
  })
  expect(constants.CCPA_API_VERSION).toBe("v1internal")
  expect(constants.AICODE_API_VERSION).toBe("v1alpha")
})

test("defaultDeps defaults to Antigravity OAuth client and honors runtime environment overrides", () => {
  const defaults = withEnvironment({}, () => defaultDeps("workspace"))
  expect(defaults.oauthClientId).toBe(constants.OAUTH_CLIENT_ID)
  expect(defaults.oauthClientSecret).toBe(constants.OAUTH_CLIENT_SECRET)

  const clearedSecret = withEnvironment({
    AGY_CPA_OAUTH_CLIENT_SECRET: "",
  }, () => defaultDeps("workspace"))
  expect(clearedSecret.oauthClientId).toBe(constants.OAUTH_CLIENT_ID)
  expect(clearedSecret.oauthClientSecret).toBe("")

  const customPublic = withEnvironment({
    AGY_CPA_OAUTH_CLIENT_ID: "dummy-runtime-id",
  }, () => defaultDeps("workspace"))
  expect(customPublic.oauthClientId).toBe("dummy-runtime-id")
  expect(customPublic.oauthClientSecret).toBe("")

  const runtimeSecret = "fixture-oauth-client-secret"
  const withCredentials = withEnvironment({
    AGY_CPA_OAUTH_CLIENT_ID: "dummy-runtime-id",
    AGY_CPA_OAUTH_CLIENT_SECRET: runtimeSecret,
  }, () => defaultDeps("workspace"))
  expect(withCredentials.oauthClientId).toBe("dummy-runtime-id")
  expect(withCredentials.oauthClientSecret).toBe(runtimeSecret)
})

test("userAgentOf defaults to Antigravity Hub UA and accepts safe overrides", () => {
  const expected = `antigravity/hub/${constants.DEFAULT_UA_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=${constants.DEFAULT_UA_CL})`
  expect(userAgentOf()).toBe(expected)
  expect(userAgentOf("  local-test  ")).toBe("local-test")
  expect(userAgentOf("antigravity/hub/2.38.0 (aidev_client)")).toBe("antigravity/hub/2.38.0 (aidev_client)")
  expect(userAgentOf("unsafe\r\nheader")).toBe(expected)
})

test("defaultDeps fetch uses the current host fetch and forwards the request", async () => {
  const originalFetch = globalThis.fetch
  const initialRoute: Fetch = async () => new Response("initial route")
  const currentRoute: Fetch = async (input, init) => new Response(`${input} ${init?.method}`)
  try {
    globalThis.fetch = Object.assign(initialRoute, { preconnect: () => {} })
    const deps = withEnvironment({}, () => defaultDeps("workspace"))
    globalThis.fetch = Object.assign(currentRoute, { preconnect: () => {} })

    const response = await deps.fetch(new URL("data:text/plain,example"), { method: "POST" })
    expect(await response.text()).toBe("data:text/plain,example POST")
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("AgyPlugin registers auth methods and passes models through without an empty chat.headers hook", async () => {
  const hooks = await AgyPlugin({ directory: "workspace", client: {} })
  const models = { sample: { label: "Sample model" } }

  expect(hooks.auth).toMatchObject({ provider: "agy-cpa", keepAlive: false })
  expect(hooks.auth.methods.map(({ type }) => type)).toEqual(["oauth", "api"])
  expect("refresh" in hooks.auth).toBe(false)
  expect(hooks.provider.id).toBe("agy-cpa")
  expect(await hooks.provider.models({ models })).toBe(models)
  expect(await hooks.config({})).toBeUndefined()
  expect("chat.headers" in hooks).toBe(false)
})
