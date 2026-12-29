import path from "node:path"
import {
  AICODE_BASE,
  AUTH_ENDPOINT,
  CCPA_DAILY_BASE,
  CCPA_PROD_BASE,
  DEFAULT_UA_CL,
  DEFAULT_UA_VERSION,
  OAUTH_CLIENT_ID,
  OAUTH_CLIENT_SECRET,
  UNIFIED_OAUTH_CLIENT_ID,
  UNIFIED_OAUTH_CLIENT_SECRET,
  STATE_DIR,
  TOKEN_ENDPOINT,
  USERINFO_ENDPOINT,
} from "./constants"

export type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface Deps {
  fetch: Fetch
  now: () => number
  oauthClientId: string
  oauthClientSecret: string
  unifiedOAuthClientId?: string
  unifiedOAuthClientSecret?: string
  tokenURL: string
  authURL: string
  userInfoURL: string
  ccpaBase: string
  ccpaProdBase: string
  aicodeBase: string
  userAgent: string
  stateDir: string
  pollCooldownMinutes?: number
  actionRefreshTimeoutMs?: number
  useAICode?: boolean
}

const defaultUserAgent = `antigravity/hub/${DEFAULT_UA_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=${DEFAULT_UA_CL})`

export function userAgentOf(override?: string): string {
  const custom = override?.trim()
  return custom && !/[\x00-\x1f\x7f]/.test(custom) ? custom : defaultUserAgent
}

function parseBoolEnv(raw?: string): boolean {
  const value = raw?.trim().toLowerCase()
  return value === "1" || value === "true" || value === "t"
}

export function defaultDeps(directory: string): Deps {
  const customClientId = process.env.AGY_CPA_OAUTH_CLIENT_ID?.trim()
  const oauthClientId = customClientId || OAUTH_CLIENT_ID
  const customClientSecret = process.env.AGY_CPA_OAUTH_CLIENT_SECRET?.trim()
  const oauthClientSecret = customClientSecret !== undefined
    ? customClientSecret
    : customClientId ? "" : OAUTH_CLIENT_SECRET
  return {
    fetch: (input, init) => globalThis.fetch(input, init),
    now: Date.now,
    oauthClientId,
    oauthClientSecret,
    unifiedOAuthClientId: UNIFIED_OAUTH_CLIENT_ID,
    unifiedOAuthClientSecret: UNIFIED_OAUTH_CLIENT_SECRET,
    tokenURL: TOKEN_ENDPOINT,
    authURL: AUTH_ENDPOINT,
    userInfoURL: USERINFO_ENDPOINT,
    ccpaBase: CCPA_DAILY_BASE,
    ccpaProdBase: CCPA_PROD_BASE,
    aicodeBase: AICODE_BASE,
    userAgent: userAgentOf(),
    stateDir: path.join(directory, STATE_DIR),
    pollCooldownMinutes: Number(process.env.AGY_CPA_POLL_COOLDOWN_MINUTES?.trim() || NaN),
    useAICode: parseBoolEnv(process.env.USE_AICODE),
  }
}
