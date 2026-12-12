import type { PanelRequest } from './client-routes.ts'
import { createCompanionProxy, type ChannelProxyResult } from './companion-proxy.ts'

export const ZHIHU_CHANNEL_BASE = 'http://127.0.0.1:6731'

function safeQr(data: unknown): unknown {
  if (data === null || typeof data !== 'object') return undefined
  const source = data as Record<string, unknown>
  const safe: Record<string, string | number> = {}
  for (const key of ['key', 'url', 'image', 'status', 'message', 'uid', 'uname']) {
    if (typeof source[key] === 'string') safe[key] = source[key]
  }
  if (typeof source['expiresAt'] === 'number') safe['expiresAt'] = source['expiresAt']
  return safe
}

export const PROXY_ALLOWLIST: readonly {
  readonly path: string
  readonly method: 'GET' | 'POST'
  readonly timeoutMs?: number
  readonly project?: (data: unknown) => unknown
}[] = [
  { path: '/state', method: 'GET' },
  { path: '/profile', method: 'GET' },
  { path: '/stats', method: 'GET' },
  { path: '/recent', method: 'GET' },
  { path: '/config', method: 'GET' },
  { path: '/config', method: 'POST' },
  { path: '/recent/clear', method: 'POST' },
  { path: '/login/cookie', method: 'POST' },
  { path: '/login/secret', method: 'POST' },
  /*
   * 扫码：POST 申请票，GET 轮询。
   *
   * 申请这一下要起 Chromium + 等二维码画出来，**最坏 45 秒** ——
   * 所以下面 POST 的超时给到 120 秒。按 B 站的 40 秒会把它掐死，
   * 而症状是「第一次点扫码永远失败、第二次能成功」（浏览器已经热了）。
   */
  { path: '/login/qr', method: 'POST', timeoutMs: 120_000, project: safeQr },
  { path: '/login/qr', method: 'GET', project: safeQr },
  { path: '/logout', method: 'POST' },
  { path: '/poll', method: 'POST' },
  { path: '/health', method: 'GET' },
]

export interface ProxyDeps {
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly fetch?: typeof fetch
  readonly base?: string
}

export type ProxyResult = ChannelProxyResult

export function isProxyAllowed(path: string, method: string): boolean {
  return PROXY_ALLOWLIST.some((entry) => entry.path === path && entry.method === method)
}

const proxy = createCompanionProxy('知乎', PROXY_ALLOWLIST)

export function proxyToZhihuChannel(request: PanelRequest, deps: ProxyDeps = {}): Promise<ProxyResult> {
  const token = process.env['DSH_ZHIHU_TOKEN']?.trim()
  const port = Number(process.env['DSH_ZHIHU_PORT'] ?? '')
  return proxy(request, {
    base: deps.base ?? (Number.isInteger(port) && port > 0 && port <= 65535 ? 'http://127.0.0.1:' + port : ZHIHU_CHANNEL_BASE),
    ...(token ? { headers: { 'x-zhihu-token': token } } : {}),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
}
