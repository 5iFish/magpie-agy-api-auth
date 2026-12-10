import type { Deps } from "../deps"

export function upstreamFetch(deps: Deps, url: string, init: RequestInit): Promise<Response> {
  const headers = new Headers(init.headers)
  headers.set("User-Agent", deps.userAgent)
  return deps.fetch(url, { ...init, headers, redirect: "manual" })
}
