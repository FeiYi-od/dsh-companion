/**
 * 性格 → 日程偏好（2026-11-09）。
 *
 * ## 这个文件解决什么
 *
 * 大五人格五项已经能在面板上填了，但 `schedule-synth` 完全没读它们 ——
 * 于是「开放性 90 的她和开放性 10 的她」生成出来的日程**一模一样**，
 * 那五项滑杆等于装饰。
 *
 * 这里把五个 0-100 的数字翻译成生成器能用的**权重**：
 * ```
 * 开放性高    → 去没去过的地方的概率高（noveltyBias）
 * 外倾性高    → 社交类活动的比例高（socialBias）
 * 尽责性高    → 日程更规律（routineBias），同一时段更固定
 * 宜人性低    → 冲突场景里更可能坚持己见（assertBias）
 * 神经质高    → 天气/环境的扰动放大（volatilityBias）
 * ```
 *
 * ## 为什么是"权重"不是"开关"
 *
 * 如果用阈值判（比如"开放性 > 70 才去新地方"），那么 69 和 71 会得到
 * 完全不同的日程 —— 用户拖动滑杆时会看到日程**突变**，那比不变还怪。
 *
 * 权重是连续的：开放性 60 和 65 的差别只是"去新地方的概率高一点点"。
 *
 * ## 为什么返回值都在 0-2 而不是 0-1
 *
 * 1.0 = 中性（不偏不倚）。0.5 = 明显倾向保守，1.8 = 明显倾向探索。
 * 用 1.0 做中性点是因为乘法最自然：`权重 × 基础概率`，中性时正好不变。
 */

import type { BigFive } from '../persona/schema-v2.ts'

/** 五项偏好的权重。全部以 1.0 为中性。 */
export interface ScheduleBias {
  /** 去陌生地点的倾向。 */
  readonly noveltyBias: number
  /** 安排社交活动的倾向。 */
  readonly socialBias: number
  /** 日程的规律性（同一时段重复同一类活动的倾向）。 */
  readonly routineBias: number
  /** 冲突场景里坚持己见的倾向。 */
  readonly assertBias: number
  /** 受天气/环境扰动的幅度。 */
  readonly volatilityBias: number
}

/** 中性偏好（全 1.0）。大五全部 50 时就是这个。 */
export const NEUTRAL_BIAS: ScheduleBias = {
  noveltyBias: 1,
  socialBias: 1,
  routineBias: 1,
  assertBias: 1,
  volatilityBias: 1,
}

/**
 * 把一个 0-100 的分数映射成 0.4-1.8 的权重。
 *
 * ```
 * 0   → 0.4   强烈反对这个倾向
 * 50  → 1.0   中性
 * 100 → 1.8   强烈倾向
 * ```
 *
 * **不对称是故意的**：高分的推力比低分的阻力强（0.4 到 1.0 是 0.6 的降幅，
 * 1.0 到 1.8 是 0.8 的升幅）。理由是性格的"高"更能预测行为 ——
 * 一个开放性 100 的人几乎一定会去新地方，而开放性 0 的人只是"不太会"。
 */
function weightOf(score: number): number {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(score) ? score : 50))
  if (clamped >= 50) return 1 + ((clamped - 50) / 50) * 0.8
  return 1 - ((50 - clamped) / 50) * 0.6
}

/**
 * 由大五人格算日程偏好。
 *
 * 映射关系（每一项只受一个维度主导，避免互相抵消）：
 * ```
 * 开放性     → noveltyBias
 * 外倾性     → socialBias
 * 尽责性     → routineBias
 * 宜人性     → assertBias（反向：宜人性越低越坚持己见）
 * 神经质     → volatilityBias
 * ```
 */
export function scheduleBiasOf(five: BigFive): ScheduleBias {
  return {
    noveltyBias: weightOf(five.openness),
    socialBias: weightOf(five.extraversion),
    routineBias: weightOf(five.conscientiousness),
    /*
     * 宜人性和"坚持己见"是**反向**的：宜人性高 = 更容易让步。
     * 用 `100 - x` 而不是在 `weightOf` 里加负号 —— 后者会让
     * 「宜人性 0」算出 1.8 的权重，那个数字的含义会变得很难解释。
     */
    assertBias: weightOf(100 - five.agreeableness),
    volatilityBias: weightOf(five.neuroticism),
  }
}

/**
 * 从 `character.json` 的原始对象里取大五人格。
 *
 * 两种形状都认：
 * ```
 * character.personality.bigFive   （新版）
 * character.bigFive               （直接挂在顶层）
 * ```
 * 都没有就返回中性 —— **不猜**。缺人格数据时日程应该是"普通人的一天"，
 * 而不是"某个随机性格的一天"。
 */
