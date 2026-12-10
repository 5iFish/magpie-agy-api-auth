import type { StoredAuth } from "../../src/auth/token-manager"
import { type Deps, userAgentOf } from "../../src/deps"
import { createPlugin } from "../../src/plugin"

const [base, stateDir, accountId] = process.argv.slice(2)
const origin = new URL(base)
if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") throw new Error("Expected a loopback fixture")

let networkCalls = 0
let authReads = 0
const deps: Deps = {
  fetch: async () => { networkCalls++; throw new Error("Ordinary listing must not make network requests") },
  now: () => 1_800_000_000_000, oauthClientId: "fixture-client", oauthClientSecret: "",
  tokenURL: new URL("token", origin).href, authURL: origin.href, userInfoURL: origin.href,
  ccpaBase: origin.origin, ccpaProdBase: origin.origin, aicodeBase: origin.origin, userAgent: userAgentOf(), stateDir,
}
const auth: StoredAuth = {
  type: "oauth", accountId, access: "fixture-access", expires: deps.now() + 3_600_000, refresh: "fixture-refresh|fixture-project",
}
const client = { auth: {
  lock: async () => { authReads++; throw new Error("Ordinary listing must not read credentials") },
  set: async () => { throw new Error("Unexpected renewal of fixture access") },
} }
const hook = createPlugin({ directory: stateDir, client, magpie: { option: () => false } }, deps).provider.models
const models = await hook({ models: { seed: {} } }, { auth })
console.log(JSON.stringify({ ids: Object.keys(models), fellBack: Reflect.get(models, Symbol.for("magpie.fellBack")), networkCalls, authReads }))
