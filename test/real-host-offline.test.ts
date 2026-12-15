import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { mkdtemp, writeFile, rm, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"

const root = path.resolve(import.meta.dir, "..")
const host = path.resolve(process.env.MAGPIE_SRC || path.join(root, "../magpie-src"), "internal/plugin/host.js")

test.skipIf(!existsSync(host))("the real Magpie host keeps an uncached, expired AGY account offline for listings and Usage", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agy-real-host-"))
  const authPath = path.join(directory, "auth.json")
  await writeFile(authPath, JSON.stringify({ "agy-cpa": {
    type: "oauth", accountId: "offline@example.test", access: "synthetic-expired", refresh: "synthetic-refresh|fixture-project", expires: 1,
  } }), "utf8")
  const child = Bun.spawn([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures/offline-host.ts"), pathToFileURL(host).href], {
    cwd: directory, stdin: "pipe", stdout: "pipe", stderr: "pipe", timeout: 25_000,
    env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "",
      HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory,
      XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", TEMP: process.env.TEMP ?? tmpdir(), TMP: process.env.TMP ?? tmpdir(),
    },
  })
  const stderr = new Response(child.stderr).text()
  const reader = child.stdout.getReader()
  const decoder = new TextDecoder()
  let buffer = ""
  let id = 0
  async function call(method: string, params: unknown): Promise<any> {
    const wanted = ++id
    child.stdin.write(JSON.stringify({ id: wanted, method, params }) + "\n")
    await child.stdin.flush()
    while (true) {
      const end = buffer.indexOf("\n")
      if (end !== -1) {
        const line = buffer.slice(0, end)
        buffer = buffer.slice(end + 1)
        const message = JSON.parse(line)
        if (message.id !== wanted) continue
        if (message.error) throw new Error(JSON.stringify(message.error))
        return message.result
      }
      const chunk = await reader.read()
      if (chunk.done) throw new Error("Host exited before its RPC reply.")
      buffer += decoder.decode(chunk.value, { stream: true })
    }
  }
  try {
    const initialized = await call("init", { directory, authPath, config: {},
      options: { "agy-cpa": { "auto-poll-usage": false } },
      plugins: [{ spec: root, target: root, options: {} }], loadMillis: 5000, listMillis: 5000,
    })
    expect(initialized.plugins).toHaveLength(1)
    expect(initialized.plugins[0].error ?? "").toBe("")
    expect(initialized.plugins[0].searches).toEqual([
      { id: "google", name: "Antigravity (Google Search)", auth: "agy-cpa" },
    ])
    for (let n = 0; n < 2; n++) {
      const listed = await call("providers", {})
      expect(JSON.stringify(listed)).toContain("agy-cpa")
      const entries = Array.isArray(listed) ? listed : (listed.providers ?? [])
      const agy = entries.find((entry: { id: string }) => entry.id === "agy-cpa")
      expect(agy?.models?.some((m: { id: string; searches?: boolean }) => m.id === "gemini-4-carbon" && m.searches === true)).toBe(true)
    }
    const kept = await call("keepSignedIn", { provider: "agy-cpa", account: "agy-cpa" })
    expect(kept.due).toBe(false)
    const usage = await call("usage", { provider: "agy-cpa", account: "agy-cpa" })
    expect(JSON.stringify(usage)).toContain("windows")
  } finally {
    child.kill()
    await child.exited
    await reader.cancel().catch(() => {})
    const diagnostics = await stderr
    expect(diagnostics).not.toContain("UNEXPECTED_NETWORK_CALL")
    await rm(authPath)
    await rmdir(directory)
  }
}, 30_000)
