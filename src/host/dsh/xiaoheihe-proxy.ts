import type { PanelRequest } from './client-routes.ts'
import { createCompanionProxy, type ChannelProxyResult } from './companion-proxy.ts'

export const XIAOHEIHE_CHANNEL_BASE = 'http://127.0.0.1:6741'

function safeQr(data: unknown): unknown {
  if (data === null || typeof data !== 'object') return undefined
  const source = data as Record<string, unknown>
  const safe: Record<string, string | number | boolean> = {}
  for (const key of ['ticket', 'key', 'url', 'image', 'status', 'message', 'heyboxId', 'nickname']) {
    if (typeof source[key] === 'string') safe[key] = source[key]
  }
  if (typeof source['expiresAt'] === 'number') safe['expiresAt'] = source['expiresAt']
  if (typeof source['loggedIn'] === 'boolean') safe['loggedIn'] = source['loggedIn']
  return safe
}

export const XIAOHEIHE_PROXY_ALLOWLIST: readonly {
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
  { path: '/login/cookie', method: 'POST' },
  { path: '/login/qr', method: 'POST', timeoutMs: 60_000, project: safeQr },
  { path: '/login/qr/status', method: 'GET', project: safeQr },
  { path: '/feed', method: 'GET' },
  { path: '/post', method: 'GET' },
]

export interface XiaoheiheProxyDeps {
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly fetch?: typeof fetch
  readonly base?: string
}

export type XiaoheiheProxyResult = ChannelProxyResult

const proxy = createCompanionProxy('小黑盒', XIAOHEIHE_PROXY_ALLOWLIST)

export function proxyToXiaoheiheChannel(
  request: PanelRequest,
  deps: XiaoheiheProxyDeps = {},
): Promise<XiaoheiheProxyResult> {
  const token = process.env['DSH_XIAOHEIHE_TOKEN']?.trim()
  const port = Number(process.env['DSH_XIAOHEIHE_PORT'] ?? '')
  return proxy(request, {
    base:
      deps.base ??
      (Number.isInteger(port) && port > 0 && port <= 65535
        ? 'http://127.0.0.1:' + String(port)
        : XIAOHEIHE_CHANNEL_BASE),
    ...(token ? { headers: { 'x-channel-token': token, authorization: `Bearer ${token}` } } : {}),
    ...(deps.fetch === undefined ? {} : { fetch: deps.fetch }),
    ...(deps.log === undefined ? {} : { log: deps.log }),
  })
}
