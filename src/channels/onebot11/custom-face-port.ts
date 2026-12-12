/**
 * QQ 原生收藏表情端口（SnowLuma / NapCat OneBot 扩展适配）
 *
 * 作用域：实现 `NativeStickerPort`，屏蔽 SnowLuma 与 NapCat 在自定义表情动作上的差异：
 * - 拉取列表：优先 `fetch_custom_face_detail`，不支持时降级 `fetch_custom_face`；
 * - 添加表情：`add_custom_face`（优先 `base64://` 规避容器路径隔离），可选补写 `modify_custom_face`；
 * - 原生发送：优先 SnowLuma `send_custom_face`，不支持时（如 NapCat）若有 `remoteUrl` 降级为
 *   `send_private_msg` / `send_group_msg` 发送 `image` (`sub_type: 1`)；
 * - 删除表情：`delete_custom_face`。
 *
 * 失败语义：`uncertain` 与 `ok-but-empty` 绝不重发、绝不降级、绝不标成功。
 */

import { createHash } from 'node:crypto'
import type {
  AddNativeStickerInput,
  AddNativeStickerResult,
  NativeStickerCapabilities,
  NativeStickerPort,
  RemoteCustomSticker,
  SendNativeStickerInput,
  SendNativeStickerResult,
} from '../../contracts/native-sticker.ts'
import { conversationToAction } from './onebot-transport.ts'
import { asDisplayString, asIdString, asNumber, asRecord } from './raw-types.ts'
import type { EndpointActionOutcome } from './transport/transport.ts'

export type QqOneBotEndpointKind = 'snowluma' | 'napcat' | 'unknown'

export interface QqCustomFacePortDeps {
  readonly callAction: (action: string, params?: Record<string, unknown>) => Promise<EndpointActionOutcome>
  readonly accountId: () => string
  readonly isOnline: () => boolean
  readonly endpointKind?: QqOneBotEndpointKind
}

function describeOutcomeFailure(outcome: EndpointActionOutcome): string {
  if (outcome.kind === 'uncertain') {
    return `协议端结果不确定（${outcome.uncertainReason ?? 'unknown'}）`
  }
  if (outcome.kind === 'ok-but-empty') {
    return `协议端动作 ${outcome.action} 返回空数据（疑似占位实现）`
  }
  return outcome.failure?.message ?? `协议端返回失败（retcode=${String(outcome.retcode)}）`
}

function isUnsupportedActionFailure(outcome: EndpointActionOutcome): boolean {
  if (outcome.kind !== 'failed') return false
  if (outcome.failure?.code === 'invalid-action') return true
  const msg = outcome.failure?.message ?? ''
  if (/unsupported|not\s*found|unknown\s*action|doesn'?t\s*exist|no\s*such|not\s*implemented|不支持|不存在|未实现|未知动作/iu.test(msg)) {
    return true
  }
  return outcome.retcode === 1404 || outcome.retcode === 404 || outcome.retcode === 10002
}

function extractItemsArray(data: unknown): readonly unknown[] | undefined {
  if (Array.isArray(data)) return data
  const rec = asRecord(data)
  if (rec === undefined) return undefined
  for (const key of ['list', 'items', 'faces', 'data']) {
    const candidate = rec[key]
    if (Array.isArray(candidate)) return candidate
  }
  return undefined
}

function parseRemoteCustomFaceItem(raw: unknown): RemoteCustomSticker | undefined {
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return undefined
    const md5Match = /([0-9a-f]{32})/iu.exec(trimmed)
    const md5 = md5Match?.[1]?.toLowerCase()
    const remoteEmojiId = md5 ?? createHash('md5').update(trimmed).digest('hex')
    return {
      remoteEmojiId,
      ...(md5 === undefined ? {} : { md5 }),
      url: trimmed,
    }
  }

  const rec = asRecord(raw)
  if (rec === undefined) return undefined
  const md5Raw = asDisplayString(rec['md5'])?.trim().toLowerCase()
  const md5 = md5Raw !== undefined && md5Raw !== '' ? md5Raw : undefined
  const urlRaw = asDisplayString(rec['url'])?.trim()
  const url = urlRaw !== undefined && urlRaw !== '' ? urlRaw : undefined
  const descRaw = (asDisplayString(rec['desc']) ?? asDisplayString(rec['summary']))?.trim()
  const desc = descRaw !== undefined && descRaw !== '' ? descRaw : undefined
  const lengthRaw = asNumber(rec['size']) ?? asNumber(rec['length'])
  const length = lengthRaw !== undefined && lengthRaw > 0 ? lengthRaw : undefined
  const remoteEmojiId =
    asIdString(rec['emoji_id']) ??
    asIdString(rec['resId']) ??
    asIdString(rec['id']) ??
    md5 ??
    (url !== undefined ? createHash('md5').update(url).digest('hex') : undefined)

  if (remoteEmojiId === undefined || remoteEmojiId === '') return undefined

  return {
    remoteEmojiId,
    ...(md5 === undefined ? {} : { md5 }),
    ...(length === undefined ? {} : { length }),
    ...(url === undefined ? {} : { url }),
    ...(desc === undefined ? {} : { desc }),
  }
}

