/**
 * 微信原生自定义表情端口（对接 `dsh-channel-wechat` 回环端点）
 *
 * 作用域：实现 `NativeStickerPort`，通过 HTTP 与本地/回环微信通道端点（默认 `http://127.0.0.1:6722`）通信：
 * - `GET /stickers?limit=...`：读取云端/本地微信自定义表情；
 * - `POST /stickers/add`：上传 base64 字节 + 文件名 + 描述；
 * - `POST /stickers/send`：以微信原生表情消息发送（超时/断连返回 `uncertain`，绝不盲目重发）；
 * - `POST /stickers/delete`：移除远端收藏表情。
 *
 * 失败语义：未配置或离线时返回明确中文提示；凭据 token 仅放入请求头，绝不回显到错误信息中。
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { basename } from 'node:path'
import type {
  AddNativeStickerInput,
  AddNativeStickerResult,
  NativeStickerCapabilities,
  NativeStickerPort,
  RemoteCustomSticker,
  SendNativeStickerInput,
  SendNativeStickerResult,
} from '../../contracts/native-sticker.ts'

export const DEFAULT_WECHAT_STICKER_BASE_URL = 'http://127.0.0.1:6722'
export const DEFAULT_WECHAT_STICKER_TIMEOUT_MS = 15_000
const OFFLINE_REASON = '微信通道未在线，表情待上线后补同步'

export interface WechatCustomStickerPortDeps {
  readonly baseUrl?: string
  readonly token?: string
  readonly accountId: () => string
  readonly isOnline: () => boolean
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

function asString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  return undefined
}

function asPositiveNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function scrubSecret(text: string, token: string): string {
  if (token === '') return text
  return text.split(token).join('[redacted]')
}

function isDefinitelyUnreachable(err: unknown): boolean {
  const rec = err as { code?: unknown; cause?: { code?: unknown } }
  const code = rec?.cause?.code ?? rec?.code
  return code === 'ECONNREFUSED' || code === 'ENOTFOUND' || code === 'EAI_AGAIN'
}

function parseRemoteWechatItem(raw: unknown): RemoteCustomSticker | undefined {
  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const md5 = asString(rec['md5'])?.toLowerCase()
  const remoteEmojiId = asString(rec['remoteEmojiId']) ?? asString(rec['emojiId']) ?? md5 ?? asString(rec['id'])
  if (remoteEmojiId === undefined) return undefined
  const length = asPositiveNumber(rec['length'] ?? rec['remoteLength'] ?? rec['totalLen'] ?? rec['size'])
  const url = asString(rec['url'])
  const desc = asString(rec['desc'])
  return {
    remoteEmojiId,
    ...(md5 === undefined ? {} : { md5 }),
    ...(length === undefined ? {} : { length }),
    ...(url === undefined ? {} : { url }),
    ...(desc === undefined ? {} : { desc }),
  }
}

/** 创建微信原生自定义表情端口。 */
export function createWechatCustomStickerPort(deps: WechatCustomStickerPortDeps): NativeStickerPort {
  const rawBase = deps.baseUrl === undefined ? DEFAULT_WECHAT_STICKER_BASE_URL : deps.baseUrl.trim()
  const baseUrl = rawBase.replace(/\/+$/u, '')
  const token = deps.token ?? ''
  const fetchImpl = deps.fetchImpl ?? fetch
  const timeoutMs = deps.timeoutMs ?? DEFAULT_WECHAT_STICKER_TIMEOUT_MS

  const isConfiguredAndOnline = (): boolean => baseUrl !== '' && deps.isOnline()

  const buildHeaders = (withJsonBody: boolean): Record<string, string> => {
    const headers: Record<string, string> = { accept: 'application/json' }
    if (withJsonBody) headers['content-type'] = 'application/json'
    if (token !== '') headers['authorization'] = `Bearer ${token}`
    return headers
  }

  const requestJson = async (
    path: string,
    init: { readonly method: 'GET' | 'POST'; readonly body?: Record<string, unknown> },
  ): Promise<
    | { readonly kind: 'ok'; readonly status: number; readonly data: unknown }
    | { readonly kind: 'failed'; readonly status: number; readonly reason: string }
    | { readonly kind: 'uncertain'; readonly reason: string }
  > => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method: init.method,
        headers: buildHeaders(init.body !== undefined),
        ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: controller.signal,
      })
      const text = await response.text().catch(() => '')
      let parsed: unknown
      if (text !== '') {
        try {
          parsed = JSON.parse(text) as unknown
        } catch {
          if (response.ok) {
            return { kind: 'uncertain', reason: '微信通道返回非 JSON 应答，投递状态不确定' }
          }
          parsed = undefined
        }
      }
      if (!response.ok) {
        const rec = asRecord(parsed)
        const errMsg = asString(rec?.['reason']) ?? asString(rec?.['message']) ?? asString(rec?.['error']) ?? `HTTP ${response.status}`
        return { kind: 'failed', status: response.status, reason: scrubSecret(errMsg, token) }
      }
      return { kind: 'ok', status: response.status, data: parsed }
    } catch (error) {
      if (isDefinitelyUnreachable(error)) {
        return { kind: 'failed', status: 0, reason: '微信通道端点不可达' }
      }
      const message = error instanceof Error ? scrubSecret(error.message, token) : '连接中断或超时'
      return { kind: 'uncertain', reason: `微信通道请求超时或连接中断（${message}）` }
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    platform: 'wechat',

    accountId() {
      return deps.accountId()
    },

    isOnline() {
      return isConfiguredAndOnline()
    },

    capabilities(): NativeStickerCapabilities {
      const online = isConfiguredAndOnline()
      return {
        canList: true,
        canAdd: true,
        canModifyDesc: false,
        canSendNative: true,
        canDelete: true,
        ...(online ? {} : { reason: OFFLINE_REASON }),
      }
    },

    async list(limit = 200) {
      if (!isConfiguredAndOnline()) {
        return { ok: false, reason: OFFLINE_REASON }
      }
      const res = await requestJson(`/stickers?limit=${encodeURIComponent(String(limit))}`, { method: 'GET' })
      if (res.kind !== 'ok') {
        return { ok: false, reason: res.reason }
      }
      const rec = asRecord(res.data)
      if (rec !== undefined && rec['ok'] === false) {
        return { ok: false, reason: asString(rec['reason']) ?? '微信通道拉取表情列表失败' }
      }
      const rawList = Array.isArray(res.data)
        ? res.data
        : (Array.isArray(rec?.['items'])
          ? rec['items']
          : (Array.isArray(rec?.['stickers'])
            ? rec['stickers']
            : (Array.isArray(rec?.['data']) ? rec['data'] : [])))
      const items = (rawList as unknown[])
        .map(parseRemoteWechatItem)
        .filter((item): item is RemoteCustomSticker => item !== undefined)
      return { ok: true, items }
    },

    async add(input: AddNativeStickerInput): Promise<AddNativeStickerResult> {
      if (!isConfiguredAndOnline()) {
        return { ok: false, reason: OFFLINE_REASON }
      }
      let rawBytes: Uint8Array
      if (input.bytes !== undefined) {
        rawBytes = input.bytes
      } else {
        try {
          rawBytes = readFileSync(input.filePath)
        } catch {
          return { ok: false, reason: '读取待上传表情文件失败' }
        }
      }
      const fileName = basename(input.filePath || 'sticker.png') || 'sticker.png'
      const desc = input.desc?.trim()
      const res = await requestJson('/stickers/add', {
        method: 'POST',
        body: {
          dataBase64: Buffer.from(rawBytes).toString('base64'),
          fileName,
          ...(desc === undefined || desc === '' ? {} : { desc: desc.slice(0, 24) }),
        },
      })
      if (res.kind !== 'ok') {
        return { ok: false, reason: res.reason }
      }
      const rootRec = asRecord(res.data)
      if (rootRec !== undefined && rootRec['ok'] === false) {
        return { ok: false, reason: asString(rootRec['reason']) ?? '微信通道添加表情失败' }
      }
      const dataRec = asRecord(rootRec?.['data']) ?? rootRec
      const md5 = asString(dataRec?.['md5'])?.toLowerCase() ?? createHash('md5').update(rawBytes).digest('hex')
      const remoteEmojiId = asString(dataRec?.['remoteEmojiId']) ?? asString(dataRec?.['emojiId']) ?? md5
      const length = asPositiveNumber(dataRec?.['length'] ?? dataRec?.['totalLen']) ?? rawBytes.byteLength
      const url = asString(dataRec?.['url'])
      return {
        ok: true,
        remoteEmojiId,
        md5,
        length,
        ...(url === undefined ? {} : { url }),
      }
    },

    async send(input: SendNativeStickerInput): Promise<SendNativeStickerResult> {
      if (!isConfiguredAndOnline()) {
        return { status: 'failed', reason: OFFLINE_REASON }
      }
      const res = await requestJson('/stickers/send', {
        method: 'POST',
        body: {
          conversationId: input.conversationId,
          remoteEmojiId: input.remoteEmojiId,
          ...(input.remoteLength === undefined ? {} : { remoteLength: input.remoteLength }),
          ...(input.replyTo === undefined || input.replyTo === '' ? {} : { replyTo: input.replyTo }),
        },
      })
      if (res.kind === 'uncertain') {
        return { status: 'uncertain', reason: res.reason }
      }
      if (res.kind === 'failed') {
        return { status: 'failed', reason: res.reason }
      }
      const rec = asRecord(res.data)
      if (rec === undefined) {
        return { status: 'uncertain', reason: '微信通道返回空应答，发送状态不确定' }
      }
      const explicitStatus = asString(rec['status'])
      if (explicitStatus === 'uncertain') {
        return { status: 'uncertain', reason: asString(rec['reason']) ?? '微信通道返回不确定投递状态' }
      }
      if (explicitStatus === 'failed' || rec['ok'] === false) {
        return { status: 'failed', reason: asString(rec['reason']) ?? '微信原生表情发送失败' }
      }
      if (explicitStatus === 'sent' || rec['ok'] === true) {
        const messageId = asString(rec['messageId']) ?? asString(asRecord(rec['data'])?.['messageId'])
        return {
          status: 'sent',
          ...(messageId === undefined ? {} : { messageId }),
        }
      }
      return { status: 'uncertain', reason: '微信通道返回未知应答格式，禁止盲目重发' }
    },

    async remove(remoteEmojiId: string) {
      if (!isConfiguredAndOnline()) {
        return { ok: false, reason: OFFLINE_REASON }
      }
      const res = await requestJson('/stickers/delete', {
        method: 'POST',
        body: { remoteEmojiId },
      })
      if (res.kind !== 'ok') {
        return { ok: false, reason: res.reason }
      }
      const rec = asRecord(res.data)
      if (rec !== undefined && rec['ok'] === false) {
        return { ok: false, reason: asString(rec['reason']) ?? '微信通道删除表情失败' }
      }
      return { ok: true }
    },
  }
}
