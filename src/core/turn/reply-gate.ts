/**
 * 回复闸门（2026-11-09）。
 *
 * ## 用户的要求（两次，最后收敛成这样）
 *
 * ```
 * 第一次：「避免和其他 Bot 对话时一直互相回复，要有相关处理方式」
 * 第二次：「你就设置成不一定什么消息都回就行了」
 * ```
 *
 * 第二条把问题**简化对了**。原来我打算做「识别 bot → 拒」，那条路要么靠
 * 名单（配不全）、要么靠内容判定（永远误判）。而真实情况是：
 *
 * > **一个人不会每句话都接。**
 *
 * 群里闲聊她插两句嘴、有人问她她好好答、半夜刷屏她不理 —— 这就是
 * 「不一定什么都回」。Bot 互刷只是这个规则的一个特例：互相秒回的时候，
 * 恰恰是最该闭嘴的时候。
 *
 * ## 判定顺序（从硬到软）
 *
 * ```
 * ① 冷却中          不回（被判定成互刷之后的静默期）
 * ② 已知 bot 没点名   不回（名单里的账号，没 @ 就不接）
 * ③ 私聊            回（一对一是她的本分，没有"心情不好不理你"这一说）
 * ④ 被 @ / 点名      回（点名优先：可能是真人在用 bot 指挥）
 * ⑤ 连续秒回超限     不回 + 进冷却（互刷防护）
 * ⑥ 概率判定        按"问句 / 有内容 / 纯闲聊"给不同概率
 * ```
 *
 * ## 为什么概率要分档，而不是一个数
 *
 * ```
 * 「在吗」                    纯闲聊    15%
 * 「你觉得这个方案怎么样」      问句      75%
 * 「我今天被开除了，想找你聊聊」  有内容    45% → 但其实该回
 * ```
 *
 * 三档不够细，但比一个数好。真正的判断该交给模型 —— 这层闸门的职责是
 * **把"根本不值得开一轮模型"的消息挡掉**，省 token，也避免她变成复读机。
 *
 * ## 为什么私聊一律回
 *
 * 私聊里"她今天不想说话"不是性格，是故障。用户会以为 bot 挂了。
 * 群聊里沉默是自然，私聊里沉默是 bug。
 */

/** 决策结果。 */
import { createTopicTracker } from './topic-end.ts'

export type ReplyDecision =
  | { readonly kind: 'reply'; readonly reason: string }
  | { readonly kind: 'skip'; readonly reason: string; readonly until?: number }

/** 各场景的基础回复概率（0–1）。 */
export interface ReplyRates {
  /** 群里被问问题。 */
  readonly question: number
  /** 群里说了一件有内容的事（长消息）。 */
  readonly substantial: number
  /** 群里纯闲聊、没点名、没问句。 */
  readonly chatter: number
}

/*
 * 默认概率（2026-11-12 大幅上调）。
 *
 * ## 为什么改
 *
 * 原来 `question 0.75 / substantial 0.45 / chatter 0.15`，而 `substantialChars`
 * 门槛是 20 字 —— 于是群里**几乎所有不 @ 的话都被归成"闲聊"，只有 15% 会接**。
 *
 * NAS 实测日志（群里三人群，一句话不 @ 她）：
 *
 * ```text
 * 入站 snowluma:group:100000004 ← 100000001（8 字）
 * 这轮不接（群聊·闲聊（15% 没中，这条不接））
 * 入站 snowluma:group:100000004 ← 100000005（18 字）
 * 这轮不接（群聊·闲聊（15% 没中，这条不接））
 * ```
 *
 * 用户的原话是「不@不说话啊」—— 他要在群里**能自然插话**的角色，
 * 不是一个只有被呼叫才响的应答机。
 *
 * ## 新值怎么定的
 *
 * ```text
 * 问句    0.95   被问了还不答，那才是 bug
 * 有内容  0.85   说了件正经事，接一句是礼貌
 * 闲聊    0.60   群里有动静，六成概率搭一嘴
 * ```
 *
 * 防刷屏不靠"压低概率"，靠后面那三道真闸：
 * 连续三轮秒回 → 静默 10 分钟、话题结束 → 不接、冷却中 → 不接。
 * 概率只负责"她想不想说话"，不该兼任限流。
 */
export const DEFAULT_REPLY_RATES: ReplyRates = {
  question: 0.95,
  substantial: 0.85,
  chatter: 0.6,
}

