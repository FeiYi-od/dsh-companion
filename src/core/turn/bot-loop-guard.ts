/**
 * Bot 互刷防护（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「避免和其他 Bot 对话时一直互相回复，要有相关处理方式」
 *
 * ## 这是个真问题，不是假设
 *
 * QQ 群里有两个机器人时，最坏情况是这样：
 * ```
 * 她：今天天气不错 → @对方bot
 * 对方：是啊今天不错 → @她
 * 她：你也觉得？ → @对方bot
 * 对方：对啊对啊 → @她
 * ... 无限循环
 * ```
 * 烧 token、刷屏、把群友逼退群。而且**双方都觉得自己在正常聊天** ——
 * 没有哪一边是"恶意"的，所以不能靠人设自律解决，必须在协议层拦。
 *
 * ## 三层判据
 *
 * ```
 * ① 明确名单    用户配置的 bot QQ 号 → 直接不理（除非 @ 了她）
 * ② 时间特征    连续 N 轮且每轮间隔都极短 → 人打字不可能这么快
 * ③ 冷却        判定后静音 M 分钟，冷却期内该会话不再自动回复
 * ```
 *
 * ## 为什么第 ② 层看"间隔"而不是"内容"
 *
 * 因为**人类聊天的本质特征是会停顿**：
 * ```
 * 人    回复间隔 5-120 秒，长短随机，中途会走神
 * bot   间隔 1-3 秒，方差极小（就是一次模型调用 + 发送的耗时）
 * ```
 *
 * 按内容判定（"这句话像不像 bot 说的"）永远有误判 —— 有些人打字就是快、
 * 就是规整。按间隔判定是可测量的，而且**误判的代价很小**：最坏情况是
 * 把一个打字飞快的真人当成 bot，静音十分钟后自动解除。
 *
 * ## 为什么必须"连续 N 轮"而不是"单轮快"
 *
 * 单轮快很常见（对方正好在看手机）。要**连续几轮都是秒回**才可疑。
 * 默认 3 轮 —— 真人连续三次秒回不奇怪，连续十次就基本不是人了。
 */

/** 判定结果。 */
export type BotLoopVerdict =
  | { readonly kind: 'allow' }
  | {
      readonly kind: 'silence'
      /** 给人看的原因（会进日志）。 */
      readonly reason: string
      /** 冷却到什么时候（epoch ms）；`undefined` 表示只跳这一次。 */
      readonly until?: number
    }

/** 一个会话的连击状态。 */
interface StreakState {
  /** 最近一次入站的 sender。 */
  sender: string
  /** 连续同一 sender 的轮数。 */
  streak: number
  /** 最近一次入站时间。 */
  lastAt: number
  /** 冷却结束时间；0 表示没在冷却。 */
  mutedUntil: number
  /** 触发原因（面板展示用）。 */
  reason?: string
}

export interface BotLoopGuardOptions {
  /**
   * 已知的 bot 账号（平台侧的 senderId）。
   *
   * 这些 sender 发来的消息**默认不理**，除非 `atMe`（她被人点名了，
   * 那可能是真有人在指挥 bot 做事，得回）。
   */
  readonly knownBots?: readonly string[]
  /** 连续多少轮"秒回"算互刷。默认 3。 */
  readonly maxStreak?: number
  /** 单轮间隔低于这个值算"秒回"。默认 5000ms。 */
  readonly fastReplyMs?: number
  /** 判定后静音多久。默认 10 分钟。 */
  readonly cooldownMs?: number
  /** 冷却期内，@ 了她还算不算数。默认 `true`（点名优先，可能是真人在用）。 */
  readonly atMeOverridesCooldown?: boolean
  readonly now?: () => number
}

export interface BotLoopGuard {
  /**
   * 看一条入站消息，决定要不要理。
   *
   * **有副作用**：会推进连击计数与冷却状态。同一条消息只该调一次。
   */
  observe(input: {
    readonly conversationId: string
    readonly senderId: string
    readonly atMe: boolean
  }): BotLoopVerdict
  /** 某会话当前状态（面板 / 排障用）。 */
  state(conversationId: string): {
    readonly streak: number
    readonly sender: string
    readonly mutedUntil: number
    readonly reason?: string
  } | undefined
  /** 手动解除某会话的冷却。 */
  reset(conversationId: string): void
  /** 全部会话的快照。 */
  snapshot(): readonly {
    readonly conversationId: string
    readonly streak: number
    readonly sender: string
    readonly mutedForMs: number
    readonly reason?: string
  }[]
}

