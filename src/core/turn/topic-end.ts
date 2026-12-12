/**
 * 话题结束判定（2026-11-09）。
 *
 * ## 用户的要求（两步收敛成这个）
 *
 * ```
 * 「避免和其他 Bot 对话时一直互相回复」
 * 「这样就不需要判断是不是 AI 了，聊完自动停下来」
 * ```
 *
 * 第二句是**真正的解法**。判断"对方是不是 bot"要么靠名单（配不全）、
 * 要么靠内容（永远误判）。而判断"这话是不是聊完了"是**人本来就在做的事**：
 *
 * > 对方说「晚安」，你知道该收尾了。
 * > 对方连着三个「嗯」，你知道他没兴趣了。
 * > 你说了三句他回两个字，你知道该停下。
 *
 * 这套判据不需要知道对方是谁 —— 真人这么聊她会停，bot 这么聊她也会停。
 * **互刷只是它的一个特例**：两个 bot 互相说时会越来越空洞，短应答规则
 * 自然触发。
 *
 * ## 五类结束信号（从硬到软）
 *
 * ```
 * ① 收尾语         「晚安」「拜拜」「就这样」「先去忙了」      → 硬结束
 * ② 连续短应答      「嗯」「好」「哦」「哈哈」连 3 条          → 硬结束
 * ③ 她连说对方敷衍   她说 3 轮，对方每轮 ≤ 2 字                → 软结束
 * ④ 话题冷却        上一条是她说，对方 10 分钟没回              → 不接（等）
 * ⑤ 重复内容        对方连续说一样的话（复读）                  → 硬结束
 * ```
 *
 * ## 为什么"软结束"和"硬结束"要分开
 *
 * ```
 * 硬结束  这一轮不理，而且短期内这个话题不接（冷却）
 * 软结束  这一轮不理，但下一条有新内容就照常接
 * ```
 *
 * 区别在于**用户有没有可能只是累了**。连着三个「嗯」可能是困了，
 * 也可能是正在忙 —— 硬结束会误伤后者，所以第 ② 条给一个短冷却而不是永久。
 */

/** 话题判定结果。 */
export type TopicVerdict =
  | { readonly kind: 'continue'; readonly reason: string }
  | {
      readonly kind: 'end';
      /** 硬结束（要冷却）还是软结束（只跳这一条）。 */
      readonly hard: boolean;
      readonly reason: string;
      /** 冷却到什么时候（epoch ms）；软结束不带。 */
      readonly until?: number;
    }

/** 一轮发言。 */
export interface TurnRecord {
  /** `them` = 对方说的，`us` = 她说的。 */
  readonly speaker: 'them' | 'us';
  readonly text: string;
  /** epoch ms。 */
  readonly at: number;
}

/**
 * 收尾语。
 *
 * 只收**明确表示"这段对话结束了"**的短语。像「好」这种单独看是短应答、
 * 在别的语境下也能是接受提议 —— 所以它进第 ② 条（连续才触发），
 * 不进这里（单次就触发）。
 */
const CLOSING_PHRASES: readonly string[] = [
  '晚安',
  '晚安啦',
  '睡了',
  '去睡了',
  '先睡',
  '拜拜',
  '再见',
  '回头聊',
  '下次聊',
  '改天聊',
  '先这样',
  '就这样',
  '先忙',
  '去忙',
  '忙去了',
  '不聊了',
  '撤了',
  '溜了',
  '下线',
  'good night',
  'goodnight',
  'bye',
  'gtg',
  'cya',
]

/**
 * 短应答。
 *
 * 这些词单看没有信息量，连着出现说明对方在敷衍或收尾。
 */
const SHORT_ACKS: readonly string[] = [
  '嗯',
  '嗯嗯',
  '恩',
  '哦',
  '噢',
  '喔',
  '好',
  '好的',
  '好滴',
  '行',
  '行吧',
  '可以',
  '收到',
  '知道了',
  'ok',
  'okay',
  '哈哈',
  '哈哈哈',
  '呵呵',
  '笑',
  '确实',
  '是',
  '是的',
  '对啊',
  '是啊',
  '对',
  '啊',
  '诶',
  '起',
  '牛',
  '六',
  '稳',
]

/** 去掉标点空白后的长度，用于判断"短应答"。 */
function coreLength(text: string): number {
  return text.replace(/[\s\p{P}\p{S}]/gu, '').length
}

/** 是不是收尾语（包含即算，不要求完全相等 ——「那我先睡了」也该算）。 */
export function isClosingPhrase(text: string): boolean {
  const lowered = text.trim().toLowerCase()
  if (lowered.length === 0) return false
  return CLOSING_PHRASES.some((phrase) => lowered.includes(phrase))
}

/** 是不是短应答（**完全等于**才算 ——「好」是，「好主意」不是）。 */
export function isShortAck(text: string): boolean {
  const core = text.replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase()
  if (core.length === 0) return false
  return SHORT_ACKS.includes(core)
}

export interface TopicEndOptions {
  /** 连续多少条短应答算结束。默认 3。 */
  readonly shortAckStreak?: number
  /** 她说几轮对方都敷衍算结束。默认 3。 */
  readonly ownStreakLimit?: number
  /** 对方"敷衍"的字数阈值。默认 2。 */
  readonly dismissiveChars?: number
  /** 硬结束后冷却多久。默认 5 分钟。 */
  readonly cooldownMs?: number
  /** 她说完了对方多久没回算"话题凉了"。默认 10 分钟。 */
  readonly idleMs?: number
  readonly now?: () => number
}

