/**
 * 生活层 · 离线推进（§08.13）
 *
 * 作用域：进程停机或长时间无对话时，把世界时钟"补算"到当前。
 *
 * 三条红线（写在这里，实现不许绕）：
 * 1. **规则驱动**：只按睡眠窗口、精力曲线、疲劳/压力衰减推进，**不空转模型**；
 * 2. **有界**：步数有上限，超上限就截断并写 `skippedReasons`，不许声称补算了全部时间；
 * 3. **不补造**：绝不生成任何"浏览/阅读/购买/工具回执"类事实——没执行过就是没执行过。
 *
 * 失败语义：本模块不失败，只返回计划；实际落账由引擎完成。
 * 超时行为：步数是硬上限（默认 168 步 = 7 天 × 24 小时），保证单次补算不会无限展开。
 */
import type { WorldModel } from '../world/world-model.ts'
import { applyRest, decayToward, isInSleepWindow, type BodyState } from './body.ts'
import { diffMinutes, toIso } from './time.ts'

/** 单步推进。 */
export interface OfflineStep {
  readonly atMs: number
  readonly minutes: number
  readonly kind: 'sleep' | 'awake'
}

/** 离线补算计划。 */
export interface OfflineAdvancePlan {
  readonly fromMs: number
  readonly toMs: number
  /** 是否因预算/窗口被截断。 */
  readonly bounded: boolean
  readonly steps: readonly OfflineStep[]
  readonly skippedReasons: readonly string[]
  /** 截断时实际推进到的时刻。 */
  readonly reachedMs: number
}

/** 计划参数。 */
export interface OfflinePlanInput {
  readonly model: WorldModel
  readonly fromMs: number
  readonly toMs: number
  /** 单步分钟数，默认 60。 */
  readonly stepMinutes?: number
  /** 最多步数，默认 168。 */
  readonly maxSteps?: number
  /** 世界本地时区偏移（分钟），默认 0（UTC）。 */
  readonly utcOffsetMinutes?: number
}

/**
 * 生成离线补算计划。
 *
 * 睡眠占位：落在角色入睡窗口内的步记作 `sleep`（睡眠会抵睡眠债、恢复精力），
 * 其余记作 `awake`（被动衰减）。这只是**时间归类**，不是"她真的睡了这件事"——
 * 若要把它当成已发生的事实，必须由引擎写一条 `simulated` 来源的事实，且它能被追问。
 */
export function planOfflineAdvance(input: OfflinePlanInput): OfflineAdvancePlan {
  const stepMinutes = input.stepMinutes ?? 60
  const maxSteps = input.maxSteps ?? 168
  const skippedReasons: string[] = []
  const steps: OfflineStep[] = []

  if (!(input.toMs > input.fromMs)) {
    return {
      fromMs: input.fromMs,
      toMs: input.toMs,
      bounded: false,
      steps: [],
      skippedReasons: ['时间未前进'],
      reachedMs: input.fromMs,
    }
  }

  let cursor = input.fromMs
  let bounded = false
  while (cursor < input.toMs) {
    if (steps.length >= maxSteps) {
      bounded = true
      skippedReasons.push(`超出补算步数上限 ${maxSteps} 步（按 ${stepMinutes} 分钟/步）`)
      break
    }
    const remaining = diffMinutes(cursor, input.toMs)
    const minutes = Math.min(stepMinutes, remaining)
    steps.push({
      atMs: cursor,
      minutes,
      kind: isInSleepWindow(input.model, cursor, input.utcOffsetMinutes ?? 0) ? 'sleep' : 'awake',
    })
    cursor += minutes * 60_000
  }

  return {
    fromMs: input.fromMs,
    toMs: input.toMs,
    bounded,
    steps,
    skippedReasons,
    reachedMs: cursor,
  }
}

/** 补算后的身体状态与摘要。 */
export interface OfflineApplyResult {
  readonly body: BodyState
  readonly sleepMinutes: number
  readonly awakeMinutes: number
  /** 有界摘要（给面板与对话用，最多三行）。 */
  readonly summary: string
}

/**
 * 把计划应用到身体状态。
 *
 * 摘要只描述**可核对的东西**（睡了多久、醒着多久、精力从多少到多少），不编造这段时间"做了什么"。
 */
export function applyOfflinePlan(
  plan: OfflineAdvancePlan,
  body: BodyState,
  model: WorldModel,
  offsetMinutes = 0
): OfflineApplyResult {
  let current = body
  let sleepMinutes = 0
  let awakeMinutes = 0
  for (const step of plan.steps) {
    const target = step.atMs + step.minutes * 60_000
    if (step.kind === 'sleep') {
      sleepMinutes += step.minutes
      // **复用 applyRest，不在这里再写一遍收支公式**。
      // 这里曾经是本地复制版（`Math.max(-600, debt - minutes)`）：跨大步推进时债务被减成负数，
      // 而 applyRest 已经改成"最多还到 0"。同一个量在两处各写一份，迟早只改一处——
      // 这就是"两条真相"的又一种形态（这次是我自己留的）。
      current = applyRest(current, step.minutes, model, 'sleep', offsetMinutes)
    } else {
      awakeMinutes += step.minutes
      current = decayToward(current, model, target, offsetMinutes)
    }
  }
  current = { ...current, atMs: plan.reachedMs }
  const sleepHours = (sleepMinutes / 60).toFixed(1)
  const awakeHours = (awakeMinutes / 60).toFixed(1)
  const summary =
    `离线补算 ${toIso(plan.fromMs)} → ${toIso(plan.reachedMs)}：` +
    `睡眠 ${sleepHours} 小时、清醒 ${awakeHours} 小时，精力 ${Math.round(body.energy)} → ${Math.round(current.energy)}` +
    (plan.bounded ? '（有界截断，未补算全部时间）' : '')
  return { body: current, sleepMinutes, awakeMinutes, summary }
}
