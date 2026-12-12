/**
 * B 站通道代理（2026-11-10）。
 *
 * ## 为什么需要这一层
 *
 * B 站通道插件监听的是 `127.0.0.1:6721` —— **NAS 上的回环**。
 *
 * 而面板跑在**浏览器**里。浏览器发 `fetch('http://127.0.0.1:6721')` 时，
 * 那个 `127.0.0.1` 指的是**用户自己的电脑**，不是 NAS。
 *
 * ```
 * 直连的结果：面板显示"通道不可达"，而通道明明在 NAS 上好好跑着
 * ```
 *
 * 这个坑很典型：服务端日志一切正常、`curl` 一切正常，只有浏览器里是坏的。
 *
 * ## 所以走服务端转发
 *
 * ```
 * 面板 → POST /dsh-companion/bilibili/proxy  { path, method, body }
 *      → 服务端 fetch http://127.0.0.1:6721<path>
 *      → 原样返回
 * ```
 *
 * ## 白名单而不是透传
 *
 * 只放行**明确的几个端点**，不做通用反向代理 —— 否则面板上一个笔误
 * 就能把请求打到任意路径（包括 `/logout`）。
 */

import type { PanelRequest } from './client-routes.ts'
import { DEFAULT_BILIBILI_PORT, resolveBilibiliEndpoint } from '../../channels/bilibili/endpoint.ts'

/** 通道插件的本地地址。 */
export const BILIBILI_CHANNEL_BASE = `http://127.0.0.1:${String(DEFAULT_BILIBILI_PORT)}`

/**
 * 允许代理的端点（前缀匹配）。
 *
 * **只读端点用 GET，写端点用 POST** —— 和通道插件那边一致。
 * 加新端点时两边都要加，这是刻意的：多一道手续就少一次手滑。
 */
export const PROXY_ALLOWLIST: readonly { readonly path: string; readonly method: 'GET' | 'POST' }[] = [
  { path: '/state', method: 'GET' },
  { path: '/stats', method: 'GET' },
  { path: '/recent', method: 'GET' },
  { path: '/config', method: 'GET' },
  { path: '/config', method: 'POST' },
  { path: '/recent/clear', method: 'POST' },
  { path: '/login/cookie', method: 'POST' },
  { path: '/login/qr', method: 'POST' },
  { path: '/login/qr', method: 'GET' },
  { path: '/logout', method: 'POST' },
  { path: '/live', method: 'POST' },
  { path: '/poll', method: 'POST' },
  { path: '/health', method: 'GET' },
  /*
   * 观看历史（2026-11）。
   *
   * ```
   * GET  /history        读本地记录（**不触发采集**）
   * POST /history/sync   立刻拉一次
   * POST /history/clear  清空
   * ```
   *
   * `/history` 刻意是 GET 且不触发采集 —— 面板每次刷新都拉一次接口
   * 等于把采集频率变成用户刷新频率，那是风控自杀。
   */
  { path: '/history', method: 'GET' },
  { path: '/history/sync', method: 'POST' },
  { path: '/history/clear', method: 'POST' },
]

export interface ProxyDeps {
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly fetch?: typeof fetch
  /** 覆盖基址（测试用）。 */
  readonly base?: string
  readonly endpoint?: ReturnType<typeof resolveBilibiliEndpoint>
}

export interface ProxyResult {
  readonly ok: boolean
  readonly status: number
  readonly data?: unknown
  readonly reason?: string
}

/** 判断这个请求能不能代理。 */
export function isProxyAllowed(path: string, method: string): boolean {
  return PROXY_ALLOWLIST.some((entry) => entry.path === path && entry.method === method)
}

/** Older panel versions sent a serialized JSON object as the nested body. */
function postBody(value: unknown): object | undefined {
  if (value === undefined || value === null) return {}
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value) as unknown
    } catch {
      return undefined
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : undefined
}

/** Past channel versions returned session Cookie and refresh token on QR success. */
function qrPollStatus(data: unknown): unknown {
  if (data === null || typeof data !== 'object') return undefined
  const { status, message, uname } = data as Record<string, unknown>
  return {
    ...(typeof status === 'string' ? { status } : {}),
    ...(typeof message === 'string' ? { message } : {}),
    ...(typeof uname === 'string' ? { uname } : {}),
  }
}

/**
 * 转发一次请求。
 *
 * 失败语义：通道没起来时返回 `ok:false` 且 `status:200` ——
 * **不用 5xx**，因为那不是"面板出错"，是"另一个插件没装"。
 * 前端按 `ok` 判断就行，不必区分 HTTP 码。
 */
export async function proxyToChannel(
  request: PanelRequest,
  deps: ProxyDeps = {},
): Promise<ProxyResult> {
  const doFetch = deps.fetch ?? fetch
  const endpoint = deps.endpoint ?? resolveBilibiliEndpoint({
    DSH_BILIBILI_PORT: process.env['DSH_BILIBILI_PORT'],
    DSH_BILIBILI_TOKEN: process.env['DSH_BILIBILI_TOKEN'],
  })
  const base = deps.base ?? `http://127.0.0.1:${String(endpoint.port)}`

  const body = (request.body ?? {}) as { path?: unknown; method?: unknown; body?: unknown; query?: unknown }
  const path = typeof body.path === 'string' ? body.path : ''
  const method = typeof body.method === 'string' ? body.method : 'GET'

  if (path.length === 0) return { ok: false, status: 200, reason: '缺少 path' }
  if (!path.startsWith('/')) return { ok: false, status: 200, reason: 'path 必须以 / 开头' }
  if (!isProxyAllowed(path, method)) {
    return { ok: false, status: 200, reason: `这个端点不允许代理：${method} ${path}` }
  }
  const post = method === 'POST' ? postBody(body.body) : undefined
  if (method === 'POST' && post === undefined) {
    return { ok: false, status: 200, reason: '请求体必须是对象' }
  }

  /* 查询串只接受扁平字符串值 —— 防止有人往里塞对象 */
  const query = body.query
  let search = ''
  if (query !== null && typeof query === 'object') {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number') params.set(key, String(value))
    }
    const text = params.toString()
    if (text.length > 0) search = `?${text}`
  }

  const url = `${base}${path}${search}`

  try {
    const response = await doFetch(url, {
      method,
      redirect: 'error',
      headers: {
        accept: 'application/json',
        ...(endpoint.token === undefined ? {} : { 'x-bilibili-token': endpoint.token }),
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      ...(post === undefined ? {} : { body: JSON.stringify(post) }),
      signal: AbortSignal.timeout(method === 'POST' ? 40_000 : 12_000),
    })
    const payload = (await response.json()) as { ok?: boolean; data?: unknown; reason?: string }
    if (payload.ok === true) {
      const data = path === '/login/qr' && method === 'GET' ? qrPollStatus(payload.data) : payload.data
      return { ok: true, status: 200, data }
    }
    return { ok: false, status: 200, reason: payload.reason ?? `通道返回失败（HTTP ${String(response.status)}）` }
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : '连不上通道插件'
    deps.log?.('warn', `[companion] B 站代理失败 ${method} ${path}：${reason}`)
    return {
      ok: false,
      status: 200,
      reason: `连不上 B 站通道插件（${base}）：${reason}。先确认 dsh-channel-bilibili 已安装并在跑。`,
    }
  }
}
