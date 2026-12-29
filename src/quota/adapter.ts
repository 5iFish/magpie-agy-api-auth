import { createHash } from "node:crypto"
import { CREDITS_FRESH_MS } from "../constants"
import type { AccountStop, BankedReset, QuotaSnapshot, QuotaWindowState } from "../storage/state"
import { creditsUsable, type QuotaGroup, type QuotaStatus } from "./fetcher"

export interface UsageWindow {
  name: string
  used: number | null
  resetsAt?: string
  span?: number
  model?: string
  models?: string[]
  family?: string
  pool?: string
  aside?: boolean
  credits?: boolean
  display?: string
  balance?: number
  unit?: string
  amount?: number
  limit?: number
}

export interface UsageAction { id: string; label: string; confirm?: string; labels?: Record<string, string>; confirms?: Record<string, string> }

export interface UsageAnswer {
  plan?: string
  user?: string
  error?: string
  signIn?: "expired" | "kept" | "renewed"
  renew?: "auto" | "off"
  resets?: { count: number; until?: string; each?: { until?: string; window?: string }[] }
  windows: UsageWindow[]
  actions?: UsageAction[]
}

type UsageOptions = { autoPollUsage?: boolean; creditsFallback: boolean; aicodeAvailable: boolean; now: number; cardActions: boolean; accountId?: string; quotaProject?: string; accountStop?: AccountStop }

function modelKey(model: string): string {
  return model.trim().toLowerCase().replace(/^models\//, "")
}

function modelFamily(model: string): string {
  const key = modelKey(model)
  if (key.startsWith("gemini-")) return "Gemini"
  return /^(?:anthropic\/|(?:claude|fable|opus|sonnet|haiku)-)/.test(key) ? "Claude" : ""
}

function usedPercent(fraction: number | null): number | null {
  return fraction === null ? null : Math.round((1 - fraction) * 1000) / 10
}

function windowSpan(value: string): number {
  const label = value.trim().toLowerCase().replace(/[_-]/g, " ")
  if (/\b(?:weekly|one\s*week|7\s*days?|7d|1w)\b/.test(label)) return 604_800
  if (/\b(?:five\s*hours?|5\s*(?:hours?|hrs?|h))\b/.test(label)) return 18_000
  if (/\b(?:daily|24\s*(?:hours?|hrs?|h)|1d)\b/.test(label)) return 86_400
  const match = label.match(/\b(\d+)\s*(hours?|hrs?|h|days?|d|weeks?|wks?|w|minutes?|mins?|m)\b/)
  const units: Record<string, number> = { h: 3600, d: 86_400, w: 604_800, m: 60 }
  return match ? Number(match[1]) * units[match[2][0]] : 0
}

function poolName(value: string): string {
  let name = value.trim()
  if (name.toLowerCase().endsWith(" models")) name = name.slice(0, -" models".length).trim()
  return name.replace(/ and /g, " & ")
}

function poolWindowName(bucket: QuotaGroup["buckets"][number], groupName: string, span: number): string {
  const rawLabel = bucket.refreshWindowLabel.trim()
  if (rawLabel) {
    if (rawLabel === "5h") return "5 hours"
    if (rawLabel === "weekly") return "7 days"
    return rawLabel
  }
  if (span === 18_000) return "5 hours"
  if (span === 604_800) return "7 days"
  return bucket.displayName || bucket.window || bucket.bucketId || groupName || "Quota"
}

function shortPlanLabel(value: string): string {
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 64 || /\.\s/.test(trimmed)) return ""
  return trimmed
}

export function formatPlanTier(tier: string): string {
  const trimmed = tier.trim()
  switch (trimmed.toLowerCase()) {
    case "g1-pro-tier": return "Google AI Pro"
    case "g1-ultra-tier": return "Google AI Ultra"
    case "standard-tier": return "Standard"
    case "free-tier": return "Free"
    default: return trimmed
  }
}

function groupWindows(groups: QuotaGroup[], hasModelBuckets: boolean): QuotaWindowState[] {
  return groups.flatMap((group) => {
    const pool = poolName(group.displayName)
    return group.buckets.filter((bucket) => !bucket.disabled).map((bucket) => {
      const span = windowSpan(bucket.window) || windowSpan(bucket.refreshWindowLabel) || windowSpan(bucket.displayName) || windowSpan(bucket.bucketId)
      return {
        name: poolWindowName(bucket, pool, span),
        used: usedPercent(bucket.remainingFraction), resetsAt: bucket.resetTime,
        span, models: [], family: "", pool,
        ...(hasModelBuckets && pool ? { aside: true } : {}),
        ...(bucket.remainingFraction === null && bucket.remainingAmount !== null ? { display: `${bucket.remainingAmount} remaining` } : {}),
      }
    })
  })
}