function extractMessageId(data: unknown): string | undefined {
  const rec = asRecord(data)
  if (rec !== undefined) {
    return asIdString(rec['message_id']) ?? asIdString(rec['id'])
  }
  return asIdString(data)
}

/** 创建 QQ 原生收藏表情端口。 */
export function createQqCustomFacePort(deps: QqCustomFacePortDeps): NativeStickerPort {
  const endpointKind: QqOneBotEndpointKind = deps.endpointKind ?? 'unknown'

  const sendViaImageFallback = async (
    target: { readonly action: string; readonly key: string; readonly id: string },
    remoteUrl: string,
    replyTo?: string,
  ): Promise<SendNativeStickerResult> => {
    const message: Array<Record<string, unknown>> = []
    if (replyTo !== undefined && replyTo !== '') {
      message.push({ type: 'reply', data: { id: replyTo } })
    }
    message.push({
      type: 'image',
      data: {
        file: remoteUrl,
        sub_type: 1,
        summary: '[动画表情]',
      },
    })
    const outcome = await deps.callAction(target.action, {
      [target.key]: target.id,
      message,
    })
    if (outcome.kind === 'ok') {
      const messageId = extractMessageId(outcome.data)
      return {
        status: 'sent',
        ...(messageId === undefined ? {} : { messageId }),
      }
    }
    if (outcome.kind === 'uncertain' || outcome.kind === 'ok-but-empty') {
      return {
        status: 'uncertain',
        reason: describeOutcomeFailure(outcome),
      }
    }
    return {
      status: 'failed',
      reason: describeOutcomeFailure(outcome),
    }
  }

  return {
    platform: 'qq',

    accountId() {
      return deps.accountId()
    },

    isOnline() {
      return deps.isOnline()
    },

    capabilities(): NativeStickerCapabilities {
      const isNapcat = endpointKind === 'napcat'
      const offlineReason = deps.isOnline() ? undefined : 'QQ 通道当前未在线'
      const reason = offlineReason ?? (isNapcat ? 'NapCat 不支持 send_custom_face / modify_custom_face，发送将降级为 sub_type=1 动画表情图' : undefined)
      return {
        canList: true,
        canAdd: true,
        canModifyDesc: !isNapcat,
        canSendNative: !isNapcat,
        canDelete: true,
        ...(reason === undefined ? {} : { reason }),
      }
    },

    async list(limit = 500) {
      if (!deps.isOnline()) {
        return { ok: false, reason: 'QQ 通道未在线' }
      }
      const detailOutcome = await deps.callAction('fetch_custom_face_detail', { count: limit })
      if (detailOutcome.kind === 'ok') {
        const rawItems = extractItemsArray(detailOutcome.data) ?? []
        const items = rawItems
          .map(parseRemoteCustomFaceItem)
          .filter((item): item is RemoteCustomSticker => item !== undefined)
        return { ok: true, items }
      }
      if (detailOutcome.kind === 'ok-but-empty' && Array.isArray(detailOutcome.data) && detailOutcome.data.length === 0) {
        return { ok: true, items: [] }
      }
      if (detailOutcome.kind === 'uncertain') {
        return { ok: false, reason: describeOutcomeFailure(detailOutcome) }
      }

      // 降级调用标准 OneBot / NapCat fetch_custom_face
      const fallbackOutcome = await deps.callAction('fetch_custom_face', { count: limit, return_type: 'url' })
      if (fallbackOutcome.kind === 'ok') {
        const rawItems = extractItemsArray(fallbackOutcome.data) ?? []
        const items = rawItems
          .map(parseRemoteCustomFaceItem)
          .filter((item): item is RemoteCustomSticker => item !== undefined)
        return { ok: true, items }
      }
      if (fallbackOutcome.kind === 'ok-but-empty' && Array.isArray(fallbackOutcome.data) && fallbackOutcome.data.length === 0) {
        return { ok: true, items: [] }
      }
      return { ok: false, reason: describeOutcomeFailure(fallbackOutcome) }
    },

    async add(input: AddNativeStickerInput): Promise<AddNativeStickerResult> {
      if (!deps.isOnline()) {
        return { ok: false, reason: 'QQ 通道未在线' }
      }
      const file = input.bytes !== undefined
        ? `base64://${Buffer.from(input.bytes).toString('base64')}`
        : input.filePath

      const outcome = await deps.callAction('add_custom_face', { file })
      if (outcome.kind !== 'ok') {
        return { ok: false, reason: describeOutcomeFailure(outcome) }
      }

      const rec = asRecord(outcome.data)
      const remoteEmojiId =
        asIdString(rec?.['emoji_id']) ??
        asIdString(rec?.['id']) ??
        asIdString(outcome.data)
      if (remoteEmojiId === undefined || remoteEmojiId === '') {
        return { ok: false, reason: '协议端 add_custom_face 未返回有效的 emoji_id' }
      }

      const md5 = input.bytes !== undefined
        ? createHash('md5').update(input.bytes).digest('hex')
        : asDisplayString(rec?.['md5'])?.trim().toLowerCase()
      const urlRaw = asDisplayString(rec?.['url'])?.trim()
      const url = urlRaw !== undefined && urlRaw !== '' ? urlRaw : undefined
      const length = input.bytes !== undefined
        ? input.bytes.byteLength
        : (asNumber(rec?.['size']) ?? asNumber(rec?.['length']))

      let descSynced: boolean | undefined
      const trimmedDesc = input.desc?.trim()
      if (trimmedDesc !== undefined && trimmedDesc !== '') {
        const modifyOutcome = await deps.callAction('modify_custom_face', {
          emoji_id: remoteEmojiId,
          desc: trimmedDesc.slice(0, 24),
        })
        descSynced = modifyOutcome.kind === 'ok'
      }

      return {
        ok: true,
        remoteEmojiId,
        ...(md5 === undefined || md5 === '' ? {} : { md5 }),
        ...(length === undefined ? {} : { length }),
        ...(url === undefined ? {} : { url }),
        ...(descSynced === undefined ? {} : { descSynced }),
      }
    },

    async modifyDesc(remoteEmojiId: string, desc: string) {
      if (!deps.isOnline()) {
        return { ok: false, reason: 'QQ 通道未在线' }
      }
      const outcome = await deps.callAction('modify_custom_face', {
        emoji_id: remoteEmojiId,
        desc: desc.trim().slice(0, 24),
      })
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return { ok: false, reason: describeOutcomeFailure(outcome) }
    },

    async send(input: SendNativeStickerInput): Promise<SendNativeStickerResult> {
      if (!deps.isOnline()) {
        return { status: 'failed', reason: 'QQ 通道未在线' }
      }
      const target = conversationToAction(input.conversationId)
      if (target === undefined) {
        return { status: 'failed', reason: '会话键无法解析成 QQ 发送目标' }
      }

      const hasFallbackUrl = input.remoteUrl !== undefined && input.remoteUrl.trim() !== ''
      if (endpointKind === 'napcat' && hasFallbackUrl) {
        return sendViaImageFallback(target, input.remoteUrl!.trim(), input.replyTo)
      }

      const sendParams: Record<string, unknown> = {
        emoji_id: input.remoteEmojiId,
        [target.key]: target.id,
        ...(input.replyTo !== undefined && input.replyTo !== '' ? { reply_to: input.replyTo } : {}),
      }

      const outcome = await deps.callAction('send_custom_face', sendParams)
      if (outcome.kind === 'ok') {
        const messageId = extractMessageId(outcome.data)
        return {
          status: 'sent',
          ...(messageId === undefined ? {} : { messageId }),
        }
      }

      // 严格保留 uncertain 语义：绝不降级重发或标成功
      if (outcome.kind === 'uncertain' || outcome.kind === 'ok-but-empty') {
        return {
          status: 'uncertain',
          reason: describeOutcomeFailure(outcome),
        }
      }

      if (isUnsupportedActionFailure(outcome) && hasFallbackUrl) {
        return sendViaImageFallback(target, input.remoteUrl!.trim(), input.replyTo)
      }

      return {
        status: 'failed',
        reason: describeOutcomeFailure(outcome),
      }
    },

    async remove(remoteEmojiId: string) {
      if (!deps.isOnline()) {
        return { ok: false, reason: 'QQ 通道未在线' }
      }
      const outcome = await deps.callAction('delete_custom_face', { emoji_id: remoteEmojiId })
      if (outcome.kind === 'ok') {
        return { ok: true }
      }
      return { ok: false, reason: describeOutcomeFailure(outcome) }
    },
  }
}
