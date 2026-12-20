/**
 * 打字时间（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「设置一个打字时间不要秒回」
 *
 * ## 为什么这件事比看上去重要
 *
 * 秒回是**最难演的破绽**。一个真人收到消息后至少要做这些：
 * ```
 * 看到 → 读 → 想 → 组织语言 → 打字 → 检查 → 发
 * ```
 * 一两秒内完成全套是不可能的。哪怕内容写得再好，秒回也一眼假。
 *
 * 而且它顺手解决了另一个问题：**互刷**。两个 bot 秒回是因为它们没有
 * 打字成本；加上真实延迟之后，互相刷屏的节奏自然就断了。
 *
 * ## 模型
 *
 * ```
 * 延迟 = 下限 + 字数 × 每字耗时 × 情绪系数 + 波动
 * ```
 *
 * ```
 * 下限        1500ms   「看到」这件事本身就要时间，哪怕只回一个字
 * 每字        80-140ms 普通人的中文打字速度（约 450-700 字/分）
 * 上限        15000ms  再长就不像打字慢，像挂了
 * 波动        ±20%     真人不是节拍器
 * ```
 *
 * ## 为什么按字数算而不是按 token
 *
 * 用户看到的是字。她打了 200 字，用户就该等相应的时间 —— 这跟模型
 * 内部怎么算无关。
 *
 * ## 三种档位
 *
 * ```
 * quick    短句、接梗             更短的基准
 * normal   正常回复               默认
 * think    长回答、讲道理         额外加"思考"时间
 * ```
 * 上层的意图（是不是在解释复杂的事）决定用哪档，这里只负责算。
 */

/** 打字档位。 */
export type TypingPace = 'quick' | 'normal' | 'think'

/** 各档的参数。 */
export const TYPING_PROFILES: Readonly<
  Record<TypingPace, { readonly minMs: number; readonly perCharMs: number; readonly maxMs: number; readonly thinkMs: number }>
> = {
  /* 接梗、应一声：「哈哈」「好耶」—— 快，但不能是 0 */
  quick: { minMs: 900, perCharMs: 55, maxMs: 6_000, thinkMs: 0 },
  /* 正常对话 */
  normal: { minMs: 1_500, perCharMs: 95, maxMs: 15_000, thinkMs: 400 },
  /* 长回答、讲道理、解释方案 —— 多一段"组织语言"的时间 */
  think: { minMs: 2_200, perCharMs: 110, maxMs: 25_000, thinkMs: 1_800 },
}

export interface TypingTimeOptions {
  /** 回复正文字数（不含 markdown 标记更准，但大致够用）。 */
  readonly chars: number
  readonly pace?: TypingPace
  /**
   * 每字耗时（毫秒）。省略时用档位内置的速度。
   *
   * 传 `typingSpeedOf(character).perCharMs` 就是"按人设打字" ——
   * 外向的人每字 600ms→60ms（100 字/分），内向的人 1875ms→32 字/分。
   *
   * **会被夹进人类范围**：再快也不会快过 `HUMAN_CPM_CEILING`。
   */
  readonly perCharMs?: number
  /** 波动幅度（0–1）。默认 0.2 = ±20%。 */
  readonly jitter?: number
  /** 这是不是一轮里的第一段（第一段要算"看到"的时间，后续分段不用）。 */
  readonly firstChunk?: boolean
  /** 随机源（注入便于测试）。 */
  readonly random?: () => number
}

/**
 * 算这段回复该打多久（毫秒）。
 *
 * 纯函数，不 sleep —— 让调用方决定怎么等（`await sleep()` 或者塞进队列）。
 */
export function typingTimeMs(options: TypingTimeOptions): number {
  const chars = Math.max(0, Math.floor(options.chars))
  const profile = TYPING_PROFILES[options.pace ?? 'normal']
  const jitter = Math.min(1, Math.max(0, options.jitter ?? 0.2))
  const random = options.random ?? Math.random

  /*
   * 基础时间 = 下限 + 字数 × 每字耗时。
   *
   * 第一段加上 profile 的 thinkMs（"看到 + 想"）；后续分段只算打字，
   * 因为那时候她已经在打第二段了。
   */
  /*
   * 每字耗时：调用方给了就用人设的，**但夹进人类范围**。
   *
   * 上界 = 1000/20 ≈ 50000ms/字（慢到极限）；下界 = 60_000/300 = 200ms/字
   * （快过这个就不是人了）。
   */
  const perCharMs = (() => {
    const supplied = options.perCharMs
    if (supplied === undefined || !Number.isFinite(supplied)) return profile.perCharMs
    const fastest = Math.round(60_000 / HUMAN_CPM_CEILING)
    const slowest = Math.round(60_000 / HUMAN_CPM_FLOOR)
    return Math.min(slowest, Math.max(fastest, supplied))
  })()

  const typing = chars * perCharMs
  const base = profile.minMs + (options.firstChunk === false ? 0 : profile.thinkMs) + typing

  /* ±jitter 波动：真人不是节拍器 */
  const factor = 1 + (random() * 2 - 1) * jitter

  return Math.round(Math.min(profile.maxMs, Math.max(profile.minMs * 0.6, base * factor)))
}

