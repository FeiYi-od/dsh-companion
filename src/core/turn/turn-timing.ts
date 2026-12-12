/**
 * 一轮回复的时间编排（2026-11-09）。
 *
 * ## 用户的要求（两次迭代）
 *
 * ```
 * 「设置一个打字时间不要秒回」
 * 「不要设置硬数据，比如收到几百个字的回复肯定要读很久啊，
 *   按字数设计读的时间，按内容复杂度设计思考时间，再加上打字时间，
 *   具体时间要更加人设来定」
 * ```
 *
 * 第二条纠了我一个真错误：第一版给读消息设了 4 秒硬上限。**那是错的** ——
 * 300 字的留言和「在吗」不可能用同样的时间读完。
 *
 * ## 三段式
 *
 * ```
 * 总延迟 = 读 + 想 + 打
 *   ↓      ↓    ↓    ↓
 *         按字数  按复杂度  按回复字数
 * ```
 *
 * 三段各自独立，因为它们的**物理依据不同**：
 *
 * ```
 * 读   受阅读速度限制      人 300–900 字/分（聊天扫读更快）
 * 想   受内容复杂度影响    从"本能反应"到"这得好好想想"
 * 打   受打字速度限制      人 20–300 字/分（已有 typing-time.ts）
 * ```
 *
 * ## 人设怎么影响
 *
 * ```
 * 外向度高    打得快（外向度只管打字速度，表在 typing-time.ts，这里不重复）
 * 尽责 / 耐心 轻度挪动读和想（各 ±一两成，缺省 3 即旧中间值）
 * 主题熟悉度  命中 knowledgeBoundary 里专业/较深/熟练的领域 → 读快想少
 *             命中 unknown → 读慢、想久（先核对再用工具）
 * ```
 *
 * 不是说外向的人不认真，是**反应速度本来就不一样**。
 *
 * ## 为什么去掉硬上限
 *
 * 硬上限会让"读 300 字"和"读 5 字"花一样的时间 —— 那就白算了。
 * 现在只保留**人类物理极限**作为夹紧边界：
 *
 * ```
 * 阅读  200–1000 字/分     再快就是扫描不是读，再慢是逐字翻译
 * 思考  0.3–45 秒           超过 45 秒该说"我想想"而不是硬等
 * 打字  20–300 字/分        已有
 * ```
 */

import { bigFiveLevel, HUMAN_CPM_CEILING, HUMAN_CPM_FLOOR, typingSpeedOf } from './typing-time.ts'

/* ── 人类物理极限 ───────────────────────────────────────────────────────── */

/** 阅读速度范围（字/分）。聊天场景的**扫读**速度。 */
export const READ_WPM_RANGE = { min: 200, max: 1_000 } as const

/** 思考时间范围（毫秒）。 */
export const THINK_MS_RANGE = { min: 300, max: 45_000 } as const

type R = Record<string, unknown>

const asRecord = (value: unknown): R =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as R) : {}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/* ── 内容复杂度 ─────────────────────────────────────────────────────────── */

/** 复杂度评估结果。 */
export interface ComplexityAssessment {
  /** 0–1，越高越需要想。 */
  readonly score: number
  /** 命中了哪些因素（日志 / 排障用）。 */
  readonly factors: readonly string[]
}

/** 表示"要动脑"的疑问词。 */
const DEEP_QUESTION_MARKERS: readonly string[] = [
  '为什么',
  '怎么',
  '如何',
  '怎么办',
  '为什么',
  '原理',
  '区别',
  '对比',
  '分析',
  '建议',
  '方案',
  '该不该',
  '值不值',
  'why',
  'how',
]

/** 技术 / 需要谨慎的信号。 */
const CAREFUL_MARKERS: readonly string[] = [
  '报错',
  '错误',
  '崩了',
  '失败',
  'bug',
  'exception',
  'error',
  'traceback',
  '代码',
  '部署',
  '配置',
  '迁移',
  '删',
  '钱',
  '合同',
  '医院',
  '生病',
  '分手',
  '离婚',
  '去世',
]

/**
 * 评估一条消息需要多少"想"。
 *
 * 不是分类器，是一组可解释的加法 —— 每个因素都能说清楚为什么加。
 * 这样用户看到"她想了 6 秒"，能知道是因为消息长 / 是深问题 / 是技术问题。
 */
