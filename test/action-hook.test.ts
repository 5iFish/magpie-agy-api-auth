import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import * as files from "node:fs/promises"
import path from "node:path"
import { readState, stateFile, updateState } from "../src/storage/state"
import { createCreditsProbe } from "../src/quota/credits"
import { accountId, bankedReset, cachedQuota, claimPath, consumerStatus, provider, quotaFixture, quotaPath, start } from "./fixtures/quota"

let fixture: Awaited<ReturnType<typeof quotaFixture>>

beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })

function resetHost(pause = false) {
  const ready = Promise.withResolvers<void>(), start = Promise.withResolvers<void>()
  const reserved = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const control = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 0, async fetch(request) {
    switch (new URL(request.url).pathname) {
      case "/ready": ready.resolve(); await start.promise; break
      case "/reservation": reserved.resolve(); await release.promise; break
      default: return new Response(null, { status: 404 })
    }
    return new Response(null, { status: 204 })
  } })
  const child = Bun.spawn([
    process.execPath, "--no-env-file", path.join(import.meta.dir, "fixtures", "reset-host.ts"),
    fixture.deps.aicodeBase, fixture.directory, control.url.href, ...(pause ? ["pause"] : []),
  ], { stdout: "pipe", stderr: "pipe", timeout: 60_000 })
  const result = Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]).then(([code, stdout, stderr]) => {
    if (code !== 0) throw new Error(`Reset host exited ${code}: ${stderr}`)
    return JSON.parse(stdout) as { message?: string; error?: string }
  }).finally(() => control.stop(true))
  const until = (event: Promise<void>) => Promise.race([event, result.then(() => { throw new Error("Worker exited before the requested step") })])
  return { result, ready: () => until(ready.promise), reserving: () => until(reserved.promise), start: start.resolve, resume: release.resolve }
}