export function bigFiveOf(character: Record<string, unknown>): BigFive {
  const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

  const personality = asRecord(character['personality'])
  const nested = asRecord(personality['bigFive'])
  const direct = asRecord(character['bigFive'])
  const edited = asRecord(asRecord(character['v2'])['bigFive'])
  const source = { ...direct, ...nested, ...edited }

  const pick = (key: keyof BigFive): number => {
    const value = source[key as string]
    if (typeof value !== 'number' || !Number.isFinite(value)) return 50
    return Math.min(100, Math.max(0, value))
  }

  return {
    openness: pick('openness'),
    conscientiousness: pick('conscientiousness'),
    extraversion: pick('extraversion'),
    agreeableness: pick('agreeableness'),
    neuroticism: pick('neuroticism'),
  }
}

/**
 * 给人能看懂的一句话（面板上显示"她的性格怎么影响日程"）。
 *
 * 只在偏离中性明显时才提 —— 五项全 50 的人不需要一段说明说她"很正常"。
 */
export function describeBias(bias: ScheduleBias): string {
  const parts: string[] = []
  if (bias.noveltyBias > 1.25) parts.push('会往没去过的地方跑')
  else if (bias.noveltyBias < 0.75) parts.push('活动范围很固定')

  if (bias.socialBias > 1.25) parts.push('空闲时找人')
  else if (bias.socialBias < 0.75) parts.push('空闲时独处')

  if (bias.routineBias > 1.25) parts.push('作息很规律')
  else if (bias.routineBias < 0.75) parts.push('作息随性')

  if (bias.volatilityBias > 1.25) parts.push('天气一变心情就跟着变')

  return parts.length === 0 ? '性格对日程没有明显偏向' : parts.join('，')
}

/* ── 多身份时间占用 ─────────────────────────────────────────────────────── */

/** 一个身份在日程里占的时段。 */
export interface IdentityShift {
  readonly slotId: string
  readonly title: string
  readonly placeId?: string
  /** 一天里占用的时段（分钟，从 0 点算）。 */
  readonly startMin: number
  readonly endMin: number
}

/** 解析 `HH:MM` 成分钟；认不出返回 undefined。 */
function minutesOfClock(value: string): number | undefined {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim())
  if (match === null) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return undefined
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return undefined
  return hour * 60 + minute
}

/**
 * 从 `character.identities` 里算出这天有哪些身份要占时间。
 *
 * ## 为什么必须支持多身份
 *
 * 原来的 `schedule-synth` 只读 `identity.occupation`（**单个**职业），
 * 于是「主业 + 副业」的人只能排出主业 —— 副业那条时间线在日程里根本不存在。
 * 而用户明确要做「一对多、带生命周期」的身份槽。
 *
 * ## 兼容旧数据
 *
 * `identities` 为空时返回空数组，调用方退回单个 `occupation` 的逻辑 ——
 * **不能因为新字段缺失就让她不上班**（那个 bug 之前犯过一次）。
 *
 * ## 只算 active 且当天该上班的
 *
 * `not-started` / `paused` / `ended` 都不占时间。
 * `schedule.days` 决定周几上班，`shift: 'flexible'` 的没有固定时段（不占块）。
 */
export function identityShiftsOf(
  identities: readonly unknown[],
  weekday: 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun',
  defaultStartMin = 9 * 60,
  defaultEndMin = 17 * 60 + 30,
): readonly IdentityShift[] {
  const asRecord = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

  const isWeekend = weekday === 'sat' || weekday === 'sun'
  const out: IdentityShift[] = []

  for (const raw of identities) {
    const slot = asRecord(raw)
    const status = typeof slot['status'] === 'string' ? slot['status'] : 'active'
    if (status !== 'active') continue

    const schedule = asRecord(slot['schedule'])
    const days = typeof schedule['days'] === 'string' ? schedule['days'] : 'weekday'
    if (days === 'weekday' && isWeekend) continue
    if (days === 'weekend' && !isWeekend) continue

    const shiftKind = typeof schedule['shift'] === 'string' ? schedule['shift'] : 'fixed'
    /* 自由弹性的排不出固定块 —— 强行排会变成"她每天都在同一个点上班"，那是假的 */
    if (shiftKind !== 'fixed') continue

    const start = typeof schedule['startTime'] === 'string' ? minutesOfClock(schedule['startTime']) : undefined
    const end = typeof schedule['endTime'] === 'string' ? minutesOfClock(schedule['endTime']) : undefined
    const startMin = start ?? defaultStartMin
    const endMin = end ?? defaultEndMin
    if (endMin <= startMin) continue

    const slotId = typeof slot['slotId'] === 'string' ? slot['slotId'] : ''
    if (slotId.length === 0) continue

    out.push({
      slotId,
      title: typeof slot['title'] === 'string' ? slot['title'] : '工作',
      ...(typeof slot['placeId'] === 'string' && slot['placeId'].length > 0 ? { placeId: slot['placeId'] } : {}),
      startMin,
      endMin,
    })
  }

  /* 按开始时间排 —— 日程块本身是有序的，排完再交给生成器更省事 */
  return out.sort((a, b) => a.startMin - b.startMin)
}