export function assessComplexity(text: string): ComplexityAssessment {
  const trimmed = text.trim()
  const factors: string[] = []
  let score = 0

  if (trimmed.length === 0) return { score: 0, factors: [] }

  /*
   * 长度：每 50 字 +0.08，最多 +0.4。
   *
   * 长消息本身不代表难，但**读完要花时间，想的东西也多**。
   */
  const lengthScore = Math.min(0.4, (trimmed.length / 50) * 0.08)
  if (lengthScore > 0.02) {
    score += lengthScore
    factors.push(`长度 ${String(trimmed.length)} 字`)
  }

  /* 问号：每个 +0.12，最多 +0.3 —— 连问三个问题确实要想一会儿 */
  const questionMarks = (trimmed.match(/[?？]/g) ?? []).length
  if (questionMarks > 0) {
    score += Math.min(0.3, questionMarks * 0.12)
    factors.push(`${String(questionMarks)} 个问号`)
  }

  /* 深问题：每个 +0.15，最多 +0.45 */
  const deepHits = DEEP_QUESTION_MARKERS.filter((marker) => trimmed.toLowerCase().includes(marker))
  if (deepHits.length > 0) {
    score += Math.min(0.45, deepHits.length * 0.15)
    factors.push(`深问题（${deepHits.slice(0, 3).join('/')}）`)
  }

  /* 需要谨慎的内容：每个 +0.12，最多 +0.3 */
  const carefulHits = CAREFUL_MARKERS.filter((marker) => trimmed.toLowerCase().includes(marker))
  if (carefulHits.length > 0) {
    score += Math.min(0.3, carefulHits.length * 0.12)
    factors.push(`需谨慎（${carefulHits.slice(0, 3).join('/')}）`)
  }

  /* 多段：换行多说明对方列了几件事 */
  const lineCount = trimmed.split('\n').filter((line) => line.trim().length > 0).length
  if (lineCount >= 3) {
    score += Math.min(0.2, (lineCount - 2) * 0.05)
    factors.push(`${String(lineCount)} 段`)
  }

  return { score: clamp(score, 0, 1), factors }
}

/* ── 人设节奏 ───────────────────────────────────────────────────────────── */

/** 人设决定的三个速度。 */
export interface PersonaPace {
  /** 阅读速度（字/分）。 */
  readonly readWpm: number
  /** 基础思考时间（毫秒），复杂度会在它之上加成。 */
  readonly thinkBaseMs: number
  /** 打字每字毫秒（来自 `typingSpeedOf`，不再另维护一张表）。 */
  readonly perCharMs: number
  /** 外向度 1–5（只决定打字速度；比对速度由下面两项决定）。 */
  readonly extraversion: number
  /** 尽责性 1–5，缺省 3。 */
  readonly conscientiousness: number
  /** 耐心 1–5，缺省 3。 */
  readonly patience: number
  readonly source: string
}

/** 读一个 1–5 的 trait；缺、非数字、不在 1–5 都当成 3（旧角色不受影响）。 */
function paceTrait(character: unknown, name: string): number {
  const traits = asRecord(asRecord(character)['temperament'])['traits']
  for (const item of Array.isArray(traits) ? traits : []) {
    const record = asRecord(item)
    if (typeof record['trait'] !== 'string' || record['trait'].toLowerCase() !== name) continue
    const level = record['level']
    if (typeof level === 'number' && Number.isFinite(level) && level >= 1 && level <= 5) return level
  }
  return 3
}

/**
 * 按人设算三个速度。
 *
 * ```
 * 外向度确定基线，尽责和耐心微调，显式设置的说话节奏会影响每字间隔。
 * ```
 *
 * 都是**轻度**影响：尽责/耐心只挪一两成，性格靠语气体现，不靠把人拖慢。
 * 全部缺省时就是旧的中间值（800 字/分、700ms、85 字/分），旧角色行为不变。
 */
export function personaPace(character: unknown): PersonaPace {
  const typing = typingSpeedOf(character)
  const social = typing.level - 3
  const conscientiousness = bigFiveLevel(character, 'conscientiousness') ?? paceTrait(character, 'conscientiousness')
  const patience = paceTrait(character, 'patience')
  const detail = conscientiousness - 3
  const patienceOffset = patience - 3
  const readBase = 800 + social * (social < 0 ? 100 : 75)
  const thinkBase = 700 - social * (social < 0 ? 350 : 150)

  const readWpm = clamp(
    readBase * (1 - 0.04 * detail - 0.03 * patienceOffset),
    READ_WPM_RANGE.min,
    READ_WPM_RANGE.max,
  )
  const thinkBaseMs = clamp(thinkBase * (1 + 0.07 * detail + 0.04 * patienceOffset), 300, 2_000)
  const speech = asRecord(asRecord(asRecord(character)['v2'])['expressionParams'])['speechPace']
  const tempo = speech === 'slow' ? 0.76 : speech === 'fast' ? 1.32 : 1
  const cpm = clamp(typing.cpm * tempo / (1 + 0.045 * detail + 0.025 * patienceOffset), HUMAN_CPM_FLOOR, HUMAN_CPM_CEILING)

  return {
    readWpm: Math.round(readWpm),
    thinkBaseMs: Math.round(thinkBaseMs),
    perCharMs: Math.round(60_000 / cpm),
    extraversion: typing.level,
    conscientiousness,
    patience,
    source: typing.source,
  }
}