/**
 * 主人 / 高权重账号在群里的回复概率（2026-11-12）。
 *
 * ## 用户的要求
 *
 * 「主人说话的权重调高，不需要主人@也提供搭话几率」。
 *
 * ## 原来错在哪
 *
 * 群里所有人一视同仁：核心联系人不 @ 时，也和普通群成员一样走 60% 的闲聊概率。
 * 根据关系分层配置（`relationshipBoundaries.tiers`），高亲密档位的互动倾向前置更高，
 * 回复概率不应与普通联系人一致。
 *
 * ## 新值
 *
 * ```text
 * 问句    1.00   主人问话必答。答不上来也该说一句「这个鱼鱼不造」
 * 有内容  0.95   几乎必接
 * 闲聊    0.90   十句里搭九句
 * ```
 *
 * 剩下那 10% 不是"懒得理"，是让「正在忙别的」「刚才刚说过」这类
 * 自然沉默还有机会发生 —— 100% 必回会变成应答机，一样不像人。
 */
export const DEFAULT_OWNER_REPLY_RATES: ReplyRates = {
  question: 1,
  substantial: 0.95,
  chatter: 0.9,
}

export interface ReplyGateOptions {
  /** 已知的 bot 账号（senderId）。没点名就不接。 */
  readonly knownBots?: readonly string[]
  /**
   * 主人 / 高权重账号（senderId，即 QQ 号）。
   *
   * 见 `DEFAULT_OWNER_REPLY_RATES` 的注释。默认空 —— 不传就是老行为（全员一视同仁）。
   */
  readonly ownerIds?: readonly string[]
  /** 主人在群里的回复概率；缺省用 `DEFAULT_OWNER_REPLY_RATES`。 */
  readonly ownerRates?: Partial<ReplyRates>
  /**
   * 冷却期内主人说话是否也放行。默认 `true`。
   *
   * 为什么：连击冷却本来是防"两个 bot 互刷"，而主人连发三条消息是很正常的事
   * —— 她被静默十分钟、主人说什么都没回音，那才是最糟的体感。
   */
  readonly ownerOverridesCooldown?: boolean
  /** 连续多少轮"秒回"判定互刷。默认 3。 */
  readonly maxStreak?: number
  /** 单轮间隔低于这个值算秒回。默认 5000ms。 */
  readonly fastReplyMs?: number
  /** 判定互刷后静默多久。默认 10 分钟。 */
  readonly cooldownMs?: number
  /** 超过这个字数算"有内容"。默认 20。 */
  readonly substantialChars?: number
  /**
   * 冷却期内被 @ 还算不算数。默认 `true`。
   *
   * 点名优先：群里有人真的在指挥 bot 做事，那条得回。
   */
  readonly atMeOverridesCooldown?: boolean
  /** 话题结束判定的参数（透传给 `topic-end.ts`）。 */
  readonly topic?: Parameters<typeof createTopicTracker>[0] extends { gate?: infer G } ? G : never
  readonly rates?: Partial<ReplyRates>
  readonly now?: () => number
  /** 随机数源（注入便于测试）。 */
  readonly random?: () => number
}

export interface ReplyGate {
  /**
   * 看一条入站，决定回不回。
   *
   * **有副作用**：推进连击计数与冷却。同一条消息只该调一次。
   */
  observe(input: {
    readonly conversationId: string
    readonly senderId: string
    readonly atMe: boolean
    readonly isPrivate: boolean
    readonly text: string
  }): ReplyDecision
  /** 某会话状态（面板 / 排障用）。 */
  state(conversationId: string): {
    readonly streak: number
    readonly sender: string
    readonly mutedForMs: number
    readonly reason?: string
  } | undefined
  /**
   * 记一条"她说了话"（2026-11-09）。
   *
   * 话题判定要知道最后一条是谁说的 —— 她刚说完，对方没接，就不该自己接着说。
   */
  recordOwnTurn(conversationId: string, text: string): void
  /** 手动解除冷却。 */
  reset(conversationId: string): void
  snapshot(): readonly {
    readonly conversationId: string
    readonly streak: number
    readonly sender: string
    readonly mutedForMs: number
    readonly reason?: string
  }[]
}

export const REPLY_GATE_DEFAULTS = {
  maxStreak: 3,
  fastReplyMs: 5_000,
  cooldownMs: 10 * 60_000,
  /*
   * 20 → 12（2026-11-12）。
   *
   * 「有内容」的门槛原来写 20 字，而中文聊天里一句完整的话常常只有十几个字：
   * 「今天好热啊不想动」8 字、「我刚把那个 bug 修了」10 字。
   * 门槛太高，这些全被归成"闲聊"、只给 15% —— 群里就是这个体感。
   *
   * 12 字能覆盖"说了件具体的事"，又不至于把「在吗」也算进去。
   */
  substantialChars: 12,
} as const

