/**
 * B 站消息源（2026-11-10）。
 *
 * ## 这一层的唯一职责
 *
 * **把 B 站的消息搬进 `dsh-companion` 既有的人机回路。**
 *
 * 不判断、不回复、不记事 —— 那些都是 `onMessage` 之后的事。
 *
 * ```
 * 轮询私信 / 收弹幕
 *   → 转成 InboundMessage（和 QQ 完全同一个形状）
 *     → 交给 onMessage
 *       → reply gate → enterTurn → 人设与记忆 → 模型
 *         → sendOutbound → 这条通道发出去
 * ```
 *
 * **这是"完全配套"的含义**：她记得在 QQ 里说过的话，因为记忆是同一个；
 * 人设、好感度、日程、日记也都共用。B 站只是另一个说话的地方。
 *
 * ## 轮询节奏（学 astrbot_plugin_bilibili_ai_bot）
 *
 * ```
 * 空闲      180 秒一轮        —— 没人说话时别去打扰平台
 * 活跃      60 秒一轮        —— 刚收到消息，她可能还在聊
 * 活跃窗口  收到消息后 600 秒 —— 过了就退回空闲
 * ```
 *
 * 这个设计很重要：**固定 60 秒轮询是一天 1440 次请求**，小号扛不住；
 * 而固定 180 秒又会让"正在聊"变得很迟钝。
 */

import type { BilibiliApi, BilibiliMessage } from './bilibili-api.ts'

/** 空闲期轮询间隔（毫秒）。 */
export const IDLE_POLL_INTERVAL_MS = 180_000
/** 收到消息后的活跃期轮询间隔（毫秒）。 */
export const ACTIVE_POLL_INTERVAL_MS = 60_000
/** 收到消息后保持活跃的时长（毫秒）。 */
export const ACTIVE_WINDOW_MS = 600_000

/** 与 QQ 通道同一个形状 —— 这是"能接进 onMessage"的前提。 */
export interface BilibiliInbound {
  readonly eventId: string
  readonly platform: 'bilibili'
  readonly endpointId: string
  readonly botUin: string
  readonly conversation: string
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly atMe: boolean
  readonly receivedAt: string
  readonly raw: unknown
}

export interface BilibiliSourceDeps {
  readonly api: BilibiliApi
  /** 自己的 uid（作为 `botUin`）。 */
  readonly selfUid: () => string | undefined
  readonly onMessage: (message: BilibiliInbound) => void | Promise<void>
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly now?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (handle: unknown) => void
}

export interface BilibiliSource {
  /** 启动轮询。 */
  start(): void
  /** 停止轮询。 */
  stop(): void
  /** 当前节奏（面板诊断用）。 */
  status(): {
    readonly running: boolean
    readonly active: boolean
    readonly lastPollAt?: string
    readonly lastMessageAt?: string
    readonly delivered: number
    readonly intervalMs: number
  }
  /** 立刻拉一次（排障 / 面板「检查新消息」按钮用）。 */
  pollNow(): Promise<number>
}

/** 把一条 B 站消息转成 InboundMessage 形状。 */
export function toInbound(message: BilibiliMessage, selfUid: string): BilibiliInbound {
  return {
    eventId: message.id,
    platform: 'bilibili',
    endpointId: `bilibili-${selfUid}`,
    botUin: selfUid,
    conversation: message.conversation,
    senderId: message.senderId,
    senderName: message.senderName,
    text: message.text,
    /*
     * 私信是**直接对她说**的，等同于 QQ 的 private —— reply gate 里
     * 私聊是"永远回"，这正是我们要的。
     * 弹幕算是群聊，要看有没有 @ 才算叫她。
     */
    atMe: message.kind === 'dm' ? true : message.text.includes('@'),
    receivedAt: message.at,
    raw: message,
  }
}

export function createBilibiliSource(deps: BilibiliSourceDeps): BilibiliSource {
  const log = deps.log ?? ((): void => {})
  const now = deps.now ?? Date.now
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number): unknown => setTimeout(fn, ms))
  const clearTimer =
    deps.clearTimer ?? ((handle: unknown): void => clearTimeout(handle as ReturnType<typeof setTimeout>))

  let timer: unknown
  let running = false
  let stopped = false
  let activeUntil = 0
  let lastPollAt = 0
  let lastMessageAt = 0
  let delivered = 0
  /** 第一次拉取时把已有的都当历史跳过 —— 否则一上线就回一堆旧消息。 */
  let primed = false

  const interval = (): number => (now() < activeUntil ? ACTIVE_POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS)

  const tick = async (): Promise<void> => {
    if (stopped) return
    lastPollAt = now()

    const selfUid = deps.selfUid()
    if (selfUid === undefined || selfUid.length === 0) {
      schedule()
      return
    }

    let messages: readonly BilibiliMessage[] = []
    try {
      messages = await deps.api.pollDm()
    } catch (error: unknown) {
      log('warn', `[companion:bilibili] 轮询异常：${error instanceof Error ? error.message : 'unknown'}`)
      schedule()
      return
    }

    if (!primed) {
      /*
       * 首次拉取：把返回的都标记为"已见"但**不交付**。
       *
       * 这是 astrbot 插件的做法，理由很实在：装机那一刻收件箱里可能躺着
       * 几十条历史私信，全交付就是让她对着几天前的消息逐条自言自语。
       */
      primed = true
      if (messages.length > 0) {
        log('info', `[companion:bilibili] 首次拉取跳过 ${String(messages.length)} 条历史私信（正常行为）`)
      }
      schedule()
      return
    }

    for (const message of messages) {
      if (stopped) break
      activeUntil = now() + ACTIVE_WINDOW_MS
      lastMessageAt = now()
      delivered += 1
      try {
        await deps.onMessage(toInbound(message, selfUid))
      } catch (error: unknown) {
        log(
          'warn',
          `[companion:bilibili] 交付失败 ${message.id}：${error instanceof Error ? error.message : 'unknown'}`,
        )
      }
    }

    schedule()
  }

  const schedule = (): void => {
    if (stopped) return
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(() => {
      timer = undefined
      void tick()
    }, interval())
  }

  return {
    start() {
      if (running) return
      running = true
      stopped = false
      schedule()
      log('info', '[companion:bilibili] 私信轮询已启动')
    },

    stop() {
      running = false
      stopped = true
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
      log('info', '[companion:bilibili] 私信轮询已停止')
    },

    status() {
      return {
        running,
        active: now() < activeUntil,
        ...(lastPollAt === 0 ? {} : { lastPollAt: new Date(lastPollAt).toISOString() }),
        ...(lastMessageAt === 0 ? {} : { lastMessageAt: new Date(lastMessageAt).toISOString() }),
        delivered,
        intervalMs: interval(),
      }
    },

    async pollNow() {
      const selfUid = deps.selfUid()
      if (selfUid === undefined || selfUid.length === 0) return 0
      const messages = await deps.api.pollDm()
      let count = 0
      for (const message of messages) {
        activeUntil = now() + ACTIVE_WINDOW_MS
        lastMessageAt = now()
        delivered += 1
        count += 1
        await deps.onMessage(toInbound(message, selfUid))
      }
      return count
    },
  }
}
