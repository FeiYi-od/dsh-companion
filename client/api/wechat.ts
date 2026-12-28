import { call, type AnyTransport } from './transport.ts'

export const WECHAT_PERSONAL_NOTICE = '此接入使用非官方个人号后端，可能触发账号限制。若收到安全提醒，请停止扫码，在微信官方客户端处理。'

export function wechatQrDeadline(expiresAt: number | undefined, now = Date.now()): number {
  const limit = now + 300_000
  if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt) || expiresAt <= 0) return limit
  return Math.min(limit, expiresAt < 10_000_000_000 ? expiresAt * 1000 : expiresAt)
}

export interface WechatRequest {
  readonly method?: 'GET' | 'POST'
  readonly query?: Readonly<Record<string, string | number>>
  readonly body?: unknown
}

export type WechatBackendKind = 'wechatpadpro' | 'agent-wechat' | 'gewechat' | 'onebot11-bridge'

export interface WechatChannelState {
  readonly loggedIn: boolean
  readonly backend: WechatBackendKind
  readonly connected: boolean
  readonly selfWxid?: string
  readonly selfAlias?: string
  readonly selfNickname?: string
  readonly polling: boolean
  readonly delivered: number
  readonly pending: number
  readonly seq: number
  readonly port: number
  readonly version: number
  readonly lastSyncAt?: string
  readonly lastError?: string
}

export interface WechatSelfProfile {
  readonly wxid: string
  readonly alias?: string
  readonly nickname: string
  readonly avatarUrl?: string
}

export interface WechatRedactedConfig {
  readonly backend: WechatBackendKind
  readonly endpointUrl: string
  readonly wsUrl: string
  readonly token: string
  readonly hasToken: boolean
  readonly port: number
  readonly maxMediaBytes: number
  readonly requestTimeoutMs: number
  readonly pollIntervalMs: number
}

export interface WechatSaveConfigResult {
  readonly config: WechatRedactedConfig
  readonly reconnected: boolean
  readonly connectWarning?: string
}

export interface WechatQrResponse {
  readonly ticket?: string
  readonly key?: string
  readonly url?: string
  readonly image?: string
  readonly qrBase64?: string
  readonly expiresAt?: number
}

export interface WechatQrStatusResponse {
  readonly status?: 'pending' | 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed'
  readonly message?: string
  readonly wxid?: string
  readonly nickname?: string
  readonly alias?: string
  readonly loggedIn?: boolean
}

export interface WechatContactItem {
  readonly wxid: string
  readonly alias?: string
  readonly nickname: string
  readonly remark?: string
  readonly avatarUrl?: string
  readonly isFriend?: boolean
}

export interface WechatGroupItem {
  readonly roomId: string
  readonly name: string
  readonly memberCount?: number
}

export interface WechatStickerItem {
  readonly remoteEmojiId: string
  readonly md5?: string
  readonly length?: number
  readonly url?: string
  readonly desc?: string
}

export interface WechatContactSummary {
  readonly total: number
  readonly verifiedAliasCount: number
  readonly pendingWxidCount: number
}

/** 识别真实微信号（`alias`），排除 `wxid_*`、群 ID 或带冒号/空白的占位值。 */
export function isVerifiedWechatAlias(alias: string | undefined): boolean {
  if (typeof alias !== 'string') return false
  const trimmed = alias.trim()
  if (trimmed === '') return false
  if (/^wxid_/iu.test(trimmed)) return false
  if (trimmed.includes('@') || trimmed.includes(':') || /\s/u.test(trimmed)) return false
  return /^[a-zA-Z0-9_-]{4,64}$/u.test(trimmed)
}

/** 统计联系人中已验证真实 `alias` 与待补全 `wxid_*` 的分布。 */
export function summarizeWechatContacts(contacts: readonly WechatContactItem[]): WechatContactSummary {
  let verifiedAliasCount = 0
  let pendingWxidCount = 0
  for (const contact of contacts) {
    if (isVerifiedWechatAlias(contact.alias)) {
      verifiedAliasCount += 1
    } else {
      pendingWxidCount += 1
    }
  }
  return {
    total: contacts.length,
    verifiedAliasCount,
    pendingWxidCount,
  }
}

/** 格式化微信协议后端类型的人类可读名称。 */
export function formatWechatBackendLabel(backend: string): string {
  switch (backend) {
    case 'wechatpadpro':
      return 'WeChatPadPro Docker'
    case 'agent-wechat':
      return 'agent-wechat Rust'
    case 'gewechat':
      return 'GeWeChat（预留槽位）'
    case 'onebot11-bridge':
      return 'OneBot 11 桥接（预留槽位）'
    default:
      return '预留槽位'
  }
}

/** 经由 companion 服务端代理访问微信通道，失败信封会转为 Error 抛出。 */
export async function callWechat<T>(
  transport: AnyTransport,
  path: string,
  options: WechatRequest = {},
): Promise<T> {
  const payload = await call<
    | T
    | { readonly ok: false; readonly reason?: unknown }
    | { readonly error?: { readonly message?: unknown } }
  >(transport, 'wechatProxy', {
    path,
    method: options.method ?? 'GET',
    ...(options.query === undefined ? {} : { query: options.query }),
    ...(options.body === undefined ? {} : { body: options.body }),
  })
  if (payload !== null && typeof payload === 'object') {
    const record = payload as { ok?: unknown; reason?: unknown; error?: { message?: unknown } }
    if (record.ok === false) {
      throw new Error(typeof record.reason === 'string' && record.reason.length > 0 ? record.reason : '微信通道返回失败')
    }
    if (record.error !== undefined && typeof record.error === 'object') {
      throw new Error(
        typeof record.error.message === 'string' && record.error.message.length > 0
          ? record.error.message
          : '微信通道返回错误',
      )
    }
  }
  return payload as T
}