test("refresh-quota bypasses the poll cooldown and writes the returned snapshot", async () => {
  await fixture.seed(cachedQuota())
  fixture.advance(1000)
  const { action } = fixture.hooks()
  expect(typeof action).toBe("function")
  const result = await action(fixture.getAuth, provider, { id: "refresh-quota" })
  expect(result).toEqual({ message: "Quota refreshed", messages: { zh: "额度已刷新", "zh-TW": "額度已重新整理" } })
  expect((await readState(fixture.directory, accountId)).quota).toMatchObject({ fetchedAt: start + 1000, creditAmount: 1200, resets: [{ resetId: "r-1" }] })
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("manual quota refresh restores Credits immediately after verified same-project balance recovery", async () => {
  await fixture.seed(cachedQuota({ creditsUsable: false }))
  await updateState(fixture.directory, accountId, () => ({
    creditsUnavailableProject: "test-quota-project", creditsUnavailableUntil: start + 600_000,
  }))
  const session = { accountId, project: "test-quota-project", resetRevision: 0, token: "dummy-scoped", active: async () => true }
  expect(await createCreditsProbe(fixture.deps)(session)).toBe(false)
  fixture.advance(1000)
  await fixture.hooks().action(fixture.getAuth, provider, { id: "refresh-quota" })
  expect((await readState(fixture.directory, accountId)).quota).toMatchObject({
    project: "test-quota-project", creditsUsable: true, creditsCheckedAt: start + 1000,
  })
  expect(await createCreditsProbe(fixture.deps)(session)).toBe(true)
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test.each(["another project", "refused", "malformed credits", "unusable credits"])(
  "manual quota refresh preserves the Credits cooldown for %s", async (reason) => {
    const negativeProject = reason === "another project" ? "other-project" : "test-quota-project"
    await fixture.seed(cachedQuota({ creditsUsable: false }))
    await updateState(fixture.directory, accountId, () => ({
      creditsUnavailableProject: negativeProject, creditsUnavailableUntil: start + 600_000,
    }))
    fixture.handle((_request, route) => {
      if (route !== quotaPath || reason === "another project") return fixture.reply(route)
      if (reason === "refused") return Response.json({ error: { status: "PERMISSION_DENIED" } }, { status: 403 })
      return Response.json({ ...consumerStatus, availableCredits: [{ creditType: "GOOGLE_ONE_AI",
        creditAmount: reason === "unusable credits" ? 0 : 1200,
        ...(reason === "unusable credits" ? { minimumUsableCreditAmount: 100 } : {}),
      }] })
    })
    fixture.advance(1000)
    const refreshed = fixture.hooks().action(fixture.getAuth, provider, { id: "refresh-quota" })
    if (reason === "refused") await expect(refreshed).rejects.toThrow()
    else await refreshed
    expect(await readState(fixture.directory, accountId)).toMatchObject({
      creditsUnavailableProject: negativeProject, creditsUnavailableUntil: start + 600_000,
    })
    expect(await createCreditsProbe(fixture.deps)({ accountId, project: negativeProject, resetRevision: 0,
      token: "dummy-scoped", active: async () => true })).toBe(false)
    expect(fixture.hits).toEqual(["/token", quotaPath])
  },
)

test.each(["another project", "unbound legacy cache"])("the quota card hides reset offers and Credits from %s until refreshed", async (source) => {
  const existing = cachedQuota({ ...(source === "unbound legacy cache" ? { project: undefined } : {}), resets: [bankedReset("old-card")] })
  existing.windows[0].used = 100
  await fixture.seed(existing)
  const { action, usage } = fixture.hooks({ "auto-poll-usage": false, "use-credits-fallback": true })
  if (source === "another project") {
    const prior = await usage(fixture.getAuth, provider)
    expect(prior.actions?.map(({ id }) => id)).toContain("reset")
    fixture.setAuth({ refresh: "fixture-reimport|projects/replacement:project" })
    await expect(action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow(/changed/i)
  }
  const unverified = await usage(fixture.getAuth, provider)
  expect(unverified.actions?.map(({ id }) => id)).toEqual(["refresh-quota"])
  expect(unverified.resets).toBeUndefined()
  expect(unverified.windows.some(({ credits, name, used }) => credits || name === "AI Credits" || used === 100)).toBe(false)
  await expect(action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow()
  expect(fixture.hits).toEqual([])
  expect((await readState(fixture.directory, accountId)).quota?.resets[0].resetId).toBe("old-card")

  const project = source === "another project" ? "replacement:project" : "test-quota-project"
  fixture.handle((request, route) => {
    if (route === quotaPath) expect(request.headers.get("X-Goog-User-Project")).toBe(project)
    return fixture.reply(route)
  })
  await action(fixture.getAuth, provider, { id: "refresh-quota" })
  const verified = await usage(fixture.getAuth, provider)
  expect(verified.actions?.map(({ id }) => id)).toEqual(["refresh-quota", "reset"])
  expect(verified.windows.some(({ credits }) => credits)).toBe(true)
  expect((await readState(fixture.directory, accountId)).quota).toMatchObject({ project, resets: [{ resetId: "r-1" }] })
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("a delayed claim records its original project guard without modifying the replacement project's quota", async () => {
  const arrived = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  await fixture.seed(cachedQuota({ resets: [bankedReset("old-card", { remainingCount: 2 })] }))
  fixture.handle(async (_request, route) => {
    if (route === claimPath) {
      arrived.resolve()
      await release.promise
      return Response.json({ quotaSummary: { bankedResets: [bankedReset("old-card")] } })
    }
    return fixture.reply(route)
  })
  const first = fixture.hooks()
  await first.usage(fixture.getAuth, provider)
  const claim = first.action(fixture.getAuth, provider, { id: "reset" })
  try {
    await Promise.race([arrived.promise, claim])
    fixture.setAuth({ refresh: "fixture-reimport|replacement-project" })
    await fixture.hooks().action(fixture.getAuth, provider, { id: "refresh-quota" })
  } finally {
    release.resolve()
    await claim
  }
  expect((await claim).message).toMatch(/used.*could not be refreshed/i)
  const { quota, quotaResetGuards } = await readState(fixture.directory, accountId)
  expect(quota?.resets.map(({ resetId }) => resetId)).toEqual(["r-1"])
  expect(quota?.project).toBe("replacement-project")
  expect(quotaResetGuards).toMatchObject([{ project: "test-quota-project", resetId: "old-card", maxRemaining: 1, confirmed: true }])
  expect(fixture.hits.filter((route) => route !== "/token")).toEqual([claimPath, quotaPath])
})

test("reset claims the first eligible offered card and reads quota once afterward", async () => {
  await fixture.seed(cachedQuota({ resets: [
    bankedReset("later", { expireTime: "2026-12-10T00:00:00Z" }), bankedReset("not-allowed", { claimable: false }), bankedReset(),
  ] }))
  const { action, usage } = fixture.hooks()
  fixture.handle(async (request, route) => {
    if (route === claimPath) {
      expect(await request.json()).toEqual({ resetId: "r-1", requestId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
    }
    if (route === quotaPath) return Response.json({ ...consumerStatus, quotaSummary: { ...consumerStatus.quotaSummary, bankedResets: [] } })
    return fixture.reply(route)
  })
  expect((await usage(fixture.getAuth, provider)).actions?.[0].id).toBe("reset")
  const result = await action(fixture.getAuth, provider, { id: "reset" })
  expect(result.message).toContain("used")
  expect(result.messages).toHaveProperty("zh-TW")
  expect((await readState(fixture.directory, accountId)).quota?.resets).toEqual([])
  expect(fixture.hits).toEqual(["/token", claimPath, quotaPath])
})

test("secondary reset IDs are stable, unique, localized, and capped at three resets", async () => {
  const { resetActions } = await import("../src/quota/adapter")
  expect(resetActions([bankedReset("no-date", { expireTime: "" })], accountId)[0].id).toBe("reset")
  const resets = [
    bankedReset("third", { expireTime: "2026-12-11T00:00:00Z" }), bankedReset("first"),
    bankedReset("fourth", { expireTime: "2026-12-12T00:00:00Z" }), bankedReset("second", { expireTime: "2026-12-10T00:00:00Z", remainingCount: 2 }),
  ]
  await fixture.seed(cachedQuota({ resets }))
  const { action, usage } = fixture.hooks()
  const actions = (await usage(fixture.getAuth, provider)).actions!
  expect(actions).toHaveLength(3)
  expect(new Set(actions.map(({ id }) => id)).size).toBe(3)
  expect(actions.every(({ id }) => /^[a-z0-9_-]{1,40}$/.test(id))).toBe(true)
  expect(actions[1]).toMatchObject({ label: expect.stringContaining("2"), confirms: { zh: expect.stringContaining(accountId), "zh-TW": expect.stringContaining(accountId) } })
  await fixture.seed(cachedQuota({ resets: resets.toReversed() }))
  expect((await usage(fixture.getAuth, provider)).actions).toEqual(actions)
  fixture.handle(async (request, route) => {
    if (route === claimPath) expect(await request.json()).toMatchObject({ resetId: "second" })
    return fixture.reply(route)
  })
  expect((await action(fixture.getAuth, provider, { id: actions[1].id })).message).toContain("used")
})

test("unoffered, unclaimable and unknown actions are refused without networking", async () => {
  const { action, usage } = fixture.hooks()
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  await expect(action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow()
  await fixture.seed(cachedQuota({ resets: [bankedReset("closed", { claimable: false })] }))
  await usage(fixture.getAuth, provider)
  await expect(action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow()
  await expect(action(fixture.getAuth, provider, { id: "nope" })).rejects.toThrow("the card doesn't have the action nope")
  expect(fixture.hits).toEqual([])
})

test.each(["changed", "expired"])("the generic reset uses the earliest eligible card when the previous first card is %s", async (reason) => {
  const first = bankedReset("first", { label: "Specific original window", expireTime: new Date(start + 1000).toISOString() })
  const next = bankedReset("next")
  await fixture.seed(cachedQuota({ resets: [first, next] }))
  const { action, usage } = fixture.hooks()
  const primary = (await usage(fixture.getAuth, provider)).actions?.find(({ id }) => id === "reset")
  if (reason === "changed") await fixture.seed(cachedQuota({ resets: [next] }))
  else fixture.advance(1000)
  const claimed: string[] = []
  fixture.handle(async (request, route) => {
    if (route === claimPath) claimed.push((await request.json()).resetId)
    return fixture.reply(route)
  })
  expect((await action(fixture.getAuth, provider, { id: "reset" })).message).toContain("used")
  expect(claimed).toEqual(["next"])
  expect(primary?.confirm).toMatch(/1 reset card.*earliest eligible.*(time|run)/i)
  for (const terms of [primary?.confirm, ...Object.values(primary?.confirms ?? {})]) {
    expect(terms).toContain(accountId)
    expect(terms).not.toContain(first.label)
    expect(terms).not.toContain(first.expireTime)
  }
})

test("a republished alternate with the same vendor reset ID cannot inherit an old confirmation", async () => {
  const primary = bankedReset()
  const alternate = bankedReset("second", { expireTime: "2026-12-10T00:00:00Z" })
  await fixture.seed(cachedQuota({ resets: [primary, alternate] }))
  const { action, usage } = fixture.hooks()
  const oldId = (await usage(fixture.getAuth, provider)).actions![1].id
  await fixture.seed(cachedQuota({ resets: [primary, { ...alternate, remainingCount: 2 }] }))
  const newer = (await usage(fixture.getAuth, provider)).actions![1]
  await expect(action(fixture.getAuth, provider, { id: oldId })).rejects.toThrow()
  expect(newer.id).not.toBe(oldId)
  expect(newer.confirm).toContain(alternate.expireTime)
  expect(fixture.hits).toEqual([])
})

test("an exact alternate offer is rechecked after the token exchange", async () => {
  const { action, usage } = fixture.hooks()
  const primary = bankedReset()
  const alternate = bankedReset("second", { expireTime: "2026-12-10T00:00:00Z" })
  await fixture.seed(cachedQuota({ resets: [primary, alternate] }))
  const id = (await usage(fixture.getAuth, provider)).actions![1].id
  fixture.handle(async (_request, route) => {
    if (route === "/token") await fixture.seed(cachedQuota({ resets: [primary, { ...alternate, remainingCount: 2 }] }))
    return fixture.reply(route)
  })
  await expect(action(fixture.getAuth, provider, { id })).rejects.toThrow(/changed|expired/i)
  expect(fixture.hits).toEqual(["/token"])
})

test("independent hosts cannot both POST while the first reservation is being committed", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset(), bankedReset("second")] }))
  const first = resetHost(true), second = resetHost()
  try {
    // Neither process is starting up while the other holds the reservation lock.
    await Promise.all([first.ready(), second.ready()])
    first.start()
    await first.reserving()
    second.start()
    expect((await second.result).error).toMatch(/in progress/i)
  } finally {
    first.start(); second.start(); first.resume()
    await Promise.allSettled([first.result, second.result])
  }
  expect(fixture.hits.filter((hit) => hit === claimPath)).toHaveLength(1)
  expect((await first.result).message).toContain("used")
}, 60_000)

test("an independent state patch cannot overwrite or be overwritten by reset reservation", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const first = resetHost(true)
  const contended = Promise.withResolvers<void>()
  const file = `${stateFile(fixture.directory, accountId)}.write-lock`
  const open = files.open
  const locking = spyOn(files, "open").mockImplementation(async (name, flags, mode) => {
    try { return await open(name, flags, mode) } catch (error) {
      if (String(name) === file && flags === "wx" && (error as NodeJS.ErrnoException).code === "EEXIST") contended.resolve()
      throw error
    }
  })
  let patch: Promise<void> | undefined
  try {
    await first.ready()
    first.start()
    await first.reserving()
    patch = updateState(fixture.directory, accountId, () => ({ creditsUnavailableUntil: start + 2000 }))
    await Promise.race([contended.promise, patch.then(() => { throw new Error("Patch did not contend for the reservation write lock") })])
  } finally {
    locking.mockRestore()
    first.start(); first.resume()
    await Promise.all([first.result, patch])
  }
  const state = await readState(fixture.directory, accountId)
  expect(state.creditsUnavailableUntil).toBe(start + 2000)
  expect(state.quotaResetGuards).toMatchObject([{ resetId: "r-1", confirmed: true }])
  expect(fixture.hits.filter((hit) => hit === claimPath)).toHaveLength(1)
}, 60_000)

test("concurrent clicks make one claim and a failed follow-up still persists consumption and summary", async () => {
  const { action, usage } = fixture.hooks()
  await fixture.seed(cachedQuota({ resets: [bankedReset("r-1", { remainingCount: 2 })] }))
  await usage(fixture.getAuth, provider)
  fixture.handle((_request, route) => {
    if (route === claimPath) return Response.json({ quotaSummary: { groups: consumerStatus.quotaSummary.groups } })
    if (route === quotaPath) return new Response("private-vendor-text", { status: 503 })
    return fixture.reply(route)
  })
  const results = await Promise.allSettled([action(fixture.getAuth, provider, { id: "reset" }), action(fixture.getAuth, provider, { id: "reset" })])
  expect(results.filter(({ status }) => status === "rejected")).toHaveLength(1)
  expect(results.find(({ status }) => status === "fulfilled")).toMatchObject({ value: { message: expect.stringMatching(/used.*could not be refreshed/i) } })
  expect((await readState(fixture.directory, accountId)).quota).toMatchObject({ creditAmount: 1200, resets: [{ remainingCount: 1 }] })
  const card = await usage(fixture.getAuth, provider)
  expect(card.windows.find(({ pool, name }) => pool === "Shared pool" && name === "5 hours")?.used).toBe(100)
  expect(card.actions).toBeUndefined()
  expect(fixture.hits).toEqual(["/token", claimPath, quotaPath])
})

test("an explicitly empty claim summary clears old reset offers even if the follow-up fails", async () => {
  const { action, usage } = fixture.hooks()
  await fixture.seed(cachedQuota({ resets: [bankedReset(), bankedReset("second")] }))
  await usage(fixture.getAuth, provider)
  fixture.handle((_request, route) => {
    if (route === claimPath) return Response.json({ quota_summary: { banked_resets: [] } })
    if (route === quotaPath) return new Response(null, { status: 503 })
    return fixture.reply(route)
  })
  expect((await action(fixture.getAuth, provider, { id: "reset" })).message).toMatch(/used.*could not be refreshed/i)
  expect((await readState(fixture.directory, accountId)).quota?.resets).toEqual([])
  expect((await usage(fixture.getAuth, provider)).actions).toBeUndefined()
  expect(fixture.hits).toEqual(["/token", claimPath, quotaPath])
})

test("a delayed pre-claim refresh cannot restore old inventory after the claim is reconciled", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset("r-1", { remainingCount: 2 })] }))
  const { action, usage } = fixture.hooks()
  await usage(fixture.getAuth, provider)
  const { promise: reading, resolve } = Promise.withResolvers<void>()
  const { promise: paused, resolve: resume } = Promise.withResolvers<void>()
  let calls = 0
  fixture.handle(async (_request, route) => {
    if (route !== quotaPath) return fixture.reply(route)
    if (++calls !== 1) return fixture.reply(route)
    resolve()
    await paused
    return Response.json({ ...consumerStatus, quotaSummary: {
      ...consumerStatus.quotaSummary, bankedResets: [{ ...consumerStatus.quotaSummary.bankedResets[0], remainingCount: 2 }],
    } })
  })
  const stale = fixture.hooks().action(fixture.getAuth, provider, { id: "refresh-quota" })
  try {
    await Promise.race([reading, stale])
    expect((await action(fixture.getAuth, provider, { id: "reset" })).message).toContain("refreshed")
    expect((await readState(fixture.directory, accountId)).quota?.resets[0].remainingCount).toBe(1)
  } finally {
    resume()
  }
  await expect(stale).rejects.toThrow(/changed during the read/i)
  expect((await readState(fixture.directory, accountId)).quota?.resets[0].remainingCount).toBe(1)
  expect(fixture.hits.filter((hit) => hit === claimPath)).toHaveLength(1)
})

test.each(["HTTP 503", "in-band deadline"])("an uncertain %s claim cannot be repeated after restart and a refresh with the old count", async (outcome) => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const initial = fixture.hooks()
  await initial.usage(fixture.getAuth, provider)
  fixture.handle((_request, route) => route !== claimPath ? fixture.reply(route) : outcome === "HTTP 503"
    ? new Response("private-vendor-text", { status: 503 })
    : Response.json({ error: { status: "DEADLINE_EXCEEDED", code: 4, message: "private-vendor-text" } }))
  await expect(initial.action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow(/could not be confirmed/i)
  expect((await readState(fixture.directory, accountId)).quotaResetGuards).toMatchObject([{ resetId: "r-1", confirmed: false }])
  const restarted = fixture.hooks()
  await restarted.action(fixture.getAuth, provider, { id: "refresh-quota" })
  expect((await restarted.usage(fixture.getAuth, provider)).actions).toBeUndefined()
  await expect(restarted.action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow()
  expect(fixture.hits).toEqual(["/token", claimPath, "/token", quotaPath])
})

test.each(["PERMISSION_DENIED", "DEADLINE_EXCEEDED", "unrecognized"])("a wrapped reset error (%s) never reports consumption or refreshes quota", async (outcome) => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const { usage, action } = fixture.hooks()
  await usage(fixture.getAuth, provider)
  const error = outcome === "unrecognized" ? {} : { status: outcome, message: "private-fixture-reset-error" }
  fixture.handle((_request, route) => route === claimPath ? Response.json({ response: { error } }) : fixture.reply(route))
  const refused = outcome === "PERMISSION_DENIED"
  await expect(action(fixture.getAuth, provider, { id: "reset" })).rejects.toThrow(refused ? /refused/i : /could not be confirmed/i)
  expect(fixture.hits).toEqual(["/token", claimPath])
  const { quota, quotaResetGuards } = await readState(fixture.directory, accountId)
  expect(quota?.resets[0].remainingCount).toBe(1)
  if (refused) expect(quotaResetGuards).toBeUndefined()
  else expect(quotaResetGuards).toMatchObject([{ project: "test-quota-project", resetId: "r-1", maxRemaining: 0, confirmed: false }])
  expect((await usage(fixture.getAuth, provider)).actions?.map(({ id }) => id)).toEqual(refused ? ["reset"] : undefined)
})

test("an abort after POST keeps the guard when the claim response is not known", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const { usage, action } = fixture.hooks()
  await usage(fixture.getAuth, provider)
  const { promise: sent, resolve } = Promise.withResolvers<void>()
  const { promise: paused, resolve: resume } = Promise.withResolvers<void>()
  fixture.handle(async (_request, route) => {
    if (route === claimPath) { resolve(); await paused }
    return fixture.reply(route)
  })
  const controller = new AbortController()
  const claim = action(fixture.getAuth, provider, { id: "reset", signal: controller.signal })
  try {
    await Promise.race([sent, claim])
    controller.abort()
    await expect(claim).rejects.toThrow(/could not be confirmed/i)
  } finally {
    resume()
  }
  expect((await readState(fixture.directory, accountId)).quotaResetGuards).toEqual([
    { project: "test-quota-project", resetId: "r-1", expireTime: bankedReset().expireTime, maxRemaining: 0, confirmed: false },
  ])
  expect(fixture.hits).toEqual(["/token", claimPath])
})

