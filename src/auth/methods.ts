import { PROVIDER_ID } from "../constants"
import type { Deps } from "../deps"
import { completeImport, parseOAuthJSON } from "./json-import"
import { startLoopbackSignIn, type LoginResult } from "./oauth"
import { authFailure, type AuthFailure, type AuthOptions } from "./token"

type Identity = { accountId?: string } | null | undefined

function hostResult(result: LoginResult | AuthFailure) {
  return result.type === "oauth" ? { ...result, type: "success" as const } : result
}

export function buildAuthHook(deps: Deps, _magpie: unknown) {
  async function importText(text: string, options?: AuthOptions) {
    const parsed = parseOAuthJSON(text)
    return parsed.ok ? hostResult(await completeImport(deps, parsed.value, options))
      : { type: "failed" as const, error: parsed.error }
  }

  return {
    provider: PROVIDER_ID,
    keepAlive: false,
    same: (first: Identity, second: Identity) => {
      const firstId = first?.accountId
      const secondId = second?.accountId
      return firstId && secondId ? firstId.toLowerCase() === secondId.toLowerCase() : undefined
    },
    methods: [
      {
        type: "oauth",
        label: "Browser sign-in",
        labels: { zh: "浏览器登录", "zh-TW": "瀏覽器登入" },
        authorize: async (inputs?: Record<string, string>, options?: AuthOptions) => {
          try {
            const session = await startLoopbackSignIn(deps, inputs, options)
            return { ...session, callback: async (_input?: undefined, options?: AuthOptions) => hostResult(await session.callback(undefined, options)) }
          } catch (error) {
            return authFailure(error, "Could not start OAuth sign-in.")
          }
        },
      },
      {
        type: "api",
        keyless: true,
        label: "Paste OAuth JSON",
        labels: { zh: "粘贴 OAuth JSON", "zh-TW": "貼上 OAuth JSON" },
        prompts: [{
          type: "password", key: "json", message: "Paste the OAuth JSON",
          validate: (value: string) => parseOAuthJSON(value).ok ? undefined : "Not a readable OAuth JSON",
        }],
        authorize: (inputs?: Record<string, string>, options?: AuthOptions) => importText(inputs?.json ?? "", options),
      },
    ] as const,
    import: async (texts: readonly string[], options?: AuthOptions) => {
      const results = []
      for (const text of texts) results.push(await importText(text, options))
      return results
    },
    importFrom: "Choose a JSON file with an OAuth refresh token issued to your configured client.",
    importFroms: {
      zh: "选择包含由当前配置的客户端签发的 OAuth 刷新令牌的 JSON 文件。",
      "zh-TW": "選擇包含由目前設定的用戶端簽發的 OAuth 重新整理權杖的 JSON 檔案。",
    },
  }
}
