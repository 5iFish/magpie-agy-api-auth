import { createHash, randomBytes } from "node:crypto"

export interface PKCE {
  verifier: string
  challenge: string
  state: string
}

export function generatePKCE(): PKCE {
  const verifier = randomBytes(32).toString("base64url")
  return {
    verifier,
    challenge: createHash("sha256").update(verifier).digest("base64url"),
    state: randomBytes(16).toString("base64url"),
  }
}