/**
 * 按字数与语境猜一档。
 *
 * 判断很粗 —— 真正的意图该由上层给（她这轮在干什么）。这个只作兜底：
 * 短回复走 quick，长回复走 think，中间 normal。
 */
export function guessPace(chars: number): TypingPace {
  if (chars <= 12) return 'quick'
  if (chars >= 160) return 'think'
  return 'normal'
}

/**
 * 把延迟压成人类可读的句子（日志 / 面板用）。
 */
export function describeTypingDelay(ms: number): string {
  if (ms < 1_000) return `${String(ms)} 毫秒`
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} 秒`
  return `${(ms / 60_000).toFixed(1)} 分钟`
}

/**
 * 读消息 + 开始想 的时间（2026-11-09）。
 *
 * ## 为什么需要单独一个函数
 *
 * `typingTimeMs` 算的是"她打这段字要多久"，需要在**发送前**用。
 * 但真实回复由宿主的 `send_message` 工具直接发出，**插件抓不到那一刻**
 * （没有出站钩子）。所以按回复长度算的延迟目前用不上。
 *
 * 能真诚实现的是另一半：**收到消息后，不是立刻开始生成**。
 * 一个真人收到消息先看到、再读、再想 —— 这段是 1.5-4 秒。
 *
 * ## 为什么按入站长度微调
 *
 * 一句「在吗」看一眼就懂；一段 200 字的长文得读一会儿。
 * 所以入站越长，延迟略长 —— 但**远不到按字数线性增长**，
 * 因为读比打字快得多。
 */
export function readingTimeMs(options: {
  /** 入站消息字数。 */
  readonly chars: number
  /** 随机源（注入便于测试）。 */
  readonly random?: () => number
}): number {
  const chars = Math.max(0, Math.floor(options.chars))
  const random = options.random ?? Math.random
  /*
   * 基准 1200ms（看到 + 读第一眼），每 20 字加 100ms，上限 4000ms。
   * 长文最多等 4 秒 —— 再久用户会以为消息没送到。
   */
  const base = 1_200 + Math.min(2_800, Math.floor(chars / 20) * 100)
  const factor = 1 + (random() * 2 - 1) * 0.25
  return Math.round(Math.min(4_000, Math.max(800, base * factor)))
}

/* ── 按人设决定的打字速度（2026-11-09）───────────────────────────────── */

/**
 * **人类打字速度硬上限**（字/分）。
 *
 * 用户要求「不能超出人类速度」。这个数字不是参考值，是**闸门** ——
 * 任何情况下 `typingSpeedOf()` 的结果都不会超过它。
 *
 * 依据：中文输入的世界纪录约 300 字/分（亚伟速录那种专业设备 + 职业选手），
 * 普通人 40–80，手机 20–40。设 300 意味着"封顶在人类极限"，永远不可能更快。
 */
export const HUMAN_CPM_CEILING = 300

/** 人类打字速度下限（字/分）—— 再慢就不像在打字，像在发呆。 */
export const HUMAN_CPM_FLOOR = 20

/**
 * 外向度 → 打字速度（字/分）。
 *
 * ```
 * 1  很内向    45    想半天才打一句      1333ms/字
 * 2  偏内向    62
 * 3  中间      85    普通人              706ms/字
 * 4  偏外向   115
 * 5  很外向   150    话密、手快           400ms/字
 * ```
 *
 * ## 为什么最初的表（32–100）是错的
 *
 * 第一版把外向 5 定成 100 字/分（600ms/字）。实测下来 40 字的回复要等
 * 24 秒 —— **用户会觉得 bot 挂了**。
 *
 * 参照真实的聊天打字速度：
 * ```
 * 手机        20–40 字/分
 * PC 普通     40–70
 * PC 熟练     80–120
 * 人类极限   300（速录设备）
 * ```
 *
 * 聊天是在键盘上打的，85 是普通人、150 已经是"聊得很快"。
 * 150 离 300 的物理极限还有一倍，快得有分寸。
 */
const CPM_BY_EXTRAVERSION: Readonly<Record<number, number>> = {
  /* 聊天场景的键盘打字速度，不是"抄写"速度 —— 人会边想边打 */
  1: 45, //  慢，想半天打一句        1333ms/字
  2: 62,
  3: 85, //  普通                    706ms/字
  4: 115,
  5: 150, // 快                      400ms/字
}

/**
 * 参与"外向度"计算的 trait 名。
 *
 * 该角色的人设里没有 `extraversion`（她的 traits 是 warmth / playfulness /
 * naivety / conscientiousness / loyalty / emotional-stability），所以不能只认
 * 一个名字 —— 一个人设写 `extraversion`，另一个写 `warmth`，得都认。
 */
const SOCIAL_TRAITS = ['extraversion', 'warmth', 'playfulness', 'sociability', 'talkativeness'] as const

type R = Record<string, unknown>

const asRecord = (value: unknown): R =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as R) : {}

export function bigFiveLevel(character: unknown, trait: 'extraversion' | 'conscientiousness'): number | undefined {
  const card = asRecord(character)
  const saved = asRecord(asRecord(card['v2'])['bigFive'])[trait]
  const legacy = asRecord(asRecord(card['personality'])['bigFive'])[trait]
  const value = saved ?? legacy
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100
    ? 1 + value / 25 : undefined
}

/**
 * 从人设读外向度（1–5）。
 *
 * 优先 `extraversion`；没有就取社交类 trait 的**平均值**（warmth / playfulness 等）。
 * 都没有则用 3（中间）—— 不认识的人设不该被默认成话痨或闷葫芦。
 */
export function extraversionOf(character: unknown): { readonly level: number; readonly source: string } {
  const saved = bigFiveLevel(character, 'extraversion')
  if (saved !== undefined) return { level: clampLevel(saved), source: 'big-five' }
  const traits = asRecord(asRecord(character)['temperament'])['traits']

  /* 形态一：数组，元素可能是对象或字符串 */
  const entries: { name: string; level: number }[] = []
  if (Array.isArray(traits)) {
    for (const item of traits) {
      if (typeof item === 'object' && item !== null) {
        const record = item as R
        const name = typeof record['trait'] === 'string' ? record['trait'] : ''
        const level = typeof record['level'] === 'number' ? record['level'] : Number.NaN
        if (name !== '' && Number.isFinite(level)) entries.push({ name: name.toLowerCase(), level })
      }
    }
  }

  /* 明确的 extraversion 优先 */
  const explicit = entries.find((entry) => entry.name === 'extraversion')
  if (explicit !== undefined) {
    return { level: clampLevel(explicit.level), source: 'extraversion' }
  }

  /* 退回社交类 trait 的平均 */
  const social = entries.filter((entry) => (SOCIAL_TRAITS as readonly string[]).includes(entry.name))
  if (social.length > 0) {
    const average = social.reduce((sum, entry) => sum + entry.level, 0) / social.length
    return {
      level: clampLevel(average),
      source: social.map((entry) => entry.name).join('+'),
    }
  }

  return { level: 3, source: 'default' }
}

function clampLevel(value: number): number {
  return Math.min(5, Math.max(1, Math.round(value)))
}

/**
 * 按人设算打字速度（字/分）。
 *
 * **结果永远在 `[HUMAN_CPM_FLOOR, HUMAN_CPM_CEILING]` 之间** —— 这是硬约束，
 * 不管人设写得多夸张（`extraversion: 99`）。
 */
export function typingSpeedOf(character: unknown): {
  readonly cpm: number
  readonly level: number
  readonly source: string
  /** 每个字该等多少毫秒（由 cpm 换算）。 */
  readonly perCharMs: number
} {
  const { level, source } = extraversionOf(character)
  const raw = CPM_BY_EXTRAVERSION[level] ?? CPM_BY_EXTRAVERSION[3] ?? 58
  const cpm = Math.min(HUMAN_CPM_CEILING, Math.max(HUMAN_CPM_FLOOR, raw))
  /* 1 分钟 = 60000ms，cpm 字/分 → 每字 60000/cpm ms */
  return { cpm, level, source, perCharMs: Math.round(60_000 / cpm) }
}

/** 一个可注入的 sleep（测试里换成不真等的）。 */
export type Sleeper = (ms: number) => Promise<void>

export const realSleep: Sleeper = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
