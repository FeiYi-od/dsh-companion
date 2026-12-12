import type { PanelRequest } from './client-routes.ts'
import { createCompanionProxy, type ChannelProxyResult } from './companion-proxy.ts'

export const WECHAT_CHANNEL_BASE = 'http://127.0.0.1:6722'

function safeQr(data: unknown): unknown {
  if (data === null || typeof data !== 'object') return undefined
  const source = data as Record<string, unknown>
  const safe: Record<string, string | number | boolean> = {}
  for (const key of ['ticket', 'key', 'url', 'image', 'qrBase64', 'status', 'message', 'wxid', 'nickname', 'alias']) {
    if (typeof source[key] === 'string') safe[key] = source[key]
  }
  if (typeof source['expiresAt'] === 'number') safe['expiresAt'] = source['expiresAt']
  if (typeof source['loggedIn'] === 'boolean') safe['loggedIn'] = source['loggedIn']
  return safe
}

export const WECHAT_PROXY_ALLOWLIST: readonly {
  readonly path: string
  readonly method: 'GET' | 'POST'
  readonly timeoutMs?: number
  readonly project?: (data: unknown) => unknown
}[] = [
  { path: '/health', method: 'GET' },
  { path: '/state', method: 'GET' },
  { path: '/profile', method: 'GET' },
  { path: '/config', method: 'GET' },
  { path: '/config', method: 'POST' },
  { path: '/login/qr', method: 'POST', timeoutMs: 60_000, project: safeQr },
  { path: '/login/qr/status', method: 'GET', project: safeQr },
  { path: '/contacts', method: 'GET' },
  { path: '/groups', method: 'GET' },
  { path: '/contact', method: 'GET' },
  { path: '/stickers', method: 'GET' },
  { path: '/stickers/add', method: 'POST', timeoutMs: 30_000 },
  { path: '/stickers/send', method: 'POST', timeoutMs: 20_000 },
  { path: '/stickers/delete', method: 'POST', timeoutMs: 20_000 },
]

export interface WechatProxyDeps {
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly fetch?: typeof fetch
  readonly base?: string
}

export type WechatProxyResult = ChannelProxyResult

const proxy = createCompanionProxy('微信', WECHAT_PROXY_ALLOWLIST)

export function proxyToWechatChannel(request: PanelRequest, deps: WechatProxyDeps = {}): Promise<WechatProxyResult> {
  const token = process.env['DSH_WECHAT_CHANNEL_TOKEN']?.trim()
  const baseUrl = process.env['DSH_WECHAT_CHANNEL_URL']?.trim()
  const port = Number(process.env['DSH_WECHAT_PORT'] ?? '')
  const resolvedBase =
    deps.base ??
    (baseUrl && baseUrl.length > 0
      ? baseUrl.replace(/\/+$/u, '')
      : Number.isInteger(port) && port > 0 && port <= 65535
        ? 'http://127.0.0.1:' + String(port)
        : WECHAT_CHANNEL_BASE)
  return proxy(request, {
    base: resolvedBase,
    ...(token ? { headers: { 'x-channel-token': token, authorization: `Bearer ${token}` } } : {}),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
}