test("refresh cancellation reaches the in-flight quota request without leaking the abort reason", async () => {
  const { action } = fixture.hooks()
  const { promise: arrived, resolve } = Promise.withResolvers<void>()
  const { promise: paused, resolve: resume } = Promise.withResolvers<void>()
  fixture.handle(async (_request, route) => {
    if (route === quotaPath) { resolve(); await paused }
    return fixture.reply(route)
  })
  const controller = new AbortController()
  const result = action(fixture.getAuth, provider, { id: "refresh-quota", signal: controller.signal })
  try {
    await Promise.race([arrived, result])
    controller.abort("private-abort-reason")
    await expect(result).rejects.toThrow(/cancelled/i)
    await expect(result).rejects.not.toThrow("private-abort-reason")
  } finally {
    resume()
  }
  expect((await readState(fixture.directory, accountId)).quota).toBeUndefined()
  expect(fixture.hits).toEqual(["/token", quotaPath])
})

test("an abort during the post-claim read cannot erase the accepted debit", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const { action, usage } = fixture.hooks()
  await usage(fixture.getAuth, provider)
  const { promise: arrived, resolve } = Promise.withResolvers<void>()
  const { promise: paused, resolve: resume } = Promise.withResolvers<void>()
  fixture.handle(async (_request, route) => {
    if (route === quotaPath) { resolve(); await paused }
    return fixture.reply(route)
  })
  const controller = new AbortController()
  const result = action(fixture.getAuth, provider, { id: "reset", signal: controller.signal })
  try {
    await Promise.race([arrived, result])
    controller.abort()
    expect((await result).message).toMatch(/used.*could not be refreshed/i)
  } finally {
    resume()
  }
  expect((await readState(fixture.directory, accountId)).quota?.resets[0].remainingCount).toBe(0)
  expect(fixture.hits).toEqual(["/token", claimPath, quotaPath])
})

test("a cancellation after the accepted claim response still records the debit", async () => {
  await fixture.seed(cachedQuota({ resets: [bankedReset()] }))
  const { action, usage } = fixture.hooks()
  await usage(fixture.getAuth, provider)
  const controller = new AbortController()
  const rawFetch = fixture.deps.fetch
  fixture.deps.fetch = async (input, init) => {
    const response = await rawFetch(input, init)
    if (new URL(String(input)).pathname === claimPath) controller.abort()
    return response
  }
  const result = await action(fixture.getAuth, provider, { id: "reset", signal: controller.signal })
  expect(result.message).toMatch(/used.*could not be refreshed/i)
  expect((await readState(fixture.directory, accountId)).quota?.resets[0].remainingCount).toBe(0)
  expect(fixture.hits).toEqual(["/token", claimPath])
})
