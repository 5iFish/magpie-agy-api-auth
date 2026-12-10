import { PROVIDER_ID } from "./constants"

export interface OptionSpec {
  key: string
  label: string
  description: string
  default: boolean
  confirm?: string
  labels?: Record<string, string>
  descriptions?: Record<string, string>
  confirms?: Record<string, string>
  placement?: "top"
}

const aliases: Record<string, string> = {
  "auto-poll-usage": "autoPollUsage", "use-credits-fallback": "useCreditsFallback",
}

export function optionValue(magpie: unknown, key: string, fallback: boolean): boolean {
  const host = magpie as { option?: (provider: string, key: string) => unknown } | null | undefined
  if (typeof host?.option !== "function") return fallback
  const current = host.option(PROVIDER_ID, key)
  if (typeof current === "boolean") return current
  const legacy = Object.hasOwn(aliases, key) ? host.option(PROVIDER_ID, aliases[key]) : undefined
  return typeof legacy === "boolean" ? legacy : fallback
}

export function optionSpecs(): OptionSpec[] {
  return [{
    key: "auto-poll-usage", default: true, placement: "top", label: "Refresh quota automatically",
    description: "Refresh quota live when Magpie reads usage or when you press the refresh icon.",
    confirm: "Automatic checks make additional requests. Frequent quota checks may increase the risk of Google account restrictions. Enable them?",
    labels: { zh: "自动刷新额度", "zh-TW": "自動重新整理額度" },
    descriptions: {
      zh: "随 Magpie 额度读取和点击刷新图标实时查询额度；关闭时仅读本地缓存并显示手动刷新按钮。",
      "zh-TW": "隨 Magpie 額度讀取與點擊重新整理圖示即時查詢額度；關閉時僅讀本機快取並顯示手動重新整理按鈕。",
    },
    confirms: { zh: "自动刷新会额外发送请求。频繁查询可能增加 Google 账号受限的风险。要开启吗？",
      "zh-TW": "自動重新整理會額外傳送請求。頻繁查詢可能增加 Google 帳號受限的風險。要開啟嗎？" },
  }, {
    key: "use-credits-fallback", default: false, label: "Use AI Credits fallback",
    description: "Allow spending verified Google One AI Credits when regular quota runs out.",
    labels: { zh: "允许使用 AI 积分", "zh-TW": "允許使用 AI 點數" },
    descriptions: { zh: "常规额度耗尽后，允许消耗已确认可用的 Google One AI 积分。",
      "zh-TW": "一般額度用完後，允許使用已確認可用的 Google One AI 點數。" },
  }]
}
