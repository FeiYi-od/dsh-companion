/**
 * 面板数据层基座：双通道请求、状态码→错误码、乐观锁、增量同步
 *
 * 定稿契约（dev-contracts §11.4）：成功 { data } / 失败 { error: { code, message } }；
 * 状态码语义：400 · 401 · 403 · 404 · 409 CONFLICT_REVISION · 202 UNCERTAIN_RESULT ·
 * 405 (GET 写) · 413 (body>256KiB) · 429 · 501 (能力未装配) · 503 · 504 (不重试)。
 *
 * 三条硬规则：
 *   1. 改删带 expectedRevision；409 必须重新 get() 再重试，不许静默覆盖；
 *   2. 202 不是失败也不是成功：不要重复提交，用同一 expectedRevision 重查 get()；
 *   3. 成功后用响应里的 revision 失效本地缓存，不许自己 +1。
 */

import { AUTH, ROUTES, routeUrl, type RouteName } from './routes.ts'

export type PanelErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN_SCOPE'
  | 'ROLE_TOO_LOW'
  | 'CSRF_FAILED'
  | 'CONFLICT_REVISION'
  | 'UNCERTAIN_RESULT'
  | 'INVALID_ARGUMENT'
  | 'NOT_FOUND'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMITED'
  | 'UNSUPPORTED_CAPABILITY'
  | 'UNAVAILABLE'
  | 'TIMEOUT'
  | 'BACKEND_ERROR'

export class PanelApiError extends Error {
  readonly code: PanelErrorCode
  readonly uncertain: boolean

  constructor(code: PanelErrorCode, message: string, uncertain = false) {
    super(message)
    this.name = 'PanelApiError'
    this.code = code
    this.uncertain = uncertain
  }
}

export interface HttpTransport {
  readonly kind: 'http'
  /** 双提交 CSRF 的读取器（读不到也没关系，服务端会 403 CSRF_FAILED）。 */
  readonly csrfToken?: () => string | undefined
  /** 当前查看范围（联系人/群）；未选表示只读公共层。 */
  readonly viewer?: () => ViewerScope | undefined
}

/** 查看范围：**只收窄不放宽**，未选即公共层。 */
export interface ViewerScope {
  readonly kind: 'contact' | 'group'
  readonly id: string
}

export interface IpcTransport {
  readonly kind: 'ipc'
  readonly invoke: (path: string, payload: unknown, query?: Record<string, unknown>) => Promise<unknown>
  readonly nonce: () => string | undefined
}

export type AnyTransport = HttpTransport | IpcTransport

let requestSeq = 0
const nextRequestId = (): string => `dshc-${Date.now().toString(36)}-${(requestSeq += 1)}`

/** 只读双提交用的 CSRF cookie；会话 cookie 是 HttpOnly，前端既读不到也不该读。 */
export function readCookie(name: string, doc: Document | undefined = globalThis.document): string | undefined {
  if (!doc) return undefined
  const entry = doc.cookie
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
  return entry ? decodeURIComponent(entry.slice(name.length + 1)) : undefined
}

function statusToCode(status: number): PanelErrorCode {
  switch (status) {
    case 400:
      return 'INVALID_ARGUMENT'
    case 401:
      return 'UNAUTHORIZED'
    case 403:
      return 'FORBIDDEN_SCOPE'
    case 404:
      return 'NOT_FOUND'
    case 405:
      return 'INVALID_ARGUMENT'
    case 409:
      return 'CONFLICT_REVISION'
    case 413:
      return 'PAYLOAD_TOO_LARGE'
    case 429:
      return 'RATE_LIMITED'
    case 501:
      return 'UNSUPPORTED_CAPABILITY'
    case 504:
      return 'TIMEOUT'
    default:
      return 'BACKEND_ERROR'
  }
}