export function snapshotFromStatus(quota: QuotaStatus, now: number): QuotaSnapshot {
  const credit = creditsUsable(quota)
  const allGroups = [...(quota.summary?.groups ?? []), ...quota.groups]
  const familyPools = allGroups
    .map((group) => ({ pool: poolName(group.displayName), about: `${group.displayName} ${group.description}`.toLowerCase() }))
    .filter(({ pool }) => pool && !/\d/.test(pool))
  const poolForFamily = (family: string) => {
    const key = family.toLowerCase()
    return key ? familyPools.find(({ about }) => about.includes(key))?.pool ?? "" : ""
  }
  const windows = quota.buckets.map((bucket): QuotaWindowState => {
    const family = modelFamily(bucket.modelId)
    const models = bucket.modelIds?.length ? bucket.modelIds : bucket.modelId ? [bucket.modelId] : []
    return {
      name: bucket.displayName || bucket.modelId || "Quota", used: usedPercent(bucket.remainingFraction), resetsAt: bucket.resetTime,
      span: 0, model: bucket.modelId, models, family, pool: poolForFamily(family),
    }
  })
  const hasModelBuckets = windows.length > 0
  return {
    windows: [...windows, ...groupWindows(quota.summary?.groups ?? [], hasModelBuckets), ...groupWindows(quota.groups, hasModelBuckets)],
    resets: quota.summary?.bankedResets ?? [],
    creditAmount: credit.amount, creditMin: credit.min, creditsUsable: credit.usable,
    plan: shortPlanLabel(quota.summary?.description ?? "") || shortPlanLabel(quota.description ?? ""), fetchedAt: now,
    creditsCheckedAt: quota.creditsVerified === true ? now : 0, passiveExhaustedAt: 0,
  }
}

export function freshCreditUsability(quota: QuotaSnapshot | undefined, now: number): boolean | undefined {
  if (!quota) return
  const { creditsCheckedAt, creditAmount, creditMin } = quota
  if (!Number.isFinite(creditsCheckedAt) || creditsCheckedAt <= 0 || creditsCheckedAt > now || now - creditsCheckedAt >= CREDITS_FRESH_MS) return
  return quota.creditsUsable === true && Number.isSafeInteger(creditAmount) && Number.isSafeInteger(creditMin) &&
    creditAmount > 0 && creditMin >= 0 && creditAmount >= creditMin
}

function expiration(reset: BankedReset): number {
  return reset.expireTime ? Date.parse(reset.expireTime) : Infinity
}

function eligibleResets(resets: BankedReset[], now: number): BankedReset[] {
  const seen = new Set<string>()
  const duplicate = new Set<string>()
  for (const { resetId } of resets) {
    if (seen.has(resetId)) duplicate.add(resetId)
    seen.add(resetId)
  }
  return resets.filter((reset) => reset.resetId && !duplicate.has(reset.resetId) && reset.claimable === true &&
    Number.isSafeInteger(reset.remainingCount) && reset.remainingCount > 0 && expiration(reset) > now)
    .sort((left, right) => expiration(left) - expiration(right) || left.resetId.localeCompare(right.resetId))
}

function resetWindow(reset: BankedReset): string | undefined {
  const span = [reset.label, ...reset.bucketIds].map(windowSpan).find(Boolean)
  return span === 18_000 ? "fiveHour" : span === 604_800 ? "weekly" : undefined
}

export function refreshAction(): UsageAction {
  return { id: "refresh-quota", label: "Refresh quota", labels: { zh: "刷新额度", "zh-TW": "重新整理額度" } }
}

export function resetOffers(resets: BankedReset[], accountId: string, now: number, quotaProject = ""): { reset: BankedReset; action: UsageAction }[] {
  const account = accountId || "this account"
  return eligibleResets(resets, now).slice(0, 3).map((reset, index) => {
    const { resetId, label, expireTime, remainingCount } = reset
    if (index === 0) return { reset, action: {
      id: "reset", label: `Use reset (${remainingCount} left)`,
      confirm: `Use 1 reset card for ${account}? This will use the earliest eligible card when the action runs.`,
      labels: { zh: `使用重置卡（剩 ${remainingCount} 张）`, "zh-TW": `使用重置卡（剩 ${remainingCount} 張）` },
      confirms: {
        zh: `确认使用 ${account} 的 1 张重置卡？执行时将使用当前符合条件且最早到期的一张。`,
        "zh-TW": `確認使用 ${account} 的 1 張重置卡？執行時將使用目前符合條件且最早到期的一張。`,
      },
    } }
    const key = [accountId.toLowerCase(), quotaProject, resetId, label, expireTime, remainingCount, reset.bucketIds.toSorted(), reset.ineligibleReason]
    const id = `reset-${createHash("sha256").update(JSON.stringify(key)).digest("hex").slice(0, 32)}`
    return { reset, action: {
      id, label: `Use reset (${remainingCount} left)${label ? ` · ${label}` : ""}`,
      confirm: `Use 1 reset card for ${account}?${label ? ` Applies to ${label}.` : ""}${expireTime ? ` Expires ${expireTime}.` : ""}`,
      labels: { zh: `使用重置卡（剩 ${remainingCount} 张）${label ? ` · ${label}` : ""}`, "zh-TW": `使用重置卡（剩 ${remainingCount} 張）${label ? ` · ${label}` : ""}` },
      confirms: {
        zh: `为 ${account} 消耗 1 张${label ? ` ${label} ` : ""}重置卡？${expireTime ? ` 到期时间：${expireTime}。` : ""}`,
        "zh-TW": `為 ${account} 消耗 1 張${label ? ` ${label} ` : ""}重置卡？${expireTime ? ` 到期時間：${expireTime}。` : ""}`,
      },
    } }
  })
}

