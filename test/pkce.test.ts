import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { generatePKCE } from "../src/auth/pkce"

test("PKCE uses unpadded base64url with an S256 challenge", () => {
  const { verifier, challenge, state } = generatePKCE()

  expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(state).toMatch(/^[A-Za-z0-9_-]{22}$/)
  expect(challenge).toBe(createHash("sha256").update(verifier).digest("base64url"))
})

test("each sign-in gets a fresh verifier and state", () => {
  const first = generatePKCE()
  const second = generatePKCE()

  expect(second.verifier).not.toBe(first.verifier)
  expect(second.state).not.toBe(first.state)
})
