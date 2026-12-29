// @bun
// src/deps.ts
import path from "path";

// src/constants.ts
var PROVIDER_ID = "agy-cpa";
var PROVIDER_NAME = "Antigravity (Code Assist API)";
var STATE_DIR = "agy-cpa-state";
var AICODE_SCOPE = "https://www.googleapis.com/auth/aicode";
var SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  AICODE_SCOPE,
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs"
];
var OAUTH_CLIENT_ID = "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
var OAUTH_CLIENT_SECRET = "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";
var UNIFIED_OAUTH_CLIENT_ID = "884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com";
var UNIFIED_OAUTH_CLIENT_SECRET = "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";
var FLEXIBLE_API_SCOPE = "https://www.googleapis.com/auth/flexible-api";
var UNIFIED_BUSINESS_SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs"
];
var OAUTH_CLIENT_METADATA_KEY = "oauth_client";
var ACCOUNT_TRACK_HEADER = "X-Aicode-Account-Track";
var ACCOUNT_TRACK_CONSUMER = "consumer";
var OAUTH_CALLBACK_PORT = 51121;
var OAUTH_CALLBACK_PATH = "/oauth-callback";
var TOKEN_ENDPOINT = "https://oauth2.googleapis.com/token";
var AUTH_ENDPOINT = "https://accounts.google.com/o/oauth2/v2/auth";
var USERINFO_ENDPOINT = "https://www.googleapis.com/oauth2/v2/userinfo?alt=json";
var CCPA_DAILY_BASE = "https://daily-cloudcode-pa.googleapis.com";
var CCPA_PROD_BASE = "https://cloudcode-pa.googleapis.com";
var CCPA_API_VERSION = "v1internal";
var AICODE_BASE = "https://aicode.googleapis.com";
var AICODE_API_VERSION = "v1alpha";
var DEFAULT_UA_VERSION = "2.40.0";
var DEFAULT_UA_CL = "1042482837";
var DEFAULT_POLL_COOLDOWN_MIN = 0;
var MIN_POLL_COOLDOWN_MIN = 0;
var ACTION_REFRESH_TIMEOUT_MS = 5000;
var ACTION_PROXY_HANDOFF_TTL_MS = 10 * 60 * 1000;
var MODEL_DISCOVERY_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
var CREDITS_FRESH_MS = 10 * 60 * 1000;
var AICODE_SCOPE_COOLDOWN_MS = 60 * 60 * 1000;
var AICODE_TOKEN_MAX_TTL_S = 24 * 60 * 60;
var TOKEN_SAFETY_WINDOW_MS = 5 * 60 * 1000;
var RETRY_DELAY_CEILING_MS = 240 * 1000;
var SIGNATURE_CACHE_MAX = 512;
var SIGNATURE_CACHE_TTL_MS = 6 * 60 * 60 * 1000;

// src/deps.ts
var defaultUserAgent = `antigravity/hub/${DEFAULT_UA_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=${DEFAULT_UA_CL})`;
function userAgentOf(override) {
  const custom = override?.trim();
  return custom && !/[\x00-\x1f\x7f]/.test(custom) ? custom : defaultUserAgent;
}
function parseBoolEnv(raw) {
  const value = raw?.trim().toLowerCase();
  return value === "1" || value === "true" || value === "t";
}
function defaultDeps(directory) {
  const customClientId = process.env.AGY_CPA_OAUTH_CLIENT_ID?.trim();
  const oauthClientId = customClientId || OAUTH_CLIENT_ID;
  const customClientSecret = process.env.AGY_CPA_OAUTH_CLIENT_SECRET?.trim();
  const oauthClientSecret = customClientSecret !== undefined ? customClientSecret : customClientId ? "" : OAUTH_CLIENT_SECRET;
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
    useAICode: parseBoolEnv(process.env.USE_AICODE)
  };
}

// src/auth/host.ts
import { AsyncLocalStorage } from "async_hooks";
import path4 from "path";
import { isDeepStrictEqual as isDeepStrictEqual2 } from "util";

// src/storage/state.ts
import { createHash, randomUUID } from "crypto";
import { readFileSync, readlinkSync } from "fs";
import { mkdir, open, readFile, rename, stat, unlink } from "fs/promises";
import { hostname } from "os";
import path2 from "path";

// src/protocol/errors.ts
var asRecord = (value) => value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
var asText = (value) => typeof value === "string" ? value.trim() : "";
function requireActive(signal) {
  if (signal?.aborted)
    throw Object.assign(new Error("OAuth request was cancelled."), { name: "OAuthRequestError", kind: "aborted" });
}
var RETRYABLE_429_REASONS = new Set([
  "MODEL_CAPACITY_EXHAUSTED",
  "PREFILL_QUEUE_OVERLOADED",
  "OVERLOADED PREFILL QUEUE",
  "PREFILL_QUEUE_PREEMPTED",
  "OVERLOADED LOCAL RECOVERY QUEUE",
  "OVERLOADED_TOO_MANY_RETRIES_PER_REQUEST",
  "OVERLOADED_TOO_MANY_RETRIES_PER_STUB",
  "THREAD IS CANCELLED BEFORE WE GET PREFILL RESULTS",
  "PONY ADDRESS RESOLUTION FAILED",
  "DECODE_PREEMPTED",
  "PREEMPTED OUT OF DECODE QUEUE",
  "TPU DEVICE RETURNED ERROR",
  "TPU_EXECUTE_ERROR",
  "THROTTLED_TASK_LIMIT",
  "INCOMPLETE ENVELOPE: UNEXPECTED EOF",
  "MODEL UNREACHABLE DUE TO INCOMPLETE ENVELOPE: UNEXPECTED EOF"
]);
var STRICT_DENIAL_REASONS = new Set([
  "TOS_VIOLATION",
  "TOS_VIOLATION_CONTACT_SUPPORT",
  "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
  "ACCOUNT_SUSPENDED",
  "SERVICE_SUSPENDED",
  "USER_SUSPENDED",
  "ACCOUNT_DISABLED",
  "USER_DISABLED",
  "AI_POLICY_REQUIRED",
  "AI_POLICY_SOFT_BLOCK_BANNER",
  "AI_POLICY_SOFT_BLOCK_CLI",
  "VALIDATION_REQUIRED",
  "UNSUPPORTED_CLIENT",
  "MONETIZATION_DENIED",
  "PERMISSION_DENIED",
  "ACCESS_DENIED",
  "FORBIDDEN",
  "ENTITLEMENT_DENIED",
  "NOT_ENTITLED",
  "INSUFFICIENT_SCOPE",
  "BILLING_DISABLED",
  "MODEL_ACCESS_DENIED",
  "UNSUPPORTED_REGION",
  "LOCATION_NOT_SUPPORTED",
  "REGION_NOT_SUPPORTED",
  "ENTITLEMENT_REQUIRED",
  "ACCOUNT_NOT_ENTITLED",
  "UNAUTHORIZED_CLIENT",
  "INVALID_CLIENT",
  "TERMS_OF_SERVICE_VIOLATION",
  "GEMINI_ENTERPRISE_LICENSE_NOT_VALID",
  "GEMINI_ENTERPRISE_LICENSE_REQUIRED",
  "INELIGIBLE_ACCOUNT",
  "INELIGIBLE_BYOM_DOWNGRADE",
  "ACCOUNT_NOT_ELIGIBLE_FOR_FREE_TIER",
  "CONSUMER_INVALID",
  "SERVICE_DISABLED",
  "API_KEY_INVALID",
  "INVALID_API_KEY",
  "ACCESS_TOKEN_EXPIRED",
  "AUTH_FAILED",
  "UNAUTHENTICATED",
  "PREPAID_BALANCE_EXCEEDED",
  "PREPAID_BALANCE_EXHAUSTED",
  "INSUFFICIENT_CREDITS",
  "CREDITS_EXHAUSTED",
  "INSUFFICIENT_G1_CREDITS_BALANCE",
  "FREE_TIER_LIMIT_EXCEEDED",
  "FREE_TIER_LIMIT_EXHAUSTED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXCEEDED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED",
  "PROJECT_DISABLED",
  "USER_SPEND_CAP_EXCEEDED",
  "USER_SPEND_CAP_EXHAUSTED",
  "PROJECT_SPEND_CAP_EXCEEDED",
  "PROJECT_SPEND_CAP_EXHAUSTED",
  "BILLING_ACCOUNT_SPEND_CAP_EXCEEDED",
  "BILLING_ACCOUNT_SPEND_CAP_EXHAUSTED",
  "BILLING_ACCOUNT_SPEND_LIMIT_EXCEEDED",
  "BILLING_ACCOUNT_SPEND_LIMIT_EXHAUSTED",
  "SECURITY_POLICY_VIOLATED",
  "ACCOUNT_STATE_INVALID",
  "USER_PROJECT_DENIED"
]);
var ACCOUNT_STOP_REASONS = new Set([
  "TOS_VIOLATION",
  "TOS_VIOLATION_CONTACT_SUPPORT",
  "WORKSPACE_TOS_VIOLATION_CONTACT_SUPPORT",
  "ACCOUNT_SUSPENDED",
  "SERVICE_SUSPENDED",
  "USER_SUSPENDED",
  "ACCOUNT_DISABLED",
  "USER_DISABLED"
]);
var errorInfoType = "type.googleapis.com/google.rpc.ErrorInfo";
var retryInfoType = "type.googleapis.com/google.rpc.RetryInfo";
var quotaReasons = new Set([
  "QUOTA_EXHAUSTED",
  "QUOTA_ENDPOINT_EXHAUSTED",
  "QUOTA_PRODUCT_EXHAUSTED",
  "QUOTA_RECIPE_EXHAUSTED",
  "GEMINI_ENTERPRISE_USER_QUOTA_EXHAUSTED"
]);
var QUOTA_EXHAUSTED_KEYWORDS = [
  ...Array.from(quotaReasons, (reason) => reason.toLowerCase()),
  "quota exhausted",
  "per day",
  "daily",
  "billing account",
  "individual quota reached"
];
var isRecord = (value) => value !== undefined;
var normalizedReason = (value) => asText(value).replace(/\s+/g, " ").toUpperCase();
function parseErrorBody(body) {
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}
function errorFields(payload) {
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord);
  const records = roots.flatMap((root) => {
    const response = asRecord(root.response);
    return [asRecord(root.error), asRecord(response?.error), response, root].filter(isRecord);
  });
  const details = records.flatMap((record) => Array.isArray(record.details) ? record.details.map(asRecord).filter(isRecord) : []);
  const typedReasons = details.filter((detail) => detail["@type"] === errorInfoType).flatMap((detail) => [
    normalizedReason(detail.reason),
    asText(asRecord(detail.metadata)?.service_suspended_enforcement_id) ? "SERVICE_SUSPENDED" : ""
  ].filter(Boolean));
  const reasons = [...typedReasons, ...details.filter((detail) => !Object.hasOwn(detail, "@type")).map((detail) => normalizedReason(detail.reason)).filter(Boolean)];
  const messages = [...records.flatMap((record) => [record.error, record.message, record.error_description].map(asText)), asText(payload)].filter(Boolean);
  const codes = [...reasons, ...records.flatMap((record) => [record.status, record.reason, record.code, record.error].map(normalizedReason)).filter(Boolean)];
  return { records, details, reasons, typedReasons, messages, codes };
}
function accountStopReason(status, body) {
  if (!Number.isInteger(status) || status < 100 || status > 599)
    return;
  const payload = parseErrorBody(body);
  const { typedReasons } = errorFields(payload);
  const reason = [...ACCOUNT_STOP_REASONS].find((reason) => typedReasons.includes(reason));
  if (reason)
    return reason;
  if (status !== 403)
    return;
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord);
  const denied = roots.flatMap((root) => [asRecord(root.error), asRecord(asRecord(root.response)?.error)]).filter(isRecord);
  if (denied.some((error) => /^This service has been disabled in this account for violation of Terms of Service\.(?: Please submit an appeal to continue using this product\.)?$/i.test(asText(error.message))))
    return "TOS_VIOLATION";
}
function errorInfoReasons(body) {
  return errorFields(parseErrorBody(body)).reasons;
}
function retryAfterMs(value, now) {
  const text = value?.trim() ?? "";
  if (/^\d+$/.test(text))
    return Number(text) * 1000;
  if (!/^(?:[a-z]{3}, \d{2} [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT|[a-z]+, \d{2}-[a-z]{3}-\d{2} \d\d:\d\d:\d\d GMT|[a-z]{3} [a-z]{3} +\d{1,2} \d\d:\d\d:\d\d \d{4})$/i.test(text))
    return;
  const date = Date.parse(text);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}
function millisecondsHeader(value) {
  const text = value?.trim() ?? "";
  return /^\d+$/.test(text) ? Number(text) : undefined;
}
function durationMs(value) {
  const object = asRecord(value);
  if (object) {
    const whole = (input) => typeof input === "number" && Number.isSafeInteger(input) && input >= 0 ? input : typeof input === "string" && /^\d+$/.test(input) ? Number(input) : undefined;
    const seconds = whole(object.seconds ?? 0);
    const nanos = whole(object.nanos ?? 0);
    if (seconds === undefined || nanos === undefined || nanos >= 1e9 || !Object.hasOwn(object, "seconds") && !Object.hasOwn(object, "nanos"))
      return;
    return Math.ceil(seconds * 1000 + nanos / 1e6);
  }
  const text = asText(value).toLowerCase();
  if (!text || text.startsWith("-"))
    return;
  const units = { h: 3600000, m: 60000, s: 1000, ms: 1, us: 0.001, "\xB5s": 0.001, ns: 0.000001 };
  const pieces = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|us|\u00B5s|ns|h|m|s)/g)];
  if (!pieces.length || pieces.map(([piece]) => piece).join("") !== text)
    return;
  return Math.ceil(pieces.reduce((sum, [, amount, unit]) => sum + Number(amount) * units[unit], 0));
}
function maximumRetryDelay(details, headers, now) {
  const values = [retryAfterMs(headers.get("retry-after"), now), millisecondsHeader(headers.get("retry-after-ms"))];
  for (const detail of details) {
    if (detail["@type"] === retryInfoType)
      values.push(durationMs(detail.retryDelay), durationMs(detail.retry_delay));
    if (detail["@type"] === errorInfoType) {
      const metadata = asRecord(detail.metadata);
      values.push(durationMs(metadata?.quotaResetDelay), durationMs(metadata?.quota_reset_delay));
    }
  }
  const valid = values.filter((value) => value !== undefined && !Number.isNaN(value) && value >= 0);
  return valid.length ? Math.max(...valid) : undefined;
}
var throttling = /\b(?:rate[ _-]limit(?:ing)?|request[ _-]rate|too many requests|per[ _-](?:minute|second))\b/i;
var throttleCode = /(?:RATELIMIT(?:ED|EXCEEDED|REACHED|ING)?|TOOMANYREQUESTS|THROTTLED|THROTTLING(?:EXCEPTION|ERROR)?)$/;
var boundedQuota = /\b(?:daily|per day|billing account|individual)\b/i;
var deniedMessage = /\b(?:permission denied|access denied|entitlement denied|not entitled|(?:do not|don't) have access to (?:this|the) model|account (?:is )?(?:suspended|disabled)|unsupported region|not available in (?:your|this) region|violat(?:es|ion of) (?:our |the )?terms of service)\b/i;
function quotaMessage(message) {
  if (quotaReasons.has(normalizedReason(message.split(/[:.]/, 1)[0])))
    return true;
  const exhausted = /^(?:your |the )?(?:(?:individual|daily|regular|standard|generation|request) )*quota (?:has been |is )?(?:exhausted|depleted|reached)(?=$|[.:;,!]| (?:for|until|on)\b)/i;
  const reached = /^(?:your |the |this )?(?:(?:daily|individual|billing|account(?:'s)?|requests?|generation|token|usage) ){0,5}(?:quota|limit) (?:has been |is )?(?:reached|exceeded|exhausted)(?=$|[.!:,;]| (?:for|until|on|per|of)\b)/i;
  const exceeded = /^(?:you (?:have )?)?(?:reached|exceeded|exhausted) (?:the |your )?(?:(?:daily|individual|requests?|generation|token|usage) ){0,5}(?:quota|limit)(?=$|[.!:,;]| (?:for|until|on|per|of)\b)/i;
  return exhausted.test(message) || boundedQuota.test(message) && (reached.test(message) || exceeded.test(message));
}
function explicitDenial({ records, reasons, codes, messages }, status = 0) {
  const strict = (code) => STRICT_DENIAL_REASONS.has(code) && !(status === 401 && code === "ACCESS_TOKEN_EXPIRED");
  const nonStatusDenial = (code) => code !== "UNAUTHENTICATED" && strict(code);
  return reasons.some(strict) || codes.some(nonStatusDenial) || records.some(({ reason }) => normalizedReason(reason) === "UNAUTHENTICATED") || records.some(({ code }) => code === 7 || code === 402 || code === 403 || code === "7" || code === "402" || code === "403") || messages.some((message) => nonStatusDenial(normalizedReason(message)) || (message.toUpperCase().match(/\b[A-Z]+(?:_[A-Z]+)+\b/g) ?? []).some(nonStatusDenial) || deniedMessage.test(message));
}
function hasExplicitDenial(payload) {
  return explicitDenial(errorFields(payload));
}
function classify(status, body, headers, now = Date.now()) {
  const fields = errorFields(parseErrorBody(body));
  const { records, details, reasons, messages, codes } = fields;
  const challenges = [...(headers.get("www-authenticate") ?? "").matchAll(/\berror\s*=\s*"?([a-z][a-z_-]*)/gi)];
  if (status === 402 || status === 403 || explicitDenial(fields, status) || challenges.some((match) => STRICT_DENIAL_REASONS.has(normalizedReason(match[1])))) {
    return { kind: "terminal", message: "Upstream denied the request." };
  }
  if (status === 401)
    return { kind: "auth", refresh: true };
  if (status !== 429)
    return { kind: "pass" };
  if (codes.some((code) => throttleCode.test(code.replace(/[\s_-]+/g, ""))))
    return { kind: "pass" };
  const capacity = [...codes, ...messages.map(normalizedReason)].some((code) => RETRYABLE_429_REASONS.has(code));
  const quota = codes.some((code) => quotaReasons.has(code)) || messages.some(quotaMessage);
  if (capacity && quota)
    return { kind: "pass" };
  if (capacity && reasons.every((reason) => RETRYABLE_429_REASONS.has(reason))) {
    const delayMs = maximumRetryDelay(details, headers, now) ?? 3000;
    return delayMs > RETRY_DELAY_CEILING_MS ? { kind: "pass" } : { kind: "retry", delayMs };
  }
  if (!quota || messages.some((message) => throttling.test(message)))
    return { kind: "pass" };
  const metadata = [...details.map((detail) => asRecord(detail.metadata)).filter(isRecord), ...records];
  const resetTime = metadata.flatMap((field) => [field.resetTime, field.reset_time, field.quotaResetTime].map(asText)).find((time) => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/i.test(time) && Number.isFinite(Date.parse(time)));
  const model = metadata.flatMap((field) => [field.model, field.modelId, field.model_id].map((value) => asText(value).replace(/^models\//i, ""))).find((name) => /^[a-z0-9._-]{1,256}$/i.test(name));
  return { kind: "exhausted", resetTime: resetTime ?? "", model: model ?? "" };
}
var maxErrorBytes = 64 * 1024;
var defaultSSEReadTimeoutMs = 5000;
function parseJSONPayload(text) {
  const trimmed = text.trim();
  if (!trimmed || trimmed[0] !== "{" && trimmed[0] !== "[")
    return;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed !== null && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return;
  }
}
function hasErrorObject(payload) {
  const roots = (Array.isArray(payload) ? payload : [payload]).map(asRecord).filter(isRecord);
  return roots.some((root) => {
    const response = asRecord(root.response);
    return root.error != null || response?.error != null || Array.isArray(root.details);
  });
}
function extractSSEErrorPayload(text, completeOnly) {
  if (!completeOnly && parseJSONPayload(text) !== undefined)
    return text;
  const parts = text.split(/\r?\n\r?\n/);
  const blocks = completeOnly ? parts.slice(0, -1) : parts;
  let firstJSON;
  const plainData = [];
  for (const block of blocks) {
    const dataLines = [];
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:"))
        continue;
      dataLines.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
    }
    const payload = dataLines.join(`
`).trim();
    if (!payload || payload === "[DONE]")
      continue;
    const parsed = parseJSONPayload(payload);
    if (parsed !== undefined) {
      if (hasErrorObject(parsed))
        return payload;
      firstJSON ??= payload;
    } else {
      plainData.push(payload);
    }
  }
  if (firstJSON !== undefined)
    return firstJSON;
  if (completeOnly)
    return;
  return plainData.length ? plainData.join(`
`) : text;
}
async function readErrorBody(response, signal, { sseReadTimeoutMs = defaultSSEReadTimeoutMs } = {}) {
  if (!response.body)
    return "";
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxErrorBytes) {
    response.body.cancel().catch(() => {});
    return;
  }
  const isEventStream = /^text\/event-stream\b/i.test(response.headers.get("content-type") ?? "");
  const reader = response.body.getReader();
  const decoder = new TextDecoder;
  let size = 0;
  let text = "";
  let complete = false;
  const deadline = isEventStream ? Date.now() + Math.max(1, sseReadTimeoutMs) : Infinity;
  try {
    while (true) {
      let chunk;
      if (isEventStream) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          const partial = extractSSEErrorPayload(text, false);
          return partial !== undefined && parseJSONPayload(partial) !== undefined ? partial : undefined;
        }
        let timer;
        let onAbort;
        const readPromise = reader.read();
        readPromise.catch(() => {});
        try {
          const racers = [
            readPromise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve("timeout"), remaining);
            })
          ];
          if (signal) {
            racers.push(new Promise((_, reject) => {
              onAbort = () => reject(Object.assign(new Error("OAuth request was cancelled."), { name: "OAuthRequestError", kind: "aborted" }));
              if (signal.aborted)
                onAbort();
              else
                signal.addEventListener("abort", onAbort, { once: true });
            }));
          }
          chunk = await Promise.race(racers);
        } finally {
          if (timer !== undefined)
            clearTimeout(timer);
          if (onAbort)
            signal?.removeEventListener("abort", onAbort);
        }
        if (chunk === "timeout") {
          const partial = extractSSEErrorPayload(text, false);
          return partial !== undefined && parseJSONPayload(partial) !== undefined ? partial : undefined;
        }
      } else {
        chunk = await reader.read();
      }
      requireActive(signal);
      if (chunk.done) {
        complete = true;
        const finalText = text + decoder.decode();
        return isEventStream ? extractSSEErrorPayload(finalText, false) : finalText;
      }
      const value = chunk.value;
      size += value.byteLength;
      if (size > maxErrorBytes)
        return;
      text += decoder.decode(value, { stream: true });
      if (isEventStream) {
        const framed = extractSSEErrorPayload(text, true);
        if (framed !== undefined)
          return framed;
      }
    }
  } catch {
    requireActive(signal);
  } finally {
    if (!complete)
      reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
var credentialField = /^(?:x)?(?:authorization|proxyauthorization|authenticationinfo|proxyauthenticationinfo|cookie|setcookie|(?:goog)?apikey|password|(?:oauth)?client(?:id|secret)|(?:oauth)?(?:access|refresh|bearer|id|session|api|auth)?token)$/i;
var credentialAssignment = /\b((?:[a-z][\w-]*[_-])?(?:authorization|password|client[_-]?secret|api[_-]?key|(?:access|refresh|id|session|auth|bearer)[_-]?token|token)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&,;<>"']+)/gi;
function redactor(credentials) {
  const secrets = [...credentials].filter(Boolean).flatMap((value) => [value, new URLSearchParams({ value }).toString().slice(6)]).sort((left, right) => right.length - left.length);
  return (text) => {
    let safe = text.replace(/\b(?:bearer|basic) +[\w.+/=%~\-]+/gi, "[redacted]").replace(credentialAssignment, "$1[redacted]").replace(/(https?:\/\/)[^\s/@]+@/gi, "$1[redacted]@");
    for (const secret of secrets)
      safe = safe.split(secret).join("[redacted]");
    return safe;
  };
}
function redactErrorBody(raw, credentials) {
  return cleanErrorBody(raw, redactor(credentials));
}
function cleanErrorBody(raw, redact) {
  let changed = false;
  try {
    const data = JSON.parse(raw, (key, value) => {
      if (key && (credentialField.test(key.replace(/[^a-z0-9]/gi, "")) || redact(key) !== key)) {
        changed = true;
        return;
      }
      if (typeof value !== "string")
        return value;
      const safe = redact(value);
      if (safe !== value)
        changed = true;
      return safe;
    });
    return changed ? JSON.stringify(data) : raw;
  } catch {
    return redact(raw);
  }
}
function safeErrorResponse(response, raw, credentials) {
  if (response.status === 0)
    return Response.error();
  const redact = redactor(credentials);
  const headers = new Headers;
  const retryAfter = response.headers.get("retry-after");
  if (retryAfter && retryAfterMs(retryAfter, 0) !== undefined && redact(retryAfter) === retryAfter)
    headers.set("Retry-After", retryAfter);
  const retryAfterMS = response.headers.get("retry-after-ms");
  if (retryAfterMS && millisecondsHeader(retryAfterMS) !== undefined && redact(retryAfterMS) === retryAfterMS) {
    headers.set("retry-after-ms", retryAfterMS);
  }
  const type = response.headers.get("content-type") ?? "";
  if (/^(?:application\/(?:[a-z0-9.-]+\+)?json|text\/plain)(?:;\s*charset=(?:utf-8|us-ascii))?$/i.test(type) && redact(type) === type) {
    headers.set("Content-Type", type);
  }
  const init = { status: response.status, statusText: redact(response.statusText), headers };
  if (!response.body)
    return new Response(null, init);
  if (raw === undefined) {
    headers.set("Content-Type", "application/json");
    return Response.json({ error: { code: response.status, message: "The upstream error body was unavailable." } }, init);
  }
  const cleaned = cleanErrorBody(raw, redact);
  if (!headers.has("Content-Type") && parseJSONPayload(cleaned) !== undefined) {
    headers.set("Content-Type", "application/json; charset=utf-8");
  }
  return new Response(cleaned, init);
}

// src/storage/state.ts
class AccountStateUnavailableError extends Error {
  constructor() {
    super("Account state is unavailable. Network access is blocked.");
    this.name = "AccountStateUnavailableError";
  }
}
var pendingWrites = new Map;
var auxiliaryCredentialKeys = new Set([
  "Authorization",
  "Proxy-Authorization",
  "Authentication-Info",
  "Proxy-Authentication-Info",
  "Cookie",
  "Set-Cookie",
  "X-CSRF-Token",
  "X-XSRF-Token",
  "API-Key",
  "X-API-Key",
  "X-Goog-API-Key",
  "api_token",
  "X-API-Token",
  "api_secret",
  "access_token",
  "X-Access-Token",
  "refresh_token",
  "X-Refresh-Token",
  "id_token",
  "auth_token",
  "X-Auth-Token",
  "bearer_token",
  "session_token",
  "X-Session-Token",
  "oauth_token",
  "oauth_access_token",
  "oauth_refresh_token",
  "oauth_id_token",
  "client_id",
  "client_secret",
  "oauth_client_id",
  "oauth_client_secret",
  "AGY_CPA_OAUTH_CLIENT_ID",
  "AGY_CPA_OAUTH_CLIENT_SECRET",
  "password"
].map(normalizeMapKey));
function emptyState() {
  return { version: 1, aicodeCooldownUntil: 0, creditsUnavailableUntil: 0 };
}
function quotaForProject(state, project) {
  return state.quota?.project === project ? state.quota : undefined;
}
function accountKeyOf(accountId) {
  return createHash("sha256").update(accountId.toLowerCase()).digest("hex").slice(0, 16);
}
function stateFile(stateDir, accountId) {
  return path2.join(stateDir, `${accountKeyOf(accountId)}.json`);
}
var WRITE_LOCK_STALE_MS = 15000;
var RENEW_LOCK_STALE_MS = 60000;
var RESET_LOCK_STALE_MS = 120000;
var lockHost = (() => {
  let ns = "";
  try {
    ns = readlinkSync("/proc/self/ns/pid");
  } catch {}
  return `${hostname()} ${ns}`.trim();
})();
function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}
function isLockStale(raw, mtimeMs, staleMs, now) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {}
  const pid = parsed?.pid;
  const host = parsed?.host;
  const at = typeof parsed?.at === "number" && Number.isFinite(parsed.at) ? parsed.at : undefined;
  if (typeof pid === "number" && Number.isInteger(pid) && pid > 0) {
    const sameHost = host === undefined || host === lockHost;
    if (sameHost && !isProcessAlive(pid))
      return true;
    if (at !== undefined)
      return now - at > staleMs;
  }
  return now - mtimeMs > staleMs;
}
async function tryFileLock(file, staleMs) {
  await mkdir(path2.dirname(file), { recursive: true });
  const owner = JSON.stringify({ pid: process.pid, host: lockHost, at: Date.now(), token: randomUUID() });
  for (let attempt = 0;attempt < 2; attempt++) {
    const handle = await open(file, "wx", 384).catch((error) => {
      if (error.code !== "EEXIST")
        throw error;
    });
    if (handle) {
      try {
        await handle.writeFile(owner, "utf8");
        await handle.sync();
      } catch (error) {
        await handle.close().catch(() => {});
        await unlink(file).catch(() => {});
        throw error;
      }
      await handle.close();
      return async () => {
        const current = await readFile(file, "utf8").catch(() => {
          return;
        });
        if (current === owner)
          await unlink(file).catch(() => {});
      };
    }
    const info = await Promise.all([readFile(file, "utf8"), stat(file)]).catch(() => {
      return;
    });
    if (!info)
      continue;
    const [raw, stats] = info;
    if (!isLockStale(raw, stats.mtimeMs, staleMs, Date.now()))
      return;
    const check = await readFile(file, "utf8").catch(() => {
      return;
    });
    if (check === raw)
      await unlink(file).catch(() => {});
  }
  return;
}
function lockQuotaReset(stateDir, accountId) {
  return tryFileLock(`${path2.resolve(stateFile(stateDir, accountId))}.reset-lock`, RESET_LOCK_STALE_MS);
}
async function waitForFileLock(file, staleMs, message) {
  const deadline = Date.now() + 1e4;
  for (;; ) {
    const release = await tryFileLock(file, staleMs);
    if (release)
      return release;
    if (Date.now() >= deadline)
      throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function lockLegacyRenewal(stateDir, accountId) {
  return waitForFileLock(`${path2.resolve(stateFile(stateDir, accountId))}.renew-lock`, RENEW_LOCK_STALE_MS, "Account renewal is locked by another process.");
}
async function readStateFile(file) {
  try {
    return parseNetworkState(await readFile(file, "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT")
      return emptyState();
    throw new AccountStateUnavailableError;
  }
}
function projectAccountStop(value) {
  if (value === undefined)
    return;
  const stop = asRecord2(value);
  if (typeof stop?.reason !== "string" || !ACCOUNT_STOP_REASONS.has(stop.reason) || typeof stop.stoppedAt !== "number" || !Number.isSafeInteger(stop.stoppedAt) || stop.stoppedAt < 0) {
    throw new AccountStateUnavailableError;
  }
  return { reason: stop.reason, stoppedAt: stop.stoppedAt };
}
function parseNetworkState(contents) {
  try {
    const state = asRecord2(JSON.parse(contents));
    if (state?.version !== 1 || asFiniteNumber(state.aicodeCooldownUntil) === undefined || asFiniteNumber(state.creditsUnavailableUntil) === undefined)
      throw new AccountStateUnavailableError;
    const accountStop = projectAccountStop(state.accountStop);
    return { ...state, ...accountStop ? { accountStop } : {} };
  } catch {
    throw new AccountStateUnavailableError;
  }
}
function parseState(contents) {
  try {
    const state = asRecord2(JSON.parse(contents));
    if (state?.version !== 1)
      return emptyState();
    const accountStop = projectAccountStop(state.accountStop);
    return { ...state, ...accountStop ? { accountStop } : {} };
  } catch {
    return emptyState();
  }
}
function readStateForNetwork(stateDir, accountId) {
  return readStateFile(stateFile(stateDir, accountId));
}
async function readState(stateDir, accountId) {
  try {
    return parseState(await readFile(stateFile(stateDir, accountId), "utf8"));
  } catch {
    return emptyState();
  }
}
function readPublishedStateSync(stateDir, accountId) {
  try {
    return parseState(readFileSync(stateFile(stateDir, accountId), "utf8"));
  } catch {
    return emptyState();
  }
}
function asRecord2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function asString(value) {
  return typeof value === "string" ? value : undefined;
}
function asFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function asStringArray(value) {
  if (!Array.isArray(value))
    return;
  const items = Array.from(value);
  return items.every((item) => typeof item === "string") ? items : undefined;
}
function normalizeMapKey(key) {
  return key.replace(/[^a-z0-9]/gi, "").toLowerCase();
}
function projectStringMap(value) {
  return Object.fromEntries(Object.entries(asRecord2(value) ?? {}).filter((entry) => typeof entry[1] === "string" && !auxiliaryCredentialKeys.has(normalizeMapKey(entry[0]))));
}
function projectRecords(value, project) {
  return Object.fromEntries(Object.entries(asRecord2(value) ?? {}).flatMap(([key, value]) => {
    const entry = asRecord2(value);
    const projected = entry && project(entry);
    return projected === undefined ? [] : [[key, projected]];
  }));
}
function projectModel(entry) {
  const { id, name, npm, reasoning, free, tag, searches } = entry;
  const former = asStringArray(entry.former)?.filter((item) => item && item !== id);
  const limit = asRecord2(entry.limit);
  const modalities = asRecord2(entry.modalities);
  const variants = asRecord2(entry.variants);
  const context = asFiniteNumber(limit?.context);
  const output = asFiniteNumber(limit?.output);
  const inputModalities = asStringArray(modalities?.input);
  const outputModalities = asStringArray(modalities?.output);
  if (typeof id !== "string" || typeof name !== "string" || typeof npm !== "string" || typeof reasoning !== "boolean" || context === undefined || output === undefined || !inputModalities || !outputModalities || !variants)
    return;
  return {
    id,
    name,
    npm,
    reasoning,
    limit: { context, output },
    modalities: { input: inputModalities, output: outputModalities },
    variants: projectRecords(variants, (variant) => {
      const thinkingLevel = asString(variant.thinkingLevel);
      const reasoningEffort = asString(variant.reasoningEffort);
      if (thinkingLevel !== undefined || reasoningEffort !== undefined)
        return { thinkingLevel, reasoningEffort };
      if (Object.entries(variant).every(([key, value]) => (key === "thinkingLevel" || key === "reasoningEffort") && value === undefined))
        return {};
    }),
    ...former?.length ? { former } : {},
    free: typeof free === "boolean" ? free : undefined,
    tag: asString(tag),
    ...typeof searches === "boolean" ? { searches } : {}
  };
}
function projectModelCache(model) {
  if (!model)
    return;
  const { project, models, modelEnums, reroutes, userTier, experiences, variantModels, outputLimits, webSearchModelIds, paidTierVerified, fetchedAt, source } = model;
  if (typeof userTier !== "string" || !Number.isFinite(fetchedAt) || source !== "aicode" && source !== "ccpa")
    return;
  const projectedVariants = variantModels !== undefined ? projectRecords(variantModels, (entry) => {
    const map = projectStringMap(entry);
    return Object.keys(map).length ? map : undefined;
  }) : undefined;
  const nativeFamilies = asStringArray(model.nativeFamilies)?.filter(Boolean);
  const searchDisabled = asStringArray(model.searchDisabled)?.filter(Boolean);
  const searchIds = asStringArray(webSearchModelIds)?.filter(Boolean);
  return {
    ...asString(project) !== undefined ? { project: asString(project) } : {},
    models: projectRecords(models, projectModel),
    modelEnums: projectStringMap(modelEnums),
    reroutes: projectStringMap(reroutes),
    userTier,
    experiences: projectStringMap(experiences),
    ...projectedVariants && Object.keys(projectedVariants).length ? { variantModels: projectedVariants } : {},
    ...asRecord2(outputLimits) ? { outputLimits: Object.fromEntries(Object.entries(outputLimits ?? {}).filter(([key, value]) => !auxiliaryCredentialKeys.has(normalizeMapKey(key)) && typeof value === "number" && Number.isSafeInteger(value) && value > 0)) } : {},
    ...nativeFamilies ? { nativeFamilies } : {},
    ...searchDisabled?.length ? { searchDisabled } : {},
    ...searchIds?.length ? { webSearchModelIds: [...new Set(searchIds)] } : {},
    ...typeof paidTierVerified === "boolean" ? { paidTierVerified } : {},
    fetchedAt,
    source
  };
}
function projectQuotaWindow(value) {
  const window = asRecord2(value);
  if (!window)
    return;
  const { name, resetsAt, model, family, pool, aside, credits, display, balance, unit } = window;
  const used = window.used === null ? null : asFiniteNumber(window.used);
  const span = asFiniteNumber(window.span);
  const models = asStringArray(window.models);
  if (typeof name !== "string" || used === undefined || typeof resetsAt !== "string" || span === undefined || !models || typeof family !== "string" || typeof pool !== "string")
    return;
  return {
    name,
    used,
    resetsAt,
    span,
    models,
    family,
    pool,
    model: asString(model),
    aside: typeof aside === "boolean" ? aside : undefined,
    credits: typeof credits === "boolean" ? credits : undefined,
    display: asString(display),
    balance: asFiniteNumber(balance),
    unit: asString(unit)
  };
}
function projectBankedReset(value) {
  const reset = asRecord2(value);
  if (!reset)
    return;
  const { resetId, label, expireTime, claimable, ineligibleReason } = reset;
  const remainingCount = asFiniteNumber(reset.remainingCount);
  const bucketIds = asStringArray(reset.bucketIds);
  if (typeof resetId !== "string" || typeof label !== "string" || typeof expireTime !== "string" || typeof claimable !== "boolean" || typeof ineligibleReason !== "string" || remainingCount === undefined || !bucketIds)
    return;
  return { resetId, label, expireTime, claimable, ineligibleReason, remainingCount, bucketIds };
}
function projectQuota(quota) {
  if (!quota)
    return;
  const { windows, resets, creditAmount, creditMin, creditsUsable, plan, fetchedAt, creditsCheckedAt, passiveExhaustedAt } = quota;
  if (!Array.isArray(windows) || !Array.isArray(resets) || typeof creditsUsable !== "boolean" || typeof plan !== "string" || ![creditAmount, creditMin, fetchedAt, creditsCheckedAt, passiveExhaustedAt].every(Number.isFinite))
    return;
  return {
    project: asString(quota.project),
    ...quota.source === "aicode" || quota.source === "ccpa" ? { source: quota.source } : {},
    windows: Array.from(windows, projectQuotaWindow).filter((window) => window !== undefined),
    resets: Array.from(resets, projectBankedReset).filter((reset) => reset !== undefined),
    creditAmount,
    creditMin,
    creditsUsable,
    plan,
    fetchedAt,
    creditsCheckedAt,
    passiveExhaustedAt
  };
}
function projectResetGuard(value) {
  const guard = asRecord2(value);
  if (!guard)
    return;
  const { resetId, expireTime, maxRemaining, confirmed } = guard;
  if (typeof resetId !== "string" || !resetId || typeof expireTime !== "string" || typeof confirmed !== "boolean" || typeof maxRemaining !== "number" || !Number.isSafeInteger(maxRemaining) || maxRemaining < 0)
    return;
  return { project: asString(guard.project), resetId, expireTime, maxRemaining, confirmed, pending: guard.pending === true ? true : undefined };
}
async function replaceStateFile(file, state) {
  const { model, quota, aicodeCooldownUntil, creditsUnavailableUntil, creditsUnavailableProject, quotaPollFailedAt, quotaResetGuards, quotaResetRevision } = state;
  const contents = JSON.stringify({
    version: 1,
    accountStop: projectAccountStop(state.accountStop),
    model: projectModelCache(model),
    quota: projectQuota(quota),
    aicodeCooldownUntil: asFiniteNumber(aicodeCooldownUntil) ?? 0,
    creditsUnavailableUntil: asFiniteNumber(creditsUnavailableUntil) ?? 0,
    creditsUnavailableProject: asString(creditsUnavailableProject),
    quotaPollFailedAt: asFiniteNumber(quotaPollFailedAt),
    quotaResetGuards: Array.isArray(quotaResetGuards) && quotaResetGuards.length ? quotaResetGuards.map(projectResetGuard).filter(Boolean) : undefined,
    quotaResetRevision: asFiniteNumber(quotaResetRevision)
  });
  await mkdir(path2.dirname(file), { recursive: true });
  const temporaryFile = `${file}.tmp-${randomUUID()}`;
  const handle = await open(temporaryFile, "wx", 384);
  try {
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporaryFile, file);
  } catch (error) {
    await unlink(temporaryFile).catch(() => {});
    throw error;
  }
}
async function serializeWrite(file, write) {
  const key = process.platform === "win32" ? file.toLowerCase() : file;
  const previous = pendingWrites.get(key) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    const release = await waitForFileLock(`${file}.write-lock`, WRITE_LOCK_STALE_MS, "Account state is locked by another process.");
    try {
      await write();
    } finally {
      await release();
    }
  });
  pendingWrites.set(key, pending);
  try {
    await pending;
  } finally {
    if (pendingWrites.get(key) === pending)
      pendingWrites.delete(key);
  }
}
function clearStoredAccountStop(stateDir, accountId) {
  const file = path2.resolve(stateFile(stateDir, accountId));
  return serializeWrite(file, async () => {
    const state = await readStateFile(file);
    if (state.accountStop)
      await replaceStateFile(file, { ...state, accountStop: undefined });
  });
}
function updateState(stateDir, accountId, updater) {
  const file = path2.resolve(stateFile(stateDir, accountId));
  return serializeWrite(file, async () => {
    const state = await readStateFile(file);
    const patch = await updater(state);
    await replaceStateFile(file, { ...state, ...patch, accountStop: state.accountStop ?? patch.accountStop, version: 1 });
  });
}

// src/auth/token.ts
class OAuthRequestError extends Error {
  kind;
  status;
  stopReason;
  terminalGrant;
  responseCode;
  constructor(kind, message, status, stopReason, terminalGrant = false, responseCode) {
    super(message);
    this.kind = kind;
    this.status = status;
    this.stopReason = stopReason;
    this.terminalGrant = terminalGrant;
    this.responseCode = responseCode;
    this.name = "OAuthRequestError";
  }
}
function responseCodeOf(data) {
  const error = asRecord3(data?.error) ?? asRecord3(asRecord3(data?.response)?.error);
  const rawCode = error?.code;
  if (typeof rawCode === "number" && Number.isInteger(rawCode)) {
    return { 3: 400, 5: 404, 7: 403, 8: 429, 12: 501, 13: 500, 14: 503, 16: 401 }[rawCode] ?? rawCode;
  }
  const status = asText2(error?.status).toUpperCase();
  if (status === "NOT_FOUND")
    return 404;
  if (status === "METHOD_NOT_ALLOWED")
    return 405;
  if (status === "UNIMPLEMENTED")
    return 501;
  return;
}
function authFailure(error, fallback) {
  return { type: "failed", error: error instanceof OAuthRequestError ? error.message : fallback };
}
function asRecord3(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
}
function asText2(value) {
  return typeof value === "string" ? value.trim() : "";
}
function requireActive2(signal) {
  if (signal?.aborted)
    throw new OAuthRequestError("aborted", "OAuth request was cancelled.");
}
function requireClientId(deps) {
  const clientId = deps.oauthClientId.trim();
  if (!clientId)
    throw new OAuthRequestError("client", "Configure an authorized OAuth client before signing in.");
  return clientId;
}
function requestError(service, status, code, data) {
  const body = JSON.stringify(data ?? (typeof code === "object" ? code : {}));
  const stopReason = accountStopReason(status, body);
  const reasons = errorInfoReasons(body);
  const scopeReason = reasons.includes("ACCESS_TOKEN_SCOPE_INSUFFICIENT");
  const unifiedScopeRefusal = [
    "org_internal",
    "access_denied",
    "policy_enforced",
    "restricted_client",
    "access_not_configured",
    "admin_policy_enforced",
    "insufficient_scope_authorize"
  ].includes(String(code).toLowerCase());
  const policy = reasons.some((reason) => STRICT_DENIAL_REASONS.has(reason) && reason !== "INSUFFICIENT_SCOPE");
  const scope = !stopReason && !policy && (scopeReason || code === "invalid_scope" || code === "insufficient_scope");
  const transient = !stopReason && !scope && (status === 408 || status === 429 || status >= 500);
  const kind = stopReason ? "denied" : !policy && [400, 403].includes(status) && unifiedScopeRefusal ? "unified_scope" : scope ? "scope" : transient ? "transient" : service === "Token endpoint" && code === "invalid_grant" ? "invalid_grant" : service === "Token endpoint" && (code === "invalid_client" || code === "unauthorized_client" || status === 401) ? "client" : "denied";
  const message = stopReason ? `${service} refused the account.` : scope ? `${service} refused the requested OAuth scope.` : transient ? `${service} is temporarily unavailable.` : service === "Token endpoint" && code === "invalid_grant" ? "The OAuth grant was rejected by the configured client." : service === "Token endpoint" && (code === "invalid_client" || code === "unauthorized_client" || status === 401) ? "The configured OAuth client was not accepted." : `${service} denied the request.`;
  return new OAuthRequestError(kind, message, status, stopReason, false, responseCodeOf(data));
}
function terminalGrant(status, data) {
  if (![400, 401, 403].includes(status) || typeof data?.error !== "string")
    return false;
  const code = data.error.trim().toLowerCase();
  if (["invalid_client", "unauthorized_client", "invalid_rapt", "token_revoked", "refresh_token_revoked", "refresh_token_expired"].includes(code))
    return true;
  if (code !== "invalid_grant")
    return false;
  if (asText2(data.error_subtype).toLowerCase() === "invalid_rapt")
    return true;
  return ["token has been expired or revoked", "refresh token expired", "refresh token revoked", "refresh token has been revoked"].includes(asText2(data.error_description).toLowerCase().replace(/\.$/, ""));
}
async function requestJSON(deps, service, url, init, signal) {
  requireActive2(signal);
  let response;
  try {
    const headers = new Headers(init.headers);
    if (service !== "Token endpoint") {
      headers.set("User-Agent", deps.userAgent);
    }
    response = await deps.fetch(url, { ...init, headers, redirect: "manual", signal });
  } catch {
    requireActive2(signal);
    throw new OAuthRequestError("transient", `${service} could not be reached.`);
  }
  const { status } = response;
  if (response.redirected || status >= 300 && status < 400) {
    response.body?.cancel().catch(() => {});
    throw new OAuthRequestError("denied", `${service} returned an unexpected redirect.`, status);
  }
  let data;
  try {
    data = asRecord3(await response.json());
  } catch {
    requireActive2(signal);
  }
  requireActive2(signal);
  const nested = asRecord3(asRecord3(data?.response)?.error);
  const stop = accountStopReason(status, JSON.stringify(data ?? {}));
  if (stop)
    throw new OAuthRequestError("denied", `${service} refused the account.`, status, stop);
  const rootReasons = errorInfoReasons(JSON.stringify(data ?? {}));
  if (!response.ok || data?.error || nested || rootReasons.some((reason) => STRICT_DENIAL_REASONS.has(reason) || reason === "ACCESS_TOKEN_SCOPE_INSUFFICIENT")) {
    if (service === "Token endpoint" && terminalGrant(status, data)) {
      const client = data?.error === "invalid_client" || data?.error === "unauthorized_client";
      throw new OAuthRequestError(client ? "client" : "invalid_grant", "The OAuth grant is no longer valid. Sign in again.", status, undefined, true);
    }
    throw requestError(service, status, data?.error ?? nested, data);
  }
  if (!data)
    throw new OAuthRequestError("invalid_response", `${service} returned an invalid response.`, status);
  return data;
}
async function requestToken(deps, grant, signal) {
  requireActive2(signal);
  const clientId = grant.clientId?.trim() || requireClientId(deps);
  const clientSecret = grant.clientSecret ?? deps.oauthClientSecret;
  const form = new URLSearchParams({ client_id: clientId, grant_type: grant.type });
  if (clientSecret)
    form.set("client_secret", clientSecret);
  if (grant.type === "authorization_code") {
    form.set("code", grant.code);
    form.set("redirect_uri", grant.redirectURI);
    form.set("code_verifier", grant.verifier);
    if (grant.scope)
      form.set("scope", grant.scope);
  } else {
    if (!grant.refreshToken.trim() || grant.refreshToken.includes("|")) {
      throw new OAuthRequestError("invalid_grant", "A raw OAuth refresh token is required.");
    }
    form.set("refresh_token", grant.refreshToken);
    if (grant.scope)
      form.set("scope", grant.scope);
  }
  const started = deps.now();
  const data = await requestJSON(deps, "Token endpoint", deps.tokenURL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", ...grant.type === "refresh_token" && grant.scope ? { "User-Agent": deps.userAgent } : {} },
    body: form.toString()
  }, signal).catch((error) => {
    if (error instanceof OAuthRequestError && error.kind === "unified_scope" && grant.oauthClient !== "unified") {
      throw new OAuthRequestError("denied", "Token endpoint denied the request.", error.status);
    }
    throw error;
  });
  const access = asText2(data.access_token);
  const refresh = asText2(data.refresh_token) || (grant.type === "refresh_token" ? grant.refreshToken : "");
  const lifetime = typeof data.expires_in === "number" ? data.expires_in : Number(asText2(data.expires_in));
  const expires = started + lifetime * 1000;
  const { scope } = data;
  if (scope !== undefined && typeof scope !== "string") {
    throw new OAuthRequestError("invalid_response", "Token endpoint returned an invalid OAuth scope.");
  }
  if (!access || !refresh || refresh.includes("|") || !Number.isFinite(expires) || expires <= started) {
    throw new OAuthRequestError("invalid_response", "Token endpoint returned incomplete OAuth credentials.");
  }
  const grantedScope = scope === undefined && grant.oauthClient === "unified" ? grant.scope : scope;
  return { access, refresh, expires, ...grantedScope === undefined ? {} : { scope: grantedScope }, ...grant.oauthClient ? { oauthClient: grant.oauthClient } : {} };
}
function refreshTokens(deps, refreshToken, { signal, scope } = {}) {
  return requestToken(deps, { type: "refresh_token", refreshToken, scope }, signal);
}
function refreshTokensForMetadata(deps, refreshToken, metadata, { signal, scope } = {}) {
  const unified = metadata?.oauth_client === "unified";
  const clientId = unified ? deps.unifiedOAuthClientId : undefined;
  const clientSecret = unified ? deps.unifiedOAuthClientSecret : undefined;
  return requestToken(deps, { type: "refresh_token", refreshToken, scope, clientId, clientSecret, oauthClient: unified ? "unified" : undefined }, signal);
}
function splitRefresh(packed) {
  const separator = packed.indexOf("|");
  return separator === -1 ? { refreshToken: packed, projectId: "" } : { refreshToken: packed.slice(0, separator), projectId: packed.slice(separator + 1) };
}
function packRefresh(refreshToken, projectId) {
  return projectId ? `${refreshToken}|${projectId}` : refreshToken;
}

// src/auth/token-manager.ts
import { randomUUID as randomUUID2 } from "crypto";
import { isDeepStrictEqual } from "util";

// src/storage/account-guard.ts
import path3 from "path";
var unpersistedStops = new Map;
function stopKey(stateDir, accountId) {
  const directory = path3.resolve(stateDir);
  return JSON.stringify([process.platform === "win32" ? directory.toLowerCase() : directory, accountId]);
}

class AccountStoppedError extends Error {
  reason;
  constructor(reason) {
    super("This account is stopped after an upstream account denial. Explicitly resume it before making network requests.");
    this.name = "AccountStoppedError";
    this.reason = ACCOUNT_STOP_REASONS.has(reason) ? reason : "ACCOUNT_SUSPENDED";
  }
}
async function assertAccountActive(deps, accountId) {
  accountId = accountId.trim().toLowerCase();
  const key = stopKey(deps.stateDir, accountId);
  const pending = unpersistedStops.get(key);
  if (pending)
    throw new AccountStoppedError(pending.reason);
  const state = await readStateForNetwork(deps.stateDir, accountId);
  const reason = unpersistedStops.get(key)?.reason ?? state.accountStop?.reason;
  if (reason)
    throw new AccountStoppedError(reason);
}
async function recordAccountDenial(deps, accountId, status, body) {
  const reason = accountStopReason(status, body);
  if (!reason)
    return false;
  accountId = accountId.trim().toLowerCase();
  const key = stopKey(deps.stateDir, accountId);
  const stop = { reason };
  unpersistedStops.set(key, stop);
  try {
    await updateState(deps.stateDir, accountId, () => ({ accountStop: { reason, stoppedAt: deps.now() } }));
    if (unpersistedStops.get(key) === stop)
      unpersistedStops.delete(key);
  } catch {
    throw new AccountStateUnavailableError;
  }
  return true;
}
async function clearAccountStop(deps, accountId) {
  accountId = accountId.trim().toLowerCase();
  const key = stopKey(deps.stateDir, accountId);
  const stop = unpersistedStops.get(key);
  try {
    await clearStoredAccountStop(deps.stateDir, accountId);
    if (unpersistedStops.get(key) === stop)
      unpersistedStops.delete(key);
  } catch {
    throw new AccountStateUnavailableError;
  }
}

// src/auth/token-manager.ts
class TokenExpiredError extends OAuthRequestError {
  signIn = "expired";
  constructor(status) {
    super("invalid_grant", "The OAuth grant was rejected. Sign in again with the configured client.", status);
    this.name = "TokenExpiredError";
  }
}
function startFlight(run, finish) {
  const controller = new AbortController;
  const flight = {
    controller,
    waiters: 0,
    result: Promise.resolve().then(() => run(controller.signal)).finally(() => finish(flight))
  };
  return flight;
}
async function waitFor(flight, signal) {
  requireActive2(signal);
  flight.waiters++;
  let onAbort;
  try {
    if (!signal)
      return await flight.result;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "OAuth request was cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([flight.result, cancelled]);
    requireActive2(signal);
    return result;
  } finally {
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
    if (--flight.waiters === 0 && signal?.aborted && !flight.committing)
      flight.controller.abort();
  }
}
function normalizeAccount(accountId) {
  return accountId.trim().toLowerCase();
}
function matches(left, right) {
  return left.refresh === right.refresh && left.access === right.access && left.expires === right.expires;
}
function credentialsOf({ access, refresh, expires }) {
  return { access, refresh, expires };
}
async function readAuth(getAuth, signal) {
  requireActive2(signal);
  let auth;
  try {
    auth = await getAuth();
  } catch {
    requireActive2(signal);
    throw new OAuthRequestError("transient", "Could not read the stored OAuth login.");
  }
  requireActive2(signal);
  const key = typeof auth?.accountId === "string" ? normalizeAccount(auth.accountId) : "";
  if (!key || auth?.type !== "oauth")
    throw new OAuthRequestError("denied", "A verified OAuth login is required.");
  if (typeof auth.refresh !== "string" || !splitRefresh(auth.refresh).refreshToken.trim() || typeof auth.access !== "string" || !Number.isFinite(auth.expires)) {
    throw new OAuthRequestError("invalid_response", "The stored OAuth login is incomplete.");
  }
  return { auth: { ...auth, accountId: key }, key };
}
function aicodeExpiresAt(requestedAt, tokenExpiresAt) {
  return Math.min(tokenExpiresAt, requestedAt + AICODE_TOKEN_MAX_TTL_S * 1000);
}
function requireUnexpired(expires, now) {
  if (expires <= now)
    throw new OAuthRequestError("invalid_response", "Token endpoint returned an expired access token.");
}
function loginChanged() {
  return new OAuthRequestError("denied", "The stored OAuth login changed during the request.");
}
function activeBroadFlight(login) {
  const flight = login?.broadFlight;
  return flight && (!flight.controller.signal.aborted || flight.committing) ? flight : undefined;
}
function createTokenManager(deps, stateDir, withRenewal = (_key, work) => work()) {
  const logins = new Map;
  const pendingCommits = new Map;
  let observation = 0;
  async function enterCommit(key) {
    const previous = pendingCommits.get(key);
    const { promise, resolve } = Promise.withResolvers();
    pendingCommits.set(key, promise);
    if (previous)
      await previous;
    return () => {
      if (pendingCommits.get(key) === promise)
        pendingCommits.delete(key);
      resolve();
    };
  }
  function observe(key, auth, readOrder) {
    const previous = logins.get(key);
    if (previous && previous.pending && isDeepStrictEqual(auth, previous.pending.next)) {
      previous.credentials = credentialsOf(auth);
      previous.broadRotation = { original: previous.pending.original, committed: auth };
      previous.pending = undefined;
      previous.lastObservation = Math.max(previous.lastObservation, readOrder);
      return previous;
    }
    if (previous && (matches(previous.credentials, auth) || previous.writing && matches(previous.writing, auth) || previous.pending && matches(credentialsOf(previous.pending.original), auth))) {
      previous.lastObservation = Math.max(previous.lastObservation, readOrder);
      return previous;
    }
    if (previous && readOrder < previous.lastObservation)
      throw loginChanged();
    const login = {
      identity: randomUUID2(),
      credentials: credentialsOf(auth),
      lastObservation: ++observation,
      resetCooldown: previous !== undefined
    };
    logins.set(key, login);
    return login;
  }
  function requireCurrent(key, login, signal, submitted) {
    requireActive2(signal);
    if (logins.get(key) !== login)
      throw loginChanged();
    if (submitted !== undefined && (login.writing?.refresh ?? login.credentials.refresh) !== submitted)
      throw loginChanged();
  }
  async function currentAuth(key, login, getAuth, signal, submitted) {
    requireCurrent(key, login, signal);
    const readOrder = ++observation;
    const current = await readAuth(getAuth, signal);
    requireCurrent(key, login, signal);
    if (current.key !== key || observe(key, current.auth, readOrder) !== login)
      throw loginChanged();
    if (submitted !== undefined && current.auth.refresh !== submitted)
      throw loginChanged();
    return current.auth;
  }
  async function exchange(key, login, getAuth, before, signal, scope, protectAccepted) {
    const { refresh } = before;
    requireCurrent(key, login, signal);
    const { refreshToken } = splitRefresh(refresh);
    await assertAccountActive(deps, key);
    const started = deps.now();
    const acquisition = AbortSignal.timeout(30000);
    protectAccepted?.();
    const exchangeSignal = protectAccepted ? acquisition : AbortSignal.any([signal, acquisition]);
    const metadata = before.metadata;
    const unified = metadata?.oauth_client === "unified";
    const requestedScope = scope ?? (unified ? metadata?.account_track === "business" || metadata?.aicode_scope_granted === false ? UNIFIED_BUSINESS_SCOPES.join(" ") : SCOPES.join(" ") : undefined);
    const result = await refreshTokensForMetadata(deps, refreshToken, metadata, { signal: exchangeSignal, scope: requestedScope }).catch(async (error) => {
      if (!unified || scope || !(error instanceof OAuthRequestError) || !["scope", "unified_scope"].includes(error.kind))
        throw error;
      return refreshTokensForMetadata(deps, refreshToken, metadata, { signal: exchangeSignal, scope: UNIFIED_BUSINESS_SCOPES.join(" ") });
    }).then((tokens) => ({ tokens }), (error) => ({ error }));
    const committing = protectAccepted !== undefined;
    if (committing && "tokens" in result) {
      const { projectId } = splitRefresh(before.refresh);
      login.pending = { original: before, next: {
        ...before,
        access: result.tokens.access,
        expires: result.tokens.expires,
        refresh: packRefresh(result.tokens.refresh, projectId)
      } };
    }
    const checking = committing ? undefined : signal;
    const auth = await currentAuth(key, login, getAuth, checking, refresh);
    requireCurrent(key, login, checking, refresh);
    if (!isDeepStrictEqual(auth, before))
      throw loginChanged();
    if ("error" in result) {
      const { error } = result;
      if (acquisition.aborted && !signal.aborted)
        throw new OAuthRequestError("transient", "OAuth token acquisition exceeded its deadline.");
      if (error instanceof OAuthRequestError) {
        if (error.stopReason)
          await recordAccountDenial(deps, key, error.status ?? 403, JSON.stringify({ error: { details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: error.stopReason }] } }));
        if (error.terminalGrant)
          throw new TokenExpiredError(error.status);
        throw error;
      }
      throw new OAuthRequestError("transient", "OAuth token refresh failed.");
    }
    return { auth, tokens: result.tokens, started, submitted: refresh };
  }
  async function setCooldown(key, login, getAuth, signal, until, submitted) {
    let release;
    try {
      await updateState(stateDir, key, async () => {
        release = await enterCommit(key);
        await currentAuth(key, login, getAuth, signal, submitted);
        requireCurrent(key, login, signal, submitted);
        return { aicodeCooldownUntil: until };
      });
      await currentAuth(key, login, getAuth, signal, submitted);
      requireCurrent(key, login, signal, submitted);
    } catch (error) {
      if (error instanceof OAuthRequestError)
        throw error;
      requireCurrent(key, login, signal, submitted);
      throw new OAuthRequestError("transient", "Could not update the AICode cooldown.");
    } finally {
      release?.();
    }
  }
  function startBroadRenewal(key, login, original, getAuth, compareAndSave, pinned = false) {
    const flight = Object.assign(startFlight((signal) => withRenewal(key, async () => {
      const readOrder = ++observation;
      const { auth: current, key: selected } = await readAuth(getAuth, signal);
      requireCurrent(key, login, signal);
      if (selected !== key || pinned && !isDeepStrictEqual(current, original))
        throw loginChanged();
      const latest = observe(key, current, readOrder);
      if (latest !== login) {
        if (!pinned && !latest.broadInvalid && current.access.trim() && current.expires > deps.now())
          return current.access;
        throw loginChanged();
      }
      if (login.pending) {
        const pending = login.pending;
        const release = await enterCommit(key);
        try {
          const latestAuth = await currentAuth(key, login, getAuth, signal);
          if (isDeepStrictEqual(latestAuth, pending.next)) {
            login.credentials = credentialsOf(latestAuth);
            login.broadRotation = { original: pending.original, committed: latestAuth };
            login.pending = undefined;
            return latestAuth.access;
          }
          if (!isDeepStrictEqual(latestAuth, pending.original))
            throw loginChanged();
          login.writing = pending.next;
          const committed = await compareAndSave(pending.next, pending.original);
          if (committed !== true)
            throw loginChanged();
          login.credentials = credentialsOf(pending.next);
          login.broadRotation = { original: pending.original, committed: pending.next };
          login.pending = undefined;
          login.lastObservation = ++observation;
          login.broadInvalid = false;
          return pending.next.access;
        } finally {
          login.writing = undefined;
          release();
        }
      }
      const { auth, tokens, submitted } = await exchange(key, login, getAuth, current, signal, undefined, () => {
        flight.committing = true;
      });
      const release = await enterCommit(key);
      try {
        requireCurrent(key, login, undefined, submitted);
        const { projectId } = splitRefresh(auth.refresh);
        const updated = { ...auth, access: tokens.access, expires: tokens.expires, refresh: packRefresh(tokens.refresh, projectId) };
        login.pending = { original: auth, next: updated };
        login.writing = updated;
        let committed;
        try {
          committed = await compareAndSave(updated, auth);
        } catch {
          throw new OAuthRequestError("transient", "Could not save the refreshed OAuth login.");
        } finally {
          login.writing = undefined;
        }
        if (committed !== true) {
          login.pending = undefined;
          throw loginChanged();
        }
        requireCurrent(key, login);
        login.credentials = credentialsOf(updated);
        login.broadRotation = { original: auth, committed: updated };
        login.pending = undefined;
        login.lastObservation = ++observation;
        login.broadInvalid = false;
        requireUnexpired(tokens.expires, deps.now());
        return tokens.access;
      } finally {
        release();
      }
    }), (finished) => {
      if (login.broadFlight === finished)
        login.broadFlight = undefined;
    }), { original });
    login.broadFlight = flight;
    return flight;
  }
  function cachedScope(login, until) {
    const now = deps.now();
    if (Number.isFinite(until) && until > now)
      return { ok: false, reason: "cooldown", until };
    if (login.scoped && login.scoped.expires - TOKEN_SAFETY_WINDOW_MS > now)
      return { ok: true, token: login.scoped.token };
  }
  async function waitBroad(flight, key, signal) {
    const token = await waitFor(flight, signal);
    await assertAccountActive(deps, key);
    requireActive2(signal);
    return token;
  }
  return {
    async identity(getAuth, { signal } = {}) {
      const readOrder = ++observation;
      const { auth, key } = await readAuth(getAuth, signal);
      return observe(key, auth, readOrder).identity;
    },
    async broad(getAuth, compareAndSave, { signal } = {}) {
      const readOrder = ++observation;
      const { auth, key } = await readAuth(getAuth, signal);
      requireActive2(signal);
      const login = observe(key, auth, readOrder);
      const active = activeBroadFlight(login);
      if (active)
        return waitBroad(active, key, signal);
      if (login.pending)
        return waitBroad(startBroadRenewal(key, login, auth, getAuth, compareAndSave), key, signal);
      await assertAccountActive(deps, key);
      const startedMeanwhile = activeBroadFlight(login);
      if (startedMeanwhile)
        return waitBroad(startedMeanwhile, key, signal);
      if (!login.broadInvalid && auth.access.trim() && auth.expires - TOKEN_SAFETY_WINDOW_MS > deps.now())
        return auth.access;
      return waitBroad(startBroadRenewal(key, login, auth, getAuth, compareAndSave), key, signal);
    },
    async retryBroad(snapshot, getAuth, compareAndSave, { signal } = {}) {
      const readOrder = ++observation;
      const { auth, key } = await readAuth(getAuth, signal);
      requireActive2(signal);
      if (key !== normalizeAccount(snapshot.accountId))
        throw loginChanged();
      const original = { ...snapshot, accountId: key };
      await assertAccountActive(deps, key);
      const isOriginal = isDeepStrictEqual(auth, original);
      const login = logins.get(key);
      const active = activeBroadFlight(login);
      const known = login?.broadRotation;
      if (active && isDeepStrictEqual(active.original, original) && (isOriginal || isDeepStrictEqual(auth, login?.writing))) {
        await waitFor(active, signal);
      } else if (known && isDeepStrictEqual(known.original, original) && !isDeepStrictEqual(known.committed, original)) {
        if (!isOriginal && !isDeepStrictEqual(auth, known.committed))
          throw loginChanged();
      } else {
        if (!isOriginal)
          throw loginChanged();
        const observed = observe(key, auth, readOrder);
        if (activeBroadFlight(observed))
          throw loginChanged();
        observed.broadInvalid = true;
        await waitFor(startBroadRenewal(key, observed, original, getAuth, compareAndSave, true), signal);
      }
      const { auth: current } = await readAuth(getAuth, signal);
      requireActive2(signal);
      const proof = logins.get(key)?.broadRotation;
      if (!proof || !isDeepStrictEqual(proof.original, original) || !isDeepStrictEqual(proof.committed, current))
        throw loginChanged();
      requireUnexpired(current.expires, deps.now());
      return current;
    },
    async aicode(getAuth, compareAndSave, accountId, { signal } = {}) {
      const readOrder = ++observation;
      const { auth, key } = await readAuth(getAuth, signal);
      requireActive2(signal);
      if (key !== normalizeAccount(accountId)) {
        throw new OAuthRequestError("denied", "The requested account does not match the verified OAuth login.");
      }
      const login = observe(key, auth, readOrder);
      if (login.pending)
        await waitFor(activeBroadFlight(login) ?? startBroadRenewal(key, login, auth, getAuth, compareAndSave), signal);
      await assertAccountActive(deps, key);
      const active = login.aicodeFlight;
      if (active && !active.controller.signal.aborted)
        return waitFor(active, signal);
      const flight = startFlight(async (signal) => {
        if (!login.resetCooldown) {
          const { aicodeCooldownUntil } = await readStateForNetwork(stateDir, key);
          await currentAuth(key, login, getAuth, signal);
          const cached = cachedScope(login, aicodeCooldownUntil);
          if (cached)
            return cached;
        }
        const broad = activeBroadFlight(login);
        if (broad)
          await waitFor(broad, signal);
        requireActive2(signal);
        return withRenewal(key, async () => {
          if (login.resetCooldown) {
            const current = await currentAuth(key, login, getAuth, signal);
            await setCooldown(key, login, getAuth, signal, 0, current.refresh);
            login.resetCooldown = false;
          }
          const { aicodeCooldownUntil } = await readStateForNetwork(stateDir, key);
          const current = await currentAuth(key, login, getAuth, signal);
          const unified = current.metadata?.oauth_client === "unified";
          const cached = cachedScope(login, aicodeCooldownUntil);
          if (cached)
            return cached;
          const result = await exchange(key, login, getAuth, current, signal, AICODE_SCOPE).catch(async (error) => {
            if (!(error instanceof OAuthRequestError) || error.kind !== "scope" && !(unified && error.kind === "unified_scope") || error.stopReason)
              throw error;
            const until = deps.now() + AICODE_SCOPE_COOLDOWN_MS;
            await setCooldown(key, login, getAuth, signal, until, current.refresh);
            return { until };
          });
          if ("until" in result)
            return { ok: false, reason: "scope-missing", until: result.until };
          const { tokens, started, submitted } = result;
          requireCurrent(key, login, signal, submitted);
          requireUnexpired(tokens.expires, deps.now());
          if (tokens.scope !== AICODE_SCOPE) {
            const until = deps.now() + AICODE_SCOPE_COOLDOWN_MS;
            await setCooldown(key, login, getAuth, signal, until, submitted);
            requireCurrent(key, login, signal);
            return { ok: false, reason: "scope-missing", until };
          }
          const expires = aicodeExpiresAt(started, tokens.expires);
          requireUnexpired(expires, deps.now());
          login.scoped = { token: tokens.access, expires };
          return { ok: true, token: tokens.access };
        });
      }, (finished) => {
        if (login.aicodeFlight === finished)
          login.aicodeFlight = undefined;
      });
      login.aicodeFlight = flight;
      return waitFor(flight, signal);
    },
    invalidate(accountId, kind, usedToken) {
      const login = logins.get(normalizeAccount(accountId));
      if (!login)
        return;
      if (kind === "broad") {
        if (usedToken === undefined || usedToken === login.credentials.access)
          login.broadInvalid = true;
      } else if (usedToken === undefined || usedToken === login.scoped?.token) {
        login.scoped = undefined;
      }
    }
  };
}

// src/auth/host.ts
var legacyRenewal = new AsyncLocalStorage;

class HostRenewalLockUnavailable extends OAuthRequestError {
  constructor() {
    super("denied", "This Magpie host has no renewal lock. Model refresh requires a current token and the CCPA route, or a newer host.");
  }
}
function hostAccountID(value) {
  const auth = asRecord3(value);
  return auth?.type === "oauth" ? asText2(auth.accountId).toLowerCase() : "";
}
function storedOAuthFor(value, accountID) {
  const auth = asRecord3(value);
  if (auth && hostAccountID(auth) === accountID && typeof auth.access === "string" && typeof auth.refresh === "string" && splitRefresh(auth.refresh).refreshToken.trim() && Number.isFinite(auth.expires)) {
    return value;
  }
}
function scopedHostAuth(client, accountID, legacy) {
  const host = client?.auth;
  const accountPath = { path: { id: PROVIDER_ID } };
  const legacyFile = legacy && path4.resolve(stateFile(legacy.stateDir, accountID));
  const legacyKey = process.platform === "win32" ? legacyFile?.toLowerCase() : legacyFile;
  const matches = (stored, expected) => stored !== undefined && hostAccountID(expected) === accountID && isDeepStrictEqual2({ ...stored, accountId: accountID }, { ...expected, accountId: accountID });
  async function underHostLock(work) {
    if (typeof host?.set !== "function")
      throw new OAuthRequestError("denied", "The host does not support saving an OAuth login.");
    if (typeof host.lock !== "function")
      return;
    let result;
    let invoked = false;
    await host.lock(accountPath, async (stored) => {
      invoked = true;
      result = { value: await work(storedOAuthFor(stored, accountID)) };
    });
    if (invoked && !result)
      throw new OAuthRequestError("transient", "The host renewal callback did not complete.");
    return result;
  }
  async function readLegacy() {
    if (!legacy?.read)
      throw new HostRenewalLockUnavailable;
    return storedOAuthFor(await legacy.read(), accountID);
  }
  const save = async (next, expected) => {
    const storeIfCurrent = async (stored) => {
      if (!matches(stored, expected) || hostAccountID(next) !== accountID)
        return false;
      await host.set({ ...accountPath, body: next });
      return true;
    };
    const native = await underHostLock(storeIfCurrent);
    if (native)
      return native.value && (await underHostLock(async (stored) => matches(stored, next)))?.value === true;
    const held = legacyRenewal.getStore();
    if (!held?.active || held.key !== legacyKey)
      throw new OAuthRequestError("denied", "A legacy OAuth write requires the account renewal lock.");
    return await storeIfCurrent(await readLegacy()) && matches(await readLegacy(), next);
  };
  return {
    async getAuth() {
      const native = await underHostLock(async (auth) => auth);
      const auth = native ? native.value : await readLegacy();
      if (!auth)
        throw new OAuthRequestError("denied", "The requested account no longer has a matching OAuth login.");
      return auth;
    },
    save,
    async renew(work) {
      const native = await underHostLock(work);
      if (native)
        return native.value;
      if (!legacy || !legacyKey)
        throw new HostRenewalLockUnavailable;
      const release = await lockLegacyRenewal(legacy.stateDir, accountID).catch(() => {
        throw new OAuthRequestError("transient", "Could not acquire the local account renewal lock. Retry after the other host finishes.");
      });
      const held = { key: legacyKey, active: true };
      try {
        return await legacyRenewal.run(held, work);
      } finally {
        held.active = false;
        await release();
      }
    }
  };
}

// src/auth/loader.ts
import { createHash as createHash5 } from "crypto";
import { setTimeout as sleep } from "timers/promises";
import { isDeepStrictEqual as isDeepStrictEqual6 } from "util";

// src/models/catalog.ts
var thinkingOrder = ["minimal", "low", "medium", "high", "xhigh", "max"];
var thinkingLevels = new Set(thinkingOrder);
var defaultVariantPriority = ["medium", "high", "low", "minimal", "xhigh", "max"];
var geminiPriority = ["high", "medium", "xhigh", "low", "max", "minimal", "tiered"];
var modalities = new Set(["text", "image", "audio", "video", "document"]);
var imageModels = new Set([
  "gemini-nano-banana-3",
  "gemini-2.5-flash-image",
  "gemini-3-pro-image",
  "gemini-3-pro-image-preview",
  "gemini-3.1-flash-image",
  "gemini-3.1-flash-image-preview"
]);
function supportsNativeWebSearch(id, outputModalities = []) {
  const key = normalizeModelID(id);
  if (!key || !key.includes("gemini"))
    return false;
  if (imageModels.has(key) || /(?:^|-)image(?:-|$)|^imagen(?:-|$)|nano-banana/i.test(key))
    return false;
  return !outputModalities.some((modality) => normalizeModality(modality) === "image");
}
function searchDisabled(catalog, id) {
  if (!catalog)
    return false;
  if (catalog.searchDisabled?.includes(id) || catalog.models[id]?.searches === false)
    return true;
  const split = splitThinkingSuffix(id);
  if (!split || catalog.variantModels?.[split.base]?.[split.level] !== id)
    return false;
  return catalog.searchDisabled?.includes(split.base) || catalog.models[split.base]?.searches === false && !catalog.searchDisabled?.length;
}
function normalizeModelID(id) {
  const normalized = id.trim().toLowerCase().replace(/^models\//, "");
  return /^[a-z0-9._-]{1,256}$/.test(normalized) ? normalized : "";
}
function resolveReroute({ reroutes }, id) {
  const start = normalizeModelID(id);
  const visited = new Set;
  let current = start;
  while (Object.hasOwn(reroutes, current)) {
    if (visited.has(current))
      return start;
    visited.add(current);
    const next = normalizeModelID(reroutes[current]);
    if (!next)
      return current;
    current = next;
  }
  return current;
}
function normalizeThinkingLevel(level) {
  const normalized = level.trim().toLowerCase().replace(/^thinking_level_/, "");
  if (normalized === "extra_high" || normalized === "extra-high")
    return "xhigh";
  return thinkingLevels.has(normalized) ? normalized : "";
}
function splitThinkingSuffix(id) {
  if (/^gemini-.+-tiered$/.test(id))
    return { base: id.slice(0, -7), level: "tiered" };
  const match = /^(.*?)-(minimal|low|medium|high|xhigh|extra_high|extra-high|max)$/.exec(id);
  if (!match || !match[1] || match[1].endsWith("-tiered") || match[1] === "gemini")
    return;
  const level = normalizeThinkingLevel(match[2]);
  return level ? { base: match[1], level } : undefined;
}
function stripThinkingLabel(name, level) {
  const trimmed = name.trim();
  if (!trimmed || !level)
    return trimmed;
  const labelPattern = level === "xhigh" ? "(?:extra[\\s_-]*high|xhigh)" : level;
  const stripped = trimmed.replace(new RegExp(`\\s*(?:[\\(\\[\u3010]\\s*${labelPattern}\\s*[\\)\\]\u3011]|[-\u2013\u2014\xB7:/]\\s*${labelPattern}|\\s+${labelPattern})$`, "i"), "").trim();
  return stripped || trimmed;
}
function sortVariants(variants) {
  const keys = Object.keys(variants).sort((a, b) => {
    const ai = thinkingOrder.indexOf(a);
    const bi = thinkingOrder.indexOf(b);
    if (ai !== -1 && bi !== -1)
      return ai - bi;
    if (ai !== -1)
      return -1;
    if (bi !== -1)
      return 1;
    return a.localeCompare(b);
  });
  return Object.fromEntries(keys.map((key) => [key, variants[key]]));
}
function aicodeModelID(model) {
  return normalizeModelID(model.modelId) || normalizeModelID(model.name);
}
function enabledAICodeModels(models) {
  const blocked = new Set(models.filter((model) => model.disabled || model.unavailable).map(aicodeModelID));
  blocked.delete("");
  return models.filter((model) => aicodeModelID(model) && !model.disabled && !model.unavailable && !blocked.has(aicodeModelID(model)) && !blocked.has(normalizeModelID(model.baseModelId)));
}
function normalizeModality(value) {
  const name = value.toLowerCase().trim();
  const kind = name === "application/pdf" ? "document" : name.split("/", 1)[0];
  return modalities.has(kind) ? kind : "";
}
function modelModalities(values) {
  return [...new Set(["text", ...values.map(normalizeModality).filter(Boolean)])];
}
function toModel(id, name, limit, capabilities, levels, reasoning, former, explicitSearch) {
  const variants = sortVariants(Object.fromEntries(levels.map(normalizeThinkingLevel).filter(Boolean).map((level) => [level, { thinkingLevel: level }])));
  const output = modelModalities(capabilities.output);
  if (!capabilities.output.length && imageModels.has(id))
    output.push("image");
  const cleanedFormer = former?.filter((entry) => entry && entry !== id);
  const searches = explicitSearch ?? supportsNativeWebSearch(id, output);
  return {
    id,
    name: name || id,
    npm: "@ai-sdk/google",
    reasoning: reasoning || Object.keys(variants).length > 0,
    limit,
    modalities: { input: modelModalities(capabilities.input), output },
    variants,
    ...cleanedFormer?.length ? { former: [...new Set(cleanedFormer)] } : {},
    ...searches || explicitSearch === false ? { searches } : {}
  };
}
function addModel(catalog, model, primary) {
  const previous = catalog.get(model.id);
  if (!previous) {
    catalog.set(model.id, { model, primary });
    return;
  }
  const [details, backup] = primary && !previous.primary ? [model, previous.model] : [previous.model, model];
  const sameKind = primary === previous.primary;
  const mergedFormer = [...new Set([...previous.model.former ?? [], ...model.former ?? []])];
  catalog.set(model.id, {
    primary: primary || previous.primary,
    model: {
      ...details,
      name: sameKind && details.name === model.id ? backup.name : details.name,
      limit: { context: details.limit.context || backup.limit.context, output: details.limit.output || backup.limit.output },
      modalities: sameKind ? {
        input: modelModalities([...details.modalities.input, ...backup.modalities.input]),
        output: modelModalities([...details.modalities.output, ...backup.modalities.output])
      } : details.modalities,
      reasoning: details.reasoning || backup.reasoning,
      variants: sortVariants({ ...details.variants, ...backup.variants }),
      ...mergedFormer.length ? { former: mergedFormer } : {},
      ...details.searches === undefined && backup.searches === true ? { searches: true } : {}
    }
  });
}
function finishCatalog(catalog, { reroutes = {} }) {
  const byID = new Map;
  for (const { model } of catalog.values()) {
    byID.set(model.id, model);
    for (const id of model.former ?? [])
      byID.set(id, model);
  }
  for (const alias of Object.keys(reroutes)) {
    if (byID.has(alias))
      continue;
    const model = byID.get(resolveReroute({ reroutes }, alias));
    if (model)
      (model.former ??= []).push(alias);
  }
  return Object.fromEntries(Array.from(catalog, ([id, { model }]) => [id, model]));
}
function priority(id) {
  const split = splitThinkingSuffix(id);
  return split && id.startsWith("gemini-") ? geminiPriority.indexOf(split.level) : -1;
}
function aicodeVariantGroups(models, aliases) {
  const blocked = new Set(models.filter((model) => model.disabled || model.unavailable).map(aicodeModelID));
  blocked.delete("");
  for (const id of aliases.reservedAliases ?? Object.keys(aliases.reroutes ?? {}))
    blocked.add(id);
  const enabled = enabledAICodeModels(models);
  const enabledIDs = new Set(enabled.map(aicodeModelID));
  const limited = new Set(enabled.filter((m) => (m.outputTokenLimit || m.generationConfig?.maxOutputTokens || 0) > 0).map(aicodeModelID));
  const declared = new Set;
  for (const model of enabled) {
    const id = aicodeModelID(model);
    const split = splitThinkingSuffix(id);
    if (split && split.base === normalizeModelID(model.baseModelId) && limited.has(id))
      declared.add(id);
    for (const raw of model.supportedThinkingLevels) {
      const member = `${id}-${normalizeThinkingLevel(raw)}`;
      if (limited.has(member))
        declared.add(member);
    }
  }
  const constrained = new Set([...declared].map((id) => splitThinkingSuffix(id)?.base));
  const groups = new Map;
  const siblingsByBase = new Map;
  for (const model of enabled) {
    const upstreamID = aicodeModelID(model);
    const split = splitThinkingSuffix(upstreamID);
    if (split && split.base.startsWith("gemini-") && constrained.has(split.base) && !declared.has(upstreamID))
      continue;
    const base = normalizeModelID(model.baseModelId);
    const suffix = base && upstreamID.startsWith(`${base}-`) ? upstreamID.slice(base.length + 1) : "";
    const explicitLevel = normalizeThinkingLevel(suffix);
    if (explicitLevel && upstreamID !== base && !blocked.has(base)) {
      groups.set(upstreamID, { id: base, level: explicitLevel });
      continue;
    }
    if (!split || blocked.has(split.base))
      continue;
    const siblings = siblingsByBase.get(split.base) ?? new Map;
    if (!siblings.has(split.level))
      siblings.set(split.level, upstreamID);
    siblingsByBase.set(split.base, siblings);
  }
  for (const [base, siblings] of siblingsByBase) {
    if (!base.startsWith("gemini-") && !enabledIDs.has(base) && siblings.size < 2)
      continue;
    for (const [level, memberID] of siblings) {
      if (!groups.has(memberID))
        groups.set(memberID, { id: base, level });
    }
  }
  return groups;
}
function catalogFromAICode(models, _experiences, aliases = {}) {
  const groups = aicodeVariantGroups(models, aliases);
  const catalog = new Map;
  const enabled = enabledAICodeModels(models);
  const disabledSearch = new Set(enabled.filter((m) => m.searches === false).map(aicodeModelID));
  for (const model of enabled.sort((a, b) => priority(aicodeModelID(a)) - priority(aicodeModelID(b)))) {
    const upstreamID = aicodeModelID(model);
    const group = groups.get(upstreamID);
    const id = group?.id ?? upstreamID;
    const level = group?.level ?? "";
    const displayName = group ? stripThinkingLabel(model.displayName, level) || id : model.displayName || id;
    const levels = group && id.startsWith("gemini-") && level !== "tiered" ? [level] : [level, ...model.supportedThinkingLevels, model.generationConfig?.thinkingLevel ?? ""];
    const featureModalities = (direction) => model.supportedFeatures.map((feature) => feature.toUpperCase()).filter((feature) => feature.endsWith(direction)).map((feature) => feature.slice(0, -direction.length));
    addModel(catalog, toModel(id, displayName, {
      context: model.inputTokenLimit,
      output: model.outputTokenLimit || model.generationConfig?.maxOutputTokens || 0
    }, {
      input: [...model.modalitiesInput, ...featureModalities("_INPUT")],
      output: [...model.modalitiesOutput, ...featureModalities("_OUTPUT")]
    }, levels, model.supportsAdaptiveThinking || model.supportedFeatures.some((feature) => /^THINKING(?:_LEVEL)?$/i.test(feature)), group ? [upstreamID] : undefined, disabledSearch.has(id) || disabledSearch.has(upstreamID) ? false : model.searches ?? (model.supportedFeatures.some((feature) => /^SEARCH_AS_A_TOOL$/i.test(feature)) || undefined)), upstreamID === id);
  }
  return finishCatalog(catalog, aliases);
}
function variantModelsFromAICode(models, aliases = {}) {
  const grouped = new Map;
  for (const [upstreamID, { id: base, level }] of aicodeVariantGroups(models, aliases)) {
    const table = grouped.get(base) ?? {};
    if (!table[level])
      table[level] = upstreamID;
    grouped.set(base, table);
  }
  return Object.fromEntries(grouped);
}
function ccpaVariantGroups(raw) {
  const entries = new Map(Object.entries(raw.entries).map(([id, entry]) => [normalizeModelID(id), entry]));
  const groups = new Map;
  const reserved = new Set(raw.reservedAliases ?? Object.keys(raw.reroutes ?? {}));
  for (const [key, levels] of Object.entries(raw.thinkingGroups ?? {})) {
    const id = normalizeModelID(key);
    if (!id || reserved.has(id) || entries.get(id)?.unavailable)
      continue;
    for (const suffix of levels) {
      const level = normalizeThinkingLevel(suffix);
      const memberID = `${id}-${level}`;
      const member = entries.get(memberID);
      if (level && member && !member.unavailable && member.outputTokenLimit > 0)
        groups.set(memberID, { id, level });
    }
  }
  const siblingsByBase = new Map;
  for (const [upstreamID, entry] of entries) {
    if (!upstreamID || entry.unavailable || groups.has(upstreamID))
      continue;
    const split = splitThinkingSuffix(upstreamID);
    if (!split || reserved.has(split.base) || entries.get(split.base)?.unavailable || Object.hasOwn(raw.thinkingGroups ?? {}, split.base))
      continue;
    const siblings = siblingsByBase.get(split.base) ?? new Map;
    if (!siblings.has(split.level))
      siblings.set(split.level, upstreamID);
    siblingsByBase.set(split.base, siblings);
  }
  for (const [base, siblings] of siblingsByBase) {
    const baseEntry = entries.get(base);
    const hasBase = !!baseEntry && !baseEntry.unavailable;
    if (!base.startsWith("gemini-") && !hasBase && siblings.size < 2)
      continue;
    for (const [level, memberID] of siblings) {
      if (!groups.has(memberID))
        groups.set(memberID, { id: base, level });
    }
  }
  return { entries, groups };
}
function catalogFromCCPA(raw) {
  const { entries, groups } = ccpaVariantGroups(raw);
  const webSearchIds = new Set(raw.webSearchModelIds.map(normalizeModelID).filter(Boolean));
  const catalog = new Map;
  for (const [upstreamID, entry] of [...entries].sort(([a], [b]) => priority(a) - priority(b))) {
    if (!upstreamID || entry.unavailable)
      continue;
    const group = groups.get(upstreamID);
    const id = group?.id ?? upstreamID;
    const displayName = group ? stripThinkingLabel(entry.displayName, group.level) || id : entry.displayName || id;
    const levels = group && id.startsWith("gemini-") && group.level !== "tiered" ? [group.level] : [...entry.thinkingLevels, group?.level ?? ""];
    addModel(catalog, toModel(id, displayName, { context: entry.inputTokenLimit, output: entry.outputTokenLimit }, {
      input: entry.inputModalities,
      output: entry.outputModalities
    }, levels, entry.supportsAdaptiveThinking, group ? [upstreamID] : undefined, entry.searches === false || entries.get(id)?.searches === false ? false : entry.searches ?? (webSearchIds.has(upstreamID) || webSearchIds.has(id) || undefined)), !group);
  }
  return finishCatalog(catalog, raw);
}
function variantModelsFromCCPA(raw) {
  const { groups } = ccpaVariantGroups(raw);
  const grouped = new Map;
  for (const [memberID, { id, level }] of groups) {
    const table = grouped.get(id) ?? {};
    if (!table[level])
      table[level] = memberID;
    grouped.set(id, table);
  }
  return Object.fromEntries(grouped);
}
function pickFallbackVariant(variants, requestedLevel) {
  const available = Object.keys(variants);
  if (!available.length)
    return;
  if (requestedLevel) {
    const targetIdx = thinkingOrder.indexOf(requestedLevel);
    if (targetIdx !== -1) {
      let bestLevel = "";
      let bestDist = Infinity;
      for (const candidate of available) {
        const idx = thinkingOrder.indexOf(candidate);
        if (idx === -1)
          continue;
        const dist = Math.abs(idx - targetIdx);
        if (dist < bestDist || dist === bestDist && idx > thinkingOrder.indexOf(bestLevel)) {
          bestDist = dist;
          bestLevel = candidate;
        }
      }
      if (bestLevel)
        return variants[bestLevel];
    }
  }
  for (const preferred of defaultVariantPriority) {
    if (variants[preferred])
      return variants[preferred];
  }
  return variants[available[0]];
}
function resolveVariantModel(catalog, model, effort) {
  if (!catalog)
    return model;
  const level = normalizeThinkingLevel(effort);
  const variants = catalog.variantModels?.[model];
  if (variants && model.startsWith("gemini-")) {
    if (level && variants[level])
      return variants[level];
    if (catalog.nativeFamilies?.includes(model) || Object.hasOwn(catalog.modelEnums ?? {}, model) || Object.hasOwn(catalog.outputLimits ?? {}, model))
      return model;
    for (const suffix of geminiPriority)
      if (variants[suffix])
        return variants[suffix];
    return model;
  }
  if (model.startsWith("gemini-") && catalog.nativeFamilies !== undefined)
    return model;
  if (level) {
    const explicit = variants?.[level];
    if (explicit)
      return explicit;
    const candidate = `${model}-${level}`;
    if (catalog.models?.[model]?.variants?.[level] !== undefined && (Object.hasOwn(catalog.modelEnums ?? {}, candidate) || Object.hasOwn(catalog.experiences ?? {}, candidate))) {
      return candidate;
    }
  }
  if (variants && Object.keys(variants).length > 0 && !Object.hasOwn(catalog.modelEnums ?? {}, model) && !Object.hasOwn(catalog.outputLimits ?? {}, model)) {
    return pickFallbackVariant(variants, level) ?? model;
  }
  return model;
}

// src/protocol/envelope.ts
import { createHash as createHash2, randomUUID as randomUUID3 } from "crypto";
function isClaudeModel(model) {
  return /(?:^|[-/])claude(?:[-/]|$)|(?:^|\/)(?:fable|opus|sonnet|haiku)-/i.test(model);
}
function hashAgentSessionID(cascade) {
  let hash = 0xcbf29ce484222325n;
  for (const byte of new TextEncoder().encode(cascade))
    hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
  return BigInt.asIntN(64, hash).toString(10);
}
var forbiddenLabels = new Set(["via_remote_control", "remote_control_transport", "remote_control_user_agent", "client_event_time_ms"]);
var identityLabels = ["cascade_id", "root_cascade_id", "parent_cascade_id", "trajectory_id", "prompt_id", "request_id", "last_step_index", "X-Aicode-Request-Id", "X-Aicode-Prompt-Id"];
function labelsOf(value) {
  if (value == null)
    return {};
  const labels = asRecord3(value);
  if (!labels || Object.values(labels).some((entry) => typeof entry !== "string"))
    throw new TypeError("Agent labels must be an object of string values.");
  return Object.fromEntries(Object.entries(labels).filter(([key]) => !key.includes(":") && !forbiddenLabels.has(key.trim().toLowerCase())).map(([key, value]) => [key, value.replaceAll(":", key === "subagent_type" ? "_" : "-")]));
}
function progress(contents) {
  let turns = 0;
  let results = 0;
  for (const value of Array.isArray(contents) ? contents : []) {
    const content = asRecord3(value);
    const model = content?.role === "model" || content?.role === "assistant";
    let generated = false;
    for (const value of Array.isArray(content?.parts) ? content.parts : []) {
      const part = asRecord3(value);
      if (asRecord3(part?.functionResponse) || asRecord3(part?.function_response))
        results++;
      else if (model)
        generated = true;
    }
    if (generated)
      turns++;
  }
  return { turns, step: turns + results };
}
function scopedID(owner, kind, raw, salt = 0) {
  const bytes = createHash2("sha256").update(JSON.stringify(["agy-cpa-envelope", owner, kind, raw, salt])).digest().subarray(0, 16);
  bytes[6] = bytes[6] & 15 | 80;
  bytes[8] = bytes[8] & 63 | 128;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
function createAgentEnvelopeCache(now = Date.now, maxSessions = 512) {
  const capacity = Number.isSafeInteger(maxSessions) ? Math.max(0, maxSessions) : 512;
  const sessions = new Map;
  const owners = new Map;
  const maxOwners = Math.max(16, capacity * 16);
  let ownersEvicted = false;
  function claim(id, owner) {
    if (!id)
      return;
    owners.delete(id);
    owners.set(id, owner);
    if (owners.size > maxOwners) {
      owners.delete(owners.keys().next().value);
      ownersEvicted = true;
    }
  }
  return {
    begin(input) {
      let requestType = input.requestType || "agent";
      if (requestType !== "agent" && requestType !== "custom_agent")
        return;
      const labels = labelsOf(input.labels);
      const account = input.accountId?.trim() ?? "";
      const sessionID = input.sessionId?.trim() ?? "";
      const key = account && sessionID ? JSON.stringify([account, sessionID]) : "";
      const previous = key ? sessions.get(key) : undefined;
      if (key)
        sessions.delete(key);
      const owner = account || `request:${randomUUID3()}`;
      if (!key)
        for (const label of identityLabels)
          delete labels[label];
      const raw = (name) => labels[name]?.trim() ?? "";
      const incomingCascade = raw("cascade_id");
      const incomingRoot = raw("root_cascade_id");
      const incomingParent = raw("parent_cascade_id");
      const incomingTrajectory = raw("trajectory_id");
      const incomingPrompt = raw("prompt_id");
      if (requestType === "agent" && (incomingRoot && incomingRoot !== incomingCascade || incomingParent && incomingParent !== incomingCascade))
        requestType = "custom_agent";
      let remapped = false;
      function resolve(id, kind) {
        if (!id)
          return "";
        const recordedOwner = owners.get(id);
        if (recordedOwner === owner || recordedOwner === undefined && !ownersEvicted) {
          claim(id, owner);
          return id;
        }
        remapped = true;
        let salt = 0;
        let mapped = scopedID(owner, kind, id);
        while (owners.has(mapped) && owners.get(mapped) !== owner)
          mapped = scopedID(owner, kind, id, ++salt);
        claim(mapped, owner);
        return mapped;
      }
      const cascade = resolve(incomingCascade, "cascade") || previous?.cascade || randomUUID3();
      const root = incomingRoot === incomingCascade ? cascade : resolve(incomingRoot, "cascade") || cascade;
      const parent = !incomingParent ? "" : incomingParent === incomingCascade ? cascade : incomingParent === incomingRoot ? root : resolve(incomingParent, "cascade");
      const trajectory = resolve(incomingTrajectory, "trajectory") || previous?.trajectory || randomUUID3();
      const prompt = resolve(incomingPrompt, "prompt");
      for (const id of [cascade, root, parent, trajectory, prompt])
        claim(id, owner);
      labels.cascade_id = cascade;
      labels.root_cascade_id = root;
      labels.trajectory_id = trajectory;
      if (parent)
        labels.parent_cascade_id = parent;
      else
        delete labels.parent_cascade_id;
      if (prompt)
        labels.prompt_id = prompt;
      else
        delete labels.prompt_id;
      const { turns, step } = progress(input.contents);
      if (remapped) {
        delete labels["X-Aicode-Request-Id"];
        delete labels["X-Aicode-Prompt-Id"];
      }
      if (remapped || !raw("request_id"))
        labels.request_id = !remapped && raw("X-Aicode-Request-Id") || `${trajectory}-${turns}`;
      if (remapped || !raw("last_step_index"))
        labels.last_step_index = String(step);
      if (input.modelEnum?.trim())
        labels.model_enum = input.modelEnum.trim();
      else
        delete labels.model_enum;
      const trueLabel = (name) => raw(name).toLowerCase() === "true";
      const usedClaude = !!previous?.usedClaude || trueLabel("used_claude") || isClaudeModel(input.model);
      const usedClaudeConservative = !!previous?.usedClaudeConservative || trueLabel("used_claude_conservative") || usedClaude || !previous && !raw("used_claude_conservative") && turns > 0;
      const usedNonGemini = !!previous?.usedNonGemini || trueLabel("used_non_gemini_model") || !input.model.toLowerCase().includes("gemini");
      labels.used_claude = String(usedClaude);
      labels.used_claude_conservative = String(usedClaudeConservative);
      labels.used_non_gemini_model = String(usedNonGemini);
      const suppliedTime = input.now ?? now();
      const stamp = Math.max(Number.isFinite(suppliedTime) ? Math.trunc(suppliedTime) : 0, (previous?.stamp ?? -1) + 1);
      if (key && capacity) {
        sessions.set(key, { cascade, trajectory, stamp, usedClaude, usedClaudeConservative, usedNonGemini });
        if (sessions.size > capacity)
          sessions.delete(sessions.keys().next().value);
      }
      const sortedLabels = Object.fromEntries(Object.keys(labels).sort().map((name) => [name, labels[name]]));
      return Object.freeze({
        requestType,
        requestId: `${requestType}/${cascade}/${stamp}/${trajectory}/${step + 1}`,
        sessionId: hashAgentSessionID(cascade),
        labels: Object.freeze(sortedLabels)
      });
    }
  };
}

// src/protocol/claude-tools.ts
function group(tools, key) {
  const groups = new Map;
  for (const tool of tools) {
    const k = key(tool);
    const list = groups.get(k);
    if (list)
      list.push(tool);
    else
      groups.set(k, [tool]);
  }
  return groups;
}
var zero = [0, 0, 0, 0, 0];
function add(cost, call, result, sign) {
  return [
    cost[0] - (call.name && call.name === result.name ? sign : 0),
    cost[1] - sign,
    cost[2] - (call.id || result.id ? sign : 0),
    cost[3] + sign * (call.index + result.index),
    cost[4] - sign * call.index * result.index
  ];
}
function better(a, b) {
  if (!b)
    return true;
  for (let i = 0;i < a.length; i++)
    if (a[i] !== b[i])
      return a[i] < b[i];
  return false;
}
function matchAmbiguous(calls, results, pairs) {
  if (!calls.length || !results.length)
    return;
  const rows = [...group(results, (r) => r.id || r).values()];
  const occupied = new Map;
  const free = new Set(rows);
  while (free.size) {
    const distance = new Map([...free].map((row) => [row, zero]));
    const previous = new Map;
    const edge = new Map;
    const queue = new Set(free);
    let end, best = zero;
    for (const row of queue) {
      queue.delete(row);
      for (const result of row)
        for (const call of calls) {
          const old = occupied.get(call);
          if (old?.row === row || call.id && result.id)
            continue;
          const cost = add(distance.get(row), call, result, 1);
          if (old) {
            const next = add(cost, call, old.result, -1);
            if (!better(next, distance.get(old.row)))
              continue;
            distance.set(old.row, next);
            previous.set(old.row, call);
            queue.add(old.row);
          } else {
            if (!better(cost, best))
              continue;
            best = cost;
            end = call;
          }
          edge.set(call, { row, result });
        }
    }
    if (!end)
      break;
    while (end) {
      const match = edge.get(end);
      occupied.set(end, match);
      free.delete(match.row);
      end = previous.get(match.row);
    }
  }
  for (const [call, { result }] of occupied)
    pairs.set(result, call);
}
function resolve({ calls, results }, claimed, next) {
  if (calls.every((c) => c.id) && results.every((r) => r.id))
    return;
  const explicit = group(calls.filter((c) => c.id).reverse(), (c) => c.id);
  const taken = new Set;
  const pending = results.filter((r) => {
    if (!r.id || !claimed.has(r.id))
      return true;
    const call = explicit.get(r.id)?.pop();
    if (call)
      taken.add(call);
    return false;
  });
  const pairs = new Map;
  const byName = group(calls.filter((c) => !taken.has(c)), (c) => c.name);
  const byID = group(pending, (r) => r.id);
  for (const [name, list] of group(pending, (r) => r.name)) {
    const candidates = byName.get(name);
    if (!name || candidates?.length !== list.length)
      continue;
    if (list.some((r) => r.id) || candidates.some((c) => c.id)) {
      if (list.length !== 1 || list[0].id && (candidates[0].id || byID.get(list[0].id).length > 1))
        continue;
    }
    list.forEach((result, i) => {
      pairs.set(result, candidates[i]);
      taken.add(candidates[i]);
    });
  }
  matchAmbiguous(calls.filter((c) => !taken.has(c)), pending.filter((r) => !pairs.has(r)), pairs);
  for (const result of pending) {
    const call = pairs.get(result);
    if (!call)
      continue;
    call.id = result.id = call.id || result.id || next();
    claimed.add(call.id);
  }
  for (const tool of [...calls, ...results]) {
    const value = asRecord3(tool.part[tool.field]);
    if (!tool.id || value.id !== tool.id)
      tool.part[tool.field] = { ...value, id: tool.id || next() };
  }
}
function fillClaudeToolIDs(contents) {
  if (!Array.isArray(contents))
    return;
  const reserved = new Set, claimed = new Set;
  const exchanges = [];
  let current;
  for (const item of contents) {
    const turn = asRecord3(item);
    const role = String(turn?.role ?? "").trim().toLowerCase();
    const calls = [], results = [];
    for (const entry of Array.isArray(turn?.parts) ? turn.parts : []) {
      const part = asRecord3(entry);
      if (!part)
        continue;
      const call = (!role || role === "model" || role === "assistant") && asRecord3(part.functionCall);
      const value = call || (!role || role === "user" || role === "function") && asRecord3(part.functionResponse);
      if (!value)
        continue;
      const id = typeof value.id === "string" ? value.id : "";
      if (id)
        reserved.add(id);
      if (id && call)
        claimed.add(id);
      const list = call ? calls : results;
      list.push({ part, field: call ? "functionCall" : "functionResponse", name: String(value.name ?? "").trim(), id, index: 0 });
    }
    if (current && calls.length && !results.length && !current.results.length) {
      for (const call of calls)
        current.calls.push(call);
    } else if (current && results.length && !calls.length) {
      for (const result of results)
        current.results.push(result);
    } else {
      if (calls.length || results.length)
        exchanges.push({ calls, results });
      current = calls.length && !results.length ? exchanges.at(-1) : undefined;
    }
  }
  let sequence = 0;
  const next = () => {
    while (reserved.has(`call_${++sequence}`)) {}
    return `call_${sequence}`;
  };
  for (const exchange of exchanges) {
    for (const list of [exchange.calls, exchange.results])
      list.forEach((tool, index) => {
        tool.index = index;
      });
    resolve(exchange, claimed, next);
  }
}

// src/protocol/request.ts
import { randomUUID as randomUUID4 } from "crypto";
var canonicalFields = ["contents", "systemInstruction", "tools", "labels", "generationConfig", "toolConfig", "safetySettings"];
var agentRequestOrder = ["contents", "systemInstruction", "tools", "labels", "generationConfig", "sessionId", "toolConfig", "safetySettings"];
var localProjects = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"]);
var creditType = "GOOGLE_ONE_AI";
function normalizeFields(value, fields, children = {}) {
  const record = asRecord3(value);
  if (!record)
    return value;
  const result = { ...record };
  for (const key of [...fields, ...Object.keys(children)]) {
    const alias = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (alias === key || !Object.hasOwn(result, alias))
      continue;
    if (!Object.hasOwn(result, key))
      result[key] = result[alias];
    delete result[alias];
  }
  for (const [key, normalize] of Object.entries(children)) {
    if (Object.hasOwn(result, key))
      result[key] = normalize(result[key]);
  }
  return result;
}
var normalizeList = (normalize) => (value) => Array.isArray(value) ? value.map(normalize) : value;
function normalizeSchema(value, depth = 0) {
  if (depth > 64)
    return value;
  const child = (value) => normalizeSchema(value, depth + 1);
  return normalizeFields(value, ["minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties", "propertyOrdering"], {
    properties: (value) => {
      const properties = asRecord3(value);
      return properties ? Object.fromEntries(Object.entries(properties).map(([name, schema]) => [name, child(schema)])) : value;
    },
    items: child,
    anyOf: normalizeList(child),
    oneOf: normalizeList(child),
    allOf: normalizeList(child),
    additionalProperties: child
  });
}
function normalizePart(value) {
  const part = asRecord3(normalizeFields(value, ["executableCode", "codeExecutionResult"], {
    inlineData: (value) => normalizeFields(value, ["mimeType"]),
    fileData: (value) => normalizeFields(value, ["mimeType", "fileUri"])
  }));
  if (!part)
    return value;
  for (const [canonical, alias] of [["functionCall", "function_call"], ["functionResponse", "function_response"]]) {
    if (!Object.hasOwn(part, canonical) && Object.hasOwn(part, alias)) {
      part[canonical] = part[alias];
      delete part[alias];
    }
  }
  if (!Object.hasOwn(part, "thoughtSignature") && Object.hasOwn(part, "thought_signature")) {
    part.thoughtSignature = part.thought_signature;
    delete part.thought_signature;
  }
  return part;
}
var normalizeContent = (value) => normalizeFields(value, [], { parts: normalizeList(normalizePart) });
var normalizeDeclaration = (value) => normalizeFields(value, ["parametersJsonSchema", "responseJsonSchema"], {
  parameters: normalizeSchema,
  response: normalizeSchema
});
var normalizeTool = (value) => normalizeFields(value, ["codeExecution", "urlContext"], {
  functionDeclarations: normalizeList(normalizeDeclaration),
  googleSearch: (value) => normalizeFields(value, ["excludeDomains", "timeRangeFilter", "includedDomains"], {
    enhancedContent: (value) => normalizeFields(value, [], {
      imageSearch: (value) => normalizeFields(value, ["maxResultCount"])
    })
  }),
  googleSearchRetrieval: (value) => normalizeFields(value, [], {
    dynamicRetrievalConfig: (value) => normalizeFields(value, ["dynamicThreshold"])
  })
});
function normalizeImageConfig(value) {
  const image = asRecord3(normalizeFields(value, ["aspectRatio", "imageSize"], {
    imageOutputOptions: (options) => normalizeFields(options, ["mimeType", "compressionQuality"])
  }));
  if (!image)
    return value;
  if (typeof image.imageSize === "string" && /^[1248]k$/i.test(image.imageSize))
    image.imageSize = image.imageSize.toUpperCase();
  if (typeof image.background === "string" && /^(auto|opaque|transparent)$/i.test(image.background))
    image.background = image.background.toUpperCase();
  if (typeof image.task === "string" && /^(upscale|svg[-_]layering)$/i.test(image.task))
    image.task = image.task.toUpperCase().replace("-", "_");
  const options = asRecord3(image.imageOutputOptions);
  if (typeof options?.mimeType === "string" && /^(png|jpg|jpeg|webp|gif)$/i.test(options.mimeType)) {
    options.mimeType = `image/${options.mimeType.toLowerCase().replace("jpg", "jpeg")}`;
  }
  return image;
}
var normalizeGenerationConfig = (value) => normalizeFields(value, [
  "maxOutputTokens",
  "topP",
  "topK",
  "candidateCount",
  "stopSequences",
  "presencePenalty",
  "frequencyPenalty",
  "responseMimeType",
  "responseJsonSchema",
  "responseModalities",
  "responseLogprobs",
  "mediaResolution"
], {
  thinkingConfig: (value) => normalizeFields(value, ["thinkingLevel", "thinkingBudget", "includeThoughts"]),
  responseSchema: normalizeSchema,
  imageConfig: normalizeImageConfig
});
function normalizeGeminiRequest(gemini, { countTokens, model } = {}) {
  const topFields = ["systemInstruction", "generationConfig", "toolConfig", "safetySettings", "continuationToken", "generateContentRequest"];
  let request = normalizeFields(gemini, topFields);
  if (countTokens && Object.hasOwn(request, "generateContentRequest")) {
    if (Object.hasOwn(request, "contents"))
      throw new TypeError("countTokens cannot combine contents and generateContentRequest.");
    const nested = asRecord3(request.generateContentRequest);
    if (!nested || Object.hasOwn(nested, "generateContentRequest") || Object.hasOwn(nested, "generate_content_request") || !Array.isArray(nested.contents) || !nested.contents.length || !nested.contents.every((value) => {
      const content = asRecord3(value);
      return Array.isArray(content?.parts) && content.parts.length > 0 && content.parts.every((part) => !!asRecord3(part));
    }))
      throw new TypeError("countTokens generateContentRequest must be an object containing non-empty contents and parts.");
    request = normalizeFields(nested, topFields);
  }
  request = normalizeFields(request, [], {
    contents: normalizeList(normalizeContent),
    systemInstruction: normalizeContent,
    tools: normalizeList(normalizeTool),
    generationConfig: normalizeGenerationConfig,
    toolConfig: (value) => normalizeFields(value, [], {
      functionCallingConfig: (value) => normalizeFields(value, ["allowedFunctionNames", "streamFunctionCallArguments"])
    })
  });
  if (countTokens && model)
    request.model = `models/${model.replace(/^models\//, "")}`;
  return request;
}
var v1InternalOnlyLevels = new Set(["xhigh", "max"]);
var numericThinkingLevels = {
  1: "low",
  2: "medium",
  3: "high",
  4: "minimal",
  5: "xhigh",
  6: "max",
  7: "xhigh",
  100: "xhigh"
};
function upstreamProject(input) {
  const project = input.trim();
  return /^[a-z0-9][a-z0-9.-]*$/i.test(project) && !localProjects.has(project.toLowerCase()) ? project : "";
}
function rawThinkingLevel(value) {
  if (typeof value === "number" && Number.isInteger(value))
    return numericThinkingLevels[value] ?? "";
  if (typeof value !== "string")
    return "";
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed))
    return numericThinkingLevels[Number(trimmed)] ?? "";
  return normalizeThinkingLevel(trimmed);
}
function requestThinkingLevel(gemini, fallbackEffort = "") {
  const config = asRecord3(gemini.generationConfig) ?? asRecord3(gemini.generation_config);
  const thinking = asRecord3(config?.thinkingConfig) ?? asRecord3(config?.thinking_config);
  const raw = thinking?.thinkingLevel ?? thinking?.thinking_level;
  const explicit = rawThinkingLevel(raw);
  if (explicit)
    return explicit;
  if (thinking !== undefined)
    return "";
  return normalizeThinkingLevel(fallbackEffort);
}
function requiresV1InternalRoute(gemini, fallbackEffort = "") {
  if (v1InternalOnlyLevels.has(requestThinkingLevel(gemini, fallbackEffort)))
    return true;
  const toolConfig = asRecord3(gemini.toolConfig) ?? asRecord3(gemini.tool_config);
  const fnConfig = asRecord3(toolConfig?.functionCallingConfig) ?? asRecord3(toolConfig?.function_calling_config);
  const mode = fnConfig?.mode;
  return mode === 4 || typeof mode === "string" && (mode.trim().toUpperCase() === "VALIDATED" || mode.trim() === "4");
}
function thinkingLevelOf(effort, mode = "aicode") {
  const level = normalizeThinkingLevel(effort);
  if (!level)
    return;
  if (mode === "ccpa")
    return level.toUpperCase();
  return level === "xhigh" || level === "max" ? "HIGH" : level.toUpperCase();
}
function isWebSearchRequest(gemini) {
  const toolConfig = asRecord3(gemini.toolConfig) ?? asRecord3(gemini.tool_config);
  const fnConfig = asRecord3(toolConfig?.functionCallingConfig) ?? asRecord3(toolConfig?.function_calling_config);
  const mode = fnConfig?.mode;
  if (mode === 2 || typeof mode === "string" && mode.trim().toUpperCase() === "NONE")
    return false;
  const tools = gemini.tools;
  if (!Array.isArray(tools) || !tools.length)
    return false;
  let hasGoogleSearch = false;
  for (const tool of tools) {
    const entry = asRecord3(tool);
    if (!entry)
      continue;
    if ([entry.functionDeclarations, entry.function_declarations].some((list) => Array.isArray(list) && list.length > 0)) {
      return false;
    }
    if ([entry.googleSearch, entry.google_search, entry.googleSearchRetrieval, entry.google_search_retrieval].some((field) => field != null)) {
      hasGoogleSearch = true;
    }
  }
  return hasGoogleSearch;
}
function pickRequestType(model, _effort, gemini) {
  if (/(?:^|-)image(?:-|$)|^imagen(?:-|$)|^gemini-nano-banana-3$/i.test(model))
    return "image_gen";
  if (gemini && isWebSearchRequest(gemini))
    return "web_search";
  return "agent";
}
function logicalEnvelope(input) {
  if (input.countTokens || !["agent", "custom_agent"].includes(input.requestType))
    return;
  return input.envelope ?? createAgentEnvelopeCache().begin({
    accountId: input.accountId,
    sessionId: input.sessionId,
    model: input.model,
    modelEnum: input.modelEnum,
    requestType: input.requestType,
    contents: input.gemini.contents,
    labels: input.gemini.labels,
    now: input.now
  });
}
function systemInstruction(value) {
  const instruction = asRecord3(value);
  if (!instruction)
    return value;
  const parts = instruction.parts;
  if (!Array.isArray(parts) || !parts.length)
    return { ...instruction, role: "user" };
  if (!parts.every((part) => {
    const entry = asRecord3(part);
    return entry && typeof entry.text === "string" && Object.keys(entry).length === 1;
  }))
    return { ...instruction, role: "user" };
  if (parts.length === 1)
    return { ...instruction, role: "user" };
  const texts = parts.map((part) => part.text).filter((text) => text !== "");
  return texts.length ? { ...instruction, role: "user", parts: [{ text: texts.join(`

`) }] } : undefined;
}
function claude56Model(model) {
  const normalized = model.trim().toLowerCase().replace(/^.*\//, "");
  return /^(?:claude-)?(?:opus|sonnet)-5-[56](?:[-\[].*)?$/.test(normalized) || /^(?:claude-)?fable-[a-z0-9][a-z0-9._-]*(?:\[.*\])?$/.test(normalized);
}
function structuredOutputInstruction(schema) {
  if (!schema || typeof schema !== "object")
    return "You must format your entire response as a valid JSON object. Do not include any explanations, markdown code blocks (such as ```json), or any text outside of the JSON object.";
  return `You must format your entire response as valid JSON that conforms strictly to the following JSON schema:
JSON Schema:
${JSON.stringify(schema)}
Do not include any explanations, markdown code blocks (such as \`\`\`json), or any text outside of the JSON object.`;
}
function prepareClaudeStructuredOutput(request, model) {
  if (!claude56Model(model))
    return;
  const config = asRecord3(request.generationConfig);
  if (!config)
    return;
  const schema = config.responseSchema ?? config.responseJsonSchema;
  if (schema == null)
    return;
  const instruction = structuredOutputInstruction(schema);
  const current = asRecord3(request.systemInstruction);
  const parts = Array.isArray(current?.parts) ? current.parts.filter((part) => asRecord3(part)?.text !== undefined) : [];
  request.systemInstruction = { ...current ?? { role: "user" }, role: "user", parts: [...parts, { text: instruction }] };
  const next = { ...config };
  for (const key of ["responseSchema", "responseJsonSchema", "responseMimeType"])
    delete next[key];
  request.generationConfig = next;
  const calling = asRecord3(asRecord3(request.toolConfig)?.functionCallingConfig);
  if (calling && ["ANY", "VALIDATED", 2, 4].some((mode) => calling.mode === mode)) {
    request.toolConfig = { ...asRecord3(request.toolConfig), functionCallingConfig: { ...calling, mode: "AUTO" } };
  }
}
function positiveLimit(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function normalizeGeneration(request, input) {
  const config = asRecord3(request.generationConfig);
  const limit = positiveLimit(input.maxOutputTokens);
  const requested = positiveLimit(config?.maxOutputTokens);
  const output = limit ? Math.min(limit, requested ?? limit) : requested;
  if (!config && !limit)
    return;
  const generation = { ...config };
  if (limit)
    generation.maxOutputTokens = output;
  const thinking = asRecord3(generation.thinkingConfig);
  const budget = thinking?.thinkingBudget;
  if (isClaudeModel(input.model) && output && typeof budget === "number" && Number.isSafeInteger(budget) && budget >= 0) {
    const capped = Math.min(budget, output - 1);
    if (capped < 1024)
      delete generation.thinkingConfig;
    else
      generation.thinkingConfig = { ...thinking, thinkingBudget: capped };
  }
  request.generationConfig = generation;
}
function defaultClaudeToolMode(request, input, mode) {
  if (mode !== "ccpa" || input.countTokens || !isClaudeModel(input.model) || input.gemini.continuationToken || input.gemini.continuation_token || !["agent", "custom_agent"].includes(input.requestType))
    return;
  const generation = asRecord3(request.generationConfig);
  if (["responseSchema", "responseJsonSchema", "response_schema", "response_json_schema"].some((key) => generation?.[key] != null))
    return;
  if (!Array.isArray(request.tools) || !request.tools.some((tool) => {
    const entry = asRecord3(tool);
    return [entry?.functionDeclarations, entry?.function_declarations].some((list) => Array.isArray(list) && list.length > 0);
  }))
    return;
  const toolConfig = asRecord3(request.toolConfig) ?? {};
  const calling = asRecord3(toolConfig.functionCallingConfig) ?? asRecord3(toolConfig.function_calling_config) ?? {};
  if (Object.hasOwn(calling, "mode"))
    return;
  request.toolConfig = { ...toolConfig, functionCallingConfig: { ...calling, mode: "VALIDATED" } };
}
function orderObjectKeys(record, preferred) {
  const ordered = {};
  for (const key of preferred) {
    if (Object.hasOwn(record, key))
      ordered[key] = record[key];
  }
  for (const key of Object.keys(record)) {
    if (!Object.hasOwn(ordered, key))
      ordered[key] = record[key];
  }
  return ordered;
}
function geminiRequest(input, mode, envelope) {
  const request = Object.fromEntries(canonicalFields.filter((key) => Object.hasOwn(input.gemini, key)).map((key) => [key, input.gemini[key]]));
  if (envelope) {
    const labels = { ...envelope.labels };
    if (input.modelEnum)
      labels.model_enum = input.modelEnum;
    else
      delete labels.model_enum;
    request.labels = Object.fromEntries(Object.keys(labels).sort().map((key) => [key, labels[key]]));
    request.sessionId = envelope.sessionId;
  } else if (input.sessionId)
    request.sessionId = input.sessionId;
  if (Object.hasOwn(request, "systemInstruction")) {
    const normalized = systemInstruction(request.systemInstruction);
    if (normalized === undefined)
      delete request.systemInstruction;
    else
      request.systemInstruction = normalized;
  }
  const config = asRecord3(request.generationConfig);
  const thinking = asRecord3(config?.thinkingConfig);
  const level = thinking?.thinkingLevel;
  if (thinking && (typeof level === "string" && level.trim() !== "" && level !== "THINKING_LEVEL_UNSPECIFIED" || typeof level === "number" && level > 0)) {
    const { thinkingBudget: _budget, ...rest } = thinking;
    if (typeof level === "string") {
      const normalized = thinkingLevelOf(level, mode);
      rest.thinkingLevel = normalized ?? level.trim().toUpperCase();
    }
    request.generationConfig = { ...config, thinkingConfig: rest };
  } else if (config?.thinkingConfig == null && !input.countTokens) {
    const chosen = thinkingLevelOf(input.effort, mode);
    if (chosen)
      request.generationConfig = { ...config, thinkingConfig: { thinkingLevel: chosen } };
  }
  if (isClaudeModel(input.model))
    fillClaudeToolIDs(request.contents);
  normalizeGeneration(request, input);
  defaultClaudeToolMode(request, input, mode);
  prepareClaudeStructuredOutput(request, input.model);
  return orderObjectKeys(request, agentRequestOrder);
}
function frameHeaders(_input) {
  return { "Content-Type": "application/json" };
}
function frameAICode(input) {
  input = { ...input, gemini: normalizeGeminiRequest(input.gemini, input) };
  const body = geminiRequest(input, "aicode", logicalEnvelope(input));
  const credits = input.credits && !input.countTokens;
  if (input.experience)
    body.aicode = { experience: input.experience, ...credits ? { enabledCredits: [creditType] } : {} };
  else
    body.model = input.model;
  const tier = input.verifiedUserTier?.trim();
  if (!input.countTokens && tier && tier.toLowerCase() !== "free-tier")
    body.entitlement = { userTier: tier };
  return { body, headers: frameHeaders(input) };
}
function frameCCPA(input) {
  input = { ...input, gemini: normalizeGeminiRequest(input.gemini, input) };
  const envelope = logicalEnvelope(input);
  const request = geminiRequest(input, "ccpa", envelope);
  const headers = frameHeaders(input);
  if (input.countTokens) {
    for (const key of ["safetySettings", "toolConfig", "labels", "sessionId"])
      delete request[key];
    request.model = `models/${input.model}`;
    return { body: { request }, headers };
  }
  const project = upstreamProject(input.project);
  return {
    body: {
      ...project ? { project } : {},
      requestId: envelope?.requestId ?? `${input.requestType || "request"}/${randomUUID4()}`,
      request,
      model: input.model,
      userAgent: "antigravity",
      requestType: envelope?.requestType ?? input.requestType,
      ...input.credits ? { enabledCreditTypes: [creditType] } : {}
    },
    headers
  };
}

// src/protocol/response.ts
var reasons = [
  "FINISH_REASON_UNSPECIFIED",
  "STOP",
  "MAX_TOKENS",
  "SAFETY",
  "RECITATION",
  "OTHER",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "MALFORMED_FUNCTION_CALL",
  "IMAGE_SAFETY",
  "IMAGE_PROHIBITED_CONTENT",
  "IMAGE_RECITATION",
  "IMAGE_OTHER",
  "UNEXPECTED_TOOL_CALL",
  "NO_IMAGE"
];
var responseFields = ["usageMetadata", "responseId", "modelVersion", "promptFeedback", "totalTokens", "cachedContentTokenCount"];
var candidateFields = ["finishReason", "finishMessage", "safetyRatings", "citationMetadata", "groundingMetadata", "tokenCount"];
var partFields = ["thoughtSignature", "functionCall", "functionResponse", "inlineData", "fileData", "executableCode", "codeExecutionResult"];
var rpcNames = [
  "",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED"
];
var rpcHTTP = [502, 499, 500, 400, 504, 404, 409, 403, 429, 400, 409, 400, 501, 500, 503, 500, 401];
function inBandStatus(error) {
  let rpc = 0;
  for (const raw of [error.code, error.status_code, error.statusCode]) {
    const code = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw) : raw;
    if (typeof code !== "number" || !Number.isInteger(code))
      continue;
    if (code >= 400 && code < 600)
      return code;
    if (!rpc && code > 0 && code < rpcHTTP.length)
      rpc = code;
  }
  return rpcHTTP[rpc || rpcNames.indexOf(asText2(error.status).toUpperCase())] ?? 502;
}
var errorShape = 1;
var geminiShape = 2;
var isGeminiPayload = (key, value) => key === "candidates" ? Array.isArray(value) : /^(?:usageMetadata|usage_metadata|promptFeedback|prompt_feedback)$/.test(key) && !!asRecord3(value);
function inBandError(record) {
  const { error, errors, code, status, message, details, reason } = record;
  const statusName = asText2(status).toUpperCase();
  const typedReason = record["@type"] === "type.googleapis.com/google.rpc.ErrorInfo" && !!asText2(reason);
  return !!asRecord3(error) || !!asText2(error) || typedReason || STRICT_DENIAL_REASONS.has(asText2(reason).toUpperCase()) || (Array.isArray(errors) ? errors.length > 0 : !!asRecord3(errors)) || STRICT_DENIAL_REASONS.has(statusName) || rpcNames.indexOf(statusName) > 0 || [code, status].some((value) => typeof value === "number" && Number.isInteger(value) && (value >= 400 && value < 600 || value >= 1 && value <= 16 && (!!asText2(message) || Array.isArray(details))));
}
function inBandShape(value) {
  if (Array.isArray(value))
    return value.reduce((shape, entry) => shape | inBandShape(entry), 0);
  const record = asRecord3(value);
  if (!record)
    return 0;
  if (inBandError(record))
    return errorShape;
  let shape = 0;
  for (const [key, child] of Object.entries(record)) {
    if (isGeminiPayload(key, child))
      shape |= geminiShape;
    else
      shape |= inBandShape(child);
  }
  return shape;
}
function scrubInBandErrors(value, redact, shape = inBandShape(value)) {
  if (!(shape & errorShape))
    return value;
  const scrub = (data) => {
    const raw = JSON.stringify(data);
    const safe = redact(raw);
    return safe === raw ? data : JSON.parse(safe);
  };
  if (!(shape & geminiShape))
    return scrub(value);
  if (Array.isArray(value))
    return value.map((entry) => scrubInBandErrors(entry, redact));
  const reply = [];
  const rest = [];
  for (const [key, child] of Object.entries(asRecord3(value) ?? {})) {
    if (isGeminiPayload(key, child))
      reply.push([key, child]);
    else {
      const childShape = inBandShape(child);
      if (childShape & geminiShape)
        reply.push([key, scrubInBandErrors(child, redact, childShape)]);
      else
        rest.push([key, child]);
    }
  }
  return { ...asRecord3(scrub(Object.fromEntries(rest))), ...Object.fromEntries(reply) };
}
function aliases(record, keys) {
  const result = { ...record };
  for (const key of keys) {
    const alias = key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
    if (!Object.hasOwn(result, alias))
      continue;
    if (!Object.hasOwn(result, key))
      result[key] = result[alias];
    delete result[alias];
  }
  return result;
}
function camelMetadata(value) {
  if (Array.isArray(value))
    return value.map(camelMetadata);
  const record = asRecord3(value);
  if (!record)
    return value;
  return Object.fromEntries(Object.entries(record).flatMap(([key, child]) => {
    const camel = key.replace(/_([a-z])/g, (_, letter) => letter.toUpperCase());
    return camel !== key && Object.hasOwn(record, camel) ? [] : [[camel, camelMetadata(child)]];
  }));
}
function normalizeCandidate(value) {
  const record = asRecord3(value);
  if (!record)
    return value;
  const candidate = aliases(record, candidateFields);
  if (typeof candidate.finishReason === "number")
    candidate.finishReason = reasons[candidate.finishReason] ?? reasons[0];
  if (Object.hasOwn(candidate, "groundingMetadata"))
    candidate.groundingMetadata = camelMetadata(candidate.groundingMetadata);
  if (Object.hasOwn(candidate, "citationMetadata"))
    candidate.citationMetadata = camelMetadata(candidate.citationMetadata);
  const content = asRecord3(candidate.content);
  if (Array.isArray(content?.parts))
    candidate.content = { ...content, parts: content.parts.map((part) => {
      const entry = asRecord3(part);
      if (!entry)
        return part;
      const normalized = aliases(entry, partFields);
      for (const field of ["inlineData", "fileData"]) {
        const data = asRecord3(normalized[field]);
        if (data)
          normalized[field] = aliases(data, ["mimeType", "fileUri"]);
      }
      return normalized;
    }) };
  return candidate;
}
function finalize(observe, complete) {
  if (typeof observe !== "function")
    observe?.finalize(complete);
}
function unwrapAICodeChunk(raw, observe, redactError) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    if (raw.trim() === "[DONE]")
      return raw;
    finalize(observe, false);
    return redactError ? redactError(raw) : raw;
  }
  const outer = asRecord3(parsed);
  const failed = !!(inBandShape(parsed) & errorShape);
  if (!outer || failed)
    finalize(observe, false);
  if (!outer || inBandError(outer)) {
    const safe = redactError ? scrubInBandErrors(parsed, redactError) : parsed;
    return safe === parsed ? raw : JSON.stringify(safe);
  }
  const body = asRecord3(outer.response) ?? outer;
  const safe = redactError ? asRecord3(scrubInBandErrors(body, redactError)) ?? body : body;
  if (inBandError(body))
    return JSON.stringify(safe);
  if (!failed) {
    if (typeof observe === "function")
      observe(safe);
    else
      observe?.observe(safe);
  }
  const bare = aliases(safe, responseFields);
  if (Object.hasOwn(bare, "usageMetadata"))
    bare.usageMetadata = camelMetadata(bare.usageMetadata);
  if (Object.hasOwn(bare, "promptFeedback"))
    bare.promptFeedback = camelMetadata(bare.promptFeedback);
  if (Array.isArray(bare.candidates))
    bare.candidates = bare.candidates.map(normalizeCandidate);
  return JSON.stringify(bare);
}
function unwrapAICodeBody(raw, observe, redactError) {
  try {
    const body = unwrapAICodeChunk(raw, observe, redactError);
    finalize(observe, true);
    return body;
  } catch (error) {
    finalize(observe, false);
    throw error;
  }
}
function rewriteSSE(source, observe, signal, redactError, onError) {
  const reader = source.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const encoder = new TextEncoder;
  let pending = "";
  let lines = [];
  let data = [];
  let skipLF = false;
  let stopped = false;
  let onAbort;
  function stop(cancel, reason) {
    if (stopped)
      return;
    stopped = true;
    if (cancel)
      finalize(observe, false);
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
    const cancelled = cancel ? reader.cancel(reason).catch(() => {}) : undefined;
    reader.releaseLock();
    return cancelled;
  }
  async function event() {
    if (data.length) {
      const raw = data.join(`
`);
      let body = unwrapAICodeChunk(raw, observe, redactError);
      let failed = false;
      try {
        failed = !!(inBandShape(JSON.parse(raw)) & errorShape);
      } catch {}
      if (failed) {
        await onError?.(raw);
        const envelope = asRecord3(JSON.parse(body));
        if (envelope && !(Array.isArray(envelope.candidates) && envelope.candidates.length)) {
          const error = asRecord3(envelope.error);
          if (error)
            error.code = inBandStatus(error);
          else if (asText2(envelope.error))
            envelope.error = { code: 502, message: envelope.error };
          body = JSON.stringify(envelope);
        }
      }
      for (const row of body.split(`
`))
        lines.push(`data: ${row}`);
    }
    const output = lines.length ? `${lines.join(`
`)}

` : "";
    data = [];
    lines = [];
    return output;
  }
  function takeLine() {
    if (skipLF && pending) {
      if (pending[0] === `
`)
        pending = pending.slice(1);
      skipLF = false;
    }
    const lineEnd = pending.search(/[\r\n]/);
    if (lineEnd < 0)
      return;
    skipLF = pending[lineEnd] === "\r";
    const line = pending.slice(0, lineEnd);
    pending = pending.slice(lineEnd + 1);
    return line;
  }
  return new ReadableStream({
    start(controller) {
      if (!signal)
        return;
      onAbort = () => {
        const error = new DOMException("Inference request was cancelled.", "AbortError");
        controller.error(error);
        stop(true, error);
      };
      if (signal.aborted)
        onAbort();
      else
        signal.addEventListener("abort", onAbort, { once: true });
    },
    async pull(controller) {
      try {
        while (!stopped) {
          const line = takeLine();
          if (line === "") {
            const output = await event();
            if (stopped)
              return;
            if (output) {
              controller.enqueue(encoder.encode(output));
              return;
            }
          } else if (line !== undefined) {
            if (line === "data")
              data.push("");
            else if (line.startsWith("data:"))
              data.push(line.slice(line[5] === " " ? 6 : 5));
            else
              lines.push(line);
          } else {
            const { value, done } = await reader.read();
            if (stopped)
              return;
            if (done) {
              pending += decoder.decode();
              finalize(observe, !pending && !lines.length && !data.length);
              stop(false);
              controller.close();
              return;
            }
            pending += decoder.decode(value, { stream: true });
          }
        }
      } catch (error) {
        if (!stopped) {
          controller.error(error);
          stop(true, error);
        }
      }
    },
    cancel: (reason) => stop(true, reason)
  }, { highWaterMark: 0 });
}

// src/protocol/schema.ts
import { isDeepStrictEqual as isDeepStrictEqual4 } from "util";

// src/protocol/schema-local.ts
import { isDeepStrictEqual as isDeepStrictEqual3 } from "util";
var schemaMaps = new Set(["properties", "patternProperties", "dependentSchemas", "dependencies"]);
var schemaChildren = new Set([
  "items",
  "prefixItems",
  "additionalItems",
  "additionalProperties",
  "contains",
  "propertyNames",
  "anyOf",
  "oneOf",
  "allOf",
  "not",
  "if",
  "then",
  "else",
  "unevaluatedItems",
  "unevaluatedProperties",
  "contentSchema"
]);
var annotations = new Set(["title", "description", "default", "example", "examples", "$comment", "deprecated", "readOnly", "writeOnly"]);
var scopedPairs = [
  ["additionalProperties", "properties"],
  ["additionalProperties", "patternProperties"],
  ["additionalProperties", "additionalProperties"],
  ["items", "prefixItems"],
  ["items", "additionalItems"],
  ["contains", "contains"],
  ["contains", "minContains"],
  ["contains", "maxContains"],
  ["if", "then"],
  ["if", "else"],
  ["nullable", "type"]
];
function mergeSchemas(target, siblings) {
  const assertions = (schema) => Object.keys(schema).some((key) => !annotations.has(key));
  if (["unevaluatedProperties", "unevaluatedItems"].some((key) => Object.hasOwn(target, key) && assertions(siblings) || Object.hasOwn(siblings, key) && assertions(target)))
    return;
  if (scopedPairs.some(([left, right]) => Object.hasOwn(target, left) && Object.hasOwn(siblings, right) || Object.hasOwn(siblings, left) && Object.hasOwn(target, right)))
    return;
  const result = new Map(Object.entries(target));
  for (const [key, value] of Object.entries(siblings)) {
    const previous = result.get(key);
    if (!result.has(key) || annotations.has(key) || isDeepStrictEqual3(previous, value))
      result.set(key, value);
    else if (key === "required" && Array.isArray(previous) && Array.isArray(value))
      result.set(key, [...new Set([...previous, ...value])]);
    else if (key === "properties" && asRecord3(previous) && asRecord3(value)) {
      const properties = new Map(Object.entries(previous));
      for (const [name, property] of Object.entries(value)) {
        if (properties.has(name) && !isDeepStrictEqual3(properties.get(name), property))
          return;
        properties.set(name, property);
      }
      result.set(key, Object.fromEntries(properties));
    } else
      return;
  }
  return Object.fromEntries(result);
}
function conjoinSchema(target, siblings) {
  if (target === false)
    return false;
  if (target === true)
    return siblings;
  return mergeSchemas(target, siblings) ?? {
    ...siblings,
    allOf: [target, ...Array.isArray(siblings.allOf) ? siblings.allOf : []]
  };
}
function mergeAllOf(schema) {
  if (!Array.isArray(schema.allOf) || !schema.allOf.length)
    return schema;
  const { allOf, ...parent } = schema;
  let result = parent;
  for (const value of allOf) {
    if (value === false)
      return false;
    if (value === true)
      continue;
    const branch = asRecord3(value);
    if (!branch)
      return schema;
    const merged = mergeSchemas(result, branch);
    if (!merged)
      return schema;
    result = merged;
  }
  return result;
}
function resolvePointer(root, reference) {
  const invalid = () => new Error("Schema reference is invalid or unsupported.");
  if (typeof reference !== "string" || !reference.startsWith("#"))
    throw invalid();
  let pointer;
  try {
    pointer = decodeURIComponent(reference.slice(1));
  } catch {
    throw invalid();
  }
  if (pointer !== "" && !pointer.startsWith("/"))
    throw invalid();
  let value = root;
  for (const token of pointer === "" ? [] : pointer.slice(1).split("/")) {
    if (/~(?:[^01]|$)/.test(token))
      throw invalid();
    const key = token.replace(/~1/g, "/").replace(/~0/g, "~");
    if (Array.isArray(value) && !/^(0|[1-9][0-9]*)$/.test(key))
      throw invalid();
    if (value === null || typeof value !== "object" || !Object.hasOwn(value, key))
      throw invalid();
    value = value[key];
  }
  if (!asRecord3(value) && typeof value !== "boolean")
    throw invalid();
  return value;
}
function prepareSchema(root, inline = true) {
  let nodes = 8192;
  let bytes = 256 * 1024;
  const active = new Set;
  const charge = (size) => {
    bytes -= size;
    if (bytes < 0)
      throw new Error("Schema byte budget exceeded.");
  };
  const string = (value) => {
    if (value.length > bytes)
      throw new Error("Schema byte budget exceeded.");
    charge(Buffer.byteLength(JSON.stringify(value), "utf8"));
  };
  function visit(value, depth, context) {
    if (depth > 64)
      throw new Error("Schema depth limit exceeded.");
    if (--nodes < 0)
      throw new Error("Schema node budget exceeded.");
    if (typeof value === "string") {
      string(value);
      return value;
    }
    if (value === null || typeof value !== "object") {
      charge(String(value).length);
      return value;
    }
    if (active.has(value))
      throw new Error("Schema contains a cyclic reference.");
    active.add(value);
    try {
      charge(2);
      if (Array.isArray(value))
        return value.map((child) => {
          charge(1);
          return visit(child, depth + 1, context);
        });
      const result = [];
      const schema = value;
      for (const [key, child] of Object.entries(schema)) {
        if (context === "schema" && (key === "$defs" || key === "definitions"))
          continue;
        string(key);
        charge(2);
        if (context === "schema" && key === "$ref") {
          string(typeof child === "string" ? child : "");
          continue;
        }
        const next = context === "map" ? "schema" : context === "schema" && schemaMaps.has(key) ? "map" : context === "schema" && schemaChildren.has(key) ? "schema" : "literal";
        result.push([key, visit(child, depth + 1, next)]);
      }
      const siblings = Object.fromEntries(result);
      if (context !== "schema" || !Object.hasOwn(schema, "$ref"))
        return siblings;
      return conjoinSchema(visit(resolvePointer(root, schema.$ref), depth + 1, "schema"), siblings);
    } finally {
      active.delete(value);
    }
  }
  return visit(root, 0, inline ? "schema" : "literal");
}

// src/protocol/schema.ts
var unsupported = new Set(["$schema", "title", "format", "default", "const", "examples", "$id"]);
var objectKeys = new Set(["type", "properties", "required"]);
function isObjectType(type) {
  return typeof type === "string" && type.toLowerCase() === "object";
}
function requiredOf(schema) {
  return Array.isArray(schema.required) ? schema.required : [];
}
function otherConstraints(schema) {
  return Object.fromEntries(Object.entries(schema).filter(([key]) => !objectKeys.has(key)));
}
function flattenObjectUnion(schema, keyword) {
  const union = schema[keyword];
  if (!Array.isArray(union) || !union.length || schema.type !== undefined && !isObjectType(schema.type))
    return schema;
  const branches = union.map(asRecord3);
  if (!branches.every((branch) => branch !== undefined && (isObjectType(branch.type) || branch.type === undefined && asRecord3(branch.properties) !== undefined)))
    return schema;
  const first = branches[0];
  const constraints = otherConstraints(first);
  if (branches.some((branch) => !isDeepStrictEqual4(otherConstraints(branch), constraints)) || Object.entries(constraints).some(([key, value]) => Object.hasOwn(schema, key) && !isDeepStrictEqual4(schema[key], value)))
    return schema;
  const options = new Map;
  for (const branch of branches) {
    for (const [name, value] of Object.entries(asRecord3(branch.properties) ?? {})) {
      const group = options.get(name) ?? { values: [], branches: 0 };
      if (!group.values.some((option) => isDeepStrictEqual4(option, value)))
        group.values.push(value);
      group.branches++;
      options.set(name, group);
    }
  }
  const properties = new Map(Object.entries(asRecord3(schema.properties) ?? {}));
  for (const [name, group] of options) {
    const { values } = group;
    const alternative = values.length === 1 ? values[0] : { anyOf: values };
    const existing = properties.get(name);
    if (!properties.has(name))
      properties.set(name, alternative);
    else if (group.branches === branches.length && !isDeepStrictEqual4(existing, alternative)) {
      properties.set(name, { allOf: [existing, alternative] });
    }
  }
  const commonRequired = requiredOf(first).filter((name) => branches.every((branch) => requiredOf(branch).includes(name)));
  const required = [...new Set([...requiredOf(schema), ...commonRequired])];
  const { [keyword]: _union, ...parent } = schema;
  return {
    ...constraints,
    ...parent,
    type: schema.type ?? first.type ?? "object",
    properties: Object.fromEntries(properties),
    ...required.length ? { required } : {}
  };
}
function withHint(schema, hint) {
  const description = typeof schema.description === "string" ? schema.description : "";
  return { ...schema, description: description ? `${description}. ${hint}` : hint };
}
function typesOf(schema) {
  const types = Array.isArray(schema.type) ? schema.type : typeof schema.type === "string" ? [schema.type] : [];
  if (types.length)
    return types.filter((type) => typeof type === "string");
  return asRecord3(schema.properties) ? ["object"] : Object.hasOwn(schema, "items") ? ["array"] : [];
}
function projectTypes(schema) {
  if (!Array.isArray(schema.type) || !schema.type.length)
    return schema;
  const types = [...new Set(typesOf(schema))];
  const nonNull = types.filter((type) => type !== "null");
  const type = Object.hasOwn(schema, "items") && nonNull.includes("array") ? "array" : asRecord3(schema.properties) && nonNull.includes("object") ? "object" : nonNull[0] ?? "null";
  let result = { ...schema, type };
  if (types.includes("null"))
    result = { ...result, nullable: true };
  if (types.length > 1)
    result = withHint(result, `Accepts: ${types.join(" | ")}`);
  return result;
}
function projectUnion(schema, keyword) {
  const union = schema[keyword];
  if (!Array.isArray(union) || !union.length)
    return schema;
  const flattened = flattenObjectUnion(schema, keyword);
  if (flattened !== schema)
    return cleanSchema(flattened, "claude-tool");
  const branches = union.filter((value) => value !== false).map((value) => value === true ? {} : asRecord3(value));
  if (!branches.length || branches.some((branch) => !branch))
    return schema;
  const candidates = branches;
  const types = [...new Set(candidates.flatMap(typesOf))];
  const nonNull = candidates.filter((branch) => branch.type !== "null");
  const score = (branch) => {
    const types = typesOf(branch);
    return types.includes("object") ? 3 : types.includes("array") ? 2 : types.some((type) => type !== "null") ? 1 : 0;
  };
  const selected = nonNull.reduce((best, branch) => !best || score(branch) > score(best) ? branch : best, undefined) ?? { type: "null" };
  const nullable = types.includes("null") || candidates.some((branch) => branch.nullable === true);
  const { [keyword]: _union, ...parent } = schema;
  let result = conjoinSchema(nullable ? { ...selected, nullable: true } : selected, parent);
  if (typeof selected.description === "string" && typeof parent.description === "string" && selected.description !== parent.description) {
    result = withHint(result, selected.description);
  }
  if (types.length > 1)
    result = withHint(result, `Accepts: ${types.join(" | ")}`);
  else if (candidates.length > 1)
    result = withHint(result, `Alternative ${keyword} constraints are advisory.`);
  return result;
}
function cleanSchema(value, strategy) {
  if (Array.isArray(value))
    return value.map((item) => cleanSchema(item, strategy));
  const schema = asRecord3(value);
  if (!schema)
    return value;
  let clean = Object.fromEntries(Object.entries(schema).filter(([key]) => !unsupported.has(key) && (key !== "additionalProperties" || strategy === "response")).map(([key, child]) => {
    const map = schemaMaps.has(key) && asRecord3(child);
    if (map)
      return [key, Object.fromEntries(Object.entries(map).map(([name, entry]) => [name, cleanSchema(entry, strategy)]))];
    if (schemaChildren.has(key))
      return [key, cleanSchema(child, strategy)];
    if (key === "required" && Array.isArray(child))
      return [key, [...new Set(child)]];
    return [key, child];
  }));
  if (Object.hasOwn(schema, "const"))
    clean.enum = Array.isArray(schema.enum) ? schema.enum.filter((value) => isDeepStrictEqual4(value, schema.const)) : [schema.const];
  const merged = mergeAllOf(clean);
  if (!asRecord3(merged))
    return merged;
  clean = merged;
  return strategy === "claude-tool" ? projectTypes(projectUnion(projectUnion(clean, "anyOf"), "oneOf")) : clean;
}
function sanitizeSchema(value, strategy) {
  return prepareSchema(cleanSchema(prepareSchema(value), strategy), false);
}
function sanitizeToolSchemas(body, { flattenUnions }) {
  const request = asRecord3(body);
  if (!request)
    return body;
  const clean = { ...request };
  if (Array.isArray(request.tools))
    clean.tools = request.tools.map((tool) => {
      const record = asRecord3(tool);
      if (!Array.isArray(record?.functionDeclarations))
        return tool;
      return { ...record, functionDeclarations: record.functionDeclarations.map((declaration) => {
        const entry = asRecord3(declaration);
        if (!entry)
          return declaration;
        const clean = { ...entry };
        for (const alias of ["parametersJsonSchema", "parameters_json_schema"]) {
          if (!Object.hasOwn(clean, alias))
            continue;
          const candidate = clean[alias];
          const hasParams = Object.hasOwn(clean, "parameters");
          const params = clean.parameters;
          const keepParams = asRecord3(params) !== undefined || candidate === null || hasParams && params !== null && asRecord3(candidate) === undefined;
          if (!keepParams)
            clean.parameters = candidate;
          delete clean[alias];
        }
        if (Object.hasOwn(clean, "parameters"))
          clean.parameters = sanitizeSchema(clean.parameters, flattenUnions ? "claude-tool" : "tool");
        return clean;
      }) };
    });
  const config = asRecord3(request.generationConfig);
  if (config) {
    const generation = { ...config };
    for (const key of ["responseSchema", "responseJsonSchema"]) {
      if (Object.hasOwn(generation, key))
        generation[key] = sanitizeSchema(generation[key], "response");
    }
    clean.generationConfig = generation;
  }
  return clean;
}

// src/protocol/signature.ts
import { createHash as createHash3, randomUUID as randomUUID5 } from "crypto";
function replayScope(scope, context) {
  if (context) {
    if (!context.accountKey.trim() || !context.model.trim())
      return;
    return ["owner", context.accountKey, context.model, ...scope ? ["session", ...scope] : ["stateless"]];
  }
  return scope?.length ? ["legacy", ...scope] : undefined;
}
function targetsClaude(scope, context) {
  const model = context?.model ?? scope?.find((value) => isClaudeModel(value) || /(?:^|\/)gemini(?:-|$)/i.test(value)) ?? "";
  return isClaudeModel(model);
}
function expiringCache(now, max = SIGNATURE_CACHE_MAX, ttl = SIGNATURE_CACHE_TTL_MS) {
  const cache = new Map;
  return {
    remember(key, value) {
      if (max < 1 || ttl <= 0)
        return;
      cache.delete(key);
      cache.set(key, { value, expires: now() + ttl });
      if (cache.size > max)
        cache.delete(cache.keys().next().value);
    },
    recall(key) {
      const entry = cache.get(key);
      cache.delete(key);
      if (!entry || entry.expires <= now())
        return;
      cache.set(key, entry);
      return entry.value;
    },
    forget(key) {
      cache.delete(key);
    },
    forgetMatching(predicate) {
      for (const key of cache.keys())
        if (predicate(key))
          cache.delete(key);
    }
  };
}
var SKIP_THOUGHT_SIGNATURE = "skip_thought_signature_validator";
var skipBytes = Buffer.from(SKIP_THOUGHT_SIGNATURE);
var forbiddenEncodedSignatures = new Set([skipBytes.toString("base64"), skipBytes.toString("base64url")]);
var callFields = ["functionCall", "function_call"];
var responseFields2 = ["functionResponse", "function_response"];
var partTypes = [
  ...callFields,
  ...responseFields2,
  "text",
  "inlineData",
  "inline_data",
  "fileData",
  "file_data",
  "executableCode",
  "executable_code",
  "codeExecutionResult",
  "code_execution_result"
];
function isSkipSentinel(sig) {
  return typeof sig === "string" && sig.trim() === SKIP_THOUGHT_SIGNATURE;
}
function isForbiddenEncoded(sig) {
  return typeof sig === "string" && forbiddenEncodedSignatures.has(sig.trim());
}
function rawSignature(part) {
  const { thoughtSignature, thought_signature: alias } = part;
  if (thoughtSignature !== undefined && alias !== undefined && thoughtSignature !== alias)
    return "";
  const sig = thoughtSignature ?? alias;
  return typeof sig === "string" && sig.trim() && !isForbiddenEncoded(sig) ? sig : "";
}
function realSignature(part) {
  const sig = rawSignature(part);
  return sig && !isSkipSentinel(sig) ? sig : "";
}
function singleCallField(part) {
  let matched;
  for (const field of callFields) {
    if (asRecord3(part[field]) === undefined)
      continue;
    if (matched)
      return;
    matched = field;
  }
  return matched && unambiguous(part, matched) ? matched : undefined;
}
function hasAnyCallField(part) {
  return callFields.some((field) => asRecord3(part[field]) !== undefined);
}
function hasServerSideToolField(part) {
  return ["toolCall", "tool_call", "toolResponse", "tool_response"].some((field) => asRecord3(part[field]) !== undefined);
}
function rewriteSignatures(body, visit, claude = false) {
  const record = asRecord3(body);
  if (!record)
    return body;
  function cleanContent(value, history) {
    const content = asRecord3(value);
    if (!Array.isArray(content?.parts))
      return value;
    const parts = content.parts.flatMap((value) => {
      const part = asRecord3(value);
      if (!part)
        return [value];
      const { thoughtSignature: _camel, thought_signature: _snake, ...clean } = part;
      if (hasServerSideToolField(part)) {
        return [clean];
      }
      visit(part, clean, history ? content.role : undefined);
      if (claude && !realSignature(clean)) {
        const carrier = (_camel !== undefined || _snake !== undefined) && Object.keys(clean).every((key) => key === "text" && clean.text === "");
        if (part.thought === true || carrier)
          return [];
      }
      return [clean];
    });
    if (claude && history && content.role === "model" && content.parts.length && !parts.length)
      return;
    return { ...content, parts };
  }
  const clean = { ...record };
  if (Array.isArray(record.contents)) {
    const contents = [];
    let droppedModel = false;
    for (const value of record.contents) {
      const content = cleanContent(value, true);
      if (content === undefined && value !== undefined) {
        droppedModel = true;
        continue;
      }
      const previous = asRecord3(contents.at(-1));
      const current = asRecord3(content);
      if (droppedModel && previous?.role === "user" && current?.role === "user" && Array.isArray(previous.parts) && Array.isArray(current.parts)) {
        contents[contents.length - 1] = { ...previous, parts: [...previous.parts, ...current.parts] };
      } else
        contents.push(content);
      droppedModel = false;
    }
    clean.contents = contents;
  }
  for (const field of ["systemInstruction", "system_instruction"]) {
    if (Object.hasOwn(record, field))
      clean[field] = cleanContent(record[field], false);
  }
  return clean;
}
function digestOf(call) {
  const canonical = JSON.stringify(call, (_key, value) => {
    const record = asRecord3(value);
    return record ? Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]])) : value;
  });
  return createHash3("sha256").update(canonical).digest("hex");
}
function unambiguous(part, field) {
  return !partTypes.some((key) => key !== field && Object.hasOwn(part, key));
}
function rememberUnique(matches, id, value) {
  matches.set(id, matches.has(id) ? undefined : value);
}
function restoreCall(call, observed) {
  const { original } = observed;
  if (!original)
    return digestOf(call) === observed.digest ? call : undefined;
  const restored = { ...call };
  if (original.id === undefined)
    delete restored.id;
  else
    restored.id = original.id;
  const args = asRecord3(restored.args);
  if (original.args && args && Object.keys(args).length === 0) {
    if (original.args === "missing")
      delete restored.args;
    else
      restored.args = null;
  }
  return digestOf(restored) === observed.digest ? restored : undefined;
}
function ensureGeminiTurnCallSignatures(request) {
  if (!Array.isArray(request.contents))
    return;
  for (const value of request.contents) {
    const content = asRecord3(value);
    if (content?.role !== "model" || !Array.isArray(content.parts))
      continue;
    let inCallGroup = false;
    for (const entry of content.parts) {
      const part = asRecord3(entry);
      if (!part)
        continue;
      const isCall = singleCallField(part) !== undefined;
      if (isCall) {
        if (!inCallGroup && !(typeof part.thoughtSignature === "string" && part.thoughtSignature.trim())) {
          part.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
        }
        inCallGroup = true;
      } else if (part.thought !== true) {
        inCallGroup = false;
      }
    }
  }
}
function createSignatureReplay(now) {
  const signed = expiringCache(now);
  const unsigned = expiringCache(now);
  const textParts = expiringCache(now);
  const keyOf = (scope, id) => JSON.stringify([...scope, id]);
  function locate(key) {
    const signedCall = signed.recall(key);
    if (signedCall !== undefined)
      return { cache: signed, observed: signedCall };
    const unsignedCall = unsigned.recall(key);
    if (unsignedCall !== undefined)
      return { cache: unsigned, observed: unsignedCall };
  }
  return {
    invalidate(scope, context) {
      const owned = replayScope(scope, context);
      if (!owned)
        return;
      const prefix = JSON.stringify(owned).slice(0, -1);
      for (const cache of [signed, unsigned, textParts])
        cache.forgetMatching((key) => key.startsWith(prefix));
    },
    apply(body, scope, context) {
      const claude = targetsClaude(scope, context);
      scope = replayScope(scope, context);
      if (!scope) {
        const request = rewriteSignatures(body, (part, clean, role) => {
          if (!claude && role === "model" && singleCallField(part) && isSkipSentinel(rawSignature(part))) {
            clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
          }
        }, claude);
        if (!claude)
          ensureGeminiTurnCallSignatures(request);
        return request;
      }
      const calls = new Map;
      const results = new Map;
      const callCandidates = [];
      const request = rewriteSignatures(body, (part, clean, role) => {
        if (hasServerSideToolField(part))
          return;
        if (role === "model" && !hasAnyCallField(part)) {
          const sig = realSignature(part);
          if (sig && textParts.recall(keyOf(scope, digestOf(clean))) === sig)
            clean.thoughtSignature = sig;
          return;
        }
        const callField = role === "model" ? singleCallField(part) : undefined;
        if (callField) {
          const call = asRecord3(part[callField]);
          callCandidates.push({ part, clean, id: typeof call?.id === "string" ? call.id : "" });
        }
        for (const field of callFields) {
          const call = asRecord3(part[field]);
          if (typeof call?.id !== "string" || !call.id)
            continue;
          const observed = locate(keyOf(scope, call.id))?.observed;
          if (!observed)
            continue;
          const value = role === "model" && unambiguous(part, field) ? restoreCall(call, observed) : undefined;
          rememberUnique(calls, call.id, value ? { field, clean, value, observed, part } : undefined);
        }
        for (const field of responseFields2) {
          const value = asRecord3(part[field]);
          if (typeof value?.id !== "string" || !value.id)
            continue;
          const valid = role === "user" && unambiguous(part, field);
          rememberUnique(results, value.id, valid ? { field, clean, value } : undefined);
        }
      }, claude);
      const handled = new Set;
      for (const [id, match] of calls) {
        if (!match)
          continue;
        const { clean, field, observed, part, value } = match;
        if (observed.original) {
          const result = results.get(id);
          if (results.has(id) && (!result || result.value.name !== value.name))
            continue;
          clean[field] = claude ? { ...value, id } : value;
          if (result && !claude) {
            const { id: _id, ...restored } = result.value;
            result.clean[result.field] = restored;
          }
        }
        handled.add(clean);
        if (observed.sig && [part.thoughtSignature, part.thought_signature].every((sig) => sig === undefined || isSkipSentinel(sig) || isForbiddenEncoded(sig) || sig === observed.sig)) {
          clean.thoughtSignature = observed.sig;
        } else if (!claude && !observed.sig && isSkipSentinel(rawSignature(part))) {
          clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
        }
      }
      for (const { part, clean } of callCandidates) {
        if (claude || handled.has(clean))
          continue;
        if (isSkipSentinel(rawSignature(part))) {
          clean.thoughtSignature = SKIP_THOUGHT_SIGNATURE;
        }
      }
      if (!claude)
        ensureGeminiTurnCallSignatures(request);
      return request;
    },
    createResponseObserver(scope, context) {
      const ownedScope = replayScope(scope, context);
      const pendingCalls = [];
      const pendingText = [];
      const segments = new Map;
      const finished = new Set;
      let responseID = "";
      let closed = false;
      const rememberText = (part, sig) => {
        if (ownedScope)
          pendingText.push({ key: keyOf(ownedScope, digestOf(part)), sig });
      };
      return {
        observe(chunk) {
          if (closed || !ownedScope || !Array.isArray(chunk.candidates))
            return;
          const id = chunk.responseId ?? chunk.response_id;
          if (typeof id === "string" && id !== responseID) {
            segments.clear();
            responseID = id;
          }
          const seen = new Set;
          for (const [position, value] of chunk.candidates.entries()) {
            const candidate = asRecord3(value);
            if (!candidate)
              continue;
            const index = candidate.index ?? position;
            if (typeof index !== "number" || !Number.isInteger(index) || index < 0)
              continue;
            const key = JSON.stringify([responseID, index]);
            if (seen.has(key)) {
              segments.delete(key);
              finished.add(key);
              continue;
            }
            seen.add(key);
            if (finished.has(key))
              continue;
            const content = asRecord3(candidate.content);
            if (content?.role !== undefined && content.role !== "model") {
              segments.delete(key);
              continue;
            }
            for (const value of Array.isArray(content?.parts) ? content.parts : []) {
              const part = asRecord3(value);
              if (!part) {
                segments.delete(key);
                continue;
              }
              const { thoughtSignature: _camel, thought_signature: _snake, ...clean } = part;
              const sig = realSignature(part);
              if (hasServerSideToolField(part)) {
                segments.delete(key);
                continue;
              }
              if (hasAnyCallField(part)) {
                segments.delete(key);
                for (const field of callFields) {
                  const call = asRecord3(part[field]);
                  if (!call || typeof call.id !== "string" && call.id != null)
                    continue;
                  if (!unambiguous(part, field) || typeof call.name !== "string" || !call.name) {
                    if (call.id)
                      pendingCalls.push({ key: keyOf(ownedScope, call.id), observed: null });
                    continue;
                  }
                  const id = call.id || `call_${randomUUID5().replaceAll("-", "")}`;
                  const observed = { digest: digestOf(call), sig };
                  if (!call.id) {
                    observed.original = { id: call.id, args: call.args === null ? "null" : Object.hasOwn(call, "args") ? undefined : "missing" };
                    part[field] = { ...call, id };
                  }
                  pendingCalls.push({ key: keyOf(ownedScope, id), observed });
                }
                continue;
              }
              if ((_camel !== undefined || _snake !== undefined) && !sig) {
                segments.delete(key);
                continue;
              }
              if (typeof part.text === "string" && part.text && unambiguous(part, "text")) {
                const previous = segments.get(key);
                const { text: _text, ...shape } = clean;
                const { text: _previousText, ...previousShape } = previous ?? {};
                const segment = previous && digestOf(shape) === digestOf(previousShape) ? { ...clean, text: String(previous.text) + part.text } : clean;
                if (sig) {
                  rememberText(segment, sig);
                  segments.delete(key);
                } else
                  segments.set(key, segment);
                continue;
              }
              const carrier = Object.keys(clean).every((field) => field === "thought" || field === "text" && clean.text === "");
              const segment = segments.get(key);
              if (sig && carrier) {
                if (segment && (part.thought === undefined || part.thought === segment.thought))
                  rememberText(segment, sig);
                segments.delete(key);
                continue;
              }
              segments.delete(key);
              if (sig && !carrier)
                rememberText(clean, sig);
            }
            const finish = candidate.finishReason ?? candidate.finish_reason;
            if (finish !== undefined && finish !== 0 && finish !== "FINISH_REASON_UNSPECIFIED" && finish !== "") {
              segments.delete(key);
              finished.add(key);
            }
          }
        },
        finalize(complete) {
          if (closed)
            return;
          closed = true;
          if (complete) {
            for (const { key, observed } of pendingCalls) {
              const existing = locate(key);
              const cache = existing?.cache ?? (observed?.sig ? signed : unsigned);
              cache.remember(key, existing ? null : observed);
            }
            for (const { key, sig } of pendingText)
              textParts.remember(key, sig);
          }
          pendingCalls.length = 0;
          pendingText.length = 0;
          segments.clear();
          finished.clear();
        }
      };
    },
    prepareResponse(chunk, scope, context) {
      const observer = this.createResponseObserver(scope, context);
      const body = asRecord3(chunk);
      if (body && body.error == null)
        observer.observe(body);
      observer.finalize(true);
    }
  };
}

// src/quota/adapter.ts
import { createHash as createHash4 } from "crypto";

// src/quota/fetcher.ts
var localProjects2 = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"]);
var sharedConsumerProjects = new Set(["aicode-consumers"]);
var refusedStatuses = new Set([400, 401, 403, 404, 405, 422]);
var refusedRpcStatuses = new Set(["INVALID_ARGUMENT", "UNAUTHENTICATED", "PERMISSION_DENIED", "NOT_FOUND", "FAILED_PRECONDITION", "UNIMPLEMENTED"]);
var refusedRpcCodes = new Set([3, 5, 7, 9, 12, 16]);
function effectiveQuotaProject(value) {
  const project = value.trim().replace(/^projects\//i, "");
  return /^[a-z0-9._:-]{1,256}$/i.test(project) && !localProjects2.has(project.toLowerCase()) ? project : "";
}
function userProjectHeaderOf(value) {
  const project = effectiveQuotaProject(value);
  return project && !sharedConsumerProjects.has(project.toLowerCase()) ? project : "";
}
function quotaProjectOf(auth) {
  const stored = asRecord3(auth);
  return effectiveQuotaProject(splitRefresh(asText2(stored?.refresh)).projectId.trim() || asText2(asRecord3(stored?.metadata)?.projectId));
}

class QuotaRequestError extends Error {
  refused;
  status;
  constructor(message, refused = false, status) {
    super(message);
    this.refused = refused;
    this.status = status;
    this.name = "QuotaRequestError";
  }
}
function invalidQuotaResponse() {
  return new QuotaRequestError("AICode returned an invalid quota response.");
}
function field(record, name) {
  return record?.[name] ?? record?.[name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`)];
}
function rows(value) {
  return Array.isArray(value) ? value.map(asRecord3).filter((row) => row !== undefined) : [];
}
function numeric(value) {
  const text = asText2(value);
  const number = typeof value === "number" ? value : /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text) ? Number(text) : NaN;
  return Number.isFinite(number) ? number : null;
}
function integer(value) {
  const number = numeric(value);
  return number !== null && Number.isSafeInteger(number) ? number : null;
}
function enumName(value, table) {
  const number = integer(value);
  return number === null ? asText2(value) : table[number] ?? "";
}
function parseBucket(data) {
  let remainingFraction = null;
  let remainingAmount = null;
  for (const [name, value] of Object.entries(data)) {
    if (name === "remainingFraction" || name === "remaining_fraction") {
      const fraction = numeric(value);
      if (fraction !== null) {
        remainingFraction = fraction;
        remainingAmount = null;
      }
    } else if (name === "remainingAmount" || name === "remaining_amount") {
      const amount = integer(value);
      if (amount !== null) {
        remainingAmount = amount;
        remainingFraction = null;
      }
    }
  }
  return {
    bucketId: asText2(field(data, "bucketId")),
    displayName: asText2(field(data, "displayName")),
    description: asText2(data.description),
    refreshWindowLabel: asText2(field(data, "refreshWindowLabel")),
    window: asText2(data.window),
    remainingFraction,
    remainingAmount,
    disabled: data.disabled === true,
    resetTime: asText2(field(data, "resetTime"))
  };
}
function parseGroups(value) {
  return rows(value).map((group) => ({
    displayName: asText2(field(group, "displayName")),
    description: asText2(group.description),
    buckets: rows(group.buckets).map(parseBucket).filter((bucket) => bucket.bucketId || bucket.displayName || bucket.resetTime || bucket.remainingFraction !== null || bucket.remainingAmount !== null)
  }));
}
function parseSummary(value) {
  const summary = asRecord3(value);
  if (!summary)
    return null;
  const bankedResets = rows(field(summary, "bankedResets")).flatMap((data) => {
    const resetId = asText2(field(data, "resetId"));
    if (!resetId)
      return [];
    const bucketIds = field(data, "bucketIds");
    return [{
      resetId,
      label: asText2(field(data, "displayLabel")) || asText2(data.label),
      expireTime: asText2(field(data, "expireTime")),
      claimable: data.claimable === true,
      remainingCount: integer(field(data, "remainingCount")) ?? 0,
      ineligibleReason: enumName(field(data, "ineligibleReason"), ["BANKED_QUOTA_RESET_INELIGIBLE_REASON_UNSPECIFIED", "USAGE_BELOW_THRESHOLD"]),
      bucketIds: Array.isArray(bucketIds) ? bucketIds.map(asText2).filter(Boolean) : []
    }];
  });
  return { description: asText2(summary.description), groups: parseGroups(summary.groups), bankedResets };
}
function readQuotaObject(body) {
  let data;
  try {
    data = asRecord3(JSON.parse(body));
  } catch {
    throw invalidQuotaResponse();
  }
  if (!data)
    throw invalidQuotaResponse();
  return data;
}
function responseError(value) {
  const error = asRecord3(value);
  const status = asText2(error?.status) || asText2(value);
  const code = integer(error?.code);
  const refused = status ? refusedRpcStatuses.has(status) : code !== null && (refusedRpcCodes.has(code) || refusedStatuses.has(code));
  return new QuotaRequestError(refused ? "AICode refused the quota request." : "AICode returned an unconfirmed quota error.", refused);
}
function parseCredits(value) {
  const availableCredits = [];
  if (!Array.isArray(value))
    return { availableCredits, creditsVerified: false };
  let creditsVerified = true;
  let googleEntries = 0;
  for (const raw of value) {
    const entry = asRecord3(raw);
    const rawType = field(entry, "creditType");
    const creditType = enumName(rawType, ["CREDIT_TYPE_UNSPECIFIED", "GOOGLE_ONE_AI"]);
    if (!creditType && integer(rawType) !== null)
      continue;
    const creditAmount = integer(field(entry, "creditAmount"));
    const minimumUsable = integer(field(entry, "minimumUsableCreditAmount"));
    const valid = creditAmount !== null && creditAmount >= 0 && minimumUsable !== null && minimumUsable >= 0;
    if (!creditType || creditType === "GOOGLE_ONE_AI" && (++googleEntries > 1 || !valid))
      creditsVerified = false;
    if (creditType && valid)
      availableCredits.push({ creditType, creditAmount, minimumUsable });
  }
  return { availableCredits, creditsVerified };
}
function parseQuotaStatus(body) {
  const data = readQuotaObject(body);
  if (hasExplicitDenial(data))
    throw new QuotaRequestError("AICode refused the quota request.", true);
  const error = data.error ?? asRecord3(data.response)?.error;
  if (error != null)
    throw responseError(error);
  const buckets = rows(data.buckets).flatMap((bucket) => {
    const model = asRecord3(bucket.model);
    const remainingFraction = numeric(field(bucket, "remainingFraction"));
    const resetTime = asText2(field(bucket, "resetTime"));
    if (!model && remainingFraction === null && !resetTime)
      return [];
    return [{
      remainingFraction,
      resetTime,
      quotaType: enumName(field(bucket, "quotaType"), ["QUOTA_TYPE_UNSPECIFIED", "REQUESTS"]),
      modelId: asText2(field(model, "modelId")),
      displayName: asText2(field(model, "displayName"))
    }];
  });
  const summary = parseSummary(field(data, "quotaSummary"));
  const credits = field(data, "availableCredits");
  const groups = parseGroups(data.groups);
  const description = asText2(data.description);
  const enabled = asRecord3(field(data, "overageInfo"))?.enabled;
  const overageEnabled = typeof enabled === "boolean" ? enabled : null;
  if (!summary && ![data.buckets, data.groups, credits].some(Array.isArray) && overageEnabled === null)
    throw invalidQuotaResponse();
  return { buckets, groups, summary, ...parseCredits(credits), overageEnabled, ...description ? { description } : {} };
}
function parseClaimQuotaStatus(body) {
  if (!body.trim())
    return null;
  const data = readQuotaObject(body);
  const error = data.error ?? asRecord3(data.response)?.error;
  if (error != null)
    throw responseError(error);
  if (data.status != null && data.status !== "OK")
    throw responseError(asRecord3(data.status) ?? data);
  const value = field(data, "quotaSummary");
  if (value == null)
    return null;
  const summary = parseSummary(value);
  if (!summary)
    throw invalidQuotaResponse();
  const reportedResets = field(asRecord3(value), "bankedResets");
  if (Array.isArray(reportedResets) && reportedResets.length === 0)
    summary.emptyResetInventory = true;
  return { buckets: [], groups: [], summary, availableCredits: [], creditsVerified: false, overageEnabled: null };
}
function creditsUsable(quota) {
  if (quota.creditsVerified === false)
    return { usable: false, amount: 0, min: 0 };
  const credit = quota.availableCredits.find(({ creditType }) => creditType === "GOOGLE_ONE_AI" || String(creditType) === "1");
  if (!credit)
    return { usable: false, amount: 0, min: 0 };
  const { creditAmount: amount, minimumUsable: min } = credit;
  if (!Number.isSafeInteger(amount) || amount < 0 || !Number.isSafeInteger(min) || min < 0)
    return { usable: false, amount: 0, min: 0 };
  return { usable: amount > 0 && amount >= min, amount, min };
}
async function requestQuota(deps, token, quotaProject, signal, claim, accountId) {
  requireActive2(signal);
  if (accountId)
    await assertAccountActive(deps, accountId);
  requireActive2(signal);
  const operation = claim ? "claimBankedQuotaReset" : "fetchQuotaStatus";
  let url;
  try {
    url = new URL(deps.aicodeBase);
    const secure = url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!secure || url.username || url.password || url.search || url.hash)
      throw new Error;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${AICODE_API_VERSION}:${operation}`;
  } catch {
    throw new QuotaRequestError("The configured AICode quota endpoint is invalid.", true);
  }
  if (!token.trim())
    throw new QuotaRequestError("A scoped OAuth token is required for quota requests.", true);
  const send = async (headerProject) => {
    let response;
    try {
      const headers = new Headers({ Authorization: `Bearer ${token}`, "User-Agent": deps.userAgent, Accept: "application/json" });
      if (headerProject)
        headers.set("X-Goog-User-Project", headerProject);
      if (claim)
        headers.set("Content-Type", "application/json");
      response = await deps.fetch(url, { method: claim ? "POST" : "GET", headers, body: claim ? JSON.stringify(claim) : undefined, redirect: "manual", signal });
    } catch {
      requireActive2(signal);
      throw new QuotaRequestError(`AICode ${operation} could not be reached.`);
    }
    let body;
    try {
      body = await response.text();
      if (!claim)
        requireActive2(signal);
    } catch {
      requireActive2(signal);
      throw invalidQuotaResponse();
    }
    return { response, body };
  };
  const project = userProjectHeaderOf(quotaProject);
  let { response, body } = await send(project);
  if (project && response.status === 403 && !response.redirected && errorInfoReasons(body).includes("USER_PROJECT_DENIED")) {
    requireActive2(signal);
    ({ response, body } = await send(""));
  }
  const { status } = response;
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body);
    await assertAccountActive(deps, accountId);
  }
  if (response.redirected || !response.ok || response.headers.has("WWW-Authenticate")) {
    throw new QuotaRequestError(`AICode ${operation} failed (HTTP ${status}).`, !response.redirected && refusedStatuses.has(status), status);
  }
  return body;
}
async function fetchQuotaStatus(deps, token, quotaProject, signal, accountId) {
  return parseQuotaStatus(await requestQuota(deps, token, quotaProject, signal, undefined, accountId));
}
var thinkingSuffixPattern = /^(.*)-(minimal|low|medium|high|xhigh|extra_high|extra-high|max)$/;
function variantGroupMap(rawIds, catalog) {
  const memberToBase = new Map;
  for (const [base, variants] of Object.entries(catalog?.variantModels ?? {})) {
    const normalizedBase = normalizeModelID(base);
    if (!normalizedBase)
      continue;
    for (const member of Object.values(variants)) {
      const normalizedMember = normalizeModelID(member);
      if (normalizedMember && normalizedMember !== normalizedBase)
        memberToBase.set(normalizedMember, normalizedBase);
    }
  }
  const siblings = new Map;
  for (const id of rawIds) {
    if (memberToBase.has(id))
      continue;
    const match = thinkingSuffixPattern.exec(id);
    if (!match?.[1])
      continue;
    const base = match[1];
    if (catalog?.models[base]) {
      memberToBase.set(id, base);
      continue;
    }
    const list = siblings.get(base) ?? [];
    list.push(id);
    siblings.set(base, list);
  }
  const rawSet = new Set(rawIds);
  for (const [base, members] of siblings) {
    if (members.length < 2 && !rawSet.has(base))
      continue;
    for (const member of members)
      memberToBase.set(member, base);
  }
  return memberToBase;
}
function earlierReset(first, second) {
  if (!first)
    return second;
  if (!second)
    return first;
  const a = Date.parse(first);
  const b = Date.parse(second);
  if (Number.isFinite(a) && Number.isFinite(b))
    return a <= b ? first : second;
  return first;
}
function parseCCPAQuota(quotaBody, summaryBody, catalog) {
  const data = readQuotaObject(quotaBody);
  if (hasExplicitDenial(data))
    throw new QuotaRequestError("CCPA refused the quota request.", true);
  const error = data.error ?? asRecord3(data.response)?.error;
  if (error != null)
    throw responseError(error);
  if (!Array.isArray(data.buckets))
    throw invalidQuotaResponse();
  const rawBuckets = rows(data.buckets).flatMap((bucket) => {
    const model = asRecord3(bucket.model);
    const rawId = normalizeModelID(asText2(field(bucket, "modelId")) || asText2(field(model, "modelId")));
    if (!rawId || /^(?:tab|chat)_/i.test(rawId))
      return [];
    const resetTime = asText2(field(bucket, "resetTime"));
    const parsedFraction = numeric(field(bucket, "remainingFraction"));
    const remainingFraction = parsedFraction !== null ? parsedFraction : resetTime ? 0 : null;
    if (remainingFraction === null && !resetTime)
      return [];
    return [{
      rawId,
      remainingFraction,
      resetTime,
      quotaType: asText2(field(bucket, "tokenType")) || enumName(field(bucket, "quotaType"), ["QUOTA_TYPE_UNSPECIFIED", "REQUESTS"]),
      displayName: asText2(field(model, "displayName"))
    }];
  });
  const memberToBase = variantGroupMap(rawBuckets.map(({ rawId }) => rawId), catalog);
  const grouped = new Map;
  for (const entry of rawBuckets) {
    const base = memberToBase.get(entry.rawId) ?? entry.rawId;
    const existing = grouped.get(base);
    if (!existing) {
      const ids = new Set([base, entry.rawId]);
      grouped.set(base, {
        modelId: base,
        modelIds: ids,
        displayName: catalog?.models[base]?.name || catalog?.models[entry.rawId]?.name || entry.displayName || base,
        remainingFraction: entry.remainingFraction,
        resetTime: entry.resetTime,
        quotaType: entry.quotaType
      });
      continue;
    }
    existing.modelIds.add(entry.rawId);
    if (entry.remainingFraction !== null && (existing.remainingFraction === null || entry.remainingFraction < existing.remainingFraction)) {
      existing.remainingFraction = entry.remainingFraction;
      if (entry.resetTime)
        existing.resetTime = entry.resetTime;
    } else if (entry.remainingFraction === existing.remainingFraction) {
      existing.resetTime = earlierReset(existing.resetTime, entry.resetTime);
    }
  }
  let groups = [];
  let description = "";
  if (summaryBody?.trim()) {
    const summaryData = readQuotaObject(summaryBody);
    if (hasExplicitDenial(summaryData))
      throw new QuotaRequestError("CCPA refused the quota summary request.", true);
    const summaryError = summaryData.error ?? asRecord3(summaryData.response)?.error;
    if (summaryError != null)
      throw responseError(summaryError);
    groups = parseGroups(summaryData.groups).map((group) => ({
      ...group,
      buckets: group.buckets.filter((bucket) => !bucket.disabled).map((bucket) => bucket.remainingFraction === null && bucket.remainingAmount === null && bucket.resetTime ? { ...bucket, remainingFraction: 0 } : bucket)
    })).filter((group) => group.buckets.length > 0);
    description = asText2(summaryData.description);
  }
  const buckets = Array.from(grouped.values(), ({ modelIds, ...bucket }) => ({
    ...bucket,
    modelIds: [...modelIds]
  }));
  return {
    buckets,
    groups,
    summary: null,
    availableCredits: [],
    creditsVerified: false,
    overageEnabled: null,
    ...description ? { description } : {}
  };
}
async function requestCCPAQuota(deps, operation, token, project, signal, accountId) {
  requireActive2(signal);
  if (accountId)
    await assertAccountActive(deps, accountId);
  requireActive2(signal);
  let url;
  try {
    url = new URL(deps.ccpaBase);
    const secure = url.protocol === "https:" || url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (!secure || url.username || url.password || url.search || url.hash)
      throw new Error;
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/${CCPA_API_VERSION}:${operation}`;
  } catch {
    throw new QuotaRequestError("The configured CCPA quota endpoint is invalid.", true);
  }
  if (!token.trim())
    throw new QuotaRequestError("An OAuth access token is required for quota requests.", true);
  const effectiveProject = effectiveQuotaProject(project);
  let response;
  try {
    const headers = new Headers({
      Authorization: `Bearer ${token}`,
      "User-Agent": deps.userAgent,
      Accept: "application/json",
      "Content-Type": "application/json"
    });
    response = await deps.fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(effectiveProject ? { project: effectiveProject } : {}),
      redirect: "manual",
      signal
    });
  } catch {
    requireActive2(signal);
    throw new QuotaRequestError(`CCPA ${operation} could not be reached.`);
  }
  const { status, ok, redirected } = response;
  const authChallenge = response.headers.has("WWW-Authenticate");
  let body;
  try {
    body = await response.text();
    requireActive2(signal);
  } catch {
    requireActive2(signal);
    throw invalidQuotaResponse();
  }
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body);
    await assertAccountActive(deps, accountId);
  }
  return { status, ok, redirected, authChallenge, body };
}
async function fetchCCPAQuotaStatus(deps, token, project, signal, accountId, catalog) {
  const quotaRes = await requestCCPAQuota(deps, "retrieveUserQuota", token, project, signal, accountId);
  if (quotaRes.redirected || !quotaRes.ok || quotaRes.authChallenge) {
    throw new QuotaRequestError(`CCPA retrieveUserQuota failed (HTTP ${quotaRes.status}).`, !quotaRes.redirected && refusedStatuses.has(quotaRes.status), quotaRes.status);
  }
  let summaryBody;
  try {
    const summaryRes = await requestCCPAQuota(deps, "retrieveUserQuotaSummary", token, project, signal, accountId);
    if (summaryRes.status === 401 && !summaryRes.redirected) {
      throw new QuotaRequestError("CCPA retrieveUserQuotaSummary failed (HTTP 401).", true, 401);
    }
    if (summaryRes.ok && !summaryRes.redirected && !summaryRes.authChallenge)
      summaryBody = summaryRes.body;
  } catch (error) {
    requireActive2(signal);
    if (error instanceof QuotaRequestError && error.status === 401)
      throw error;
    if (error instanceof Error && error.name === "AccountStoppedError")
      throw error;
  }
  return parseCCPAQuota(quotaRes.body, summaryBody, catalog);
}

// src/quota/adapter.ts
function modelKey(model) {
  return model.trim().toLowerCase().replace(/^models\//, "");
}
function modelFamily(model) {
  const key = modelKey(model);
  if (key.startsWith("gemini-"))
    return "Gemini";
  return /^(?:anthropic\/|(?:claude|fable|opus|sonnet|haiku)-)/.test(key) ? "Claude" : "";
}
function usedPercent(fraction) {
  return fraction === null ? null : Math.round((1 - fraction) * 1000) / 10;
}
function windowSpan(value) {
  const label = value.trim().toLowerCase().replace(/[_-]/g, " ");
  if (/\b(?:weekly|one\s*week|7\s*days?|7d|1w)\b/.test(label))
    return 604800;
  if (/\b(?:five\s*hours?|5\s*(?:hours?|hrs?|h))\b/.test(label))
    return 18000;
  if (/\b(?:daily|24\s*(?:hours?|hrs?|h)|1d)\b/.test(label))
    return 86400;
  const match = label.match(/\b(\d+)\s*(hours?|hrs?|h|days?|d|weeks?|wks?|w|minutes?|mins?|m)\b/);
  const units = { h: 3600, d: 86400, w: 604800, m: 60 };
  return match ? Number(match[1]) * units[match[2][0]] : 0;
}
function poolName(value) {
  let name = value.trim();
  if (name.toLowerCase().endsWith(" models"))
    name = name.slice(0, -" models".length).trim();
  return name.replace(/ and /g, " & ");
}
function poolWindowName(bucket, groupName, span) {
  const rawLabel = bucket.refreshWindowLabel.trim();
  if (rawLabel) {
    if (rawLabel === "5h")
      return "5 hours";
    if (rawLabel === "weekly")
      return "7 days";
    return rawLabel;
  }
  if (span === 18000)
    return "5 hours";
  if (span === 604800)
    return "7 days";
  return bucket.displayName || bucket.window || bucket.bucketId || groupName || "Quota";
}
function shortPlanLabel(value) {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64 || /\.\s/.test(trimmed))
    return "";
  return trimmed;
}
function formatPlanTier(tier) {
  const trimmed = tier.trim();
  switch (trimmed.toLowerCase()) {
    case "g1-pro-tier":
      return "Google AI Pro";
    case "g1-ultra-tier":
      return "Google AI Ultra";
    case "standard-tier":
      return "Standard";
    case "free-tier":
      return "Free";
    default:
      return trimmed;
  }
}
function groupWindows(groups, hasModelBuckets) {
  return groups.flatMap((group) => {
    const pool = poolName(group.displayName);
    return group.buckets.filter((bucket) => !bucket.disabled).map((bucket) => {
      const span = windowSpan(bucket.window) || windowSpan(bucket.refreshWindowLabel) || windowSpan(bucket.displayName) || windowSpan(bucket.bucketId);
      return {
        name: poolWindowName(bucket, pool, span),
        used: usedPercent(bucket.remainingFraction),
        resetsAt: bucket.resetTime,
        span,
        models: [],
        family: "",
        pool,
        ...hasModelBuckets && pool ? { aside: true } : {},
        ...bucket.remainingFraction === null && bucket.remainingAmount !== null ? { display: `${bucket.remainingAmount} remaining` } : {}
      };
    });
  });
}
function snapshotFromStatus(quota, now) {
  const credit = creditsUsable(quota);
  const allGroups = [...quota.summary?.groups ?? [], ...quota.groups];
  const familyPools = allGroups.map((group) => ({ pool: poolName(group.displayName), about: `${group.displayName} ${group.description}`.toLowerCase() })).filter(({ pool }) => pool && !/\d/.test(pool));
  const poolForFamily = (family) => {
    const key = family.toLowerCase();
    return key ? familyPools.find(({ about }) => about.includes(key))?.pool ?? "" : "";
  };
  const windows = quota.buckets.map((bucket) => {
    const family = modelFamily(bucket.modelId);
    const models = bucket.modelIds?.length ? bucket.modelIds : bucket.modelId ? [bucket.modelId] : [];
    return {
      name: bucket.displayName || bucket.modelId || "Quota",
      used: usedPercent(bucket.remainingFraction),
      resetsAt: bucket.resetTime,
      span: 0,
      model: bucket.modelId,
      models,
      family,
      pool: poolForFamily(family)
    };
  });
  const hasModelBuckets = windows.length > 0;
  return {
    windows: [...windows, ...groupWindows(quota.summary?.groups ?? [], hasModelBuckets), ...groupWindows(quota.groups, hasModelBuckets)],
    resets: quota.summary?.bankedResets ?? [],
    creditAmount: credit.amount,
    creditMin: credit.min,
    creditsUsable: credit.usable,
    plan: shortPlanLabel(quota.summary?.description ?? "") || shortPlanLabel(quota.description ?? ""),
    fetchedAt: now,
    creditsCheckedAt: quota.creditsVerified === true ? now : 0,
    passiveExhaustedAt: 0
  };
}
function freshCreditUsability(quota, now) {
  if (!quota)
    return;
  const { creditsCheckedAt, creditAmount, creditMin } = quota;
  if (!Number.isFinite(creditsCheckedAt) || creditsCheckedAt <= 0 || creditsCheckedAt > now || now - creditsCheckedAt >= CREDITS_FRESH_MS)
    return;
  return quota.creditsUsable === true && Number.isSafeInteger(creditAmount) && Number.isSafeInteger(creditMin) && creditAmount > 0 && creditMin >= 0 && creditAmount >= creditMin;
}
function expiration(reset) {
  return reset.expireTime ? Date.parse(reset.expireTime) : Infinity;
}
function eligibleResets(resets, now) {
  const seen = new Set;
  const duplicate = new Set;
  for (const { resetId } of resets) {
    if (seen.has(resetId))
      duplicate.add(resetId);
    seen.add(resetId);
  }
  return resets.filter((reset) => reset.resetId && !duplicate.has(reset.resetId) && reset.claimable === true && Number.isSafeInteger(reset.remainingCount) && reset.remainingCount > 0 && expiration(reset) > now).sort((left, right) => expiration(left) - expiration(right) || left.resetId.localeCompare(right.resetId));
}
function resetWindow(reset) {
  const span = [reset.label, ...reset.bucketIds].map(windowSpan).find(Boolean);
  return span === 18000 ? "fiveHour" : span === 604800 ? "weekly" : undefined;
}
function refreshAction() {
  return { id: "refresh-quota", label: "Refresh quota", labels: { zh: "\u5237\u65B0\u989D\u5EA6", "zh-TW": "\u91CD\u65B0\u6574\u7406\u984D\u5EA6" } };
}
function resetOffers(resets, accountId, now, quotaProject = "") {
  const account = accountId || "this account";
  return eligibleResets(resets, now).slice(0, 3).map((reset, index) => {
    const { resetId, label, expireTime, remainingCount } = reset;
    if (index === 0)
      return { reset, action: {
        id: "reset",
        label: `Use reset (${remainingCount} left)`,
        confirm: `Use 1 reset card for ${account}? This will use the earliest eligible card when the action runs.`,
        labels: { zh: `\u4F7F\u7528\u91CD\u7F6E\u5361\uFF08\u5269 ${remainingCount} \u5F20\uFF09`, "zh-TW": `\u4F7F\u7528\u91CD\u7F6E\u5361\uFF08\u5269 ${remainingCount} \u5F35\uFF09` },
        confirms: {
          zh: `\u786E\u8BA4\u4F7F\u7528 ${account} \u7684 1 \u5F20\u91CD\u7F6E\u5361\uFF1F\u6267\u884C\u65F6\u5C06\u4F7F\u7528\u5F53\u524D\u7B26\u5408\u6761\u4EF6\u4E14\u6700\u65E9\u5230\u671F\u7684\u4E00\u5F20\u3002`,
          "zh-TW": `\u78BA\u8A8D\u4F7F\u7528 ${account} \u7684 1 \u5F35\u91CD\u7F6E\u5361\uFF1F\u57F7\u884C\u6642\u5C07\u4F7F\u7528\u76EE\u524D\u7B26\u5408\u689D\u4EF6\u4E14\u6700\u65E9\u5230\u671F\u7684\u4E00\u5F35\u3002`
        }
      } };
    const key = [accountId.toLowerCase(), quotaProject, resetId, label, expireTime, remainingCount, reset.bucketIds.toSorted(), reset.ineligibleReason];
    const id = `reset-${createHash4("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32)}`;
    return { reset, action: {
      id,
      label: `Use reset (${remainingCount} left)${label ? ` \xB7 ${label}` : ""}`,
      confirm: `Use 1 reset card for ${account}?${label ? ` Applies to ${label}.` : ""}${expireTime ? ` Expires ${expireTime}.` : ""}`,
      labels: { zh: `\u4F7F\u7528\u91CD\u7F6E\u5361\uFF08\u5269 ${remainingCount} \u5F20\uFF09${label ? ` \xB7 ${label}` : ""}`, "zh-TW": `\u4F7F\u7528\u91CD\u7F6E\u5361\uFF08\u5269 ${remainingCount} \u5F35\uFF09${label ? ` \xB7 ${label}` : ""}` },
      confirms: {
        zh: `\u4E3A ${account} \u6D88\u8017 1 \u5F20${label ? ` ${label} ` : ""}\u91CD\u7F6E\u5361\uFF1F${expireTime ? ` \u5230\u671F\u65F6\u95F4\uFF1A${expireTime}\u3002` : ""}`,
        "zh-TW": `\u70BA ${account} \u6D88\u8017 1 \u5F35${label ? ` ${label} ` : ""}\u91CD\u7F6E\u5361\uFF1F${expireTime ? ` \u5230\u671F\u6642\u9593\uFF1A${expireTime}\u3002` : ""}`
      }
    } };
  });
}
function resetActions(resets, accountId, now = Date.now(), quotaProject = "") {
  return resetOffers(resets, accountId, now, quotaProject).map(({ action }) => action);
}
function usageFromSnapshot(snapshot, opts) {
  const reading = (display) => ({ name: "Quota", used: null, aside: true, display });
  const showManualRefresh = opts.cardActions && opts.autoPollUsage === false;
  const actions = opts.cardActions ? showManualRefresh ? [refreshAction()] : [] : undefined;
  const withActions = (list) => list?.length ? { actions: list } : {};
  const base = { ...opts.accountId ? { user: opts.accountId } : {} };
  if (opts.accountStop)
    return {
      ...base,
      error: "This account is stopped after an upstream account denial. Resume only after the restrictions have been lifted.",
      windows: snapshot?.windows.map(({ credits: _credits, ...window }) => window) ?? [reading("Account stopped \u2014 no network requests will be made")],
      actions: opts.cardActions ? [{
        id: "resume-account",
        label: "Resume account",
        confirm: "Resume this account only after the upstream restrictions have been lifted. This clears the local stop without sending a recovery probe. Continue?",
        labels: { zh: "\u6062\u590D\u8D26\u53F7", "zh-TW": "\u6062\u5FA9\u5E33\u865F" },
        confirms: {
          zh: "\u4EC5\u5728\u4E0A\u6E38\u9650\u5236\u5DF2\u89E3\u9664\u540E\u6062\u590D\u8D26\u53F7\u3002\u672C\u64CD\u4F5C\u53EA\u6E05\u9664\u672C\u5730\u505C\u7528\u6807\u8BB0\uFF0C\u4E0D\u53D1\u9001\u6062\u590D\u63A2\u6D4B\u8BF7\u6C42\u3002\u662F\u5426\u7EE7\u7EED\uFF1F",
          "zh-TW": "\u50C5\u5728\u4E0A\u6E38\u9650\u5236\u5DF2\u89E3\u9664\u5F8C\u6062\u5FA9\u5E33\u865F\u3002\u672C\u64CD\u4F5C\u53EA\u6E05\u9664\u672C\u6A5F\u505C\u7528\u6A19\u8A18\uFF0C\u4E0D\u50B3\u9001\u6062\u5FA9\u63A2\u6E2C\u8ACB\u6C42\u3002\u662F\u5426\u7E7C\u7E8C\uFF1F"
        }
      }] : undefined
    };
  if (!opts.aicodeAvailable)
    return { ...base, ...withActions(actions), windows: [reading("AICode v1alpha is unavailable for this account \u2014 quota and resets are unavailable")] };
  if (!snapshot)
    return { ...base, ...withActions(actions), windows: [reading(showManualRefresh ? "Not read yet \u2014 press \u201CRefresh quota\u201D" : "Not read yet")] };
  const available = opts.creditsFallback && freshCreditUsability(snapshot, opts.now) === true;
  const windows = snapshot.windows.map(({ credits: _credits, ...window }) => {
    const model = window.model || window.models[0];
    const reported = model ? { ...window, model } : window;
    return available && reported.used !== null && reported.used >= 100 ? { ...reported, credits: true } : reported;
  });
  if (windows.some((window) => window.credits)) {
    const balance = snapshot.creditAmount;
    windows.push({ name: "AI Credits", used: null, aside: true, display: `${balance} credits`, balance, unit: "credits" });
  }
  const resets = eligibleResets(snapshot.resets, opts.now);
  actions?.push(...resetActions(resets, opts.accountId ?? "", opts.now, opts.quotaProject));
  return {
    ...base,
    ...withActions(actions),
    windows,
    ...snapshot.plan ? { plan: snapshot.plan } : {},
    ...resets.length ? { resets: {
      count: resets.reduce((count, reset) => count + reset.remainingCount, 0),
      until: resets[0].expireTime || undefined,
      each: resets.map((reset) => ({ until: reset.expireTime || undefined, window: resetWindow(reset) }))
    } } : {}
  };
}
function applyPassiveExhaustion(snapshot, model, resetTime, now) {
  const base = snapshot ?? {
    windows: [],
    resets: [],
    creditAmount: 0,
    creditMin: 0,
    creditsUsable: false,
    plan: "",
    fetchedAt: 0,
    creditsCheckedAt: 0,
    passiveExhaustedAt: 0
  };
  const key = modelKey(model);
  const matches = (window) => key && window.models.some((id) => modelKey(id) === key);
  const exhausted = { used: 100, resetsAt: resetTime };
  const windows = base.windows.map((window) => matches(window) ? {
    ...window,
    ...exhausted,
    resetsAt: resetTime || window.resetsAt,
    display: undefined
  } : window);
  if (key && !base.windows.some(matches)) {
    windows.push({ name: model, ...exhausted, span: 0, models: [model], family: modelFamily(model), pool: "" });
  }
  return { ...base, windows, passiveExhaustedAt: now };
}

// src/quota/credits.ts
import { isDeepStrictEqual as isDeepStrictEqual5 } from "util";
function balanceDecision(state, project, now) {
  return state.creditsUnavailableProject === project && state.creditsUnavailableUntil > now ? false : freshCreditUsability(quotaForProject(state, project), now);
}
function eligibleState(state, resetRevision, now) {
  return !state.accountStop && (state.quotaResetRevision ?? 0) === resetRevision && !(state.aicodeCooldownUntil > now) && !state.quotaResetGuards?.some((guard) => guard.pending);
}
function isCreditsModel(id) {
  const key = modelKey2(id);
  return /^(?:anthropic\/)?(?:claude|fable|opus|sonnet|haiku)-/.test(key);
}
async function recordCreditsUnavailable(deps, identity, signal) {
  requireActive2(signal);
  await assertAccountActive(deps, identity.accountId);
  await readStateForNetwork(deps.stateDir, identity.accountId);
  let recorded = false;
  await updateState(deps.stateDir, identity.accountId, (state) => {
    requireActive2(signal);
    const current = quotaForProject(state, identity.project);
    if (!current || !eligibleState(state, identity.resetRevision, deps.now()) || identity.observedCreditsCheckedAt !== undefined && (current.creditsCheckedAt > identity.observedCreditsCheckedAt || current.fetchedAt > identity.observedCreditsCheckedAt))
      return {};
    recorded = true;
    return {
      quota: { ...state.quota, creditsUsable: false },
      creditsUnavailableProject: identity.project,
      creditsUnavailableUntil: deps.now() + CREDITS_FRESH_MS
    };
  });
  await assertAccountActive(deps, identity.accountId);
  return recorded;
}
function canSpendCredits(deps, { accountId, project, resetRevision }, route) {
  const latest = readPublishedStateSync(deps.stateDir, accountId);
  const now = deps.now();
  const catalog = latest.model;
  const mode = route.mode ?? "aicode";
  if (mode === "aicode" ? catalog?.source !== "aicode" : catalog?.source !== "ccpa" && catalog?.source !== "aicode")
    return false;
  if (resolveReroute(catalog, route.requestedModel) !== route.model || catalog.models[route.model]?.id !== route.model)
    return false;
  const resolved = route.sentModel ?? resolveVariantModel(catalog, route.model, route.effort ?? "");
  if (!isCreditsModel(resolved))
    return false;
  if (mode === "aicode") {
    const experience = asText2(catalog.experiences[resolved]) || asText2(catalog.experiences[route.model]);
    if (experience !== route.experience)
      return false;
  }
  return eligibleState(latest, resetRevision, now) && balanceDecision(latest, project, now) === true;
}
function lastQuotaRead(snapshot) {
  if (!snapshot)
    return;
  const { windows: _windows, passiveExhaustedAt: _passive, ...read } = snapshot;
  return read;
}
var modelKey2 = (model) => model.toLowerCase().replace(/^models\//, "");
var windowKey = (window) => JSON.stringify([window.pool, window.name, window.span, window.models.map(modelKey2).sort()]);
function mergeWindows(current, observed) {
  const windows = [...current.windows];
  const indexes = new Map(windows.map((window, index) => [windowKey(window), index]));
  const depleted = current.passiveExhaustedAt >= current.fetchedAt && current.passiveExhaustedAt > 0 ? new Set(current.windows.filter(({ used }) => used === 100).flatMap(({ models }) => models.map(modelKey2))) : new Set;
  for (const window of observed.windows) {
    const key = windowKey(window);
    const index = indexes.get(key);
    if (window.models.some((model) => depleted.has(modelKey2(model)))) {
      if (index !== undefined && !windows[index].resetsAt && window.resetsAt)
        windows[index] = { ...windows[index], resetsAt: window.resetsAt };
    } else if (index !== undefined)
      windows[index] = window;
    else {
      indexes.set(key, windows.length);
      windows.push(window);
    }
  }
  return windows;
}
async function waitForProbe(flight, signal) {
  requireActive2(signal);
  flight.waiters++;
  let onAbort;
  try {
    if (!signal)
      return await flight.result;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "The quota request was cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([flight.result, cancelled]);
    requireActive2(signal);
    return result;
  } finally {
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
    if (--flight.waiters === 0 && signal?.aborted)
      flight.controller.abort();
  }
}
function createCreditsProbe(deps) {
  const flights = new Map;
  async function probe(session, signal) {
    const { accountId, token, project, active } = session;
    const before = await readStateForNetwork(deps.stateDir, accountId);
    await assertAccountActive(deps, accountId);
    if (!eligibleState(before, session.resetRevision, deps.now()) || !await active(signal))
      return false;
    const cached = balanceDecision(before, project, deps.now());
    if (cached !== undefined)
      return cached;
    let status;
    try {
      status = await fetchQuotaStatus(deps, token, project, signal, accountId);
    } catch {
      requireActive2(signal);
    }
    await assertAccountActive(deps, accountId);
    if (!await active(signal))
      return false;
    let confirmed = false;
    await updateState(deps.stateDir, accountId, (state) => {
      requireActive2(signal);
      const now = deps.now();
      if (!eligibleState(state, session.resetRevision, now) || !isDeepStrictEqual5(state.quotaResetGuards ?? [], before.quotaResetGuards ?? []) || !isDeepStrictEqual5(lastQuotaRead(state.quota), lastQuotaRead(before.quota)) || state.creditsUnavailableUntil !== before.creditsUnavailableUntil || state.creditsUnavailableProject !== before.creditsUnavailableProject)
        return {};
      const observed = status && snapshotFromStatus(status, now);
      const current = quotaForProject(state, project);
      const verified = observed && status?.creditsVerified === true;
      confirmed = verified === true && observed?.creditsUsable === true;
      const cooldown = { creditsUnavailableUntil: confirmed ? 0 : now + CREDITS_FRESH_MS, creditsUnavailableProject: project };
      if (!observed)
        return cooldown;
      if (!current)
        return verified ? { ...cooldown, quota: { ...observed, project, resets: [] } } : cooldown;
      const canMergeWindows = observed.windows.length > 0 && isDeepStrictEqual5(current.windows, before.quota?.windows);
      const quota = {
        ...current,
        ...canMergeWindows ? { windows: mergeWindows(current, observed), fetchedAt: observed.fetchedAt } : {},
        plan: observed.plan || current.plan || state.model?.userTier || "",
        ...verified ? {
          creditAmount: observed.creditAmount,
          creditMin: observed.creditMin,
          creditsUsable: observed.creditsUsable,
          creditsCheckedAt: observed.creditsCheckedAt
        } : {}
      };
      return { quota, ...cooldown };
    });
    return confirmed;
  }
  return async (session, signal) => {
    const { accountId, project, active } = session;
    const before = await readStateForNetwork(deps.stateDir, accountId);
    await assertAccountActive(deps, accountId);
    if (!eligibleState(before, session.resetRevision, deps.now()) || !await active(signal))
      return false;
    const cached = balanceDecision(before, project, deps.now());
    if (cached !== undefined)
      return cached;
    const key = JSON.stringify([accountId, project]);
    let flight = flights.get(key);
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController;
      const started = {
        controller,
        waiters: 0,
        result: Promise.resolve().then(() => probe(session, controller.signal)).catch(() => false).finally(() => {
          if (flights.get(key) === started)
            flights.delete(key);
        })
      };
      flights.set(key, started);
      flight = started;
    }
    return waitForProbe(flight, signal);
  };
}

// src/transport/http.ts
function upstreamFetch(deps, url, init) {
  const headers = new Headers(init.headers);
  headers.set("User-Agent", deps.userAgent);
  return deps.fetch(url, { ...init, headers, redirect: "manual" });
}

// src/auth/loader.ts
var signInHeader = "X-Magpie-Sign-In";
var sentModelHeader = "X-Magpie-Sent-Model";
function geminiRoute(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return;
  }
  const match = /\/models\/([A-Za-z0-9._-]{1,256}):(streamGenerateContent|generateContent|countTokens)$/.exec(url.pathname);
  if (!match || url.protocol !== "https:" && url.protocol !== "http:")
    return;
  const model = normalizeModelID(match[1]);
  const countTokens = match[2] === "countTokens";
  const stream = !countTokens && (match[2] === "streamGenerateContent" || url.searchParams.get("alt") === "sse");
  return { model, countTokens, stream, action: countTokens ? "countTokens" : stream ? "streamGenerateContent" : "generateContent" };
}
function problem(status, message) {
  return Response.json({ error: { code: status, message } }, { status });
}
function replyHeaders(response, stream, sentModel) {
  const headers = new Headers(response.headers);
  for (const name of ["content-length", "content-encoding", "content-range", "content-md5", "etag", "digest", "connection", "transfer-encoding"]) {
    headers.delete(name);
  }
  headers.delete(signInHeader);
  headers.delete(sentModelHeader);
  headers.set("Content-Type", stream ? "text/event-stream" : "application/json");
  if (sentModel)
    headers.set(sentModelHeader, sentModel);
  return headers;
}
function withQuotaProject(url) {
  const host = new URL(url).hostname.replace(/\.$/, "");
  const google = host === "googleapis.com" || host.endsWith(".googleapis.com");
  return !google || /^aicode[.-]/.test(host);
}
function projectOf(auth) {
  return upstreamProject(splitRefresh(auth.refresh).projectId || asText2(auth.metadata?.projectId));
}
function isVerifiedPaidTier(tier) {
  const trimmed = tier.trim();
  return trimmed !== "" && trimmed.toLowerCase() !== "free-tier";
}
function paidTierOf(auth, catalog) {
  const meta = asRecord3(asRecord3(auth)?.metadata);
  const currentProject = quotaProjectOf(auth);
  const catalogMatchesProject = catalog?.project !== undefined && catalog.project === currentProject;
  const catalogTier = catalog?.source === "aicode" && catalog.paidTierVerified === true && catalogMatchesProject ? asText2(catalog.userTier) : "";
  const loginTier = asText2(meta?.paidTier) || asText2(meta?.paid_tier);
  return [catalogTier, loginTier].find(isVerifiedPaidTier) ?? "";
}
function activeQuotaCooldownUntil(state, project, models, now) {
  const quota = quotaForProject(state, project);
  if (!quota)
    return 0;
  const targets = new Set(models.map((id) => normalizeModelID(id)).filter(Boolean));
  if (!targets.size)
    return 0;
  let latest = 0;
  for (const window of quota.windows) {
    if (window.used === null || window.used < 100 || !window.resetsAt)
      continue;
    if (!window.models.some((id) => targets.has(normalizeModelID(id))))
      continue;
    const resetMs = Date.parse(window.resetsAt);
    if (Number.isFinite(resetMs) && resetMs > now && resetMs > latest)
      latest = resetMs;
  }
  return latest;
}
function cooldownResponse(resetMs, now) {
  const retryAfter = Math.max(1, Math.ceil((resetMs - now) / 1000));
  return Response.json({ error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "Quota exhausted; waiting for upstream reset window." } }, { status: 429, headers: { "Retry-After": String(retryAfter) } });
}
function guardFailure(error) {
  if (error instanceof AccountStoppedError)
    return problem(403, error.message);
  if (error instanceof AccountStateUnavailableError)
    return problem(503, error.message);
}
var creditsRefusals = new Set(["INSUFFICIENT_G1_CREDITS_BALANCE", "INSUFFICIENT_CREDITS", "CREDITS_EXHAUSTED"]);
function buildLoader(deps, tm, opts, scopeAuth) {
  const signatures = createSignatureReplay(deps.now);
  const envelopes = createAgentEnvelopeCache(deps.now);
  const confirmCredits = createCreditsProbe(deps);
  const aicode = `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}`;
  const ccpa = `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}`;
  return async (getAuth, _provider) => {
    const initialAuth = await getAuth();
    const accountId = hostAccountID(initialAuth);
    const authorization = accountId ? scopeAuth(accountId, getAuth) : undefined;
    async function fetchForAccount(rawURL, init) {
      const signal = init.signal ?? undefined;
      requireActive2(signal);
      const route = geminiRoute(rawURL);
      if (!route)
        return problem(400, "A Gemini model and action are required in the request path.");
      if (init.method && init.method.toUpperCase() !== "POST")
        return problem(405, "Gemini requests must use POST.");
      let gemini;
      try {
        gemini = asRecord3(await new Response(init.body).json());
      } catch {
        requireActive2(signal);
      }
      requireActive2(signal);
      if (!gemini || Object.hasOwn(gemini, "request"))
        return problem(400, "The request body must be a bare Gemini object.");
      try {
        gemini = normalizeGeminiRequest(gemini, { countTokens: route.countTokens, model: route.model });
      } catch {
        return problem(400, "The Gemini request contains invalid or conflicting fields.");
      }
      if (!authorization)
        return problem(401, "A verified OAuth login is required.");
      await assertAccountActive(deps, accountId);
      const incoming = new Headers(init.headers);
      const sessionId = incoming.get("x-magpie-session") ?? "";
      const requestedEffort = incoming.get("x-magpie-effort") ?? "";
      const hasFallback = incoming.get("x-magpie-fallback") === "1";
      const state = await readStateForNetwork(deps.stateDir, accountId);
      const { model: catalog, quotaResetRevision: resetRevision = 0 } = state;
      const model = resolveReroute(catalog ?? { reroutes: {} }, route.model);
      let effort = asText2(catalog?.models[model]?.variants?.[requestedEffort]?.thinkingLevel) || requestedEffort;
      let effectiveLevel = requestThinkingLevel(gemini, effort);
      const sentModel = resolveVariantModel(catalog, model, effectiveLevel);
      const switched = model.startsWith("gemini-") && sentModel !== model;
      if (switched && effectiveLevel) {
        const resolved = Object.entries(catalog?.variantModels?.[model] ?? {}).find(([, id]) => id === sentModel)?.[0];
        if (resolved === "tiered") {
          const levels = catalog?.models[model]?.variants ?? {};
          if (Object.keys(levels).length && !Object.hasOwn(levels, effectiveLevel))
            return problem(400, "Unsupported tiered thinking level.");
        } else if (resolved && resolved !== effectiveLevel) {
          effectiveLevel = effort = resolved;
          const config = asRecord3(gemini.generationConfig);
          const thinking = asRecord3(config?.thinkingConfig);
          if (thinking)
            gemini.generationConfig = { ...config, thinkingConfig: { ...thinking, thinkingLevel: resolved } };
        }
      }
      if (searchDisabled(catalog, sentModel) && Array.isArray(gemini.tools) && gemini.tools.some((tool) => asRecord3(tool)?.googleSearch != null || asRecord3(tool)?.googleSearchRetrieval != null)) {
        return problem(400, "Web search is disabled for the selected model.");
      }
      const modelEnum = asText2(catalog?.modelEnums[sentModel]) || (switched ? "" : asText2(catalog?.modelEnums[model]) || asText2(catalog?.modelEnums[route.model]));
      const mustUseCCPA = route.countTokens || requiresV1InternalRoute(gemini, effort);
      try {
        gemini = sanitizeToolSchemas(gemini, { flattenUnions: isCreditsModel(sentModel) });
      } catch {
        return problem(400, "The request contains an invalid or unsupported schema.");
      }
      let observed;
      const readCurrent = async () => {
        try {
          return await authorization.getAuth();
        } catch {
          requireActive2(signal);
          throw new OAuthRequestError("transient", "Could not read the stored OAuth login.");
        }
      };
      const live = async () => observed = await readCurrent();
      const { save } = authorization;
      const before = await live();
      const beforeQuotaProject = quotaProjectOf(before);
      const wantAICode = opts.preferAICode() && !mustUseCCPA && paidTierOf(before, catalog) !== "";
      const cooldownUntil = route.countTokens ? 0 : activeQuotaCooldownUntil(state, beforeQuotaProject, [route.model, model, sentModel], deps.now());
      const aicodeExperience = asText2(catalog?.experiences[sentModel]) || (switched ? "" : asText2(catalog?.experiences[model]));
      const creditsCatalogEligible = (activeMode) => activeMode === "aicode" ? catalog?.source === "aicode" && catalog.models[model]?.id === model && !!aicodeExperience : (catalog?.source === "ccpa" || catalog?.source === "aicode") && catalog.models[model]?.id === model;
      const plannedMode = wantAICode ? "aicode" : "ccpa";
      const canProbePaidDuringCooldown = cooldownUntil > 0 && !route.countTokens && opts.useCreditsFallback() && isCreditsModel(sentModel) && creditsCatalogEligible(plannedMode) && !(state.aicodeCooldownUntil > deps.now()) && !(state.creditsUnavailableProject === beforeQuotaProject && state.creditsUnavailableUntil > deps.now()) && !state.quotaResetGuards?.some((guard) => guard.pending);
      if (cooldownUntil > 0 && !canProbePaidDuringCooldown)
        return cooldownResponse(cooldownUntil, deps.now());
      const scoped = wantAICode ? await tm.aicode(live, save, accountId, { signal }) : undefined;
      if (cooldownUntil > 0 && wantAICode && !scoped?.ok)
        return cooldownResponse(cooldownUntil, deps.now());
      let mode = scoped?.ok ? "aicode" : "ccpa";
      let token = scoped?.ok ? scoped.token : await tm.broad(live, save, { signal });
      const changed = () => new OAuthRequestError("denied", "The stored OAuth login changed during inference.");
      const verifiedAuth = async (usedToken, activeMode) => {
        requireActive2(signal);
        const current = await readCurrent();
        requireActive2(signal);
        if (activeMode === "aicode" ? !isDeepStrictEqual6(observed, current) : current.access !== usedToken)
          throw changed();
        return current;
      };
      let auth = await verifiedAuth(token, mode);
      if (mode === "aicode" && !paidTierOf(auth, catalog)) {
        if (cooldownUntil > 0)
          return cooldownResponse(cooldownUntil, deps.now());
        mode = "ccpa";
        token = await tm.broad(live, save, { signal });
        auth = await verifiedAuth(token, "ccpa");
      }
      const sameLogin = async (currentSignal) => {
        requireActive2(currentSignal);
        try {
          const current = await readCurrent();
          requireActive2(currentSignal);
          return isDeepStrictEqual6(auth, current);
        } catch {
          requireActive2(currentSignal);
          return false;
        }
      };
      const sameProjectAccount = async (currentSignal) => {
        requireActive2(currentSignal);
        try {
          const current = await readCurrent();
          requireActive2(currentSignal);
          return current.accountId.trim().toLowerCase() === accountId.trim().toLowerCase() && quotaProjectOf(current) === quotaProject;
        } catch {
          requireActive2(currentSignal);
          return false;
        }
      };
      const credentials = new Set([deps.oauthClientId, deps.oauthClientSecret]);
      const rememberCredentials = () => {
        for (const value of [token, auth.access, auth.refresh, splitRefresh(auth.refresh).refreshToken])
          credentials.add(value);
      };
      rememberCredentials();
      const quotaProject = quotaProjectOf(auth);
      const project = mode === "aicode" ? quotaProject : projectOf(auth);
      const experience = mode === "aicode" ? aicodeExperience : "";
      const selector = mode === "aicode" ? experience : modelEnum;
      const scope = sessionId && !route.countTokens ? [
        accountId,
        sessionId,
        incoming.get("x-magpie-subagent") ?? "",
        incoming.get("x-magpie-parent-subagent") ?? "",
        route.model,
        sentModel,
        mode,
        selector,
        project
      ] : undefined;
      const generation = await tm.identity?.(live, { signal }) ?? createHash5("sha256").update(auth.refresh).digest("hex");
      const identity = { accountKey: `${accountId}\x00${generation}`, model: sentModel };
      const clean = signatures.apply(gemini, scope, identity);
      const requestType = pickRequestType(sentModel, effort, clean);
      const envelope = route.countTokens || !["agent", "custom_agent"].includes(requestType) ? undefined : envelopes.begin({
        accountId: identity.accountKey,
        sessionId: sessionId ? JSON.stringify([sessionId, incoming.get("x-magpie-subagent") ?? "", incoming.get("x-magpie-parent-subagent") ?? ""]) : "",
        model: sentModel,
        modelEnum,
        requestType,
        contents: clean.contents,
        labels: clean.labels,
        now: deps.now()
      });
      const outputLimit = switched && !effectiveLevel ? undefined : catalog?.outputLimits?.[sentModel] ?? (switched ? undefined : catalog?.models[model]?.limit.output);
      const frame = {
        gemini: clean,
        model: sentModel,
        modelEnum,
        project,
        sessionId,
        requestType,
        envelope,
        experience,
        userTier: "",
        verifiedUserTier: paidTierOf(auth, catalog),
        maxOutputTokens: outputLimit,
        credits: false,
        effort,
        stream: route.stream,
        countTokens: route.countTokens
      };
      const framed = (mode === "aicode" ? frameAICode : frameCCPA)(frame);
      const baseBody = JSON.stringify(framed.body);
      const url = `${mode === "aicode" ? aicode : ccpa}:${route.action}${route.stream ? "?alt=sse" : ""}`;
      const requestProject = project && withQuotaProject(url) ? userProjectHeaderOf(project) : "";
      const headers = { ...framed.headers, ...requestProject ? { "X-Goog-User-Project": requestProject } : {} };
      const unified = auth.metadata?.oauth_client === "unified";
      const ccpaHost = (() => {
        try {
          const host = new URL(deps.ccpaBase).hostname.toLowerCase().replace(/\.$/, "");
          return host === "cloudcode-pa.googleapis.com" || host.startsWith("cloudcode-pa-") || host.endsWith("-cloudcode-pa.googleapis.com") || host.endsWith(".cloudcode-pa.googleapis.com") || host.endsWith("-cloudcode-pa.sandbox.googleapis.com") || host.endsWith(".cloudcode-pa.sandbox.googleapis.com");
        } catch {
          return false;
        }
      })();
      if (unified && mode === "ccpa" && ccpaHost)
        headers[ACCOUNT_TRACK_HEADER] = auth.metadata?.account_track === "business" ? "business" : ACCOUNT_TRACK_CONSUMER;
      let authRetried = false;
      let capacityRetries = 0;
      let paid = false;
      let previousFailure;
      let observedCreditsCheckedAt;
      const creditsEnabled = () => (mode === "ccpa" || opts.preferAICode()) && opts.useCreditsFallback();
      const creditsProjectMatched = mode === "aicode" ? project === quotaProject && requestProject === userProjectHeaderOf(quotaProject) : !!quotaProject && project === quotaProject;
      const acquireCreditsToken = async () => {
        if (mode === "aicode")
          return token;
        const pinned = auth;
        const scopedForCredits = await tm.aicode(async () => {
          const current = await readCurrent();
          if (!isDeepStrictEqual6(current, pinned))
            throw changed();
          return current;
        }, save, accountId, { signal });
        if (!scopedForCredits.ok)
          return;
        credentials.add(scopedForCredits.token);
        return scopedForCredits.token;
      };
      if (cooldownUntil > 0) {
        const quotaIdentity = { accountId, project: quotaProject, resetRevision };
        const creditsToken = creditsProjectMatched && creditsCatalogEligible(mode) && creditsEnabled() ? await acquireCreditsToken() : undefined;
        const confirmed = !!creditsToken && creditsEnabled() && await confirmCredits({
          ...quotaIdentity,
          token: creditsToken,
          active: async (currentSignal) => creditsEnabled() && await sameLogin(currentSignal) && creditsEnabled()
        }, signal);
        if (!confirmed || !await sameLogin(signal) || !creditsEnabled() || !canSpendCredits(deps, quotaIdentity, {
          mode,
          requestedModel: route.model,
          model,
          sentModel,
          effort: effectiveLevel,
          experience
        }))
          return cooldownResponse(cooldownUntil, deps.now());
        paid = true;
        previousFailure = () => cooldownResponse(cooldownUntil, deps.now());
      }
      const observeDenial = async (status, raw) => {
        await recordAccountDenial(deps, accountId, status, raw);
      };
      const recordPassiveExhaustion = async (decision) => {
        const reported = normalizeModelID(decision.model);
        const exhausted = reported && (reported === route.model || Object.hasOwn(catalog?.models ?? {}, reported)) ? reported : model;
        await updateState(deps.stateDir, accountId, (state) => {
          requireActive2(signal);
          if ((state.quotaResetRevision ?? 0) !== resetRevision || state.quotaResetGuards?.some((guard) => guard.pending))
            return {};
          const quota = quotaForProject(state, quotaProject);
          if (state.quota && !quota)
            return {};
          return { quota: { ...applyPassiveExhaustion(quota, exhausted, decision.resetTime, deps.now()), project: quotaProject } };
        });
      };
      const observeInBandError = async (status, raw) => {
        await observeDenial(status, raw);
        if (route.countTokens)
          return;
        let parsed;
        try {
          parsed = asRecord3(JSON.parse(raw));
        } catch {}
        const errObj = asRecord3(parsed?.error) ?? asRecord3(asRecord3(parsed?.response)?.error);
        if (errObj && inBandStatus(errObj) === 429) {
          const decision = classify(429, raw, new Headers, deps.now());
          if (decision.kind === "exhausted" && await sameProjectAccount(signal)) {
            await recordPassiveExhaustion(decision).catch(() => {});
          }
        }
      };
      while (true) {
        requireActive2(signal);
        await assertAccountActive(deps, accountId);
        if (paid) {
          if (!await sameLogin(signal) || !creditsEnabled() || !canSpendCredits(deps, { accountId, project: quotaProject, resetRevision }, {
            mode,
            requestedModel: route.model,
            model,
            sentModel,
            effort: effectiveLevel,
            experience
          }))
            return previousFailure();
          observedCreditsCheckedAt = quotaForProject(readPublishedStateSync(deps.stateDir, accountId), quotaProject)?.creditsCheckedAt;
        }
        const body = paid ? JSON.stringify((mode === "aicode" ? frameAICode : frameCCPA)({ ...frame, credits: true }).body) : baseBody;
        let response;
        try {
          response = await upstreamFetch(deps, url, { method: "POST", body, headers: { ...headers, Authorization: `Bearer ${token}` }, signal });
        } catch {
          requireActive2(signal);
          throw new OAuthRequestError("transient", "The inference endpoint could not be reached.");
        }
        if (signal?.aborted) {
          response.body?.cancel().catch(() => {});
          requireActive2(signal);
        }
        if (response.ok && !response.redirected && !response.headers.has("www-authenticate")) {
          if (!response.body) {
            const outHeaders = new Headers(response.headers);
            outHeaders.delete(signInHeader);
            outHeaders.delete(sentModelHeader);
            if (sentModel)
              outHeaders.set(sentModelHeader, sentModel);
            return new Response(null, { status: response.status, statusText: response.statusText, headers: outHeaders });
          }
          const stream = route.stream && !/\bjson\b/i.test(response.headers.get("content-type") ?? "");
          const observer = signatures.createResponseObserver(scope, identity);
          const redact = (body) => redactErrorBody(body, credentials);
          const options = { status: response.status, statusText: response.statusText, headers: replyHeaders(response, stream, sentModel) };
          if (stream)
            return new Response(rewriteSSE(response.body, observer, signal, redact, (raw) => observeInBandError(response.status, raw)), options);
          const raw = await response.text();
          requireActive2(signal);
          await observeInBandError(response.status, raw);
          return new Response(unwrapAICodeBody(raw, observer, redact), options);
        }
        const raw = await readErrorBody(response, signal);
        requireActive2(signal);
        if (response.status === 400 && raw && /does not match with tool call context|tool type.*does not match/i.test(raw)) {
          signatures.invalidate(scope, identity);
        }
        const failure = (signIn = "kept") => {
          const safe = safeErrorResponse(response, raw, credentials);
          if (response.status === 401)
            safe.headers.set(signInHeader, signIn);
          return safe;
        };
        previousFailure = failure;
        if (raw !== undefined && !response.redirected && !response.headers.has("location")) {
          await observeDenial(response.status, raw);
          if (paid && errorInfoReasons(raw).some((reason) => creditsRefusals.has(reason)) && await sameLogin(signal)) {
            await recordCreditsUnavailable(deps, { accountId, project: quotaProject, resetRevision, observedCreditsCheckedAt }, signal);
          }
        }
        if (paid || raw === undefined || response.redirected || response.headers.has("location") || response.status !== 401 && response.status !== 429)
          return failure();
        const decision = classify(response.status, raw, response.headers, deps.now());
        if (decision.kind === "auth" && decision.refresh && !authRetried) {
          authRetried = true;
          try {
            if (mode === "ccpa") {
              auth = await tm.retryBroad(auth, authorization.getAuth, save, { signal });
              token = auth.access;
            } else {
              const pinned = auth;
              const retryAuth = async () => {
                const current = await readCurrent();
                if (!isDeepStrictEqual6(current, pinned))
                  throw changed();
                return current;
              };
              await retryAuth();
              requireActive2(signal);
              tm.invalidate(accountId, "aicode", token);
              const refreshed = await tm.aicode(retryAuth, save, accountId, { signal });
              if (!refreshed.ok)
                return failure();
              credentials.add(refreshed.token);
              const current = await readCurrent();
              requireActive2(signal);
              if (!isDeepStrictEqual6(current, pinned))
                return failure();
              auth = current;
              token = refreshed.token;
            }
            rememberCredentials();
            continue;
          } catch (error) {
            requireActive2(signal);
            return failure(error instanceof TokenExpiredError ? "expired" : "kept");
          }
        }
        if (decision.kind === "retry" && !hasFallback && capacityRetries < 2) {
          try {
            await sleep(decision.delayMs, undefined, { signal });
          } catch {
            requireActive2(signal);
            return failure();
          }
          if (!await sameLogin(signal))
            return failure();
          capacityRetries++;
          continue;
        }
        if (decision.kind === "exhausted" && await sameProjectAccount(signal)) {
          try {
            await recordPassiveExhaustion(decision);
            const quotaIdentity = { accountId, project: quotaProject, resetRevision };
            const eligible = await sameLogin(signal) && isCreditsModel(sentModel) && creditsProjectMatched && creditsCatalogEligible(mode) && !route.countTokens && creditsEnabled();
            const creditsToken = eligible ? await acquireCreditsToken() : undefined;
            if (creditsToken && creditsEnabled() && await confirmCredits({
              ...quotaIdentity,
              token: creditsToken,
              active: async (currentSignal) => creditsEnabled() && await sameLogin(currentSignal) && creditsEnabled()
            }, signal)) {
              observedCreditsCheckedAt = quotaForProject(await readStateForNetwork(deps.stateDir, accountId), quotaProject)?.creditsCheckedAt;
              const current = await readCurrent();
              requireActive2(signal);
              if (isDeepStrictEqual6(auth, current) && creditsEnabled() && canSpendCredits(deps, quotaIdentity, {
                mode,
                requestedModel: route.model,
                model,
                sentModel,
                effort: effectiveLevel,
                experience
              })) {
                paid = true;
                continue;
              }
            }
          } catch {
            requireActive2(signal);
          }
        }
        return failure();
      }
    }
    return {
      apiKey: "",
      baseURL: aicode,
      async fetch(rawURL, init = {}) {
        try {
          return await fetchForAccount(rawURL, init);
        } catch (error) {
          const failure = guardFailure(error);
          if (failure)
            return failure;
          throw error;
        }
      }
    };
  };
}

// src/auth/oauth.ts
import { createServer } from "http";
import { setTimeout as sleep2 } from "timers/promises";

// src/auth/pkce.ts
import { createHash as createHash6, randomBytes } from "crypto";
function generatePKCE() {
  const verifier = randomBytes(32).toString("base64url");
  return {
    verifier,
    challenge: createHash6("sha256").update(verifier).digest("base64url"),
    state: randomBytes(16).toString("base64url")
  };
}

// src/auth/oauth.ts
function buildUnifiedAuthURL(deps, state, redirectURI, challenge) {
  return buildOAuthURL(deps, deps.unifiedOAuthClientId?.trim() || UNIFIED_OAUTH_CLIENT_ID, FLEXIBLE_API_SCOPE, state, redirectURI, challenge);
}
function buildOAuthURL(deps, configuredClientID, scope, state, redirectURI, challenge) {
  const clientId = configuredClientID.trim() || requireClientId(deps);
  let url;
  try {
    url = new URL(deps.authURL);
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new Error;
  } catch {
    throw new OAuthRequestError("client", "The OAuth authorization URL is invalid.");
  }
  for (const [key, value] of Object.entries({
    client_id: clientId,
    response_type: "code",
    access_type: "offline",
    prompt: "consent",
    scope,
    redirect_uri: redirectURI,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256"
  }))
    url.searchParams.set(key, value);
  return url.href;
}
async function exchangeCode(deps, code, redirectURI, verifier, signal) {
  const { access, refresh, expires } = await requestToken(deps, { type: "authorization_code", code, redirectURI, verifier }, signal);
  return { access, refresh, expires };
}
async function exchangeUnifiedCode(deps, code, redirectURI, verifier, signal) {
  let token;
  try {
    token = await requestToken(deps, {
      type: "authorization_code",
      code,
      redirectURI,
      verifier,
      clientId: deps.unifiedOAuthClientId?.trim() || UNIFIED_OAUTH_CLIENT_ID,
      clientSecret: deps.unifiedOAuthClientSecret ?? UNIFIED_OAUTH_CLIENT_SECRET,
      oauthClient: "unified"
    }, signal);
  } catch (error) {
    if (!(error instanceof OAuthRequestError) || !["scope", "unified_scope"].includes(error.kind))
      throw error;
    token = await requestToken(deps, {
      type: "authorization_code",
      code,
      redirectURI,
      verifier,
      clientId: deps.unifiedOAuthClientId?.trim() || UNIFIED_OAUTH_CLIENT_ID,
      clientSecret: deps.unifiedOAuthClientSecret ?? UNIFIED_OAUTH_CLIENT_SECRET,
      oauthClient: "unified",
      scope: UNIFIED_BUSINESS_SCOPES.join(" ")
    }, signal);
  }
  let { access, refresh, expires, scope } = token;
  if (refresh && !scope?.split(/\s+/).includes("https://www.googleapis.com/auth/cloud-platform")) {
    const broad = await refreshTokensForMetadata(deps, refresh, { oauth_client: "unified" }, { scope: SCOPES.join(" "), signal });
    access = broad.access;
    refresh = broad.refresh;
    expires = broad.expires;
    scope = broad.scope;
  }
  return { access, refresh, expires, ...scope === undefined ? {} : { scope }, oauthClient: "unified" };
}
async function fetchUserInfo(deps, access, signal) {
  const info = await requestJSON(deps, "UserInfo", deps.userInfoURL, {
    method: "GET",
    headers: { Authorization: `Bearer ${access}` }
  }, signal);
  const email = asText2(info.email).toLowerCase();
  if (!email || info.verified_email === false) {
    throw new OAuthRequestError("denied", "UserInfo did not provide a verified account email.");
  }
  return email;
}
function codeAssistBase(deps, endpoint) {
  return `${(endpoint?.trim() || deps.ccpaBase).replace(/\/+$/, "")}/${CCPA_API_VERSION}`;
}
function projectIdOf(value) {
  return asText2(value) || asText2(asRecord3(value)?.id);
}
async function loadCodeAssist(deps, access, project, signal, metadata, endpoint) {
  const headers = { Authorization: `Bearer ${access}`, "Content-Type": "application/json" };
  const base = endpoint?.trim() || deps.ccpaBase;
  if (metadata?.[OAUTH_CLIENT_METADATA_KEY] === "unified" && validCloudCodeEndpoint(base))
    headers[ACCOUNT_TRACK_HEADER] = accountTrackOf(metadata);
  const raw = await requestJSON(deps, "Project discovery", `${codeAssistBase(deps, endpoint)}:loadCodeAssist`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      metadata: { ideType: "ANTIGRAVITY" },
      mode: "FULL_ELIGIBILITY_CHECK",
      ...project ? { cloudaicompanionProject: project } : {}
    })
  }, signal);
  return {
    raw,
    projectId: projectIdOf(raw.cloudaicompanionProject),
    paidTier: asText2(asRecord3(raw.paidTier)?.id),
    currentTier: asText2(asRecord3(raw.currentTier)?.id)
  };
}
async function onboardUser(deps, access, tierId, signal, metadata, endpoint) {
  const dynamicEndpoint = validCloudCodeEndpoint(endpoint || "");
  const dailyEndpoint = validCloudCodeEndpoint(deps.ccpaBase);
  const bases = dynamicEndpoint && dynamicEndpoint !== dailyEndpoint ? [codeAssistBase(deps, dynamicEndpoint), codeAssistBase(deps, dailyEndpoint)] : [codeAssistBase(deps, dynamicEndpoint || dailyEndpoint)];
  const authorization = { Authorization: `Bearer ${access}` };
  if (metadata?.[OAUTH_CLIENT_METADATA_KEY] === "unified" && validCloudCodeEndpoint(endpoint || deps.ccpaBase)) {
    authorization[ACCOUNT_TRACK_HEADER] = accountTrackOf(metadata);
  }
  let base = bases[0];
  let operation;
  try {
    operation = await requestJSON(deps, "Project onboarding", `${base}:onboardUser`, {
      method: "POST",
      headers: { ...authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ tierId, metadata: { ideType: "ANTIGRAVITY" } })
    }, signal);
  } catch (error) {
    const unsupported = error instanceof OAuthRequestError && [error.status, error.responseCode].some((status) => [404, 405, 501].includes(status ?? 0));
    if (!unsupported || bases.length < 2)
      throw error;
    base = bases[1];
    operation = await requestJSON(deps, "Project onboarding", `${base}:onboardUser`, {
      method: "POST",
      headers: { ...authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ tierId, metadata: { ideType: "ANTIGRAVITY" } })
    }, signal);
  }
  const name = asText2(operation.name);
  for (let attempts = 0;operation.done !== true && attempts < 30; attempts++) {
    if (!/^operations\/[\w-]+(?:\/[\w-]+)*$/.test(name)) {
      throw new OAuthRequestError("invalid_response", "Project onboarding returned an invalid operation name.");
    }
    try {
      await sleep2(1000, undefined, { signal });
    } catch {
      requireActive2(signal);
      throw new OAuthRequestError("transient", "Project onboarding polling was interrupted.");
    }
    operation = await requestJSON(deps, "Project onboarding", `${base}/${name}`, { method: "GET", headers: authorization }, signal);
  }
  if (operation.done !== true)
    throw new OAuthRequestError("transient", "Project onboarding did not complete in time.");
  const projectId = projectIdOf(asRecord3(operation.response)?.cloudaicompanionProject);
  if (!projectId)
    throw new OAuthRequestError("denied", "Project onboarding did not grant an account project.");
  return projectId;
}
var loginMetadataID = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
var knownTierDenials = new Set([
  "DASHER_USER",
  "INELIGIBLE_ACCOUNT",
  "NON_USER_ACCOUNT",
  "RESTRICTED_AGE",
  "RESTRICTED_NETWORK",
  "UNKNOWN_LOCATION",
  "UNSUPPORTED_CLIENT",
  "UNSUPPORTED_LOCATION",
  "VALIDATION_REQUIRED"
]);
function loginDenied() {
  return new OAuthRequestError("denied", "Project or account eligibility verification failed.");
}
function requireLoginProject(projectId) {
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) || ["default-cli-project", "outside-of-project", "agy-sobi-project"].includes(projectId))
    throw loginDenied();
}
function loginTier(raw, ...keys) {
  for (const key of keys) {
    const id = asRecord3(raw[key])?.id;
    if (typeof id === "string" && loginMetadataID.test(id))
      return id;
  }
  return "";
}
function selectedLoginTier(raw) {
  const tier = loginTier(raw, "paidTier", "paid_tier") || loginTier(raw, "currentTier", "current_tier");
  if (tier)
    return tier;
  for (const key of ["allowedTiers", "allowed_tiers"]) {
    const tiers = raw[key];
    if (!Array.isArray(tiers))
      continue;
    for (const entry of tiers) {
      const item = asRecord3(entry);
      if ((item?.isDefault === true || item?.is_default === true) && typeof item.id === "string" && loginMetadataID.test(item.id))
        return item.id;
    }
  }
  return "";
}
function validateLoginEligibility(raw, selected) {
  if (raw.projectValidationError != null || raw.project_validation_error != null)
    throw loginDenied();
  for (const key of ["ineligibleTiers", "ineligible_tiers"]) {
    if (!Object.hasOwn(raw, key))
      continue;
    const tiers = raw[key];
    if (!Array.isArray(tiers))
      throw loginDenied();
    for (const entry of tiers) {
      const item = asRecord3(entry);
      let id = "";
      for (const field of ["tierId", "tier_id"]) {
        if (!item || !Object.hasOwn(item, field))
          continue;
        const value = item[field];
        if (typeof value !== "string" || !loginMetadataID.test(value) || id && id !== value)
          throw loginDenied();
        id = value;
      }
      if (!selected || !id || id.toLowerCase() === selected.toLowerCase())
        throw loginDenied();
      let reason = "";
      for (const field of ["reasonCode", "reason_code"]) {
        if (!item || !Object.hasOwn(item, field))
          continue;
        const value = item[field];
        if (typeof value !== "string" || !knownTierDenials.has(value) || reason && reason !== value)
          throw loginDenied();
        reason = value;
      }
      if (!reason)
        throw loginDenied();
    }
  }
}
async function fetchLoginProject(deps, access, signal, metadata) {
  const first = await loadCodeAssist(deps, access, undefined, signal, metadata);
  const tier = selectedLoginTier(first.raw);
  validateLoginEligibility(first.raw, tier);
  const project = { projectId: first.projectId, paidTier: loginTier(first.raw, "paidTier", "paid_tier"), currentTier: loginTier(first.raw, "currentTier", "current_tier") };
  if (!project.projectId) {
    if (!tier)
      throw loginDenied();
    const endpoint = validCloudCodeEndpoint(asText2(first.raw.endpointUrl) || asText2(first.raw.endpoint_url));
    project.projectId = await onboardUser(deps, access, tier, signal, metadata, endpoint);
    requireLoginProject(project.projectId);
    return project;
  }
  requireLoginProject(project.projectId);
  if (project.paidTier)
    return project;
  const second = await loadCodeAssist(deps, access, project.projectId, signal, metadata);
  const secondTier = selectedLoginTier(second.raw) || tier;
  if (secondTier !== tier)
    validateLoginEligibility(first.raw, secondTier);
  validateLoginEligibility(second.raw, secondTier);
  if (second.projectId && second.projectId !== project.projectId)
    throw loginDenied();
  return {
    projectId: project.projectId,
    paidTier: loginTier(second.raw, "paidTier", "paid_tier"),
    currentTier: loginTier(second.raw, "currentTier", "current_tier") || project.currentTier
  };
}
function validCloudCodeEndpoint(raw) {
  const value = raw.trim().replace(/\/+$/, "");
  if (!value)
    return "";
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase();
    const trusted = host === "cloudcode-pa.googleapis.com" || host.endsWith("-cloudcode-pa.googleapis.com") || host.endsWith(".cloudcode-pa.googleapis.com") || host.endsWith("-cloudcode-pa.sandbox.googleapis.com") || host.endsWith(".cloudcode-pa.sandbox.googleapis.com");
    if (url.protocol !== "https:" || !trusted || url.port && url.port !== "443" || url.username || url.href.includes("@") || url.search || url.hash || url.pathname !== "/")
      return "";
    return url.origin;
  } catch {
    return "";
  }
}
function accountTrackOf(metadata) {
  return metadata.account_track === "business" ? "business" : ACCOUNT_TRACK_CONSUMER;
}
function loginResult(tokens, accountId, project, oauthClient, extra = {}) {
  return {
    type: "oauth",
    access: tokens.access,
    expires: tokens.expires,
    refresh: packRefresh(tokens.refresh, project.projectId),
    accountId,
    metadata: { email: accountId, ...project, ...oauthClient ? { [OAUTH_CLIENT_METADATA_KEY]: oauthClient } : {}, ...extra }
  };
}
function bindLoopback(server, port) {
  return new Promise((resolve, reject) => {
    function onError(error) {
      server.off("listening", onListening);
      reject(error);
    }
    function onListening() {
      server.off("error", onError);
      const address = server.address();
      if (address && typeof address !== "string")
        resolve(address.port);
      else
        reject(new Error);
    }
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}
function loopbackReply(response, status, message) {
  response.writeHead(status, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    Connection: "close",
    ...status === 405 ? { Allow: "GET" } : {}
  });
  response.end(message);
}
async function startLoopbackSignIn(deps, _inputs, { signal, timeoutMs = 300000 } = {}) {
  requireActive2(signal);
  requireClientId(deps);
  const { state, verifier, challenge } = generatePKCE();
  const deadline = AbortSignal.timeout(timeoutMs);
  const sessionSignal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  const cancelled = () => ({
    type: "failed",
    error: deadline.aborted ? "OAuth sign-in timed out." : "OAuth sign-in was cancelled."
  });
  let delivered = false;
  let resolveDelivery;
  const delivery = new Promise((resolve) => {
    resolveDelivery = resolve;
  });
  const stopWaiting = () => finish(cancelled());
  const server = createServer((request, response) => {
    const target = request.url ?? "";
    if (target.split("?", 1)[0] !== OAUTH_CALLBACK_PATH)
      return loopbackReply(response, 404, "Not found.");
    if (request.method !== "GET")
      return loopbackReply(response, 405, "Only GET is accepted.");
    if (delivered || sessionSignal.aborted)
      return loopbackReply(response, 410, "This sign-in is closed.");
    const query = new URLSearchParams(target.slice(OAUTH_CALLBACK_PATH.length + 1));
    const states = query.getAll("state");
    if (states.length !== 1 || states[0] !== state)
      return loopbackReply(response, 400, "Invalid OAuth state.");
    const codes = query.getAll("code");
    const errors = query.getAll("error");
    const code = codes[0];
    const denied = errors.length === 1 && !!errors[0] && codes.length === 0;
    if (!denied && (codes.length !== 1 || !code || errors.length)) {
      return loopbackReply(response, 400, "Invalid OAuth callback.");
    }
    finish(denied ? { type: "failed", error: "OAuth authorization was denied." } : { code }, response);
    loopbackReply(response, 200, "OAuth callback received. Return to Magpie to continue.");
  });
  function finish(result, response) {
    if (delivered)
      return;
    delivered = true;
    sessionSignal.removeEventListener("abort", stopWaiting);
    server.close();
    if (response)
      response.once("close", () => server.closeAllConnections());
    else
      server.closeAllConnections();
    resolveDelivery(result);
  }
  let redirectURI;
  let url;
  try {
    let port;
    try {
      port = await bindLoopback(server, OAUTH_CALLBACK_PORT);
    } catch (error) {
      if (asRecord3(error)?.code !== "EADDRINUSE")
        throw error;
      port = await bindLoopback(server, 0);
    }
    if (sessionSignal.aborted)
      throw new OAuthRequestError("aborted", cancelled().error);
    redirectURI = `http://localhost:${port}${OAUTH_CALLBACK_PATH}`;
    url = _inputs?.oauth_client?.trim().toLowerCase() === "consumer" ? buildOAuthURL(deps, deps.oauthClientId, SCOPES.join(" "), state, redirectURI, challenge) : buildUnifiedAuthURL(deps, state, redirectURI, challenge);
    sessionSignal.addEventListener("abort", stopWaiting, { once: true });
  } catch (error) {
    if (server.listening)
      finish(cancelled());
    if (error instanceof OAuthRequestError)
      throw error;
    throw new OAuthRequestError("transient", "Could not start the OAuth loopback listener.");
  }
  async function complete(callbackSignal) {
    const requestSignal = callbackSignal ? AbortSignal.any([sessionSignal, callbackSignal]) : sessionSignal;
    if (requestSignal.aborted)
      stopWaiting();
    else
      callbackSignal?.addEventListener("abort", stopWaiting, { once: true });
    let verifiedAccount = "";
    try {
      const result = await delivery;
      if (requestSignal.aborted)
        return cancelled();
      if ("type" in result)
        return result;
      const unified = _inputs?.oauth_client?.trim().toLowerCase() !== "consumer";
      const tokens = unified ? await exchangeUnifiedCode(deps, result.code, redirectURI, verifier, requestSignal) : await exchangeCode(deps, result.code, redirectURI, verifier, requestSignal);
      const accountId = await fetchUserInfo(deps, tokens.access, requestSignal);
      verifiedAccount = accountId;
      await assertAccountActive(deps, accountId);
      const tokenScope = tokens.scope ?? "";
      const metadata = unified ? {
        [OAUTH_CLIENT_METADATA_KEY]: "unified",
        ...tokenScope ? { scope: tokenScope, aicode_scope_granted: tokenScope.split(/\s+/).includes("https://www.googleapis.com/auth/aicode") } : {},
        ...!tokenScope.split(/\s+/).includes("https://www.googleapis.com/auth/aicode") && tokenScope ? { account_track: "business" } : {}
      } : undefined;
      const project = await fetchLoginProject(deps, tokens.access, requestSignal, metadata);
      requireActive2(requestSignal);
      return loginResult(tokens, accountId, project, unified ? "unified" : undefined, metadata ?? {});
    } catch (error) {
      if (verifiedAccount && error instanceof OAuthRequestError && error.stopReason) {
        await recordAccountDenial(deps, verifiedAccount, error.status ?? 403, JSON.stringify({ error: { details: [{
          "@type": "type.googleapis.com/google.rpc.ErrorInfo",
          reason: error.stopReason
        }] } })).catch(() => {});
      }
      if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError)
        return { type: "failed", error: error.message };
      return requestSignal.aborted ? cancelled() : authFailure(error, "OAuth sign-in failed.");
    } finally {
      callbackSignal?.removeEventListener("abort", stopWaiting);
    }
  }
  let completion;
  return {
    url,
    method: "auto",
    instructions: "Sign in in your browser. If it cannot reach Magpie, paste the callback URL into Magpie.",
    callback: (_input, options) => completion ??= complete(options?.signal)
  };
}

// src/auth/json-import.ts
function parseOAuthJSON(text) {
  let data;
  try {
    data = asRecord3(JSON.parse(text));
  } catch {
    return { ok: false, error: "not JSON" };
  }
  const { refreshToken, projectId } = splitRefresh(asText2(data?.refresh));
  const raw = asText2(data?.refresh_token);
  const refresh = raw || refreshToken.trim();
  if (!refresh)
    return { ok: false, error: "no refresh token" };
  if (refresh.includes("|") || raw && refreshToken && raw !== refreshToken) {
    return { ok: false, error: "conflicting or invalid refresh token fields" };
  }
  const email = asText2(data?.email).toLowerCase();
  const accountId = asText2(data?.accountId).toLowerCase();
  if (email && accountId && email !== accountId)
    return { ok: false, error: "conflicting account identities" };
  const expires = data?.expires;
  const expirationMs = typeof expires === "number" && expires > 0 ? expires * (expires < 100000000000 ? 1000 : 1) : Date.parse(asText2(data?.expired));
  const currentTier = asText2(data?.currentTier) || asText2(data?.current_tier);
  return { ok: true, value: {
    refresh,
    access: asText2(data?.access_token) || asText2(data?.access),
    expires: Number.isFinite(expirationMs) ? expirationMs : 0,
    accountId: accountId || email,
    projectId: asText2(data?.project_id) || asText2(data?.projectId) || asText2(data?.project) || projectId.trim(),
    paidTier: asText2(data?.paidTier) || asText2(data?.paid_tier),
    ...currentTier ? { currentTier } : {}
  } };
}
async function completeImport(deps, imported, { signal } = {}) {
  let verifiedAccount = "";
  try {
    const tokens = await refreshTokens(deps, imported.refresh, { signal });
    const accountId = await fetchUserInfo(deps, tokens.access, signal);
    verifiedAccount = accountId;
    if (imported.accountId && imported.accountId.trim().toLowerCase() !== accountId) {
      return { type: "failed", error: "The supplied account identity does not match UserInfo." };
    }
    await assertAccountActive(deps, accountId);
    const project = await fetchLoginProject(deps, tokens.access, signal);
    if (imported.projectId && imported.projectId !== project.projectId) {
      return { type: "failed", error: "The supplied project does not match the verified account project." };
    }
    requireActive2(signal);
    return loginResult(tokens, accountId, project);
  } catch (error) {
    if (verifiedAccount && error instanceof OAuthRequestError && error.stopReason) {
      await recordAccountDenial(deps, verifiedAccount, error.status ?? 403, JSON.stringify({ error: { details: [{
        "@type": "type.googleapis.com/google.rpc.ErrorInfo",
        reason: error.stopReason
      }] } })).catch(() => {});
    }
    if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError)
      return { type: "failed", error: error.message };
    return authFailure(error, "OAuth import failed.");
  }
}

// src/auth/methods.ts
function hostResult(result) {
  return result.type === "oauth" ? { ...result, type: "success" } : result;
}
function buildAuthHook(deps, _magpie) {
  async function importText(text, options) {
    const parsed = parseOAuthJSON(text);
    return parsed.ok ? hostResult(await completeImport(deps, parsed.value, options)) : { type: "failed", error: parsed.error };
  }
  return {
    provider: PROVIDER_ID,
    keepAlive: false,
    same: (first, second) => {
      const firstId = first?.accountId;
      const secondId = second?.accountId;
      return firstId && secondId ? firstId.toLowerCase() === secondId.toLowerCase() : undefined;
    },
    methods: [
      {
        type: "oauth",
        label: "Browser sign-in",
        labels: { zh: "\u6D4F\u89C8\u5668\u767B\u5F55", "zh-TW": "\u700F\u89BD\u5668\u767B\u5165" },
        authorize: async (inputs, options) => {
          try {
            const session = await startLoopbackSignIn(deps, inputs, options);
            return { ...session, callback: async (_input, options) => hostResult(await session.callback(undefined, options)) };
          } catch (error) {
            return authFailure(error, "Could not start OAuth sign-in.");
          }
        }
      },
      {
        type: "api",
        keyless: true,
        label: "Paste OAuth JSON",
        labels: { zh: "\u7C98\u8D34 OAuth JSON", "zh-TW": "\u8CBC\u4E0A OAuth JSON" },
        prompts: [{
          type: "password",
          key: "json",
          message: "Paste the OAuth JSON",
          validate: (value) => parseOAuthJSON(value).ok ? undefined : "Not a readable OAuth JSON"
        }],
        authorize: (inputs, options) => importText(inputs?.json ?? "", options)
      }
    ],
    import: async (texts, options) => {
      const results = [];
      for (const text of texts)
        results.push(await importText(text, options));
      return results;
    },
    importFrom: "Choose a JSON file with an OAuth refresh token issued to your configured client.",
    importFroms: {
      zh: "\u9009\u62E9\u5305\u542B\u7531\u5F53\u524D\u914D\u7F6E\u7684\u5BA2\u6237\u7AEF\u7B7E\u53D1\u7684 OAuth \u5237\u65B0\u4EE4\u724C\u7684 JSON \u6587\u4EF6\u3002",
      "zh-TW": "\u9078\u64C7\u5305\u542B\u7531\u76EE\u524D\u8A2D\u5B9A\u7684\u7528\u6236\u7AEF\u7C3D\u767C\u7684 OAuth \u91CD\u65B0\u6574\u7406\u6B0A\u6756\u7684 JSON \u6A94\u6848\u3002"
    }
  };
}

// src/models/discovery.ts
var maxBodyBytes = 8 * 1024 * 1024;
var localProjectIDs = new Set(["outside-of-project", "default-cli-project", "agy-sobi-project"]);
var aicodeThinking = ["", "MINIMAL", "LOW", "MEDIUM", "HIGH", "EXTRA_HIGH", "XHIGH"];
var ccpaThinking = ["", "low", "medium", "high", "minimal", "xhigh", "max", "xhigh"];
var aicodeFeatures = [
  "",
  "IMAGE_INPUT",
  "IMAGE_OUTPUT",
  "JSON_SCHEMA_OUTPUT",
  "BROWSE_AS_A_TOOL",
  "SEARCH_AS_A_TOOL",
  "TOP_P",
  "AUDIO_INPUT",
  "AUDIO_OUTPUT",
  "CODE_EXECUTION",
  "FUNCTION_CALLING",
  "THINKING",
  "THINKING_LEVEL",
  "VIDEO_INPUT",
  "DOCUMENT_INPUT"
];
var unavailableRouteBodies = new Map([
  [404, ["", "not found", "404 page not found"]],
  [405, ["", "method not allowed"]],
  [501, ["", "not implemented"]]
]);

class CatalogRequestError extends Error {
  routeUnavailable;
  constructor(message, routeUnavailable = false) {
    super(message);
    this.routeUnavailable = routeUnavailable;
    this.name = "CatalogRequestError";
  }
}
function invalidResponse(service) {
  return new CatalogRequestError(`${service} returned an invalid catalog response.`);
}
async function readBody(response, service, signal) {
  const oversized = () => new CatalogRequestError(`${service} response exceeds 8 MiB.`);
  if (Number(response.headers.get("content-length")) > maxBodyBytes) {
    response.body?.cancel().catch(() => {});
    throw oversized();
  }
  if (!response.body)
    return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const parts = [];
  let bytes = 0;
  let finished = false;
  try {
    for (;; ) {
      requireActive2(signal);
      const { value, done } = await reader.read();
      if (done) {
        finished = true;
        parts.push(decoder.decode());
        return parts.join("");
      }
      bytes += value.byteLength;
      if (bytes > maxBodyBytes)
        throw oversized();
      parts.push(decoder.decode(value, { stream: true }));
    }
  } catch (error) {
    requireActive2(signal);
    if (error instanceof CatalogRequestError)
      throw error;
    throw invalidResponse(service);
  } finally {
    if (!finished)
      reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
async function requestCatalog(deps, service, url, token, init, signal, accountId) {
  requireActive2(signal);
  if (accountId)
    await assertAccountActive(deps, accountId);
  requireActive2(signal);
  let response;
  try {
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${token}`);
    headers.set("User-Agent", deps.userAgent);
    headers.set("Accept", "application/json");
    response = await deps.fetch(url, { ...init, headers, signal, redirect: "manual" });
  } catch {
    requireActive2(signal);
    throw new CatalogRequestError(`${service} could not be reached.`);
  }
  const { status } = response;
  const body = await readBody(response, service, signal);
  requireActive2(signal);
  if (accountId) {
    await recordAccountDenial(deps, accountId, status, body);
    await assertAccountActive(deps, accountId);
  }
  if (response.redirected || response.headers.has("WWW-Authenticate") || !response.ok && !unavailableRouteBodies.has(status)) {
    throw new CatalogRequestError(`${service} failed (HTTP ${status}).`);
  }
  if (!response.ok) {
    const unavailable = unavailableRouteBodies.get(status)?.includes(body.trim().toLowerCase()) === true;
    throw new CatalogRequestError(`${service} failed (HTTP ${status}).`, unavailable);
  }
  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw invalidResponse(service);
  }
  const record = asRecord3(parsed);
  if (!record)
    throw invalidResponse(service);
  if (record.error != null || asRecord3(record.response)?.error != null)
    throw new CatalogRequestError(`${service} returned an upstream error.`);
  return record;
}
function snakeCase(key) {
  return key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}
function field2(record, key) {
  return record?.[key] ?? record?.[snakeCase(key)];
}
function list(value, service) {
  if (value == null)
    return [];
  if (!Array.isArray(value))
    throw invalidResponse(service);
  return value;
}
function textList(value) {
  return Array.isArray(value) ? value.map(asText2).filter(Boolean) : [];
}
function int32(value) {
  const integer = typeof value === "number" ? value : /^-?\d+$/.test(asText2(value)) ? Number(value) : NaN;
  return Number.isInteger(integer) && integer >= -2147483648 && integer <= 2147483647 ? integer : null;
}
function limit(value) {
  return Math.max(int32(value) ?? 0, 0);
}
function enumName2(value, table) {
  const number = int32(value);
  return number === null ? asText2(value) : table[number] ?? "";
}
function enumList(value, table) {
  return Array.isArray(value) ? value.map((entry) => enumName2(entry, table)).filter(Boolean) : [];
}
function unavailable(record) {
  const flagged = (key, allowed) => [key, snakeCase(key)].some((name) => record[name] != null && record[name] !== allowed);
  const visibility = asText2(record.visibility).toUpperCase();
  return ["disabled", "unavailable", "isInternal", "internal", "internalOnly"].some((key) => flagged(key, false)) || ["authorized", "available", "enabled", "isEnabled", "public", "isPublic"].some((key) => flagged(key, true)) || visibility !== "" && visibility !== "PUBLIC" && visibility !== "AUTHORIZED";
}
function projectOf2(value) {
  const project = value.trim();
  return localProjectIDs.has(project.toLowerCase()) ? "" : project;
}
function aicodeGet(deps, operation, token, project, signal, accountId) {
  const headers = {};
  const quotaProject = userProjectHeaderOf(project);
  if (quotaProject)
    headers["X-Goog-User-Project"] = quotaProject;
  return requestCatalog(deps, `AICode ${operation}`, `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}:${operation}`, token, { method: "GET", headers }, signal, accountId);
}
async function fetchAICodeLicenses(deps, token, quotaProject, signal, accountId) {
  const data = await aicodeGet(deps, "fetchLicenses", token, quotaProject, signal, accountId);
  const tiers = list(data.licenses, "AICode fetchLicenses").map((item) => {
    const license = asRecord3(item);
    if (!license)
      throw invalidResponse("AICode fetchLicenses");
    return asText2(field2(license, "userTier"));
  });
  return { userTier: tiers.find(Boolean) || asText2(field2(data, "userTier")) };
}
function searchCapability(data) {
  const value = field2(data, "supportsWebSearch") ?? data.searches;
  return typeof value === "boolean" ? { searches: value } : {};
}
function parseAICodeModel(data) {
  const name = asText2(data.name) || asText2(field2(data, "modelName"));
  const generation = asRecord3(field2(data, "generationConfig"));
  const thinking = asRecord3(field2(generation, "thinkingConfig")) ?? generation;
  const includeThoughts = field2(thinking, "includeThoughts");
  return {
    ...searchCapability(data),
    modelId: normalizeModelID(asText2(field2(data, "modelId")) || name),
    name,
    displayName: asText2(field2(data, "displayName")),
    baseModelId: asText2(field2(data, "baseModelId")),
    clientModelEnumName: asText2(field2(data, "clientModelEnumName")),
    inputTokenLimit: limit(field2(data, "inputTokenLimit")),
    outputTokenLimit: limit(field2(data, "outputTokenLimit")),
    supportedThinkingLevels: enumList(field2(data, "supportedThinkingLevels"), aicodeThinking),
    supportedFeatures: enumList(field2(data, "supportedFeatures"), aicodeFeatures),
    modalitiesInput: [...textList(field2(data, "modalitiesInput")), ...textList(field2(data, "agySupportedMimeTypes"))],
    modalitiesOutput: textList(field2(data, "modalitiesOutput")),
    disabled: data.disabled === true,
    unavailable: unavailable(data),
    supportsAdaptiveThinking: field2(data, "supportsAdaptiveThinking") === true,
    generationConfig: generation ? {
      maxOutputTokens: limit(field2(generation, "maxOutputTokens")),
      thinkingLevel: enumName2(field2(thinking, "thinkingLevel"), aicodeThinking),
      thinkingBudget: int32(field2(thinking, "thinkingBudget")),
      includeThoughts: typeof includeThoughts === "boolean" ? includeThoughts : null
    } : null
  };
}
function parseAliases(data, blocked) {
  const reroutes = new Map;
  const reserved = new Set;
  const deprecatedEnums = new Map;
  const add = (key, target, modelEnum = "") => {
    const alias = normalizeModelID(key);
    const id = normalizeModelID(target);
    if (!alias || !id || alias === id || blocked.has(alias))
      return;
    if (blocked.has(id)) {
      reserved.add(alias);
      return;
    }
    reroutes.set(alias, id);
    if (modelEnum)
      deprecatedEnums.set(alias, modelEnum);
  };
  for (const [alias, target] of Object.entries(asRecord3(field2(data, "deprecatedModelReroutes")) ?? {}))
    add(alias, asText2(target));
  for (const [alias, value] of Object.entries(asRecord3(field2(data, "deprecatedModelIds")) ?? {})) {
    const entry = asRecord3(value);
    add(alias, asText2(field2(entry, "newModelId")), asText2(field2(entry, "newModelEnum")));
  }
  return {
    ...reserved.size ? { reservedAliases: [...reserved, ...reroutes.keys()] } : {},
    ...reroutes.size ? { reroutes: Object.fromEntries(reroutes) } : {},
    ...deprecatedEnums.size ? { deprecatedEnums: Object.fromEntries(deprecatedEnums) } : {}
  };
}
async function loadAICodeConfig(deps, token, quotaProject, signal, checkLogin, accountId) {
  const data = await aicodeGet(deps, "fetchConfig", token, quotaProject, signal, accountId);
  const modelList = field2(data, "availableModels");
  const experienceList = field2(data, "availableExperiences");
  if (modelList == null && experienceList == null)
    throw invalidResponse("AICode fetchConfig");
  const models = list(modelList, "AICode fetchConfig").map((item) => {
    const model = asRecord3(item);
    if (!model)
      throw invalidResponse("AICode fetchConfig");
    return parseAICodeModel(model);
  });
  const experienceRows = list(experienceList, "AICode fetchConfig").map((item) => {
    const experience = asRecord3(item);
    if (!experience)
      throw invalidResponse("AICode fetchConfig");
    const surface = asRecord3(field2(experience, "surfaceConfig"));
    const details = asRecord3(experience.model);
    const name = asText2(experience.name);
    const disabled = unavailable(experience) || surface !== undefined && unavailable(surface);
    if (!details)
      return { name, disabled, model: undefined };
    const model = parseAICodeModel(details);
    model.clientModelEnumName = asText2(field2(surface, "clientModelEnumName")) || asText2(field2(experience, "clientModelEnumName")) || model.clientModelEnumName;
    model.unavailable ||= disabled;
    models.push(model);
    return { name, disabled: model.disabled || model.unavailable, model };
  });
  const enabled = new Set(enabledAICodeModels(models).map(aicodeModelID));
  const blocked = new Set(models.map(aicodeModelID).filter((id) => id && !enabled.has(id)));
  const disabledExperiences = new Set(experienceRows.filter(({ disabled }) => disabled).map(({ name }) => name));
  const experiences = new Map;
  const setExperience = (key, name) => {
    const id = normalizeModelID(key);
    if (id && name && !blocked.has(id) && !disabledExperiences.has(name) && !experiences.has(id))
      experiences.set(id, name);
  };
  const experienceKeys = [
    aicodeModelID,
    (model) => model.name,
    (model) => model.baseModelId,
    (model) => model.clientModelEnumName
  ];
  for (const keyOf of experienceKeys) {
    for (const { name, disabled, model } of experienceRows) {
      if (model && !disabled && enabled.has(aicodeModelID(model)))
        setExperience(keyOf(model), name);
    }
  }
  for (const [id, name] of Object.entries(asRecord3(field2(data, "modelToExperience")) ?? {}))
    setExperience(id, asText2(name));
  let userTier = asText2(field2(data, "userTier"));
  let paidTierVerified = false;
  if (enabled.size) {
    await checkLogin?.();
    const licensedTier = (await fetchAICodeLicenses(deps, token, quotaProject, signal, accountId)).userTier;
    userTier = licensedTier || userTier;
    paidTierVerified = paidTier(licensedTier);
  }
  return { models, experiences: Object.fromEntries(experiences), userTier, paidTierVerified, ...parseAliases(data, blocked) };
}
async function fetchCCPAAvailableModels(deps, token, project, signal, accountId) {
  const service = "CCPA fetchAvailableModels";
  const projectID = projectOf2(project);
  const data = await requestCatalog(deps, service, `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}:fetchAvailableModels`, token, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(projectID ? { project: projectID } : {})
  }, signal, accountId);
  const wireModels = asRecord3(data.models);
  if (!wireModels)
    throw invalidResponse(service);
  const entries = new Map;
  for (const [key, value] of Object.entries(wireModels)) {
    const id = normalizeModelID(key);
    const entry = asRecord3(value);
    if (!id || !entry || entries.get(id)?.unavailable)
      continue;
    const mimeTypes = asRecord3(field2(entry, "supportedMimeTypes")) ?? {};
    const wireLevel = field2(entry, "thinkingLevel");
    const thinkingLevel = normalizeThinkingLevel(int32(wireLevel) === 100 ? "xhigh" : enumName2(wireLevel, ccpaThinking));
    entries.set(id, {
      ...searchCapability(entry),
      displayName: asText2(field2(entry, "displayName")),
      description: asText2(entry.description),
      inputTokenLimit: limit(field2(entry, "maxTokens") ?? field2(entry, "inputTokenLimit")),
      outputTokenLimit: limit(field2(entry, "maxOutputTokens") ?? field2(entry, "outputTokenLimit")),
      thinkingLevels: [...new Set([...enumList(field2(entry, "thinkingLevels"), ccpaThinking).map(normalizeThinkingLevel), thinkingLevel].filter(Boolean))],
      supportsAdaptiveThinking: field2(entry, "supportsAdaptiveThinking") === true,
      unavailable: unavailable(entry),
      enumName: asText2(entry.model) || asText2(field2(entry, "enumName")),
      inputModalities: [...new Set([
        ...Object.keys(mimeTypes).filter((mime) => mimeTypes[mime] === true).map(normalizeModality).filter(Boolean),
        ...textList(field2(entry, "inputModalities"))
      ])],
      outputModalities: textList(field2(entry, "outputModalities"))
    });
  }
  const blocked = new Set([...entries].filter(([, entry]) => entry.unavailable).map(([id]) => id));
  const thinkingGroups = new Map;
  for (const [key, entry] of Object.entries(asRecord3(field2(data, "groupedModels")) ?? {})) {
    const id = normalizeModelID(key);
    const levels = field2(asRecord3(entry), "supportedThinkingLevels");
    if (!id || !Array.isArray(levels))
      continue;
    thinkingGroups.set(id, levels.map((item) => normalizeThinkingLevel(asText2(field2(asRecord3(item), "thinkingSuffix")))).filter(Boolean));
  }
  return {
    entries: Object.fromEntries(entries),
    webSearchModelIds: [...new Set(textList(field2(data, "webSearchModelIds")).map(normalizeModelID).filter((id) => id && !blocked.has(id)))],
    ...thinkingGroups.size ? { thinkingGroups: Object.fromEntries(thinkingGroups) } : {},
    ...parseAliases(data, blocked)
  };
}
var authProject = (auth) => splitRefresh(auth.refresh).projectId || asText2(auth.metadata?.projectId);
var paidTier = (value) => value.trim() !== "" && !/(?:^|[-_])free(?:[-_]|$)/i.test(value);
function aicodeOutputLimits(models) {
  const limits = new Map;
  for (const model of enabledAICodeModels(models)) {
    const id = aicodeModelID(model);
    const value = model.outputTokenLimit || model.generationConfig?.maxOutputTokens || 0;
    if (value > 0 && !limits.has(id))
      limits.set(id, value);
  }
  return Object.fromEntries(limits);
}
function familyHints(variants, entries) {
  const nativeFamilies = entries.map(([id]) => id).filter((id) => Object.hasOwn(variants, id));
  const searchDisabled = entries.filter(([, entry]) => entry.searches === false).map(([id]) => id);
  return {
    nativeFamilies,
    ...searchDisabled.length ? { searchDisabled } : {}
  };
}
async function discoverCCPAWithAccess(deps, auth, signal) {
  await assertAccountActive(deps, auth.accountId);
  const raw = await fetchCCPAAvailableModels(deps, auth.access, authProject(auth), signal, auth.accountId);
  const variantModels = variantModelsFromCCPA(raw);
  return {
    project: quotaProjectOf(auth),
    ...familyHints(variantModels, Object.entries(raw.entries)),
    models: catalogFromCCPA(raw),
    modelEnums: Object.fromEntries([
      ...Object.entries(raw.deprecatedEnums ?? {}),
      ...Object.entries(raw.entries).filter(([, entry]) => !entry.unavailable && entry.enumName).map(([id, entry]) => [id, entry.enumName])
    ]),
    reroutes: raw.reroutes ?? {},
    experiences: {},
    ...Object.keys(variantModels).length ? { variantModels } : {},
    ...raw.webSearchModelIds.length ? { webSearchModelIds: raw.webSearchModelIds } : {},
    userTier: asText2(auth.metadata?.paidTier) || asText2(auth.metadata?.currentTier),
    source: "ccpa",
    paidTierVerified: paidTier(asText2(auth.metadata?.paidTier)),
    outputLimits: Object.fromEntries(Object.entries(raw.entries).filter(([, entry]) => !entry.unavailable && entry.outputTokenLimit > 0).map(([id, entry]) => [id, entry.outputTokenLimit]))
  };
}
function aicodeCatalog(config, auth) {
  const modelEnums = new Map;
  for (const model of enabledAICodeModels(config.models)) {
    const id = aicodeModelID(model);
    if (model.clientModelEnumName && !modelEnums.has(id))
      modelEnums.set(id, model.clientModelEnumName);
  }
  const variantModels = variantModelsFromAICode(config.models, config);
  return {
    project: quotaProjectOf(auth),
    ...familyHints(variantModels, enabledAICodeModels(config.models).map((m) => [aicodeModelID(m), m])),
    models: catalogFromAICode(config.models, config.experiences, config),
    modelEnums: { ...config.deprecatedEnums, ...Object.fromEntries(modelEnums) },
    reroutes: config.reroutes ?? {},
    experiences: config.experiences,
    ...Object.keys(variantModels).length ? { variantModels } : {},
    userTier: config.userTier,
    source: "aicode",
    paidTierVerified: config.paidTierVerified,
    outputLimits: aicodeOutputLimits(config.models)
  };
}
async function discoverAICodeWithSnapshot(deps, tm, auth, accountId, signal) {
  await assertAccountActive(deps, accountId);
  const scoped = await tm.aicode(async () => auth, async () => false, accountId, { signal });
  requireActive2(signal);
  if (!scoped.ok) {
    if (scoped.reason === "cooldown" || scoped.reason === "scope-missing")
      return;
    throw new CatalogRequestError("AICode access is not available.");
  }
  try {
    const config = await loadAICodeConfig(deps, scoped.token, authProject(auth), signal, undefined, accountId);
    return aicodeCatalog(config, auth);
  } catch (error) {
    requireActive2(signal);
    if (error instanceof CatalogRequestError && error.routeUnavailable)
      return;
    throw error;
  }
}
async function discover(deps, tm, getAuth, save, accountId, { preferAICode = true, signal } = {}) {
  const changed = () => new OAuthRequestError("denied", "The stored OAuth login changed during model discovery.");
  const readVerified = async () => {
    await assertAccountActive(deps, accountId);
    const auth = await getAuth();
    if (auth.type !== "oauth" || asText2(auth.accountId).toLowerCase() !== accountId.trim().toLowerCase())
      throw changed();
    return auth;
  };
  const read = async () => {
    requireActive2(signal);
    const auth = await readVerified();
    requireActive2(signal);
    return auth;
  };
  const checkLogin = (expected) => async () => {
    const live = await read();
    if (live.access !== expected.access || live.refresh !== expected.refresh || live.expires !== expected.expires)
      throw changed();
  };
  const initiallyStored = await read();
  if (preferAICode) {
    let observed = initiallyStored;
    const scoped = await tm.aicode(async () => observed = await readVerified(), save, accountId, { signal });
    requireActive2(signal);
    if (scoped.ok) {
      const check = checkLogin(observed);
      await check();
      try {
        const config = await loadAICodeConfig(deps, scoped.token, authProject(observed), signal, check, accountId);
        await check();
        return aicodeCatalog(config, observed);
      } catch (error) {
        requireActive2(signal);
        if (!(error instanceof CatalogRequestError && error.routeUnavailable))
          throw error;
        await check();
      }
    } else if (scoped.reason !== "cooldown" && scoped.reason !== "scope-missing") {
      throw new CatalogRequestError("AICode access is not available.");
    }
  }
  const broad = await tm.broad(readVerified, save, { signal });
  const auth = await read();
  if (auth.access !== broad)
    throw changed();
  const models = await discoverCCPAWithAccess(deps, auth, signal);
  await checkLogin(auth)();
  return models;
}

// src/models/seed.ts
function seedModels() {
  const seed = (id, name, levels) => ({
    id,
    name,
    npm: "@ai-sdk/google",
    reasoning: true,
    searches: true,
    limit: { context: 1048576, output: 65536 },
    modalities: { input: ["text", "image", "audio", "video"], output: ["text"] },
    variants: Object.fromEntries(levels.map((level) => [level, { thinkingLevel: level }]))
  });
  return {
    "gemini-4-carbon": seed("gemini-4-carbon", "Gemini 4 Carbon", ["low", "medium", "high"]),
    "gemini-4-hydrogen": seed("gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "medium", "high", "xhigh"])
  };
}

// src/options.ts
var aliases2 = {
  "auto-poll-usage": "autoPollUsage",
  "use-credits-fallback": "useCreditsFallback"
};
function optionValue(magpie, key, fallback) {
  const host = magpie;
  if (typeof host?.option !== "function")
    return fallback;
  const current = host.option(PROVIDER_ID, key);
  if (typeof current === "boolean")
    return current;
  const legacy = Object.hasOwn(aliases2, key) ? host.option(PROVIDER_ID, aliases2[key]) : undefined;
  return typeof legacy === "boolean" ? legacy : fallback;
}
function optionSpecs() {
  return [{
    key: "auto-poll-usage",
    default: true,
    placement: "top",
    label: "Refresh quota automatically",
    description: "Refresh quota live when Magpie reads usage or when you press the refresh icon.",
    confirm: "Automatic checks make additional requests. Frequent quota checks may increase the risk of Google account restrictions. Enable them?",
    labels: { zh: "\u81EA\u52A8\u5237\u65B0\u989D\u5EA6", "zh-TW": "\u81EA\u52D5\u91CD\u65B0\u6574\u7406\u984D\u5EA6" },
    descriptions: {
      zh: "\u968F Magpie \u989D\u5EA6\u8BFB\u53D6\u548C\u70B9\u51FB\u5237\u65B0\u56FE\u6807\u5B9E\u65F6\u67E5\u8BE2\u989D\u5EA6\uFF1B\u5173\u95ED\u65F6\u4EC5\u8BFB\u672C\u5730\u7F13\u5B58\u5E76\u663E\u793A\u624B\u52A8\u5237\u65B0\u6309\u94AE\u3002",
      "zh-TW": "\u96A8 Magpie \u984D\u5EA6\u8B80\u53D6\u8207\u9EDE\u64CA\u91CD\u65B0\u6574\u7406\u5716\u793A\u5373\u6642\u67E5\u8A62\u984D\u5EA6\uFF1B\u95DC\u9589\u6642\u50C5\u8B80\u672C\u6A5F\u5FEB\u53D6\u4E26\u986F\u793A\u624B\u52D5\u91CD\u65B0\u6574\u7406\u6309\u9215\u3002"
    },
    confirms: {
      zh: "\u81EA\u52A8\u5237\u65B0\u4F1A\u989D\u5916\u53D1\u9001\u8BF7\u6C42\u3002\u9891\u7E41\u67E5\u8BE2\u53EF\u80FD\u589E\u52A0 Google \u8D26\u53F7\u53D7\u9650\u7684\u98CE\u9669\u3002\u8981\u5F00\u542F\u5417\uFF1F",
      "zh-TW": "\u81EA\u52D5\u91CD\u65B0\u6574\u7406\u6703\u984D\u5916\u50B3\u9001\u8ACB\u6C42\u3002\u983B\u7E41\u67E5\u8A62\u53EF\u80FD\u589E\u52A0 Google \u5E33\u865F\u53D7\u9650\u7684\u98A8\u96AA\u3002\u8981\u958B\u555F\u55CE\uFF1F"
    }
  }, {
    key: "use-credits-fallback",
    default: false,
    label: "Use AI Credits fallback",
    description: "Allow spending verified Google One AI Credits when regular quota runs out.",
    labels: { zh: "\u5141\u8BB8\u4F7F\u7528 AI \u79EF\u5206", "zh-TW": "\u5141\u8A31\u4F7F\u7528 AI \u9EDE\u6578" },
    descriptions: {
      zh: "\u5E38\u89C4\u989D\u5EA6\u8017\u5C3D\u540E\uFF0C\u5141\u8BB8\u6D88\u8017\u5DF2\u786E\u8BA4\u53EF\u7528\u7684 Google One AI \u79EF\u5206\u3002",
      "zh-TW": "\u4E00\u822C\u984D\u5EA6\u7528\u5B8C\u5F8C\uFF0C\u5141\u8A31\u4F7F\u7528\u5DF2\u78BA\u8A8D\u53EF\u7528\u7684 Google One AI \u9EDE\u6578\u3002"
    }
  }];
}

// src/quota/hooks.ts
import { isDeepStrictEqual as isDeepStrictEqual7 } from "util";

// src/quota/reset.ts
async function claimBankedReset(deps, token, quotaProject, resetId, requestId, signal, accountId) {
  if (signal?.aborted)
    return { ok: false, error: "The quota reset was cancelled before it was sent." };
  if (!resetId.trim() || !requestId.trim())
    return { ok: false, error: "A reset ID and request ID are required." };
  try {
    const body = await requestQuota(deps, token, quotaProject, signal, { resetId, requestId }, accountId);
    return { ok: true, status: parseClaimQuotaStatus(body) };
  } catch (error) {
    if (error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError)
      return { ok: false, error: error.message };
    if (error instanceof QuotaRequestError && error.refused)
      return { ok: false, error: error.message };
    const detail = error instanceof QuotaRequestError ? ` ${error.message}` : "";
    return { ok: false, uncertain: true, error: `The quota reset could not be confirmed. Refresh quota before taking another action.${detail}` };
  }
}

// src/quota/hooks.ts
class QuotaUnavailable extends QuotaRequestError {
  constructor() {
    super("AICode v1alpha is unavailable for this account \u2014 quota and resets are unavailable.");
  }
}
var changedReset = () => new QuotaRequestError("The reset card changed or expired. Read the card and confirm again.");
var busyClaim = () => new QuotaRequestError("A quota reset is already in progress for this account.");
var missingAction = (id) => new QuotaRequestError(/^[a-z0-9_-]{1,40}$/.test(id) ? `the card doesn't have the action ${id}` : "the card doesn't have the requested action");
function pollCooldownMs(minutes) {
  const configured = typeof minutes === "number" && Number.isFinite(minutes) && minutes >= 0 ? minutes : DEFAULT_POLL_COOLDOWN_MIN;
  return Math.max(MIN_POLL_COOLDOWN_MIN, configured) * 60000;
}
function quotaError(error) {
  return error instanceof QuotaRequestError || error instanceof OAuthRequestError || error instanceof AccountStoppedError || error instanceof AccountStateUnavailableError ? error.message : "Could not update quota for this account.";
}
function expired() {
  return { error: "The stored OAuth login has expired. Sign in again to see quota.", signIn: "expired", windows: [] };
}
function resetGuards(state) {
  return Array.isArray(state.quotaResetGuards) ? state.quotaResetGuards : [];
}
function appliesTo(guard, reset, now) {
  return guard.resetId === reset.resetId && !(Date.parse(guard.expireTime) <= now && Date.parse(reset.expireTime) > now);
}
function visibleQuota(state, project, now, hideResets = false, ownGuard) {
  const quota = quotaForProject(state, project);
  if (!quota)
    return;
  const blocked = resetGuards(state).filter((guard) => !isDeepStrictEqual7(guard, ownGuard));
  return { ...quota, resets: hideResets ? [] : quota.resets.filter((reset) => !blocked.some((guard) => appliesTo(guard, reset, now))) };
}
function debit(reset, guard) {
  const remainingCount = Math.min(reset.remainingCount, guard.maxRemaining);
  return { ...reset, remainingCount, claimable: reset.claimable && remainingCount > 0 };
}
function tierOf(auth) {
  const meta = asRecord3(auth?.metadata);
  return asText2(meta?.paidTier) || asText2(meta?.paid_tier) || asText2(meta?.currentTier) || asText2(meta?.current_tier);
}
function usableCachedPlan(value) {
  const trimmed = asText2(value);
  return trimmed && trimmed.length <= 64 && !/\.\s/.test(trimmed) ? trimmed : "";
}
function refreshedState(state, status, project, now, tier = "", source) {
  const quota = snapshotFromStatus(status, now);
  const guards = resetGuards(state).filter((guard) => {
    if (guard.project !== project || guard.pending || !guard.confirmed)
      return true;
    const matches = quota.resets.filter(({ resetId }) => resetId === guard.resetId);
    if (matches.length !== 1)
      return true;
    const [reset] = matches;
    const lower = reset.claimable && reset.remainingCount > 0 && reset.remainingCount <= guard.maxRemaining;
    return appliesTo(guard, reset, now) && !lower;
  });
  const confirmed = guards.filter((guard) => guard.project === project && guard.confirmed);
  const plan = quota.plan || formatPlanTier(tier) || formatPlanTier(state.model?.userTier ?? "") || usableCachedPlan(quotaForProject(state, project)?.plan);
  return {
    quota: { ...quota, project, ...source ? { source } : {}, plan, resets: quota.resets.map((reset) => {
      const guard = confirmed.find((guard) => appliesTo(guard, reset, now));
      return guard ? debit(reset, guard) : reset;
    }) },
    quotaResetGuards: guards,
    quotaPollFailedAt: undefined,
    ...status.creditsVerified === true && quota.creditsUsable && state.creditsUnavailableProject === project ? { creditsUnavailableUntil: 0, creditsUnavailableProject: undefined } : {}
  };
}
async function waitForRefresh(flight, signal) {
  requireActive2(signal);
  flight.waiters++;
  let onAbort;
  try {
    if (!signal)
      return await flight.result;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => reject(new OAuthRequestError("aborted", "The quota request was cancelled."));
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([flight.result, cancelled]);
    requireActive2(signal);
    return result;
  } finally {
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
    if (--flight.waiters === 0 && signal?.aborted)
      flight.controller.abort();
  }
}
function createQuotaHooks(deps, tm, client, settings, pollMinutes = deps.pollCooldownMinutes) {
  const { stateDir } = deps;
  const refreshes = new Map;
  const actionRefreshes = new Set;
  const claiming = new Set;
  const offers = new Map;
  const pendingManualRefreshes = new Map;
  const recentActionRefreshes = new Map;
  const actionNeedsUsageHandoff = new Map;
  const manualRefreshHandoffMs = 30000;
  const recentActionDedupMs = 1e4;
  const useAICode = () => deps.useAICode === true;
  const quotaSource = () => useAICode() ? "aicode" : "ccpa";
  const available = (state, now) => !state.accountStop && (!useAICode() || !(state.aicodeCooldownUntil > now));
  const isTransientRefreshFailure = (error) => error instanceof OAuthRequestError && error.kind === "transient" || error instanceof QuotaRequestError && !error.refused && !(error instanceof QuotaUnavailable);
  const isNetworkUnreachable = (error) => error instanceof OAuthRequestError && error.kind === "transient" && error.status === undefined && /could not be reached/i.test(error.message) || error instanceof QuotaRequestError && !error.refused && error.status === undefined && !(error instanceof QuotaUnavailable) && /could not be reached/i.test(error.message);
  const due = (state, project, now) => {
    const cached = quotaForProject(state, project);
    const cooldown = pollCooldownMs(pollMinutes);
    const failedAt = state.quotaPollFailedAt ?? -Infinity;
    if (!cached || cached.source !== quotaSource()) {
      return cooldown > 0 ? now - failedAt >= cooldown : now > failedAt;
    }
    const last = Math.max(cached.fetchedAt || -Infinity, failedAt);
    return cooldown > 0 ? now - last >= cooldown : now > last;
  };
  const noteFailure = (accountId) => updateState(stateDir, accountId, () => ({ quotaPollFailedAt: deps.now() })).catch(() => {});
  async function sessionFor(accountId, read, signal) {
    await assertAccountActive(deps, accountId);
    const { getAuth, save } = scopedHostAuth(client, accountId, { stateDir, read });
    let observed;
    const scoped = await tm.aicode(async () => observed = await getAuth(), save, accountId, { signal });
    requireActive2(signal);
    if (!scoped.ok)
      throw new QuotaUnavailable;
    return { token: scoped.token, project: quotaProjectOf(observed), tier: tierOf(observed), async verify() {
      requireActive2(signal);
      await assertAccountActive(deps, accountId);
      const current = await getAuth();
      requireActive2(signal);
      if (!isDeepStrictEqual7(current, observed))
        throw new QuotaRequestError("The stored OAuth login changed during the quota request.");
    } };
  }
  async function sessionForCCPA(accountId, read, signal) {
    await assertAccountActive(deps, accountId);
    const { getAuth, save } = scopedHostAuth(client, accountId, { stateDir, read });
    let token = await tm.broad(getAuth, save, { signal });
    let observed = await getAuth();
    requireActive2(signal);
    if (observed.access !== token)
      throw new QuotaRequestError("The stored OAuth login changed during the quota request.");
    const session = {
      token,
      project: quotaProjectOf(observed),
      tier: tierOf(observed),
      async verify() {
        requireActive2(signal);
        await assertAccountActive(deps, accountId);
        const current = await getAuth();
        requireActive2(signal);
        if (!isDeepStrictEqual7(current, observed))
          throw new QuotaRequestError("The stored OAuth login changed during the quota request.");
      },
      async retry() {
        requireActive2(signal);
        await assertAccountActive(deps, accountId);
        observed = await tm.retryBroad(observed, getAuth, save, { signal });
        requireActive2(signal);
        session.token = observed.access;
        session.project = quotaProjectOf(observed);
        session.tier = tierOf(observed);
      }
    };
    return session;
  }
  async function saveStatus(accountId, before, status, auth, source, signal) {
    await updateState(stateDir, accountId, (state) => {
      requireActive2(signal);
      if (state.accountStop)
        throw new AccountStoppedError(state.accountStop.reason);
      if (state.quotaResetRevision !== before.quotaResetRevision || !isDeepStrictEqual7(resetGuards(state), resetGuards(before))) {
        throw new QuotaRequestError("A quota reset changed during the read. Refresh quota again.");
      }
      if (state.quota?.project !== before.quota?.project && state.quota?.project !== auth.project) {
        throw new QuotaRequestError("The cached quota project changed during the read. Refresh quota again.");
      }
      return refreshedState(state, status, auth.project, deps.now(), auth.tier, source);
    });
  }
  async function fetchAndSave(accountId, auth, signal) {
    const before = await readStateForNetwork(stateDir, accountId);
    await auth.verify();
    const status = await fetchQuotaStatus(deps, auth.token, auth.project, signal, accountId);
    await auth.verify();
    await saveStatus(accountId, before, status, auth, "aicode", signal);
  }
  async function fetchAndSaveCCPA(accountId, auth, read, signal) {
    const before = await readStateForNetwork(stateDir, accountId);
    await auth.verify();
    let status;
    try {
      status = await fetchCCPAQuotaStatus(deps, auth.token, auth.project, signal, accountId, before.model);
    } catch (error) {
      if (!(error instanceof QuotaRequestError && error.status === 401))
        throw error;
      await auth.retry();
      status = await fetchCCPAQuotaStatus(deps, auth.token, auth.project, signal, accountId, before.model);
    }
    await auth.verify();
    if (settings().creditsFallback && !(before.aicodeCooldownUntil > deps.now())) {
      try {
        const aicodeAuth = await sessionFor(accountId, read, signal);
        if (aicodeAuth.project === auth.project) {
          const extras = await fetchQuotaStatus(deps, aicodeAuth.token, aicodeAuth.project, signal, accountId);
          await aicodeAuth.verify();
          status = {
            ...status,
            availableCredits: extras.availableCredits,
            creditsVerified: extras.creditsVerified,
            ...extras.summary?.bankedResets.length ? { summary: { description: "", groups: [], bankedResets: extras.summary.bankedResets } } : {}
          };
        }
      } catch (error) {
        requireActive2(signal);
        if (error instanceof AccountStoppedError)
          throw error;
      }
    }
    await saveStatus(accountId, before, status, auth, "ccpa", signal);
  }
  const projectChangedError = () => new QuotaRequestError("The quota project changed during the refresh. Refresh quota again.");
  async function executeRefresh(accountId, project, read, force, signal) {
    const state = await readStateForNetwork(stateDir, accountId);
    requireActive2(signal);
    if (state.accountStop)
      throw new AccountStoppedError(state.accountStop.reason);
    if (!available(state, deps.now()))
      throw new QuotaUnavailable;
    if (!force && (!settings().autoPollUsage || !due(state, project, deps.now())))
      return false;
    if (!force) {
      let started = false;
      await updateState(stateDir, accountId, (current) => {
        requireActive2(signal);
        const now = deps.now();
        if (!available(current, now))
          throw new QuotaUnavailable;
        if (!settings().autoPollUsage || !due(current, project, now))
          return {};
        started = true;
        return { quotaPollFailedAt: now };
      });
      if (!started)
        return false;
    }
    try {
      if (useAICode()) {
        const auth = await sessionFor(accountId, read, signal);
        if (auth.project !== project)
          throw projectChangedError();
        await fetchAndSave(accountId, auth, signal);
      } else {
        const auth = await sessionForCCPA(accountId, read, signal);
        if (auth.project !== project)
          throw projectChangedError();
        await fetchAndSaveCCPA(accountId, auth, read, signal);
      }
      return true;
    } catch (error) {
      if (!force && !signal?.aborted && !(error instanceof QuotaUnavailable))
        await noteFailure(accountId);
      throw error;
    }
  }
  async function refresh(accountId, project, read, force, signal) {
    requireActive2(signal);
    await assertAccountActive(deps, accountId);
    if (claiming.has(accountId))
      throw busyClaim();
    let flight = refreshes.get(accountId);
    if (flight && !flight.controller.signal.aborted && flight.project !== project)
      throw projectChangedError();
    if (!flight || flight.controller.signal.aborted) {
      const controller = new AbortController;
      const started = {
        controller,
        waiters: 0,
        project,
        result: Promise.resolve().then(() => executeRefresh(accountId, project, read, force, controller.signal)).finally(() => {
          if (refreshes.get(accountId) === started)
            refreshes.delete(accountId);
        })
      };
      refreshes.set(accountId, started);
      flight = started;
    }
    if (!await waitForRefresh(flight, signal) && force)
      await refresh(accountId, project, read, true, signal);
  }
  async function refreshManualAction(accountId, project, read, signal) {
    requireActive2(signal);
    await assertAccountActive(deps, accountId);
    if (claiming.has(accountId))
      throw busyClaim();
    actionRefreshes.add(accountId);
    try {
      await executeRefresh(accountId, project, read, true, signal);
    } finally {
      actionRefreshes.delete(accountId);
    }
  }
  async function useReset(accountId, project, id, read, signal) {
    await assertAccountActive(deps, accountId);
    if (claiming.has(accountId))
      throw busyClaim();
    const published = offers.get(accountId);
    if (!published?.ids.has(id))
      throw missingAction(id);
    if (published.project !== project)
      throw changedReset();
    if (refreshes.has(accountId) || actionRefreshes.has(accountId))
      throw new QuotaRequestError("Quota is being refreshed. Read the card and confirm again.");
    const select = (state, ownGuard) => {
      requireActive2(signal);
      const now = deps.now();
      if (!available(state, now) || !settings().cardActions)
        throw new QuotaUnavailable;
      if (ownGuard && !resetGuards(state).some((current) => isDeepStrictEqual7(current, ownGuard)))
        throw changedReset();
      const visible = visibleQuota(state, project, now, false, ownGuard);
      const selected = resetOffers(visible?.resets ?? [], accountId, now, published.project).find(({ action }) => action.id === id)?.reset;
      if (!selected)
        throw changedReset();
      return selected;
    };
    claiming.add(accountId);
    let unlock;
    try {
      unlock = await lockQuotaReset(stateDir, accountId);
      if (!unlock)
        throw busyClaim();
      select(await readStateForNetwork(stateDir, accountId));
      const session = await sessionFor(accountId, read, signal);
      if (session.project !== project)
        throw changedReset();
      await session.verify();
      const requestId = crypto.randomUUID();
      const reservation = {};
      await updateState(stateDir, accountId, (state) => {
        const reset = select(state);
        const guard = { project, resetId: reset.resetId, expireTime: reset.expireTime, maxRemaining: reset.remainingCount - 1, confirmed: false, pending: true };
        reservation.reset = reset;
        reservation.guard = guard;
        return { quotaResetGuards: [...resetGuards(state), guard], quotaResetRevision: (state.quotaResetRevision ?? 0) + 1 };
      });
      const { reset, guard } = reservation;
      if (!guard || !reset)
        throw changedReset();
      const updateGuard = (uncertain) => updateState(stateDir, accountId, (state) => ({
        quotaResetGuards: resetGuards(state).flatMap((current) => !isDeepStrictEqual7(current, guard) ? [current] : uncertain ? [{ ...guard, pending: undefined }] : []),
        ...uncertain ? { quotaPollFailedAt: deps.now() } : {}
      })).catch(() => {});
      try {
        await session.verify();
        if (!isDeepStrictEqual7(select(await readStateForNetwork(stateDir, accountId), guard), reset))
          throw changedReset();
      } catch (error) {
        await updateGuard(false);
        throw error;
      }
      offers.delete(accountId);
      const result = await claimBankedReset(deps, session.token, session.project, guard.resetId, requestId, signal, accountId);
      if (!result.ok) {
        await updateGuard(result.uncertain === true);
        throw new QuotaRequestError(result.error);
      }
      try {
        await updateState(stateDir, accountId, (state) => {
          const quotaResetGuards = [...resetGuards(state).filter((current) => !isDeepStrictEqual7(current, guard)), { ...guard, confirmed: true, pending: undefined }];
          const quota = quotaForProject(state, project);
          if (!quota)
            return { quotaResetGuards };
          const partial = result.status && snapshotFromStatus(result.status, deps.now());
          const resets = partial && (partial.resets.length || result.status?.summary?.emptyResetInventory) ? partial.resets : quota.resets;
          return {
            quota: {
              ...quota,
              plan: partial?.plan || quota.plan,
              windows: partial?.windows.length ? [...quota.windows.filter((window) => !window.pool || window.models.length), ...partial.windows] : quota.windows,
              resets: resets.map((item) => appliesTo(guard, item, deps.now()) ? debit(item, guard) : item)
            },
            quotaResetGuards
          };
        });
      } catch {
        return { message: "Reset card used, but the result could not be saved locally.", messages: {
          zh: "\u5DF2\u4F7F\u7528 1 \u5F20\u91CD\u7F6E\u5361\uFF0C\u4F46\u65E0\u6CD5\u4FDD\u5B58\u7ED3\u679C\u3002",
          "zh-TW": "\u5DF2\u4F7F\u7528 1 \u5F35\u91CD\u7F6E\u5361\uFF0C\u4F46\u7121\u6CD5\u5132\u5B58\u7D50\u679C\u3002"
        } };
      }
      try {
        await fetchAndSave(accountId, session, signal);
        recentActionRefreshes.set(accountId, { project, expiresAt: deps.now() + recentActionDedupMs });
      } catch {
        await noteFailure(accountId);
        return { message: "Reset card used, but quota could not be refreshed.", messages: {
          zh: "\u5DF2\u4F7F\u7528 1 \u5F20\u91CD\u7F6E\u5361\uFF0C\u4F46\u672A\u80FD\u5237\u65B0\u989D\u5EA6\u3002",
          "zh-TW": "\u5DF2\u4F7F\u7528 1 \u5F35\u91CD\u7F6E\u5361\uFF0C\u4F46\u672A\u80FD\u91CD\u65B0\u6574\u7406\u984D\u5EA6\u3002"
        } };
      }
      return { message: "Reset card used and quota refreshed", messages: { zh: "\u5DF2\u4F7F\u7528 1 \u5F20\u91CD\u7F6E\u5361\u5E76\u5237\u65B0\u989D\u5EA6", "zh-TW": "\u5DF2\u4F7F\u7528 1 \u5F35\u91CD\u7F6E\u5361\u4E26\u91CD\u65B0\u6574\u7406\u984D\u5EA6" } };
    } finally {
      if (unlock)
        await unlock().catch(() => {});
      claiming.delete(accountId);
    }
  }
  return {
    async usage(getAuth, _provider, { signal } = {}) {
      let auth;
      try {
        requireActive2(signal);
        auth = await getAuth();
        requireActive2(signal);
      } catch (error) {
        return { error: signal?.aborted ? quotaError(error) : "Could not read the stored OAuth login.", signIn: "kept", windows: [] };
      }
      const accountId = hostAccountID(auth);
      const stored = asRecord3(auth);
      if (!accountId || !splitRefresh(asText2(stored?.refresh)).refreshToken.trim()) {
        offers.delete(accountId);
        return expired();
      }
      let state = await readState(stateDir, accountId);
      let failure;
      const project = quotaProjectOf(auth);
      const now = deps.now();
      const pendingManual = pendingManualRefreshes.get(accountId);
      if (pendingManual)
        pendingManualRefreshes.delete(accountId);
      const handoffDue = !!pendingManual && pendingManual.project === project && pendingManual.expiresAt > now;
      const recentAction = recentActionRefreshes.get(accountId);
      if (recentAction)
        recentActionRefreshes.delete(accountId);
      const skipDuplicateAfterAction = !handoffDue && !!recentAction && recentAction.project === project && recentAction.expiresAt > now && quotaForProject(state, project)?.source === quotaSource();
      const flight = refreshes.get(accountId);
      const autoDue = !skipDuplicateAfterAction && settings().autoPollUsage && (flight && !flight.controller.signal.aborted || due(state, project, now));
      if ((handoffDue || autoDue) && available(state, now) && !claiming.has(accountId)) {
        try {
          await refresh(accountId, project, getAuth, handoffDue, signal);
          if (handoffDue && pendingManual?.fromProxyHandoff) {
            actionNeedsUsageHandoff.set(accountId, deps.now() + ACTION_PROXY_HANDOFF_TTL_MS);
          }
        } catch (error) {
          if (error instanceof TokenExpiredError) {
            offers.delete(accountId);
            return expired();
          }
          if (!(error instanceof QuotaUnavailable))
            failure = quotaError(error);
        }
        state = await readState(stateDir, accountId);
      }
      const options = settings();
      const time = deps.now();
      const aicodeAvailable = available(state, time);
      const snapshot = visibleQuota(state, project, time, claiming.has(accountId));
      const negativeCredits = state.creditsUnavailableProject === project && state.creditsUnavailableUntil > time;
      const answer = usageFromSnapshot(snapshot, {
        ...options,
        creditsFallback: options.creditsFallback && !negativeCredits,
        accountId,
        quotaProject: project,
        aicodeAvailable,
        now: time,
        accountStop: state.accountStop
      });
      const published = answer.actions?.filter(({ id }) => id === "reset" || id.startsWith("reset-"));
      if (published?.length)
        offers.set(accountId, { project, ids: new Set(published.map(({ id }) => id)) });
      else
        offers.delete(accountId);
      return { ...answer, ...failure ? { error: failure } : {}, signIn: "kept" };
    },
    async action(getAuth, _provider, { id, signal }) {
      if (id !== "resume-account" && id !== "refresh-quota" && id !== "reset" && !/^reset-[0-9a-f]{32}$/.test(id))
        throw missingAction(id);
      requireActive2(signal);
      let auth;
      try {
        auth = await getAuth();
      } catch {
        requireActive2(signal);
        throw new QuotaRequestError("Could not read the stored OAuth login.");
      }
      requireActive2(signal);
      const accountId = hostAccountID(auth);
      if (!accountId)
        throw new QuotaRequestError("A verified OAuth login is required.");
      const project = quotaProjectOf(auth);
      try {
        if (id === "resume-account") {
          if (!settings().cardActions || !(await readStateForNetwork(stateDir, accountId)).accountStop)
            throw missingAction(id);
          requireActive2(signal);
          await clearAccountStop(deps, accountId);
          offers.delete(accountId);
          return { message: "Account resumed locally. No verification request was sent.", messages: {
            zh: "\u5DF2\u5728\u672C\u5730\u6062\u590D\u8D26\u53F7\uFF0C\u672A\u53D1\u9001\u9A8C\u8BC1\u8BF7\u6C42\u3002",
            "zh-TW": "\u5DF2\u5728\u672C\u6A5F\u6062\u5FA9\u5E33\u865F\uFF0C\u672A\u50B3\u9001\u9A57\u8B49\u8ACB\u6C42\u3002"
          } };
        }
        await assertAccountActive(deps, accountId);
        if (id !== "refresh-quota")
          return await useReset(accountId, project, id, getAuth, signal);
        pendingManualRefreshes.delete(accountId);
        recentActionRefreshes.delete(accountId);
        const handoffReply = {
          message: "Quota refreshed via provider proxy",
          messages: { zh: "\u5DF2\u901A\u8FC7\u4EE3\u7406\u5237\u65B0\u989D\u5EA6", "zh-TW": "\u5DF2\u900F\u904E\u4EE3\u7406\u91CD\u65B0\u6574\u7406\u984D\u5EA6" }
        };
        const canHandoffViaUsage = settings().cardActions;
        if (canHandoffViaUsage && (actionNeedsUsageHandoff.get(accountId) ?? 0) > deps.now()) {
          const state = await readStateForNetwork(stateDir, accountId);
          if (state.accountStop)
            throw new AccountStoppedError(state.accountStop.reason);
          if (!available(state, deps.now()))
            throw new QuotaUnavailable;
          pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs, fromProxyHandoff: true });
          return handoffReply;
        }
        const timeout = canHandoffViaUsage ? new AbortController : undefined;
        const timeoutMs = deps.actionRefreshTimeoutMs ?? ACTION_REFRESH_TIMEOUT_MS;
        const timer = timeout ? setTimeout(() => timeout.abort(), timeoutMs) : undefined;
        const combined = timeout ? signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal : signal;
        try {
          await refreshManualAction(accountId, project, getAuth, combined);
        } catch (error) {
          const timedOut = !!timeout?.signal.aborted && !signal?.aborted;
          if (canHandoffViaUsage && !signal?.aborted && (timedOut || isNetworkUnreachable(error))) {
            pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs, fromProxyHandoff: true });
            return handoffReply;
          }
          if (!signal?.aborted && isTransientRefreshFailure(error)) {
            pendingManualRefreshes.set(accountId, { project, expiresAt: deps.now() + manualRefreshHandoffMs });
          }
          throw error;
        } finally {
          if (timer !== undefined)
            clearTimeout(timer);
        }
        actionNeedsUsageHandoff.delete(accountId);
        recentActionRefreshes.set(accountId, { project, expiresAt: deps.now() + recentActionDedupMs });
        return { message: "Quota refreshed", messages: { zh: "\u989D\u5EA6\u5DF2\u5237\u65B0", "zh-TW": "\u984D\u5EA6\u5DF2\u91CD\u65B0\u6574\u7406" } };
      } catch (error) {
        throw new QuotaRequestError(quotaError(error));
      }
    }
  };
}

// src/search/google.ts
class SearchRefusalError extends Error {
  status;
  retryAfter;
  constructor(status, message, retryAfter = "") {
    super(message);
    this.status = status;
    this.retryAfter = retryAfter;
    this.name = "SearchRefusalError";
  }
}
var DEFAULT_SEARCH_MODEL = "gemini-2.5-flash";
var DEFAULT_SEARCH_COUNT = 6;
var MAX_SEARCH_COUNT = 20;
var MAX_SNIPPET_LENGTH = 1500;
var SEARCH_SYSTEM_PROMPT = "You are a web search assistant. Use Google Search to find current, factual pages for the query and summarize what the sources say concisely.";
function clampCount(count) {
  if (typeof count !== "number" || !Number.isFinite(count))
    return DEFAULT_SEARCH_COUNT;
  return Math.min(MAX_SEARCH_COUNT, Math.max(1, Math.trunc(count)));
}
function searchModelRank(id) {
  const lower = id.toLowerCase();
  if (lower.includes("flash-lite") || lower.includes("flash_lite"))
    return 0;
  if (lower.includes("flash"))
    return 1;
  return 2;
}
function pickSearchModel(catalog) {
  const resolve = (raw) => {
    const base = resolveReroute(catalog ?? { reroutes: {} }, raw);
    const sent = resolveVariantModel(catalog, base, "");
    const modelEnum = asText2(catalog?.modelEnums[sent]) || (sent === base ? asText2(catalog?.modelEnums[raw]) : "");
    return { model: sent || base || raw, modelEnum };
  };
  const rankCandidates = (ids) => ids.map(normalizeModelID).filter((id) => {
    const { model } = resolve(id);
    return !searchDisabled(catalog, id) && !searchDisabled(catalog, model) && supportsNativeWebSearch(id, catalog?.models[id]?.modalities.output) && supportsNativeWebSearch(model, catalog?.models[model]?.modalities.output);
  }).sort((a, b) => searchModelRank(a) - searchModelRank(b));
  const advertised = rankCandidates(catalog?.webSearchModelIds ?? []);
  if (advertised.length)
    return resolve(advertised[0]);
  const discovered = rankCandidates(Object.values(catalog?.models ?? {}).filter((model) => model.searches === true || supportsNativeWebSearch(model.id, model.modalities.output)).map((model) => model.id));
  if (discovered.length)
    return resolve(discovered[0]);
  const members = rankCandidates(Object.values(catalog?.variantModels ?? {}).flatMap((levels) => Object.values(levels)));
  if (members.length)
    return resolve(members[0]);
  if (catalog && (catalog.searchDisabled?.length || Object.values(catalog.models).some((m) => m.searches === false))) {
    throw new SearchRefusalError(400, "No discovered model allows web search.");
  }
  return resolve(DEFAULT_SEARCH_MODEL);
}
function trimSnippet(text) {
  const cleaned = text.replace(/\s+/g, " ").trim();
  if (cleaned.length <= MAX_SNIPPET_LENGTH)
    return cleaned;
  return `${cleaned.slice(0, MAX_SNIPPET_LENGTH - 1).trimEnd()}\u2026`;
}
function safeHttpUrl(raw) {
  const trimmed = raw.trim();
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:" ? parsed.href : "";
  } catch {
    return "";
  }
}
function extractSearchPages(payload, limit) {
  const root = asRecord3(payload);
  const candidates = Array.isArray(root?.candidates) ? root.candidates : [];
  const first = asRecord3(candidates[0]);
  if (!first)
    return [];
  const content = asRecord3(first.content);
  const answerText = Array.isArray(content?.parts) ? content.parts.map(asRecord3).filter((part) => !!part && part.thought !== true && typeof part.text === "string").map((part) => part.text.trim()).filter(Boolean).join(`
`) : "";
  const grounding = asRecord3(first.groundingMetadata);
  const chunks = Array.isArray(grounding?.groundingChunks) ? grounding.groundingChunks : [];
  const supports = Array.isArray(grounding?.groundingSupports) ? grounding.groundingSupports : [];
  const snippetsByChunk = new Map;
  for (const rawSupport of supports) {
    const support = asRecord3(rawSupport);
    const segmentText = asText2(asRecord3(support?.segment)?.text);
    const indices = Array.isArray(support?.groundingChunkIndices) ? support.groundingChunkIndices : [];
    if (!segmentText || !indices.length)
      continue;
    for (const index of indices) {
      if (typeof index !== "number" || !Number.isInteger(index) || index < 0)
        continue;
      const list = snippetsByChunk.get(index) ?? [];
      if (!list.includes(segmentText))
        list.push(segmentText);
      snippetsByChunk.set(index, list);
    }
  }
  const pages = [];
  const seen = new Set;
  for (let i = 0;i < chunks.length && pages.length < limit; i++) {
    const web = asRecord3(asRecord3(chunks[i])?.web);
    const url = safeHttpUrl(asText2(web?.uri));
    if (!url || seen.has(url))
      continue;
    seen.add(url);
    const title = asText2(web?.title) || url;
    const chunkSnippets = snippetsByChunk.get(i)?.join(" ") ?? "";
    pages.push({ title, url, text: trimSnippet(chunkSnippets || answerText) });
  }
  if (pages.length || !answerText)
    return pages;
  const mdLinks = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;
  for (const match of answerText.matchAll(mdLinks)) {
    if (pages.length >= limit)
      break;
    const url = safeHttpUrl(match[2]);
    if (!url || seen.has(url))
      continue;
    seen.add(url);
    pages.push({ title: match[1].trim() || url, url, text: trimSnippet(answerText) });
  }
  if (pages.length)
    return pages;
  const bareUrls = /https?:\/\/[^\s<>"')\]]+/g;
  for (const match of answerText.matchAll(bareUrls)) {
    if (pages.length >= limit)
      break;
    const url = safeHttpUrl(match[0].replace(/[.,;:!?]+$/, ""));
    if (!url || seen.has(url))
      continue;
    seen.add(url);
    pages.push({ title: url, url, text: trimSnippet(answerText) });
  }
  return pages;
}
function inBandStatus2(error) {
  const code = typeof error.code === "number" && Number.isInteger(error.code) ? error.code : 0;
  if (code >= 400 && code < 600)
    return code;
  const status = asText2(error.status).toUpperCase();
  if (status === "UNAUTHENTICATED")
    return 401;
  if (status === "PERMISSION_DENIED")
    return 403;
  if (status === "RESOURCE_EXHAUSTED")
    return 429;
  return 502;
}
function buildSearchHook(deps, tm, scopeAuth) {
  const ccpa = `${deps.ccpaBase.replace(/\/+$/, "")}/${CCPA_API_VERSION}`;
  return {
    google: {
      name: "Antigravity (Google Search)",
      auth: PROVIDER_ID,
      async execute({ query, count }, ctx) {
        const signal = ctx?.abort;
        requireActive2(signal);
        const trimmed = asText2(query);
        if (!trimmed)
          return [];
        const limit = clampCount(count);
        if (!ctx?.getAuth)
          throw new Error(`not signed in to ${PROVIDER_ID}`);
        const initialAuth = await ctx.getAuth();
        requireActive2(signal);
        const accountId = hostAccountID(initialAuth);
        if (!accountId)
          throw new Error(`not signed in to ${PROVIDER_ID}`);
        try {
          await assertAccountActive(deps, accountId);
        } catch (error) {
          if (error instanceof AccountStoppedError)
            throw new SearchRefusalError(403, error.message);
          throw error;
        }
        const state = await readStateForNetwork(deps.stateDir, accountId);
        requireActive2(signal);
        const { model, modelEnum } = pickSearchModel(state.model);
        const authorization = scopeAuth(accountId, ctx.getAuth);
        const readCurrent = async () => {
          try {
            return await authorization.getAuth();
          } catch {
            requireActive2(signal);
            throw new OAuthRequestError("transient", "Could not read the stored OAuth login.");
          }
        };
        let token;
        let auth;
        try {
          token = await tm.broad(readCurrent, authorization.save, { signal });
          auth = await readCurrent();
        } catch (error) {
          if (error instanceof TokenExpiredError)
            throw new SearchRefusalError(401, error.message);
          throw error;
        }
        requireActive2(signal);
        if (auth.access !== token)
          throw new Error("The stored OAuth login changed during search.");
        const credentials = new Set([
          deps.oauthClientId,
          deps.oauthClientSecret,
          token,
          auth.access,
          auth.refresh,
          splitRefresh(auth.refresh).refreshToken
        ]);
        const redact = (raw) => redactErrorBody(raw, credentials);
        const project = upstreamProject(splitRefresh(auth.refresh).projectId || asText2(auth.metadata?.projectId));
        const gemini = {
          systemInstruction: { parts: [{ text: SEARCH_SYSTEM_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: trimmed }] }],
          tools: [{ googleSearch: {} }],
          generationConfig: { maxOutputTokens: 2048 }
        };
        const framed = frameCCPA({
          gemini,
          model,
          modelEnum,
          project,
          sessionId: "",
          requestType: "web_search",
          experience: "",
          userTier: "",
          credits: false,
          effort: "",
          stream: false
        });
        const url = `${ccpa}:generateContent`;
        const body = JSON.stringify(framed.body);
        let authRetried = false;
        for (;; ) {
          requireActive2(signal);
          let response;
          try {
            response = await upstreamFetch(deps, url, {
              method: "POST",
              body,
              headers: { ...framed.headers, Authorization: `Bearer ${token}` },
              signal
            });
          } catch {
            requireActive2(signal);
            throw new Error("Antigravity Google Search could not be reached.");
          }
          if (response.status === 401 && !response.redirected && !authRetried) {
            authRetried = true;
            await response.body?.cancel().catch(() => {});
            try {
              auth = await tm.retryBroad(auth, readCurrent, authorization.save, { signal });
              token = auth.access;
              credentials.add(token);
              credentials.add(auth.refresh);
              credentials.add(splitRefresh(auth.refresh).refreshToken);
            } catch (error) {
              if (error instanceof TokenExpiredError)
                throw new SearchRefusalError(401, error.message);
              throw error;
            }
            continue;
          }
          if (response.ok && !response.redirected && !response.headers.has("WWW-Authenticate")) {
            const raw = await response.text();
            requireActive2(signal);
            await recordAccountDenial(deps, accountId, response.status, raw);
            try {
              await assertAccountActive(deps, accountId);
            } catch (error) {
              if (error instanceof AccountStoppedError)
                throw new SearchRefusalError(403, error.message);
              throw error;
            }
            const unwrapped = unwrapAICodeBody(raw, undefined, redact);
            let parsed;
            try {
              parsed = JSON.parse(unwrapped);
            } catch {
              throw new Error("Antigravity Google Search returned an invalid response.");
            }
            const inBand = asRecord3(asRecord3(parsed)?.error);
            if (inBand) {
              throw new SearchRefusalError(inBandStatus2(inBand), "Antigravity Google Search returned an upstream error.");
            }
            return extractSearchPages(parsed, limit);
          }
          const raw = await readErrorBody(response, signal) ?? "";
          requireActive2(signal);
          await recordAccountDenial(deps, accountId, response.status, raw);
          try {
            await assertAccountActive(deps, accountId);
          } catch (error) {
            if (error instanceof AccountStoppedError)
              throw new SearchRefusalError(403, error.message);
            throw error;
          }
          const status = response.redirected ? 502 : response.status;
          throw new SearchRefusalError(status, `Antigravity Google Search failed (HTTP ${response.status}).`, response.headers.get("retry-after") ?? "");
        }
      }
    }
  };
}

// src/plugin.ts
var fellBack = Symbol.for("magpie.fellBack");
var fellBackWhy = Symbol.for("magpie.fellBackWhy");
function fallback(models, reason) {
  return Object.defineProperties({ ...models }, {
    [fellBack]: { value: true },
    [fellBackWhy]: { value: reason }
  });
}
async function waitForModels(flight, refresh, signal) {
  requireActive2(signal);
  flight.waiters++;
  if (refresh)
    flight.refreshWaiters++;
  let waiting = true;
  const leave = () => {
    if (!waiting)
      return;
    waiting = false;
    if (refresh)
      flight.refreshWaiters--;
    if (--flight.waiters === 0 && signal?.aborted)
      flight.controller.abort();
  };
  let onAbort;
  try {
    if (!signal)
      return await flight.result;
    const cancelled = new Promise((_, reject) => {
      onAbort = () => {
        reject(new OAuthRequestError("aborted", "Model discovery was cancelled."));
        leave();
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });
    const result = await Promise.race([flight.result, cancelled]);
    requireActive2(signal);
    return result;
  } finally {
    if (onAbort)
      signal?.removeEventListener("abort", onAbort);
    leave();
  }
}
var createPlugin = (input, deps, packageOptions) => {
  const authFor = (accountId, read) => scopedHostAuth(input.client, accountId, { stateDir: deps.stateDir, read });
  const tm = createTokenManager(deps, deps.stateDir, (accountId, work) => authFor(accountId).renew(work));
  const flights = new Map;
  const magpie = input.magpie;
  const requestedMinutes = asRecord3(packageOptions)?.pollCooldownMinutes;
  const pollMinutes = typeof requestedMinutes === "number" && Number.isFinite(requestedMinutes * 60000) ? requestedMinutes : undefined;
  const preferAICode = () => deps.useAICode === true;
  const useCreditsFallback = () => optionValue(magpie, "use-credits-fallback", false);
  return {
    config: async (config) => {
      config.provider ??= {};
      const previous = asRecord3(config.provider[PROVIDER_ID]);
      config.provider[PROVIDER_ID] = {
        name: PROVIDER_NAME,
        api: `${deps.aicodeBase.replace(/\/+$/, "")}/${AICODE_API_VERSION}`,
        ...previous,
        npm: "@ai-sdk/google",
        models: { ...seedModels(), ...asRecord3(previous?.models) }
      };
    },
    auth: {
      ...buildAuthHook(deps, input.magpie),
      loader: buildLoader(deps, tm, { preferAICode, useCreditsFallback }, authFor),
      ...createQuotaHooks(deps, tm, input.client, () => ({
        autoPollUsage: optionValue(magpie, "auto-poll-usage", true),
        creditsFallback: useCreditsFallback(),
        cardActions: magpie?.cardActions === true
      }), pollMinutes),
      options: optionSpecs()
    },
    search: buildSearchHook(deps, tm, authFor),
    provider: {
      id: PROVIDER_ID,
      models: async ({ models }, { auth, refresh, signal } = {}) => {
        const accountId = hostAccountID(auth);
        if (!accountId)
          return models;
        let state;
        try {
          state = refresh === true ? await readStateForNetwork(deps.stateDir, accountId) : await readState(deps.stateDir, accountId);
          if (refresh === true)
            await assertAccountActive(deps, accountId);
        } catch (error) {
          const cached = await readState(deps.stateDir, accountId);
          const reason = error instanceof Error ? error.message : "Could not discover models for this account.";
          return fallback(cached.model?.models ?? models, reason);
        }
        if (refresh !== true)
          return state.model?.models ?? models;
        try {
          requireActive2(signal);
          let flight = flights.get(accountId);
          if (!flight || flight.controller.signal.aborted) {
            const controller = new AbortController;
            const run = async () => {
              const { signal } = controller;
              requireActive2(signal);
              await assertAccountActive(deps, accountId);
              const { getAuth, save } = authFor(accountId);
              const useAICode = preferAICode();
              let found;
              try {
                await getAuth();
              } catch (error) {
                const snapshot = storedOAuthFor(auth, accountId);
                if (!(error instanceof HostRenewalLockUnavailable) || !started.refreshWaiters || !snapshot)
                  throw error;
                requireActive2(signal);
                if (useAICode)
                  found = await discoverAICodeWithSnapshot(deps, tm, snapshot, accountId, signal);
                if (!found) {
                  if (!snapshot.access.trim() || snapshot.expires <= deps.now())
                    throw error;
                  found = await discoverCCPAWithAccess(deps, snapshot, signal);
                }
              }
              requireActive2(signal);
              await assertAccountActive(deps, accountId);
              const discovered = found ?? await discover(deps, tm, getAuth, save, accountId, { preferAICode: useAICode, signal });
              await updateState(deps.stateDir, accountId, (state) => {
                requireActive2(signal);
                if (state.accountStop)
                  throw new AccountStoppedError(state.accountStop.reason);
                return { model: { ...discovered, fetchedAt: deps.now() } };
              });
              return discovered.models;
            };
            const started = {
              controller,
              waiters: 0,
              refreshWaiters: 0,
              result: Promise.resolve().then(run).finally(() => {
                if (flights.get(accountId) === started)
                  flights.delete(accountId);
              })
            };
            flights.set(accountId, started);
            flight = started;
          }
          return await waitForModels(flight, refresh === true, signal);
        } catch (error) {
          const current = await readState(deps.stateDir, accountId);
          const reason = error instanceof CatalogRequestError || error instanceof OAuthRequestError ? error.message : "Could not discover models for this account.";
          return fallback(current.model?.models ?? state.model?.models ?? models, reason);
        }
      }
    }
  };
};

// src/index.ts
var AgyPlugin = async (input, options) => createPlugin(input, defaultDeps(input.directory), options);
export {
  AgyPlugin
};
