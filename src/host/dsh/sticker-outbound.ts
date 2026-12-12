import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ConversationId } from '../../contracts/common.ts'
import type { OutboundIntent } from '../../contracts/events.ts'
import type { EndpointActionOutcome } from '../../channels/onebot11/transport/transport.ts'

export interface StickerConversationScope {
  readonly conversationId: string
  readonly platform: 'qq-napcat' | 'qq-snowluma' | 'wechat'
  readonly callId: string
  readonly origin?: 'panel'
  readonly isActive: () => boolean
  readonly canManageFavorites: () => boolean
}

interface StickerAsset {
  readonly stickerId: string
  readonly path: string
  readonly kind: 'image' | 'video'
}

const REPEAT_COOLDOWN = 6 * 3_600_000
const CHAT_COOLDOWN = 60_000

export function createStickerOutbound(deps: {
  readonly db: DatabaseSync
  readonly now: () => number
  readonly send: ((intent: OutboundIntent) => Promise<EndpointActionOutcome>) | undefined
  readonly sharedHostDir?: string
  readonly sharedContainerDir?: string
}) {
  const busyChats = new Set<string>()
  const recent = (stickerId: string, conversationId: string, at: number): boolean =>
    deps.db.prepare(`select 1 from sticker_delivery
      where sticker_id = ? and conversation_id = ? and at >= ? and status in ('sent','uncertain')
      limit 1`).get(stickerId, conversationId, at - REPEAT_COOLDOWN) !== undefined

  return {
    usedRecently(stickerId: string, conversationId: string): boolean {
      try {
        return recent(stickerId, conversationId, deps.now())
      } catch {
        return false
      }
    },

    async send(asset: StickerAsset, scope: StickerConversationScope): Promise<
      { readonly ok: true; readonly stickerId: string } | { readonly ok: false; readonly reason: string }
    > {
      if (deps.send === undefined) return { ok: false, reason: '当前 QQ 会话没有出站通道' }
      if (!scope.isActive()) return { ok: false, reason: '当前会话已取消或绑定已失效' }
      const { conversationId, platform } = scope
      if (platform === 'wechat') return { ok: false, reason: '微信请通过原生自定义表情发送通道投递' }
      if (busyChats.has(conversationId)) return { ok: false, reason: '当前会话正在发送表情，请勿重复发送' }

      const at = deps.now()
      const intentKey = `sticker:${conversationId}:${scope.callId}`
      let reserved = false
      busyChats.add(conversationId)
      try {
        if (deps.db.prepare('select 1 from sticker_delivery where idem_key = ?').get(intentKey) !== undefined) {
          return { ok: false, reason: '这次表情调用已处理，请勿重复发送' }
        }
        if (recent(asset.stickerId, conversationId, at)) {
          return { ok: false, reason: '同一张表情最近已在当前会话发送过' }
        }
        const chatCooldown = deps.db.prepare(`select 1 from sticker_delivery
          where scope = 'outbound' and conversation_id = ? and at >= ? and status in ('sent','uncertain')
          limit 1`).get(conversationId, at - CHAT_COOLDOWN)
        if (chatCooldown !== undefined) return { ok: false, reason: '刚在当前会话发过表情，先继续聊' }

        let file: string
        try {
          file = stickerFile(asset, deps.sharedHostDir, deps.sharedContainerDir)
        } catch {
          return { ok: false, reason: '表情素材暂时读不到，请换一张' }
        }
        if (!scope.isActive()) return { ok: false, reason: '当前会话已取消或绑定已失效' }
        // Reserve before sending so a lost receipt or a restart cannot duplicate the delivery.
        deps.db.prepare(`insert into sticker_delivery (sticker_id, scope, conversation_id, status, idem_key, at)
          values (?, 'outbound', ?, 'uncertain', ?, ?)`).run(asset.stickerId, conversationId, intentKey, at)
        reserved = true
        const outcome = await deps.send({
          intentKey,
          platform,
          conversationId: conversationId as ConversationId,
          segments: [{
            type: asset.kind,
            raw: { type: asset.kind, data: { file } },
            normalized: { kind: 'media', media: { kind: asset.kind, fileName: basename(asset.path) } },
          }],
          producedBy: scope.origin ?? 'conversation',
          createdAt: new Date(at).toISOString(),
        })
        const status = outcome.kind === 'ok' ? 'sent' : outcome.kind === 'failed' ? 'failed' : 'uncertain'
        deps.db.prepare('update sticker_delivery set status = ? where idem_key = ?').run(status, intentKey)
        if (status === 'sent') return { ok: true, stickerId: asset.stickerId }
        return {
          ok: false,
          reason: status === 'uncertain' ? '未收到确定的投递回执，请勿重发' : 'QQ 未能发出这张表情',
        }
      } catch {
        return { ok: false, reason: reserved ? '投递结果暂时无法确认，请勿重发' : '表情投递记录暂不可用' }
      } finally {
        busyChats.delete(conversationId)
      }
    },
  }
}

function stickerFile(asset: StickerAsset, hostDir?: string, containerDir?: string): string {
  if (asset.kind !== 'video' || !hostDir || !containerDir) {
    return `base64://${readFileSync(asset.path).toString('base64')}`
  }

  // OneBot reads video paths inside the endpoint container.
  const name = basename(asset.path)
  mkdirSync(hostDir, { recursive: true })
  const destination = join(hostDir, name)
  const source = statSync(asset.path)
  const staged = statSync(destination, { throwIfNoEntry: false })
  if (staged?.size !== source.size || staged.mtimeMs < source.mtimeMs) copyFileSync(asset.path, destination)
  return `${containerDir.replace(/\/$/, '')}/${name}`
}
