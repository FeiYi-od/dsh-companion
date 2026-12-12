import { call, type AnyTransport } from './transport.ts'

export interface XiaoheiheRequest {
  readonly method?: 'GET' | 'POST'
  readonly query?: Readonly<Record<string, string | number>>
  readonly body?: unknown
}

export interface XiaoheiheSignerCircuit {
  readonly tripped: boolean
  readonly reason?: string
  readonly trippedAt?: string
  readonly cooldownUntil?: string
}

export interface XiaoheiheChannelState {
  readonly loggedIn: boolean
  readonly uid?: string
  readonly heyboxId?: string
  readonly uname?: string
  readonly nickname?: string
  readonly polling: boolean
  readonly intervalMs?: number
  readonly backoffUntil?: string
  readonly delivered: number
  readonly pending: number
  readonly port: number
  readonly version?: number
  readonly authAt?: string
  readonly floorSeconds?: number
  readonly writeCircuitOpen?: boolean
  readonly signer?: XiaoheiheSignerCircuit
  readonly browser?: {
    readonly available: boolean
    readonly running: boolean
    readonly lastError?: string
  }
  readonly lastError?: string
}

export interface XiaoheiheProfile {
  readonly heyboxId: string
  readonly nickname?: string
  readonly avatar?: string
  readonly level?: number
  readonly bio?: string
}

export interface XiaoheiheFeedItem {
  readonly linkId: string
  readonly title: string
  readonly summary: string
  readonly authorId: string
  readonly authorName: string
  readonly topic?: string
  readonly createdAt: string
  readonly likeCount?: number
  readonly commentCount?: number
  readonly url?: string
}

export interface XiaoheiheQrResponse {
  readonly ticket?: string
  readonly key?: string
  readonly url?: string
  readonly image?: string
  readonly expiresAt?: number
}

export interface XiaoheiheQrStatusResponse {
  readonly status?: 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed'
  readonly uid?: string
  readonly uname?: string
  readonly heyboxId?: string
  readonly nickname?: string
  readonly message?: string
}

/** 判定写签名熔断是否已打开（兼容 `writeCircuitOpen` 与 `signer.tripped` 两种协议字段）。 */
export function isXiaoheiheWriteCircuitOpen(state: XiaoheiheChannelState | undefined): boolean {
  if (state === undefined) return false
  return state.writeCircuitOpen === true || state.signer?.tripped === true
}

/** 经由 companion 服务端代理访问小黑盒通道，失败信封会转为 Error 抛出。 */
export async function callXiaoheihe<T>(
  transport: AnyTransport,
  path: string,
  options: XiaoheiheRequest = {},
): Promise<T> {
  const payload = await call<
    | T
    | { readonly ok: false; readonly reason?: unknown }
    | { readonly error?: { readonly message?: unknown } }
  >(transport, 'xiaoheiheProxy', {
    path,
    method: options.method ?? 'GET',
    ...(options.query === undefined ? {} : { query: options.query }),
    ...(options.body === undefined ? {} : { body: options.body }),
  })
  if (payload !== null && typeof payload === 'object') {
    const record = payload as { ok?: unknown; reason?: unknown; error?: { message?: unknown } }
    if (record.ok === false) {
      throw new Error(typeof record.reason === 'string' && record.reason.length > 0 ? record.reason : '小黑盒通道返回失败')
    }
    if (record.error !== undefined && typeof record.error === 'object') {
      throw new Error(
        typeof record.error.message === 'string' && record.error.message.length > 0
          ? record.error.message
          : '小黑盒通道返回错误',
      )
    }
  }
  return payload as T
}
