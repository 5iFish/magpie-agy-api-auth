import { afterEach, beforeEach, expect, test } from "bun:test"
import { claimBankedReset } from "../src/quota/reset"
import { claimPath, consumerStatus, quotaFixture } from "./fixtures/quota"

let fixture: Awaited<ReturnType<typeof quotaFixture>>

beforeEach(async () => { fixture = await quotaFixture() })
afterEach(async () => { await fixture.dispose() })

test("claimBankedReset posts the selected reset ID and one UUID", async () => {
  const requestId = crypto.randomUUID()
  fixture.handle(async (request) => {
    expect(request.method).toBe("POST")
    expect(request.headers.get("Connection")).not.toBe("close")
    expect(request.headers.get("User-Agent")).toBe(fixture.deps.userAgent)
    expect(request.headers.get("Authorization")).toBe("Bearer dummy-scoped")
    expect(request.headers.get("X-Goog-User-Project")).toBe("test-quota-project")
    expect(await request.json()).toEqual({ resetId: "r-1", requestId })
    return Response.json({ quotaSummary: consumerStatus.quotaSummary })
  })
  const result = await claimBankedReset(fixture.deps, "dummy-scoped", "test-quota-project", "r-1", requestId)
  expect(result).toMatchObject({ ok: true, status: { summary: { bankedResets: [{ resetId: "r-1" }] } } })
  expect(fixture.hits).toEqual([claimPath])
})

test.each([204, 200])("an accepted HTTP %d claim may have no summary", async (status) => {
  fixture.handle(() => status === 204 ? new Response(null, { status }) : Response.json({}))
  expect(await claimBankedReset(fixture.deps, "dummy-scoped", "", "r-1", crypto.randomUUID())).toEqual({ ok: true, status: null })
  expect(fixture.hits).toEqual([claimPath])
})

test("claimBankedReset reports the vendor's refusal without echoing its body", async () => {
  fixture.handle(() => new Response("private-vendor-body", { status: 403 }))
  const result = await claimBankedReset(fixture.deps, "dummy-scoped", "", "r-1", crypto.randomUUID())
  if (result.ok) throw new Error("Expected the claim to be refused")
  expect(result.error).toContain("403")
  expect(result.error).not.toContain("private-vendor-body")
  expect(result.uncertain).toBeUndefined()
  expect(fixture.hits).toEqual([claimPath])
})

test("a reset redirect is never followed with the credential or claim body", async () => {
  fixture.handle(() => new Response(null, { status: 307, headers: { Location: "/never-follow" } }))
  expect(await claimBankedReset(fixture.deps, "dummy-scoped", "", "r-1", crypto.randomUUID())).toMatchObject({ ok: false })
  expect(fixture.hits).toEqual([claimPath])
})

test.each(["DEADLINE_EXCEEDED", "ABORTED", "INTERNAL", "PERMISSION_DENIED"])("an in-band %s claim is only released for known refusal", async (status) => {
  fixture.handle(() => Response.json({ error: { status, message: "private-vendor-body" } }))
  const result = await claimBankedReset(fixture.deps, "dummy-scoped", "", "r-1", crypto.randomUUID())
  if (result.ok) throw new Error("Expected a claim error")
  expect(result.uncertain).toBe(status === "PERMISSION_DENIED" ? undefined : true)
  expect(result.error).not.toContain("private-vendor-body")
  expect(fixture.hits).toEqual([claimPath])
})