/** 发一次调用：两条通道同一个入口，错误语义只有一份。 */
export async function call<T>(
  transport: AnyTransport,
  route: RouteName,
  body?: unknown,
  query?: Record<string, string | number | boolean | undefined>,
): Promise<T> {
  const spec = ROUTES[route]
  const url = routeUrl(route, query)

  try {
    if (transport.kind === 'ipc') {
      return unwrap<T>(await transport.invoke(spec.path, body, query as Record<string, unknown> | undefined), 200)
    }

    const csrf = transport.csrfToken?.() ?? readCookie(AUTH.csrfCookie)
    const viewer = transport.viewer?.()
    const response = await fetch(url, {
      method: spec.method,
      credentials: 'same-origin',
      ...(typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
        ? { signal: AbortSignal.timeout(25_000) }
        : {}),
      headers: {
        accept: 'application/json',
        [AUTH.requestIdHeader]: nextRequestId(),
        ...(spec.method === 'POST' ? { 'content-type': 'application/json' } : {}),
        ...(csrf ? { [AUTH.csrfHeader]: csrf } : {}),
        ...(viewer === undefined ? {} : { [AUTH.viewerHeader]: `${viewer.kind}:${viewer.id}` }),
      },
      ...(spec.method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    })

    if (response.status === 202) {
      throw new PanelApiError('UNCERTAIN_RESULT', '写操作结果不确定（可能已生效）：请重查，不要重复提交', true)
    }
    if (!response.ok) {
      const payload = (await response.json().catch(() => undefined)) as { error?: { code?: string; message?: string } } | undefined
      const code = (payload?.error?.code as PanelErrorCode | undefined) ?? statusToCode(response.status)
      throw new PanelApiError(code, payload?.error?.message ?? `请求失败（HTTP ${response.status}）`)
    }
    return unwrap<T>(await response.json(), response.status)
  } catch (error) {
    if (error instanceof PanelApiError) throw error
    // **必须把原始原因带出来**（2026-11-07）。
    // 只写"面板 API 不可达"时，`routeUrl` 的 TypeError、`fetch` 的网络错、AbortError
    // 在界面上长得一模一样，排障只能靠猜。真正的原因要能一眼看见。
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
    throw new PanelApiError('UNAVAILABLE', `面板 API 不可达（${url}）：${detail}`)
  }
}

/** 兼容定稿 `{data}` 与提调服务的 `{ok,value}` 两种信封；失败抛结构化错误。 */
function unwrap<T>(raw: unknown, status: number): T {
  if (typeof raw !== 'object' || raw === null) return raw as T
  const record = raw as {
    data?: T
    error?: { code?: string; message?: string }
    ok?: boolean
    value?: T
    code?: string
    message?: string
  }
  if (record.error) {
    throw new PanelApiError((record.error.code as PanelErrorCode) ?? statusToCode(status), record.error.message ?? '调用失败')
  }
  if (record.data !== undefined) return record.data
  // 只有带 value 的成功信封才解包，保留直接返回的 { ok: true, ...业务字段 }。
  if (record.ok === true && 'value' in record) return record.value as T
  if (record.ok === false) throw new PanelApiError((record.code as PanelErrorCode) ?? 'BACKEND_ERROR', record.message ?? '调用失败')
  return raw as T
}

/** 写操作票：`UNCERTAIN_RESULT` 时用同一 `expectedRevision` 重查，不重复提交。 */
export interface MutationTicket {
  readonly operationKey: string
  readonly expectedRevision: number
}

let operationSeq = 0
export function newMutationTicket(expectedRevision: number): MutationTicket {
  operationSeq += 1
  return { operationKey: `op-${Date.now().toString(36)}-${operationSeq}`, expectedRevision }
}

export interface ChangeCursor {
  readonly cursor?: string | number
  readonly minRetainedSeq?: number
  readonly resyncRequired?: boolean
  readonly hasMore?: boolean
}

export interface SyncDecision {
  readonly action: 'apply-incremental' | 'pull-more' | 'resync'
  readonly reason: string
}

/** 纯函数：把 `changes` 游标状态翻成三选一动作（可单测，不碰网络）。 */
export function decideSync(previous: ChangeCursor | undefined, next: ChangeCursor): SyncDecision {
  if (next.resyncRequired === true) return { action: 'resync', reason: '服务端要求全量重拉' }
  if (next.minRetainedSeq !== undefined && previous?.cursor !== undefined) {
    const prev = Number(previous.cursor)
    if (Number.isFinite(prev) && prev < next.minRetainedSeq) return { action: 'resync', reason: '游标已超出保留窗口' }
  }
  if (next.hasMore === true) return { action: 'pull-more', reason: '还有一页增量' }
  return { action: 'apply-incremental', reason: '常规增量' }
}
