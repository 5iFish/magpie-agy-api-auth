export const PROVIDER_ID = "agy-cpa"
export const PROVIDER_NAME = "Antigravity (Code Assist API)"
export const PACKAGE_NAME = "magpie-agy-api-auth"
export const PACKAGE_VERSION = "0.1.8"
export const STATE_DIR = "agy-cpa-state"

export const AICODE_SCOPE = "https://www.googleapis.com/auth/aicode"
export const SCOPES: string[] = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  AICODE_SCOPE,
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
]
export const OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com"
export const OAUTH_CLIENT_SECRET = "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"
export const OAUTH_CALLBACK_PORT = 51121
export const OAUTH_CALLBACK_PATH = "/oauth-callback"
export const TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token"
export const AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth"
export const USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json"

export const CCPA_DAILY_BASE = "https://daily-cloudcode-pa.googleapis.com"
export const CCPA_PROD_BASE = "https://cloudcode-pa.googleapis.com"
export const CCPA_API_VERSION = "v1internal"
export const AICODE_BASE = "https://aicode.googleapis.com"
export const AICODE_API_VERSION = "v1alpha"

export const DEFAULT_UA_VERSION = "2.40.0"
export const DEFAULT_UA_CL = "1042482837"

export const DEFAULT_POLL_COOLDOWN_MIN = 0
export const MIN_POLL_COOLDOWN_MIN = 0
export const ACTION_REFRESH_TIMEOUT_MS = 5_000
export const ACTION_PROXY_HANDOFF_TTL_MS = 10 * 60 * 1000
export const MODEL_DISCOVERY_RETRY_COOLDOWN_MS = 10 * 60 * 1000
export const CREDITS_FRESH_MS = 10 * 60 * 1000
export const AICODE_SCOPE_COOLDOWN_MS = 60 * 60 * 1000
export const AICODE_TOKEN_MAX_TTL_S = 24 * 60 * 60
export const TOKEN_SAFETY_WINDOW_MS = 5 * 60 * 1000
export const RETRY_DELAY_CEILING_MS = 240 * 1000
export const SIGNATURE_CACHE_MAX = 512
export const SIGNATURE_CACHE_TTL_MS = 6 * 60 * 60 * 1000