interface GateState {
  sender: string
  streak: number
  lastAt: number
  mutedUntil: number
  reason?: string
}

const QUESTION_MARKERS = ['?', '？', '吗', '呢', '怎么', '为什么', '啥', '如何', '是不是', '能不能', '要不要']

/** 粗判是不是问句。宁可漏判（当闲聊），不要误判（当问句一律回）。 */
export function looksLikeQuestion(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return false
  return QUESTION_MARKERS.some((marker) => trimmed.includes(marker))
}

export function createReplyGate(options: ReplyGateOptions = {}): ReplyGate {
  const knownBots = new Set((options.knownBots ?? []).map((id) => id.trim()).filter((id) => id.length > 0))
  const ownerIds = new Set((options.ownerIds ?? []).map((id) => id.trim()).filter((id) => id.length > 0))
  const ownerWinsCooldown = options.ownerOverridesCooldown ?? true
  const maxStreak = Math.max(2, options.maxStreak ?? REPLY_GATE_DEFAULTS.maxStreak)
  const fastReplyMs = Math.max(500, options.fastReplyMs ?? REPLY_GATE_DEFAULTS.fastReplyMs)
  const cooldownMs = Math.max(10_000, options.cooldownMs ?? REPLY_GATE_DEFAULTS.cooldownMs)
  const substantialChars = Math.max(4, options.substantialChars ?? REPLY_GATE_DEFAULTS.substantialChars)
  const atMeWins = options.atMeOverridesCooldown ?? true
  const now = options.now ?? (() => Date.now())
  const random = options.random ?? Math.random
  const rates: ReplyRates = {
    question: clampRate(options.rates?.question, DEFAULT_REPLY_RATES.question),
    substantial: clampRate(options.rates?.substantial, DEFAULT_REPLY_RATES.substantial),
    chatter: clampRate(options.rates?.chatter, DEFAULT_REPLY_RATES.chatter),
  }
  /* 主人档：没配就沿用默认的"高一档" —— 传了 ownerIds 却不给 rates 时也能生效 */
  const ownerRates: ReplyRates = {
    question: clampRate(options.ownerRates?.question, DEFAULT_OWNER_REPLY_RATES.question),
    substantial: clampRate(options.ownerRates?.substantial, DEFAULT_OWNER_REPLY_RATES.substantial),
    chatter: clampRate(options.ownerRates?.chatter, DEFAULT_OWNER_REPLY_RATES.chatter),
  }

  const states = new Map<string, GateState>()

  /*
   * 每个会话一个话题跟踪器（2026-11-09）。
   *
   * 只保留最近 12 轮 —— 判断"聊完没有"不需要长历史，而且长历史会让
   * 前面的内容一直拖着不结束。
   */
  const trackers = new Map<string, ReturnType<typeof createTopicTracker>>()
  const trackerOf = (conversationId: string) => {
    const existing = trackers.get(conversationId)
    if (existing !== undefined) return existing
    const fresh = createTopicTracker({ maxTurns: 12, ...(options.topic === undefined ? {} : { gate: options.topic }) })
    trackers.set(conversationId, fresh)
    return fresh
  }

  const touch = (conversationId: string): GateState => {
    const existing = states.get(conversationId)
    if (existing !== undefined) return existing
    const fresh: GateState = { sender: '', streak: 0, lastAt: 0, mutedUntil: 0 }
    states.set(conversationId, fresh)
    return fresh
  }

  return {
    observe(input) {
      const at = now()
      const state = touch(input.conversationId)
      const text = input.text.trim()
      /*
       * 主人判定（2026-11-12）。
       *
       * 「主人」不是"权限更高的人"，而是"她更愿意搭话的人"：
       * 群里主人不 @ 她，她也该主动接；静默期主人开口，也该出声。
       * 后面三处（冷却、连击、概率）都要用这个标志。
       */
      const isOwner = ownerIds.has(input.senderId)

      /*
       * ① 冷却中。
       *
       * 点了名就放行 —— 群里真有人指挥 bot 做事，那条得回。
       * **主人说话也放行** —— 冷却本来是防 bot 互刷，主人连发三条太正常了，
       * 他被十分钟静默才是最糟的体感。
       * 但冷却本身不清，下一条不满足放行条件就继续静默。
       */
      if (state.mutedUntil > at) {
        if (input.atMe && atMeWins) {
          return { kind: 'reply', reason: '冷却中被点名，放行' }
        }
        if (isOwner && ownerWinsCooldown) {
          return { kind: 'reply', reason: '冷却中，但主人在说话' }
        }
        return { kind: 'skip', reason: state.reason ?? '静默中', until: state.mutedUntil }
      }
      if (state.mutedUntil !== 0) {
        state.mutedUntil = 0
        state.reason = undefined
      }

      /* ② 已知 bot：没点名就不接 */
      if (knownBots.has(input.senderId) && !input.atMe) {
        return { kind: 'skip', reason: `已知 bot（${input.senderId}），没点名` }
      }

      /* ③ 私聊：一律回 */
      if (input.isPrivate) {
        state.sender = input.senderId
        state.lastAt = at
        state.streak = 0
        return { kind: 'reply', reason: '私聊' }
      }

      /* ④ 被点名：一律回 */
      if (input.atMe) {
        state.sender = input.senderId
        state.lastAt = at
        state.streak = 0
        return { kind: 'reply', reason: '被点名' }
      }

      /*
       * ⑤ 话题结束了没有（2026-11-09）。
       *
       * 用户的原话：「这样就不需要判断是不是 AI 了，聊完自动停下来」。
       *
       * 这一条比"识别 bot"可靠得多，而且**天然覆盖互刷**：两个 bot 互相
       * 说时会越来越空洞，短应答规则自然触发。判据见 `topic-end.ts`。
       *
       * 放在连击判定**之前** —— 因为话题结束比"秒回次数"更根本：
       * 对方说晚安了，就算这是第一轮也不该回。
       */
      const tracker = trackerOf(input.conversationId)
      tracker.record({ speaker: 'them', text, at })
      const topic = tracker.judge()
      if (topic.kind === 'end' && topic.hard) {
        const until = topic.until ?? at + cooldownMs
        state.mutedUntil = until
        state.reason = `话题结束：${topic.reason}`
        return { kind: 'skip', reason: state.reason, until }
      }
      if (topic.kind === 'end') {
        /* 软结束：只跳这一条，不进冷却 */
        return { kind: 'skip', reason: `话题结束：${topic.reason}` }
      }

      /*
       * ⑤b 连击：同一 sender + 间隔极短。
       *
       * 到这里说明是群聊、没点名。连续秒回 N 轮就当互刷 ——
       * 真人连发三条秒回不奇怪，连续十轮基本不是人。
       *
       * **主人不触发这条**（2026-11-12）：主人连发三条在群里是要紧事，
       * 不是"两个 bot 在互刷"。这个闸的假想敌是另一个 bot，不是主人。
       * 计数照常累加（面板还看得见），只是不判静默。
       */
      const gap = state.lastAt === 0 ? Number.POSITIVE_INFINITY : at - state.lastAt
      const sameSender = state.sender === input.senderId
      state.streak = sameSender && gap <= fastReplyMs ? state.streak + 1 : 1
      state.sender = input.senderId
      state.lastAt = at

      if (!isOwner && state.streak >= maxStreak) {
        state.mutedUntil = at + cooldownMs
        state.reason = `连续 ${String(state.streak)} 轮秒回，疑似 bot 互刷，静默 ${String(Math.round(cooldownMs / 60_000))} 分钟`
        return { kind: 'skip', reason: state.reason, until: state.mutedUntil }
      }

      /* ⑥ 概率判定（主人走更高的一档） */
      const isQuestion = looksLikeQuestion(text)
      const table = isOwner ? ownerRates : rates
      const rate = isQuestion ? table.question : text.length >= substantialChars ? table.substantial : table.chatter
      const roll = random()
      const label = isQuestion ? '问句' : text.length >= substantialChars ? '有内容' : '闲聊'
      const who = isOwner ? '主人·' : ''

      if (roll < rate) {
        return { kind: 'reply', reason: `群聊·${who}${label}（命中 ${String(Math.round(rate * 100))}%）` }
      }

      return { kind: 'skip', reason: `群聊·${who}${label}（${String(Math.round(rate * 100))}% 没中，这条不接）` }
    },

    state(conversationId) {
      const state = states.get(conversationId)
      if (state === undefined) return undefined
      return {
        streak: state.streak,
        sender: state.sender,
        mutedForMs: Math.max(0, state.mutedUntil - now()),
        ...(state.reason === undefined ? {} : { reason: state.reason }),
      }
    },

    recordOwnTurn(conversationId, text) {
      trackerOf(conversationId).record({ speaker: 'us', text, at: now() })
    },

    reset(conversationId) {
      trackers.get(conversationId)?.clear()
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
        .filter(([, state]) => state.streak > 0 || state.mutedUntil > at)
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

function clampRate(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}
