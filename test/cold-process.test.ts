import { expect, test } from "bun:test"
import { mkdtemp, readdir, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

test("independent cold processes list seeds without reading credentials or attempting discovery", async () => {
  const directory = await mkdtemp(path.join(tmpdir(), "agy-cold-process-"))
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const child = Bun.spawnSync([process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures/cold-model-list.ts"),
        "http://127.0.0.1:1", directory, "cold@example.test"], {
        cwd: directory, stdout: "pipe", stderr: "pipe", timeout: 30_000,
        env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", HOME: directory, USERPROFILE: directory,
          TEMP: tmpdir(), TMP: tmpdir(), BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      })
      expect(child.stderr.toString()).toBe("")
      expect(child.exitCode).toBe(0)
      expect(JSON.parse(child.stdout.toString())).toEqual({ ids: ["seed"], networkCalls: 0, authReads: 0 })
    }
    expect(await readdir(directory)).toEqual([])
  } finally { await rmdir(directory) }
}, 65_000)