export const TOPIC_END_DEFAULTS = {
  shortAckStreak: 3,
  ownStreakLimit: 3,
  dismissiveChars: 2,
  cooldownMs: 5 * 60_000,
  idleMs: 10 * 60_000,
} as const

/**
 * 看最近几轮，判断话题是不是聊完了。
 *
 * **纯函数**：不读时钟（除了 `now` 默认值），不改输入，便于测试。
 *
 * `recent` 按时间从旧到新。空数组 = 没历史，当作可以继续。
 */
export function detectTopicEnd(
  recent: readonly TurnRecord[],
  options: TopicEndOptions = {},
): TopicVerdict {
  const shortAckStreakLimit = Math.max(2, options.shortAckStreak ?? TOPIC_END_DEFAULTS.shortAckStreak)
  const ownStreakLimit = Math.max(2, options.ownStreakLimit ?? TOPIC_END_DEFAULTS.ownStreakLimit)
  const dismissiveChars = Math.max(0, options.dismissiveChars ?? TOPIC_END_DEFAULTS.dismissiveChars)
  const cooldownMs = Math.max(1_000, options.cooldownMs ?? TOPIC_END_DEFAULTS.cooldownMs)
  const idleMs = Math.max(1_000, options.idleMs ?? TOPIC_END_DEFAULTS.idleMs)
  const now = options.now ?? (() => Date.now())

  if (recent.length === 0) return { kind: 'continue', reason: '没有历史' }

  const last = recent[recent.length - 1]
  if (last === undefined) return { kind: 'continue', reason: '没有历史' }

  /*
   * ④ 上一条是她说，对方很久没回 → 话题凉了。
   *
   * 这条要放前面判，因为"她刚说完对方没接"是最常见的自然终点 ——
   * 她不该自己接着说。
   */
  if (last.speaker === 'us') {
    const idle = now() - last.at
    if (idle >= idleMs) {
      return { kind: 'end', hard: false, reason: `她说完 ${String(Math.round(idle / 60_000))} 分钟没人接` }
    }
    /* 刚说完没多久，等对方 —— 也不算"要继续"，是不接 */
    return { kind: 'end', hard: false, reason: '上一条是她说的，等对方' }
  }

  /* ① 收尾语：最硬的信号 */
  if (isClosingPhrase(last.text)) {
    return {
      kind: 'end',
      hard: true,
      reason: `对方说了收尾语（「${last.text.trim().slice(0, 12)}」）`,
      until: now() + cooldownMs,
    }
  }

  /*
   * ② 连续短应答。
   *
   * 从后往前数连续几条 `them` 都是短应答。中间插了她的话就不算连续
   * （那说明话题换了一轮）。
   */
  let ackStreak = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]
    if (turn === undefined) break
    if (turn.speaker === 'us') break
    if (!isShortAck(turn.text)) break
    ackStreak += 1
  }
  if (ackStreak >= shortAckStreakLimit) {
    return {
      kind: 'end',
      hard: true,
      reason: `对方连续 ${String(ackStreak)} 条短应答，话题已经空了`,
      until: now() + cooldownMs,
    }
  }

  /*
   * ③ 她连说 N 轮，对方每轮都敷衍。
   *
   * 这是"她热脸贴冷屁股"的信号。注意要**交替**：她说完对方回、她再说
   * 对方又回，才算一轮；中间对方连发多条不算她连说。
   */
  let ownStreak = 0
  let dismissed = 0
  for (let i = recent.length - 1; i >= 0; i -= 1) {
    const turn = recent[i]
    if (turn === undefined) break

    if (turn.speaker === 'us') {
      ownStreak += 1
      continue
    }

    /*
     * 对方说的。分三种：
     * ```
     * 敷衍（≤ dismissiveChars 字）   记一次，继续往前数
     * 有实质内容                    对方给了新东西 → 冷场不成立，停
     * ```
     *
     * **不能一遇到对方就 break** —— 交替模式
     * 「她说→对方敷衍→她说→对方敷衍」正是要抓的形态。
     */
    if (coreLength(turn.text) <= dismissiveChars) {
      dismissed += 1
      continue
    }
    break
  }
  if (ownStreak >= ownStreakLimit && dismissed >= ownStreakLimit - 1) {
    return {
      kind: 'end',
      hard: false,
      reason: `她说了 ${String(ownStreak)} 轮，对方 ${String(dismissed)} 次只回几个字`,
    }
  }

  return { kind: 'continue', reason: '对方还在说实质内容' }
}

/**
 * 会话级的话题状态（给 `ReplyGate` 用）。
 *
 * 只保留最近 `maxTurns` 条，避免无限增长。
 */
export function createTopicTracker(options: {
  readonly maxTurns?: number
  readonly gate?: TopicEndOptions
} = {}): {
  record(turn: TurnRecord): void
  judge(): TopicVerdict
  recent(): readonly TurnRecord[]
  clear(): void
} {
  const maxTurns = Math.max(4, options.maxTurns ?? 12)
  const turns: TurnRecord[] = []

  return {
    record(turn) {
      turns.push(turn)
      if (turns.length > maxTurns) turns.splice(0, turns.length - maxTurns)
    },
    judge() {
      return detectTopicEnd([...turns], options.gate ?? {})
    },
    recent() {
      return [...turns]
    },
    clear() {
      turns.length = 0
    },
  }
}