export const BOT_LOOP_DEFAULTS = {
  maxStreak: 3,
  fastReplyMs: 5_000,
  cooldownMs: 10 * 60_000,
} as const

/**
 * 创建防护器。
 *
 * 状态在内存里（重启清零）—— 这是**有意的**：互刷是短时间内的现象，
 * 持久化它只会让"昨天被静音的会话今天还要手动解"。
 */
export function createBotLoopGuard(options: BotLoopGuardOptions = {}): BotLoopGuard {
  const knownBots = new Set((options.knownBots ?? []).map((id) => id.trim()).filter((id) => id.length > 0))
  const maxStreak = Math.max(2, options.maxStreak ?? BOT_LOOP_DEFAULTS.maxStreak)
  const fastReplyMs = Math.max(500, options.fastReplyMs ?? BOT_LOOP_DEFAULTS.fastReplyMs)
  const cooldownMs = Math.max(10_000, options.cooldownMs ?? BOT_LOOP_DEFAULTS.cooldownMs)
  const atMeWins = options.atMeOverridesCooldown ?? true
  const now = options.now ?? (() => Date.now())

  const states = new Map<string, StreakState>()

  const touch = (conversationId: string): StreakState => {
    const existing = states.get(conversationId)
    if (existing !== undefined) return existing
    const fresh: StreakState = { sender: '', streak: 0, lastAt: 0, mutedUntil: 0 }
    states.set(conversationId, fresh)
    return fresh
  }

  return {
    observe(input) {
      const at = now()
      const state = touch(input.conversationId)

      /* ① 冷却期：还没到点就继续静音 */
      if (state.mutedUntil > at) {
        if (input.atMe && atMeWins) {
          /*
           * 被点名了 —— 优先当"真人用 bot 指挥"处理。
           * 但仍记着冷却，下一轮没点名继续静音。
           */
          return { kind: 'allow' }
        }
        return {
          kind: 'silence',
          reason: state.reason ?? '冷却中',
          until: state.mutedUntil,
        }
      }

      /* 冷却到期，清掉 */
      if (state.mutedUntil !== 0 && state.mutedUntil <= at) {
        state.mutedUntil = 0
        state.reason = undefined
      }

      /* ② 明确名单：直接不理（除非被点名） */
      if (knownBots.has(input.senderId) && !input.atMe) {
        return { kind: 'silence', reason: `已知 bot（${input.senderId}），没点名就不接` }
      }

      /*
       * ③ 连击：同一 sender + 间隔极短 → 推进
       *
       * `lastAt === 0` 表示这个会话第一次来消息，`streak` 从 1 起。
       */
      const gap = state.lastAt === 0 ? Number.POSITIVE_INFINITY : at - state.lastAt
      const sameSender = state.sender === input.senderId
      const fast = gap <= fastReplyMs

      if (sameSender && fast) {
        state.streak += 1
      } else {
        state.streak = 1
      }
      state.sender = input.senderId
      state.lastAt = at

      if (state.streak >= maxStreak) {
        /*
         * 触发了。**除了名单里的 bot，任何人连续快速往返这么多次都会被静音** ——
         * 包括真人。这是有意的：误判代价只是十分钟不理，而漏判代价是刷屏烧钱。
         */
        state.mutedUntil = at + cooldownMs
        state.reason = `连续 ${String(state.streak)} 轮秒回（间隔 ≤ ${String(Math.round(fastReplyMs / 1000))} 秒），疑似 bot 互刷`
        return {
          kind: 'silence',
          reason: state.reason,
          until: state.mutedUntil,
        }
      }

      return { kind: 'allow' }
    },

    state(conversationId) {
      const state = states.get(conversationId)
      if (state === undefined) return undefined
      return {
        streak: state.streak,
        sender: state.sender,
        mutedUntil: state.mutedUntil,
        ...(state.reason === undefined ? {} : { reason: state.reason }),
      }
    },

    reset(conversationId) {
      const state = states.get(conversationId)
      if (state === undefined) return
      state.mutedUntil = 0
      state.streak = 0
      state.lastAt = 0
      state.sender = ''
      state.reason = undefined
    },

    snapshot() {
      const at = now()
      return [...states.entries()]
        .filter(([, state]) => state.streak > 0)
        .map(([conversationId, state]) => ({
          conversationId,
          streak: state.streak,
          sender: state.sender,
          mutedForMs: Math.max(0, state.mutedUntil - at),
          ...(state.reason === undefined ? {} : { reason: state.reason }),
        }))
    },
  }
}
