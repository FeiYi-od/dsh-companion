import type { PanelRequest } from './client-routes.ts'

export interface ChannelProxyRoute {
  readonly path: string
  readonly method: 'GET' | 'POST'
  readonly timeoutMs?: number
  readonly project?: (data: unknown) => unknown
}

export interface ChannelProxyResult {
  readonly ok: boolean
  readonly status: number
  readonly data?: unknown
  readonly reason?: string
}

export function createCompanionProxy(
  channelName: string,
  routes: readonly ChannelProxyRoute[],
) {
  return async function proxy(request: PanelRequest, options: {
    readonly base: string
    readonly fetch?: typeof fetch
    readonly headers?: Record<string, string>
    readonly log?: (level: 'warn', message: string) => void
  }): Promise<ChannelProxyResult> {
    const body = (request.body ?? {}) as Record<string, unknown>
    const method = typeof body['method'] === 'string' ? body['method'] : 'GET'
    const path = typeof body['path'] === 'string' ? body['path'] : ''
    const route = routes.find((candidate) => candidate.path === path && candidate.method === method)
    if (route === undefined) return { ok: false, status: 200, reason: '请求的方法或端点不允许代理' }
    try {
      const base = new URL(options.base)
      if (base.protocol !== 'http:' || base.hostname !== '127.0.0.1' || base.username || base.password) {
        throw new Error('Invalid loopback channel endpoint')
      }
      const url = new URL(route.path, base)
      const query = body['query']
      if (query !== null && typeof query === 'object' && !Array.isArray(query)) {
        for (const [key, value] of Object.entries(query)) {
          if (typeof value === 'string' || typeof value === 'number') url.searchParams.set(key, String(value))
        }
      }
      const response = await (options.fetch ?? fetch)(url.toString(), {
        method: route.method,
        headers: {
          accept: 'application/json',
          ...(route.method === 'POST' ? { 'content-type': 'application/json' } : {}),
          ...options.headers,
        },
        ...(route.method === 'POST' ? { body: JSON.stringify(body['body'] ?? {}) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(route.timeoutMs ?? (route.method === 'POST' ? 40_000 : 12_000)),
      })
      const envelope = await response.json() as { ok?: boolean; data?: unknown; reason?: unknown }
      if (envelope.ok === true && response.ok) {
        return { ok: true, status: 200, data: route.project === undefined ? envelope.data : route.project(envelope.data) }
      }
      return { ok: false, status: 200, reason: typeof envelope.reason === 'string' ? envelope.reason : '通道拒绝了请求' }
    } catch {
      options.log?.('warn', '[companion] ' + channelName + '代理失败 ' + route.method + ' ' + route.path)
      return { ok: false, status: 200, reason: '连不上' + channelName + '通道，请检查插件状态和本地端口' }
    }
  }
}
