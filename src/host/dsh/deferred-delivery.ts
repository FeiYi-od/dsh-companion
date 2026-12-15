import type { BilibiliInbound } from '../../channels/bilibili/channel-client.ts'
import type { InboundMessage, InboundRecall } from '../../channels/onebot11/inbound.ts'
import type { WechatInbound } from '../../channels/wechat/channel-client.ts'
import type { DouyinInbound } from '../../channels/douyin/channel-client.ts'
import type { TiebaInbound } from '../../channels/tieba/channel-client.ts'
import type { XiaoheiheInbound } from '../../channels/xiaoheihe/channel-client.ts'
import type { ZhihuInbound } from '../../channels/zhihu/channel-client.ts'
import type { ReplyAvailability } from '../../core/life/reply-availability.ts'
import { createDeferredInboxStore, type DeferredInboxItem } from '../../infrastructure/storage/deferred-inbox.ts'
import { createSqliteInbox, type DurableInbox } from '../../infrastructure/storage/deferred-sqlite.ts'

export type PlatformInbound = InboundMessage | BilibiliInbound | ZhihuInbound | WechatInbound | XiaoheiheInbound | TiebaInbound | DouyinInbound
export type DeferredReason = DeferredInboxItem<PlatformInbound>['holdReason']
type ScopedInbound = PlatformInbound & { readonly deferScope?: string }
type DeferredItem = DeferredInboxItem<ScopedInbound>
type DeferredRecall = InboundRecall & { readonly platform?: PlatformInbound['platform']; readonly botUin?: string }
type DeliveryResult = 'waiting' | 'accepted' | 'retry' | 'review' | void

const MAX_BATCH = 8
const MAX_BATCH_CHARS = 12_000
const RECALL_WINDOW_MS = 30 * 60_000

function sourceOf(message: ScopedInbound) {
  const { deferScope, platform, endpointId, botUin, conversation, senderId } = message
  const messageId = 'messageId' in message ? message.messageId ?? message.eventId : message.eventId
  return { deferScope, platform, endpointId, botUin, conversation, senderId, messageId }
}

function groupKey(message: PlatformInbound): string {
  return JSON.stringify([message.platform, message.endpointId, message.botUin, message.conversation, message.senderId])
}

export function deferredReplyReason(reason: DeferredReason): string {
  if (reason === 'sleep') return '之前在睡觉，刚看到消息'
  if (reason === 'class') return '之前在上课，刚看到消息'
  return '刚才在忙，没顾上看消息'
}

