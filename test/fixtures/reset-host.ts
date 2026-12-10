import { spyOn } from "bun:test"
import * as files from "node:fs/promises"
import type { StoredAuth } from "../../src/auth/token-manager"
import { type Deps, userAgentOf } from "../../src/deps"
import { createPlugin } from "../../src/plugin"
import { stateFile } from "../../src/storage/state"
import { accountId, provider, start } from "./quota"

const [base, stateDir, controlURL, pause] = process.argv.slice(2)
const origin = new URL(base)
const control = new URL(controlURL)
if ([origin, control].some((url) => url.protocol !== "http:" || url.hostname !== "127.0.0.1")) throw new Error("Expected loopback")
async function waitForHost(step: string) {
  const response = await fetch(new URL(step, control), { method: "POST" })
  if (!response.ok) throw new Error("The test controller did not release the worker.")
  await response.text()
}

if (pause) {
  const rename = files.rename
  const target = stateFile(stateDir, accountId)
  let paused = false
  spyOn(files, "rename").mockImplementation(async (from, to) => {
    if (to === target && !paused) {
      paused = true
      await waitForHost("reservation")
    }
    await rename(from, to)
  })
}

const deps: Deps = {
  fetch: (input, init) => {
    if (new URL(String(input)).origin !== origin.origin) throw new Error("Expected loopback")
    return fetch(input, init)
  },
  now: () => start, oauthClientId: "dummy-client", oauthClientSecret: "",
  tokenURL: new URL("token", origin).href, authURL: origin.href, userInfoURL: origin.href,
  ccpaBase: origin.origin, ccpaProdBase: origin.origin, aicodeBase: origin.origin, userAgent: userAgentOf(), stateDir, useAICode: true,
}
const stored: StoredAuth = {
  type: "oauth", accountId, access: "dummy-broad", expires: start + 3_600_000, refresh: "dummy-refresh|test-quota-project",
}
const getAuth = async () => structuredClone(stored)
const client = { auth: {
  lock: async (_opts: unknown, work: (auth: StoredAuth) => Promise<void>) => work(await getAuth()),
  set: async () => { throw new Error("Unexpected credential write") },
} }
const hooks = createPlugin({ directory: stateDir, client, magpie: {
  cardActions: true, option: (_provider: string, key: string) => key === "prefer-aicode" ? true : undefined,
} }, deps).auth
await hooks.usage(getAuth, provider)
await waitForHost("ready")
const result = await hooks.action(getAuth, provider, { id: "reset" }).then(
  ({ message }) => ({ message }), (error: Error) => ({ error: error.message }),
)
console.log(JSON.stringify(result))