/* ── 知识边界 → 主题熟悉度 ───────────────────────────────────────────────── */

/** known 里只有专业/较深/熟练（或没写深度）的领域算熟悉；浅一点的按 neutral。 */
const FAMILIAR_DEPTHS = new Set(['professional', 'deep', 'expert', 'advanced', 'working', 'familiar'])

/** 领域短语拆成可匹配的段；至少 2 个字才收，避免单字碰撞。 */
function domainPhrases(domain: string): string[] {
  const segments = domain
    .split(/[、，,。;；/／|（）()《》「」的与及和]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2)
  /* 整段（去空格）也留一份 —— 「写代码与调 bug」整句命中时更有把握 */
  const whole = domain.replace(/\s+/g, '')
  return whole.length >= 2 ? [whole, ...segments] : segments
}

/** 消息里是否出现这些短语（2 字以上、忽略大小写与空格）。 */
function mentions(text: string, phrases: readonly string[]): string[] {
  const haystack = text.toLowerCase()
  const compact = haystack.replace(/\s+/g, '')
  return phrases.filter((phrase) => {
    const keyword = phrase.toLowerCase()
    if (!/^[a-z0-9 -]+$/u.test(keyword)) return compact.includes(keyword.replace(/\s+/g, ''))
    const index = haystack.indexOf(keyword)
    return index >= 0 && !/[a-z0-9]/u.test(haystack[index - 1] ?? '')
      && !/[a-z0-9]/u.test(haystack[index + keyword.length] ?? '')
  })
}

export type TopicFamiliarity = 'familiar' | 'unknown' | 'neutral'

export interface TopicRead {
  readonly familiarity: TopicFamiliarity
  /** 命中的短语（日志用）。 */
  readonly hits: readonly string[]
}

/**
 * 按 `knowledgeBoundary.known/unknown` 判断这条消息落在她熟不熟的领域。
 *
 * 熟悉 → 读快一点、少想一点；不熟 → 读慢、想久。
 * 两边都命中时按"不熟"算 —— 宁可多核对。设定缺失就是 neutral。
 */
