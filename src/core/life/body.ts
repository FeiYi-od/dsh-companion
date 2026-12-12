/**
 * 生活层 · 身体与情绪（§08.2 §08.7）
 *
 * 作用域：精力、睡眠债、饥饿、疲劳、压力、情绪、社交意愿的变化规则。
 * 关键要求：**每一次变化都要关联到具体活动/休息/时间流逝**，不接受"心情忽然变差"。
 *
 * 设计取舍：数值都是 0–100 的连续量（情绪 -2..2 档），变化量由活动的 `effort` / `socialLoad` /
 * 实际时长算出，参数来源是角色卡的 `rhythm` 与 `temperament.socialBattery`。这样"她累了"可以追到
 * "她做了 90 分钟精修"。
 *
 * 失败语义：本模块是纯函数，不产生失败；非法阈值由调用方裁剪。
 * 超时行为：纯计算。
 */
import type { WorldModel } from '../world/world-model.ts'
import { diffMinutes, localMinuteOfDay, parseClock } from './time.ts'

/** 身体与情绪状态快照。 */
export interface BodyState {
  /** 精力 0–100。 */
  readonly energy: number
  /** 睡眠债（分钟，可正可负；负值表示睡得比需求多）。 */
  readonly sleepDebtMin: number
  /** 饥饿 0–100（越高越饿）。 */
  readonly hunger: number
  /** 疲劳 0–100。 */
  readonly fatigue: number
  /** 压力 0–100。 */
  readonly stress: number
  /** 情绪 -2..2（-2 很低，2 很好）。 */
  readonly mood: number
  /** 社交意愿 0–100。 */
  readonly socialWillingness: number
  readonly atMs: number
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

/** 情绪数值 → 标签（取值与角色卡 `temperament.defaultMood` 同一集合）。 */
export function moodLabel(mood: number): string {
  if (mood <= -1.5) return 'low-key-anxious'
  // 负值一律算"不高"：以前 <=-0.5 才 reserved，于是 -0.448 读成 calm，
  // 和 moodValue 的方向对不上（面板说她平静、数值是负的）。
  if (mood < 0) return 'reserved'
  if (mood < 0.5) return 'calm'
  if (mood < 1.5) return 'content'
  return 'warm'
}

/** 按精力曲线插值出某时刻的"基准精力"（睡眠充足情况下的应有水平）。 */
/**
 * 清醒时每分钟累积多少睡眠债。
 *
 * 常数 0.45 是拍的：她睡 7.5 小时（450 分）、醒 16.5 小时（990 分），
 * 醒着累积 445、睡着最多还 450 —— 看似平衡，但一旦睡眠块没被算进来（离线跳天、块 missed），
 * 就变成 **只加不减**，五天涨 200 多（NAS 实测 322）。
 * 债只该反映亏欠，不该因为活着就欠。所以费率由角色自己的需求推出，并留 10% 余量：
 * 睡够的一整天应当能把债还清，而不是原地打转。
 */
export function sleepDebtAccrualPerMinute(model: WorldModel): number {
  const needMinutes = Math.max(60, Math.round(model.sleepNeedHours * 60))
  const ratio = needMinutes / Math.max(1, 1440 - needMinutes)
  return Math.round(ratio * 0.9 * 10000) / 10000
}

export function baselineEnergyAt(model: WorldModel, atMs: number, offsetMinutes = 0): number {
  const curve = model.energyCurve
  if (curve.length === 0) return 60
  const minute = localMinuteOfDay(atMs, offsetMinutes)
  const hour = minute / 60
  const sorted = [...curve].sort((a, b) => a.hour - b.hour)
  let prev = sorted[sorted.length - 1]
  let next = sorted[0]
  if (!prev || !next) return 60
  for (let index = 0; index < sorted.length; index += 1) {
    const current = sorted[index]
    const following = sorted[(index + 1) % sorted.length]
    if (!current || !following) continue
    const currentHour = current.hour
    const followingHour = following.hour <= currentHour ? following.hour + 24 : following.hour
    const probe = hour < currentHour ? hour + 24 : hour
    if (probe >= currentHour && probe < followingHour) {
      prev = current
      next = following
      break
    }
  }
  const startHour = prev.hour
  const endHour = next.hour <= startHour ? next.hour + 24 : next.hour
  const probe = hour < startHour ? hour + 24 : hour
  const span = endHour - startHour || 1
  const ratio = clamp((probe - startHour) / span, 0, 1)
  return clamp(prev.energy + (next.energy - prev.energy) * ratio, 0, 100)
}

/** 初始状态：精力取曲线值，其余按人设默认。 */
export function initialBody(model: WorldModel, atMs: number, offsetMinutes = 0): BodyState {
  const energy = baselineEnergyAt(model, atMs, offsetMinutes)
  return {
    energy,
    sleepDebtMin: 0,
    hunger: 30,
    fatigue: 15,
    stress: 20,
    mood: 0,
    socialWillingness: 55,
    atMs,
  }
}

/** 一次活动对身体的影响。 */
export interface EffortInput {
  /** 精力消耗等级 0–5（日程块同名字段）。 */
  readonly effort: number
  /** 社交负荷 0–3。 */
  readonly socialLoad: number
  /** 实际持续分钟数。 */
  readonly minutes: number
  /** 精力基准（用于判断"在低电量时硬撑"是否额外加压）。 */
  readonly baselineEnergy: number
  /** 额外累积的睡眠债费率（见 `sleepDebtAccrualPerMinute`）。**缺省 0：时间推进已经计过，别重复计价**。 */
  readonly sleepDebtPerMinute?: number
}

/**
 * 应用一次活动的影响。
 *
 * 规则（写死、可解释）：
 * - 精力：按 `effort × 时长` 线性消耗，且**低于基准精力时额外加压**（熬夜干活更伤）。
 * - 疲劳：随 `effort × 时长` 上升。
 * - 压力：随 `effort` 与"超时"上升；社交负荷高时也上升。
 * - 社交意愿：随社交负荷下降。
 * - 饥饿：随时长上升。
 */
export function applyEffort(body: BodyState, input: EffortInput): BodyState {
  const hours = input.minutes / 60
  const deficit = clamp(input.baselineEnergy - body.energy, 0, 100)
  const strainMultiplier = 1 + deficit / 150
  const energyCost = input.effort * 7 * hours * strainMultiplier
  return {
    energy: clamp(body.energy - energyCost, 0, 100),
    // **不在这里累积睡眠债**：时间推进（`decayToward`）已经按分钟计过一次，
    // 这里再加一遍就是双向计价——NAS 上 322 分钟里有一多半是这么来的。
    // 需要额外计价时由调用方显式传 `sleepDebtPerMinute`。
    sleepDebtMin: clamp(body.sleepDebtMin + input.minutes * (input.sleepDebtPerMinute ?? 0), 0, 2400),
    hunger: clamp(body.hunger + input.minutes * 0.35, 0, 100),
    fatigue: clamp(body.fatigue + input.effort * 6 * hours, 0, 100),
    // effort 为 0 的活动就是"休息块"：应该降压，而不是原样不动
    stress: clamp(
      body.stress +
        (input.effort === 0
          ? -Math.min(6, input.socialLoad * 2) * hours
          : input.effort * 2.2 * hours + input.socialLoad * 2 * hours),
      0,
      100
    ),
    mood: clamp(body.mood - Math.max(0, input.effort - input.baselineEnergy / 25) * 0.12, -2, 2),
    socialWillingness: clamp(body.socialWillingness - input.socialLoad * 9 * hours - input.effort * 1.5 * hours, 0, 100),
    atMs: body.atMs + input.minutes * 60_000,
  }
}

/**
 * 用餐对身体的影响：显著降低饥饿，小幅补充精力、缓和疲劳与压力，并微幅提振情绪。
 */
export function applyMeal(
  state: BodyState,
  input: { readonly minutes: number; readonly atMs: number }
): BodyState {
  const minutes = Math.max(0, input.minutes)
  const hungerDrop = clamp(45 + minutes * 0.7, 50, 80)
  const energyLift = clamp(4 + minutes * 0.08, 4, 8)
  const fatigueEase = clamp(3 + minutes * 0.06, 3, 6)
  const stressEase = clamp(3 + minutes * 0.04, 3, 5)
  const moodLift = clamp(0.03 + minutes * 0.0005, 0.03, 0.06)
  const nextMood = state.mood >= 1 ? clamp(state.mood, -2, 2) : Math.min(1, clamp(state.mood + moodLift, -2, 2))
  return {
    energy: clamp(state.energy + energyLift, 0, 100),
    sleepDebtMin: state.sleepDebtMin,
    hunger: Math.max(0, state.hunger - hungerDrop),
    fatigue: clamp(state.fatigue - fatigueEase, 0, 100),
    stress: clamp(state.stress - stressEase, 0, 100),
    mood: nextMood,
    socialWillingness: state.socialWillingness,
    atMs: input.atMs,
  }
}

/**
 * 休息/睡眠对身体的影响。
 *
 * `rest` 是清醒状态下的静息（恢复疲劳、降低压力，不抵睡眠债）；
 * `sleep` 才抵睡眠债（按 `sleepNeedHours` 计算）。
 */
export function applyRest(
  body: BodyState,
  minutes: number,
  model: WorldModel,
  kind: 'rest' | 'sleep',
  offsetMinutes = 0
): BodyState {
  const hours = minutes / 60
  if (kind === 'sleep') {
    // 睡眠债是收支模型：清醒时按分钟累积（见 decayToward），睡着时按分钟偿还。
    // 不用"整夜需求 − 本次时长"，否则每次 1 小时补算都会再加一次整夜缺口（会写出几万分钟的假债）。
    // 债是"欠多少"，不是"存了多少"：睡够了就还清，不能倒存。
    // 以前这里是无条件 `-minutes`，于是 8 小时睡眠把 27 分钟的债还成 -453（NAS 上是 -327）。
    const debtDelta = -Math.min(minutes, Math.max(0, body.sleepDebtMin))
    return {
      energy: clamp(baselineEnergyAt(model, body.atMs + minutes * 60_000, offsetMinutes), 0, 100),
      sleepDebtMin: clamp(body.sleepDebtMin + debtDelta, 0, 2400),
      hunger: clamp(body.hunger + minutes * 0.12, 0, 100),
      fatigue: clamp(body.fatigue - hours * 12, 0, 100),
      stress: clamp(body.stress - hours * 4, 0, 100),
      mood: clamp(body.mood + Math.min(0.3, hours * 0.05), -2, 2),
      socialWillingness: clamp(body.socialWillingness + hours * 8, 0, 100),
      atMs: body.atMs + minutes * 60_000,
    }
  }
  return {
    energy: clamp(body.energy + hours * 6, 0, 100),
    sleepDebtMin: body.sleepDebtMin,
    hunger: clamp(body.hunger + minutes * 0.3, 0, 100),
    fatigue: clamp(body.fatigue - hours * 9, 0, 100),
    stress: clamp(body.stress - hours * 6, 0, 100),
    mood: clamp(body.mood + hours * 0.2, -2, 2),
    socialWillingness: clamp(body.socialWillingness + hours * 5, 0, 100),
    atMs: body.atMs + minutes * 60_000,
  }
}

/**
 * 时间流逝的被动变化（不聊天时也在变，§08.13）。
 *
 * 精力向曲线基准回归（睡得够就回升，熬夜就下滑），饥饿上升，疲劳缓慢恢复。
 * 这是**规则驱动**的推进，不调用模型。
 */
export function decayToward(body: BodyState, model: WorldModel, toMs: number, offsetMinutes = 0): BodyState {
  const minutes = diffMinutes(body.atMs, toMs)
  if (minutes <= 0) return { ...body, atMs: toMs }
  const hours = minutes / 60
  const baseline = baselineEnergyAt(model, toMs, offsetMinutes)
  const pull = clamp(hours * 0.35, 0, 1)
  const energy = clamp(body.energy + (baseline - body.energy) * pull, 0, 100)
  return {
    energy,
    // 清醒每分钟累积 0.45 分钟睡眠债：一天 16.5 小时清醒 ≈ 445 分，刚好吃掉 7.5 小时睡眠偿还
    sleepDebtMin: clamp(body.sleepDebtMin + minutes * sleepDebtAccrualPerMinute(model), 0, 2400),
    hunger: clamp(body.hunger + minutes * 0.22, 0, 100),
    fatigue: clamp(body.fatigue - hours * 1.6, 0, 100),
    stress: clamp(body.stress - hours * 1.1, 0, 100),
    mood: clamp(body.mood * (1 - clamp(hours * 0.06, 0, 1)), -2, 2),
    socialWillingness: clamp(body.socialWillingness + hours * 2.2, 0, 100),
    atMs: toMs,
  }
}

/**
 * 判断某时刻是否处在"正在睡觉"的时段（供离线推进切睡眠）。
 *
 * 口径：入睡窗口的 `earliest` 是**最早躺下**的时刻，实际睡够 `sleepNeedHours`；
 * 因此睡眠区间是 `[earliest, earliest + sleepNeed)` 跨零点。
 * 不能用 `[earliest, latest]`——那样 `latest` 之后到次日零点都会被算成睡着，
 * 结果是整周都在睡、睡眠债一路被抹平（曾经真出现过 −600 的假债）。
 */
export function isInSleepWindow(model: WorldModel, atMs: number, offsetMinutes = 0): boolean {
  const earliest = parseClock(model.sleepWindow.earliest)
  if (earliest === undefined) return false
  const now = localMinuteOfDay(atMs, offsetMinutes)
  const wakesAt = (earliest + model.sleepNeedHours * 60) % (24 * 60)
  if (earliest + model.sleepNeedHours * 60 <= 24 * 60) return now >= earliest && now < wakesAt
  return now >= earliest || now < wakesAt
}

/** 身体状态是否处在"硬撑"区（精力过低），供对话联动与主动分享判断（§08.20）。 */
export function isRunningLow(body: BodyState): boolean {
  return body.energy < 30 || body.fatigue > 70 || body.sleepDebtMin > 120
}