export function resetActions(resets: BankedReset[], accountId: string, now = Date.now(), quotaProject = ""): UsageAction[] {
  return resetOffers(resets, accountId, now, quotaProject).map(({ action }) => action)
}

export function usageFromSnapshot(snapshot: QuotaSnapshot | undefined, opts: UsageOptions): UsageAnswer {
  const reading = (display: string): UsageWindow => ({ name: "Quota", used: null, aside: true, display })
  const showManualRefresh = opts.cardActions && opts.autoPollUsage === false
  const actions: UsageAction[] | undefined = opts.cardActions ? (showManualRefresh ? [refreshAction()] : []) : undefined
  const withActions = (list: UsageAction[] | undefined) => list?.length ? { actions: list } : {}
  const base = { ...(opts.accountId ? { user: opts.accountId } : {}) }
  if (opts.accountStop) return {
    ...base, error: "This account is stopped after an upstream account denial. Resume only after the restrictions have been lifted.",
    windows: snapshot?.windows.map(({ credits: _credits, ...window }) => window) ?? [reading("Account stopped — no network requests will be made")],
    actions: opts.cardActions ? [{ id: "resume-account", label: "Resume account",
      confirm: "Resume this account only after the upstream restrictions have been lifted. This clears the local stop without sending a recovery probe. Continue?",
      labels: { zh: "恢复账号", "zh-TW": "恢復帳號" }, confirms: {
        zh: "仅在上游限制已解除后恢复账号。本操作只清除本地停用标记，不发送恢复探测请求。是否继续？",
        "zh-TW": "僅在上游限制已解除後恢復帳號。本操作只清除本機停用標記，不傳送恢復探測請求。是否繼續？",
      } }] : undefined,
  }
  if (!opts.aicodeAvailable) return { ...base, ...withActions(actions), windows: [reading("AICode v1alpha is unavailable for this account — quota and resets are unavailable")] }
  if (!snapshot) return { ...base, ...withActions(actions), windows: [reading(showManualRefresh ? "Not read yet — press “Refresh quota”" : "Not read yet")] }

  const available = opts.creditsFallback && freshCreditUsability(snapshot, opts.now) === true
  const windows: UsageWindow[] = snapshot.windows.map(({ credits: _credits, ...window }) => {
    const model = window.model || window.models[0]
    const reported = model ? { ...window, model } : window
    return available && reported.used !== null && reported.used >= 100 ? { ...reported, credits: true } : reported
  })
  if (windows.some((window) => window.credits)) {
    const balance = snapshot.creditAmount
    windows.push({ name: "AI Credits", used: null, aside: true, display: `${balance} credits`, balance, unit: "credits" })
  }
  const resets = eligibleResets(snapshot.resets, opts.now)
  actions?.push(...resetActions(resets, opts.accountId ?? "", opts.now, opts.quotaProject))
  return {
    ...base, ...withActions(actions), windows, ...(snapshot.plan ? { plan: snapshot.plan } : {}),
    ...(resets.length ? { resets: {
      count: resets.reduce((count, reset) => count + reset.remainingCount, 0),
      until: resets[0].expireTime || undefined,
      each: resets.map((reset) => ({ until: reset.expireTime || undefined, window: resetWindow(reset) })),
    } } : {}),
  }
}

export function applyPassiveExhaustion(snapshot: QuotaSnapshot | undefined, model: string, resetTime: string, now: number): QuotaSnapshot {
  const base: QuotaSnapshot = snapshot ?? {
    windows: [], resets: [], creditAmount: 0, creditMin: 0, creditsUsable: false,
    plan: "", fetchedAt: 0, creditsCheckedAt: 0, passiveExhaustedAt: 0,
  }
  const key = modelKey(model)
  const matches = (window: QuotaWindowState) => key && window.models.some((id) => modelKey(id) === key)
  const exhausted = { used: 100, resetsAt: resetTime }
  const windows = base.windows.map((window) => matches(window) ? {
    ...window, ...exhausted, resetsAt: resetTime || window.resetsAt, display: undefined,
  } : window)
  if (key && !base.windows.some(matches)) {
    windows.push({ name: model, ...exhausted, span: 0, models: [model], family: modelFamily(model), pool: "" })
  }
  return { ...base, windows, passiveExhaustedAt: now }
}
