import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ConversationId } from '../../contracts/common.ts'
import type { OutboundIntent } from '../../contracts/events.ts'
import type { EndpointActionOutcome } from '../../channels/onebot11/transport/transport.ts'
import { detectImageMime } from './sticker-downloader.ts'

/** 旧库用 qq 标记会话。仅在当前适配器和会话的端点相同时补齐协议类型。 */
export function stickerPlatform(binding?:{platform:string;endpointId:string;conversation:string},endpoint?:{endpointId:string;platform?:string}){
  if(!binding)return
  if(binding.platform==='wechat'||binding.platform==='qq-napcat'||binding.platform==='qq-snowluma')return binding.platform
  if(binding.platform!=='qq'||!endpoint||endpoint.endpointId!==binding.endpointId||
      !binding.conversation.startsWith(binding.endpointId+':'))return
  if(endpoint.platform==='qq-napcat'||endpoint.platform==='qq-snowluma')return endpoint.platform
}

export interface StickerConversationScope {
  readonly conversationId: string
  readonly platform: 'qq-napcat' | 'qq-snowluma' | 'wechat'
  readonly callId: string
  readonly replyTo?: string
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

// 通用 HTTP 客户端只检查 data 非空。发送表情还需要可核对的消息编号。
function deliveryStatus(reply: EndpointActionOutcome): 'sent' | 'failed' | 'uncertain' {
  if (reply.status === 'async' || reply.httpStatus >= 500) return 'uncertain'
  if (reply.kind === 'failed') return 'failed'
  const id = (reply.data as { message_id?: unknown } | null)?.message_id
  const validId = typeof id === 'number' ? Number.isSafeInteger(id) && id !== 0 :
    typeof id === 'string' && /^-?[1-9]\d{0,23}$/u.test(id)
  return reply.kind === 'ok' && reply.dataPresent && validId && reply.retcode === 0 &&
    (reply.status === 'ok' || reply.status === null) && reply.httpStatus >= 200 && reply.httpStatus < 300
    ? 'sent' : 'uncertain'
}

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
      { readonly ok: true; readonly stickerId: string } | { readonly ok: false; readonly reason: string; readonly uncertain?: true }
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

        let data: ReturnType<typeof stickerData>
        try {
          data = stickerData(asset, deps.sharedHostDir, deps.sharedContainerDir)
        } catch {
          return { ok: false, reason: '表情素材暂时读不到，请换一张' }
        }
        if (!scope.isActive()) return { ok: false, reason: '当前会话已取消或绑定已失效' }
        // Reserve before sending so a lost receipt or a restart cannot duplicate the delivery.
        deps.db.prepare(`insert into sticker_delivery (sticker_id, scope, conversation_id, status, idem_key, at)
          values (?, 'outbound', ?, 'uncertain', ?, ?)`).run(asset.stickerId, conversationId, intentKey, at)
        reserved = true
        const reply = scope.replyTo === undefined ? [] : [{
          type: 'reply', raw: { type: 'reply', data: { id: scope.replyTo } }, normalized: { kind: 'quote' as const },
        }]
        const outcome = await deps.send({
          intentKey,
          platform,
          conversationId: conversationId as ConversationId,
          segments: [...reply, {
            type: asset.kind,
            raw: { type: asset.kind, data },
            normalized: { kind: 'media', media: { kind: asset.kind, fileName: basename(asset.path) } },
          }],
          producedBy: scope.origin ?? 'conversation',
          createdAt: new Date(at).toISOString(),
        })
        const status = deliveryStatus(outcome)
        deps.db.prepare('update sticker_delivery set status = ? where idem_key = ?').run(status, intentKey)
        if (status === 'sent') return { ok: true, stickerId: asset.stickerId }
        if (status === 'uncertain') return { ok: false, uncertain: true, reason: '未收到确定的投递回执，请勿重发' }
        return { ok: false, reason: 'QQ 未能发出这张表情' }
      } catch {
        if (reserved) return { ok: false, uncertain: true, reason: '投递结果暂时无法确认，请勿重发' }
        return { ok: false, reason: '表情投递记录暂不可用' }
      } finally {
        busyChats.delete(conversationId)
      }
    },
  }
}

function stickerData(asset: StickerAsset, hostDir?: string, containerDir?: string) {
  if (asset.kind !== 'video' || !hostDir || !containerDir) {
    const bytes = readFileSync(asset.path)
    const file = `base64://${bytes.toString('base64')}`
    // 旧版收录的 GIF 也可能叫 .png，按文件头识别，与 QQ 自定义表情的图片通道一致。
    return asset.kind === 'image' && detectImageMime(bytes)?.ext === 'gif'
      ? { file, sub_type: 1, summary: '[动画表情]' } : { file }
  }

  // OneBot reads video paths inside the endpoint container.
  const name = basename(asset.path)
  mkdirSync(hostDir, { recursive: true })
  const destination = join(hostDir, name)
  const source = statSync(asset.path)
  const staged = statSync(destination, { throwIfNoEntry: false })
  if (staged?.size !== source.size || staged.mtimeMs < source.mtimeMs) copyFileSync(asset.path, destination)
  return { file: `${containerDir.replace(/\/$/, '')}/${name}` }
}
