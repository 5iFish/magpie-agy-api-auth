import { expect, test } from "bun:test"
import { readFile } from "node:fs/promises"
import { AgyPlugin } from "../src/index"

const hostInput = {
  directory: "unused",
  magpie: { option: () => undefined, options: () => ({}), cardActions: true },
  client: { auth: { set: async () => {} } },
}

async function manifest() {
  return JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
}

test("the package exposes a loadable ESM server and root entry", async () => {
  const pkg = await manifest()
  expect(pkg.version).toBe("0.1.10")
  expect(pkg.type).toBe("module")
  expect(pkg.main).toBe("./dist/index.js")
  expect(pkg.exports["./server"]).toBe(pkg.main)
  expect(pkg.exports["."]).toBe(pkg.main)
  const server = await import(`${pkg.name}/server`)
  const root = await import(pkg.name)
  expect(typeof server.AgyPlugin).toBe("function")
  expect(root.AgyPlugin).toBe(server.AgyPlugin)
})

test("the manifest advertises only the supported numeric polling interval", async () => {
  const pkg = await manifest()
  expect(pkg.magpie.options).toEqual({ pollCooldownMinutes: 0 })
})

test("the factory returns the Magpie provider and auth hooks without host renewal", async () => {
  const hooks = await AgyPlugin(hostInput)
  expect(typeof hooks.config).toBe("function")
  expect(hooks.auth).toMatchObject({
    provider: "agy-cpa",
    keepAlive: false,
    loader: expect.any(Function),
    usage: expect.any(Function),
    action: expect.any(Function),
    import: expect.any(Function),
  })
  expect(hooks.auth).not.toHaveProperty("refresh")
  expect(Array.isArray(hooks.auth.methods)).toBe(true)
  expect(hooks.provider).toMatchObject({ id: "agy-cpa", models: expect.any(Function) })
  expect(hooks).not.toHaveProperty("chat.headers")
})

test("the config hook registers one Google SDK provider with seed models", async () => {
  const hooks = await AgyPlugin(hostInput)
  const config: { provider?: Record<string, unknown> } = {}
  await hooks.config(config)
  const providers = config.provider ?? {}
  expect(Object.keys(providers)).toEqual(["agy-cpa"])
  const provider = providers["agy-cpa"] as { npm: string; models: Record<string, unknown> }
  expect(provider.npm).toBe("@ai-sdk/google")
  expect(Object.keys(provider.models).length).toBeGreaterThan(0)
})