export function assessTopicFamiliarity(text: string, character: unknown): TopicRead {
  const boundary = asRecord(asRecord(character)['knowledgeBoundary'])
  const collect = (value: unknown, depths: ReadonlySet<string> | undefined): string[] => {
    const phrases: string[] = []
    for (const item of Array.isArray(value) ? value.slice(0, 24) : []) {
      const domain = str(asRecord(item)['domain'])
      if (domain === undefined || domain.length > 120) continue
      const depth = str(asRecord(item)['depth'])?.toLowerCase()
      if (depths !== undefined && depth !== undefined && !depths.has(depth)) continue
      phrases.push(...domainPhrases(domain))
    }
    return phrases
  }
  const unknownHits = mentions(text, collect(boundary['unknown'], undefined))
  if (unknownHits.length > 0) return { familiarity: 'unknown', hits: unknownHits.slice(0, 3) }
  const familiarHits = mentions(text, collect(boundary['known'], FAMILIAR_DEPTHS))
  if (familiarHits.length > 0) return { familiarity: 'familiar', hits: familiarHits.slice(0, 3) }
  return { familiarity: 'neutral', hits: [] }
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 主题对读/想的系数。 */
const TOPIC_FACTOR: Readonly<Record<TopicFamiliarity, { readonly read: number; readonly think: number }>> = {
  familiar: { read: 1.12, think: 0.8 },
  unknown: { read: 0.9, think: 1.5 },
  neutral: { read: 1, think: 1 },
}

/* ── 三段编排 ───────────────────────────────────────────────────────────── */

/** 一轮的时间构成。 */
export interface TurnTiming {
  /** 读消息。 */
  readonly readMs: number
  /** 想怎么回。 */
  readonly thinkMs: number
  /** 打这段回复。 */
  readonly typeMs: number
  /** 三段之和。 */
  readonly totalMs: number
  /** 逐段的原因（日志 / 面板展示）。 */
  readonly reasons: {
    readonly read: string
    readonly think: string
    readonly type: string
  }
}

export interface TurnTimingInput {
  /** 入站消息正文。 */
  readonly incoming: string
  /**
   * 她要发的回复正文。
   *
   * 可以不给 —— 生成之前只有"读 + 想"能算，打字要等回复出来。
   */
  readonly reply?: string
  /** 人设（`character.json` 的解析结果）。 */
  readonly character?: unknown
  /** 随机波动幅度（0–1）。默认 0.15。 */
  readonly jitter?: number
  readonly random?: () => number
}

/**
 * 算这一轮该等多久。
 *
 * ## 怎么用
 *
 * ```
 * 入站 → 等 readMs + thinkMs → 开始生成
 * 生成完 → 等 typeMs → 发送
 * ```
 *
 * 回复还没出来时只算前两段（`typeMs` 为 0）。
 */
export function planTurnTiming(input: TurnTimingInput): TurnTiming {
  const pace = personaPace(input.character)
  const random = input.random ?? Math.random
  const jitter = clamp(input.jitter ?? 0.15, 0, 1)
  const wobble = () => 1 + (random() * 2 - 1) * jitter
  const topic = input.incoming === '' ? { familiarity: 'neutral' as const, hits: [] } : assessTopicFamiliarity(input.incoming, input.character)
  const topicFactor = TOPIC_FACTOR[topic.familiarity]
  const topicWhy =
    topic.familiarity === 'neutral' ? '' : `（${topic.familiarity === 'familiar' ? '熟' : '不熟'}：${topic.hits.join('/')}）`

  /* ── 读 ── */
  const incomingChars = [...input.incoming.trim()].length
  /*
   * 阅读时间 = 字数 ÷ 阅读速度 × 主题系数。
   *
   * 没有硬上限 —— 300 字就是 300 ÷ 800 分钟 ≈ 22 秒。
   * 这是对的：真读 300 字就是要这么久。
   */
  const wordsPerMinute = clamp(pace.readWpm * topicFactor.read, READ_WPM_RANGE.min, READ_WPM_RANGE.max)
  const readMs = Math.max(
    120,
    Math.round((incomingChars / wordsPerMinute) * 60_000 * wobble()),
  )

  /* ── 想 ── */
  const complexity = assessComplexity(input.incoming)
  /*
   * 思考 = 基础 × (1 + 复杂度 × 4)。
   *
   * 复杂度 0（「在吗」）→ 就是基础时间（中间值 700ms，尽责/耐心会挪）
   * 复杂度 1（长 + 多问号 + 深问题）→ 基础 × 5
   * 主题不熟再 × 1.5，熟悉 × 0.8 —— 熟的东西张口就来，没碰过的先多核对。
   */
  const thinkMs = clamp(
    Math.round(pace.thinkBaseMs * topicFactor.think * (1 + complexity.score * 4) * wobble()),
    THINK_MS_RANGE.min,
    THINK_MS_RANGE.max,
  )

  /* ── 打 ── */
  const replyChars = [...(input.reply ?? '').trim()].length
  const typeMs = replyChars === 0 ? 0 : Math.round(replyChars * pace.perCharMs * wobble())

  const readReasons =
    incomingChars === 0
      ? '空消息'
      : `${String(incomingChars)} 字 ÷ ${String(Math.round(wordsPerMinute))} 字/分${topicWhy}`
  const thinkReasons =
    complexity.factors.length === 0
      ? `基础 ${String(pace.thinkBaseMs)}ms${topicWhy}`
      : `基础 ${String(pace.thinkBaseMs)}ms${topicWhy} × 复杂度 ${complexity.score.toFixed(2)}（${complexity.factors.slice(0, 2).join('、')}）`
  const typeReasons =
    replyChars === 0
      ? '回复还没出来'
      : `${String(replyChars)} 字 × ${String(pace.perCharMs)}ms/字`

  return {
    readMs,
    thinkMs,
    typeMs,
    totalMs: readMs + thinkMs + typeMs,
    reasons: { read: readReasons, think: thinkReasons, type: typeReasons },
  }
}

/** 人类可读（日志 / 面板）。 */
export function describeTurnTiming(timing: TurnTiming): string {
  const fmt = (ms: number): string => (ms < 1_000 ? `${String(ms)}ms` : `${(ms / 1_000).toFixed(1)}s`)
  return `读 ${fmt(timing.readMs)} + 想 ${fmt(timing.thinkMs)} + 打 ${fmt(timing.typeMs)} = ${fmt(timing.totalMs)}`
}