export function createDeferredDelivery(options: {
  readonly file: string
  readonly sqliteFile?: string
  readonly availability: () => ReplyAvailability | undefined
  readonly canDeliver: (message: PlatformInbound) => boolean
  readonly scope?: () => string
  readonly deliver: (message: PlatformInbound, reason: DeferredReason, signal: AbortSignal, sources: readonly PlatformInbound[]) => Promise<DeliveryResult>
  readonly onFault: (problem: 'storage' | 'full' | 'delivery' | 'account', error?: unknown) => void
  readonly mergeReplies?: () => boolean
  readonly now?: () => number
}) {
  const now = options.now ?? Date.now
  let store: DurableInbox<ScopedInbound> | undefined
  try {
    store = options.sqliteFile === undefined ? createDeferredInboxStore<ScopedInbound>(options.file)
      : createSqliteInbox(options.sqliteFile, options.file, (item) => JSON.stringify(sourceOf(item)), now)
  } catch (error) {
    options.onFault('storage', error)
  }
  // Old files used shorter keys. Reuse their IDs until those records have drained.
  const persistedIds = new Map(options.sqliteFile ? [] : store?.list().map(({ id, payload }) => [JSON.stringify(sourceOf(payload)), id]))
  const pending = new Map<string, {
    source: ReturnType<typeof sourceOf>
    active: { controller: AbortController; expiresAt: number }
  }>()
  const reading = new Set<string>()
  const awaitingRemoval = new Set<string>()
  let running = false
  let stopped = false
  let redrain = false
  let lastAcceptedAt: number | undefined
  let lastRetryAt: number | undefined
  let lastSend: { at: number; platform: string; outcome: string } | undefined

  function status() {
    const scope = options.scope?.()
    const availability = options.availability()
    const at = now()
    const counts = new Map<string, number>()
    const held = { sleep: 0, class: 0, busy: 0 }
    let queued = 0, review = 0, sending = 0, offline = 0, retrying = 0
    let oldestMs = 0
    for (const item of store?.list() ?? []) {
      if (item.payload.deferScope !== scope || reading.has(item.id) || awaitingRemoval.has(item.id)) continue
      if (item.state === 'review') { review++; continue }
      if (item.state === 'sending') { sending++; continue }
      queued++
      held[item.holdReason]++
      const platform = item.payload.platform
      counts.set(platform, (counts.get(platform) ?? 0) + 1)
      oldestMs = Math.max(oldestMs, at - item.receivedAtMs)
      if (!options.canDeliver(item.payload)) offline++
      if ((item.retryAt ?? 0) > at) retrying++
    }
    const blocked = availability === undefined ? 'starting' : !availability.available ? availability.reason
      : availability.exception === undefined ? undefined : 'temporary'
    return {
      storage: store === undefined ? 'unavailable' : store.transition ? 'sqlite' : 'json',
      queued, sending, review, retrying, offline, oldestMs, held, blocked,
      untilMs: availability && 'untilMs' in availability ? availability.untilMs : undefined,
      platforms: Object.fromEntries(counts), lastAcceptedAt, lastRetryAt, lastSend,
      pendingCleanup: awaitingRemoval.size,
    }
  }

  function cleanSignals() {
    for (const [id, { active }] of pending) if (active.expiresAt <= now()) pending.delete(id)
  }

  function flushRemovals(ids: readonly string[] = []) {
    for (const id of ids) awaitingRemoval.add(id)
    if (awaitingRemoval.size === 0) return
    try {
      store?.remove([...awaitingRemoval])
      awaitingRemoval.clear()
    } catch (error) {
      options.onFault('storage', error)
    }
  }

  return {
    status,
    noteSend(platform: string, outcome: string) {
      lastSend = { at: now(), platform, outcome }
    },
    alreadyQueued(message: PlatformInbound): boolean {
      if (stopped || !store?.has) return false
      // A retained upstream page may arrive again after the busy period ends.
      return store.has(JSON.stringify(sourceOf({ ...message, deferScope: options.scope?.() })))
    },
    waitingReason(message: PlatformInbound): DeferredReason | undefined {
      const key = groupKey(message)
      const scope = options.scope?.()
      return store?.list().find((item) => item.state !== 'review' && !reading.has(item.id) && !awaitingRemoval.has(item.id) &&
        item.payload.deferScope === scope && groupKey(item.payload) === key)?.holdReason
    },
    defer(messages: readonly PlatformInbound[], reason: DeferredReason): boolean {
      cleanSignals()
      let stored = true
      for (const message of messages) {
        if (store === undefined || stopped) {
          options.onFault('storage')
          return false
        }
        // A pull channel can retry with a known account. Never acknowledge an item that
        // cannot be matched to a logged-in account on replay. Live chat allows anonymous reads.
        if (!message.botUin && message.platform !== 'qq-napcat' && message.platform !== 'qq-snowluma' &&
            !(message.platform === 'bilibili' && message.conversation.startsWith('bilibili:live:'))) {
          options.onFault('account')
          stored = false
          continue
        }
        // Store only transport fields needed to replay, leaving protocol envelopes behind.
        const payload = { ...message, raw: null, ownerActionText: '', deferScope: options.scope?.() }
        const originalTime = 'sentAt' in message ? message.sentAt : undefined
        const receivedAtMs = originalTime ?? Date.parse(message.receivedAt)
        try {
          const key = JSON.stringify(sourceOf(payload))
          const id = persistedIds.get(key) ?? key
          if (pending.has(id)) continue
          const result = store.put({ id, holdReason: reason, receivedAtMs: Number.isFinite(receivedAtMs) ? receivedAtMs : now(), payload })
          if (result === 'full') {
            stored = false
            options.onFault('full')
          }
        } catch (error) {
          stored = false
          options.onFault('storage', error)
        }
      }
      return stored
    },
    // Persist before a long-poll transport advances its cursor. After a crash
    // the existing inbox recovers the message with the normal busy backlog.
    holdForReading(message: PlatformInbound) {
      const source = sourceOf({ ...message, deferScope: options.scope?.() })
      const key = JSON.stringify(source)
      const id = persistedIds.get(key) ?? key
      if (reading.has(id) || pending.has(id)) return undefined
      if (!this.defer([message], 'busy')) throw new Error('连续消息尚未落盘')
      const controller = new AbortController()
      const active = { controller, expiresAt: Number.POSITIVE_INFINITY }
      reading.add(id)
      pending.set(id, { source, active })
      return {
        signal: controller.signal,
        done(ok: boolean) {
          reading.delete(id)
          if (stopped) return
          if (ok) {
            active.expiresAt = now() + RECALL_WINDOW_MS
            flushRemovals([id])
          } else pending.delete(id)
        },
      }
    },
    recall(notice: DeferredRecall): void {
      cleanSignals()
      const scope = options.scope?.()
      const matches = (source: ReturnType<typeof sourceOf>) => {
        if (source.deferScope !== scope || source.conversation !== notice.conversation ||
          source.messageId !== notice.messageId || (notice.botUin !== undefined && source.botUin !== notice.botUin) ||
          (notice.platform !== undefined && source.platform !== notice.platform)) return false
        if (source.platform === 'wechat') {
          // The WeChat bridge uses "system" when no original sender is supplied.
          return notice.senderId === '' || notice.senderId === 'system' || source.senderId === notice.senderId
        }
        return (source.platform === 'qq-napcat' || source.platform === 'qq-snowluma') && source.senderId === notice.senderId
      }
      const matched: string[] = []
      for (const item of store?.list() ?? []) {
        if (matches(sourceOf(item.payload))) matched.push(item.id)
      }
      for (const { source, active } of pending.values()) {
        if (matches(source)) active.controller.abort()
      }
      flushRemovals(matched)
    },
    async drain(): Promise<void> {
      if (stopped || store === undefined) return
      if (running) {
        redrain = true
        return
      }
      running = true
      cleanSignals()
      const retryGroups = new Set<string>()
      try {
        // A previous successful dispatch or recall may still need its disk update.
        flushRemovals()
        do {
          redrain = false
          for (;;) {
            const availability = options.availability()
            if (stopped || availability?.available !== true || availability.exception !== undefined) return
            const scope = options.scope?.()
            const at = now()
            const blocked = new Set(retryGroups)
            const ready = store.list().filter((item) => {
              if (reading.has(item.id) || awaitingRemoval.has(item.id) || item.payload.deferScope !== scope ||
                  item.state === 'review' || item.state === 'sending') return false
              const key = groupKey(item.payload)
              if ((item.retryAt ?? 0) > at) blocked.add(key)
              return !blocked.has(key) && options.canDeliver(item.payload)
            })
            const first = ready[0]
            if (first === undefined) break
            const key = groupKey(first.payload)
            const batch: DeferredItem[] = []
            let chars = 0
            for (const item of ready) {
              if (batch.length > 0 && options.mergeReplies?.() === false) break
              if (groupKey(item.payload) !== key) {
                if (item.payload.conversation === first.payload.conversation) break
                continue
              }
              if (batch.length >= MAX_BATCH || (batch.length > 0 && chars + item.payload.text.length > MAX_BATCH_CHARS)) break
              chars += item.payload.text.length
              batch.push(item)
            }
            const ids = batch.map((item) => item.id)
            const combined = {
              text: batch.map((item) => item.payload.text).filter(Boolean).join('\n'),
              atMe: batch.some((item) => item.payload.atMe),
            }
            const original = first.payload
            const message: PlatformInbound = original.platform === 'qq-napcat' || original.platform === 'qq-snowluma'
              ? { ...original, ...combined, media: batch.flatMap(({ payload }) =>
                payload.platform === 'qq-napcat' || payload.platform === 'qq-snowluma' ? payload.media : []) }
              : { ...original, ...combined }
            const controller = new AbortController()
            const active = { controller, expiresAt: Number.POSITIVE_INFINITY }
            // Commit before external I/O. A crash after this point leaves a visible review item.
            store.transition?.(ids, 'sending')
            for (const item of batch) {
              pending.set(item.id, { source: sourceOf(item.payload), active })
            }
            try {
              const result = await options.deliver(message, first.holdReason, controller.signal, batch.map(item => item.payload))
              if (result === 'review' && store.transition) {
                store.transition(ids, 'review')
                for (const id of ids) pending.delete(id)
                continue
              }
              if (result === 'waiting') {
                store.transition?.(ids, 'waiting')
                for (const id of ids) pending.delete(id)
                return
              }
              if (result === 'accepted' || (!controller.signal.aborted && result !== 'retry')) {
                if (result === 'accepted') lastAcceptedAt = now()
                flushRemovals(ids)
              } else {
                retryGroups.add(key)
                for (const id of ids) pending.delete(id)
                lastRetryAt = now()
                store.transition?.(ids, 'retry')
              }
            } catch (error) {
              retryGroups.add(key)
              for (const id of ids) pending.delete(id)
              store.transition?.(ids, 'review')
              options.onFault('delivery', error)
            } finally {
              active.expiresAt = now() + RECALL_WINDOW_MS
            }
          }
        } while (redrain && !stopped)
      } catch (error) {
        options.onFault('delivery', error)
      } finally {
        running = false
        if (stopped) store.close?.()
      }
    },
    dispose(): void {
      if (stopped) return
      stopped = true
      for (const { active } of pending.values()) active.controller.abort()
      pending.clear()
      if (!running) store?.close?.()
    },
  }
}
