/**
 * 生活层 · 活动状态机（§08.9）与身体约束（§08.2 §08.3）
 *
 * 作用域：`planned → in-progress → (paused →) → completed | failed | cancelled` 的合法迁移，
 * 以及"活动耗时不得超过身体上限"这条硬约束。
 *
 * **硬约束（lead 明确要求，也从 persona lint 那条规则来）**：
 * 角色卡 `physicalConstraints` 里 `kind: 'continuous-minutes'` 的上限是**剧情的物理边界**，
 * 不是建议。一次性的精修活动时长超过上限时只有两条合法出路：
 *   1. 切段（`splitByBodyLimit`：段间插入歇手时间，每段 ≤ 上限）；
 *   2. 降级（把活动拆成多个 `planned` 活动，或把时长压到上限内并标记 `degraded`）。
 * 直接硬塞一个 180 分钟的精修块 = `INVALID_ARGUMENT`。
 *
 * 失败语义：非法迁移返回 `ILLEGAL_STATE`；超身体上限返回 `INVALID_ARGUMENT`。
 * 超时行为：纯计算。
 */
import type { Result } from '../../contracts/common.ts'
import type { ActivityRecord, ActivityState, ResourceDelta } from '../../contracts/life-events.ts'
import type { BodyConstraint, WorldModel } from '../world/world-model.ts'

/** 允许的迁移表。终态不可回退：要重做必须新开一个活动（契约文件头写明）。 */
const TRANSITIONS: Readonly<Record<ActivityState, readonly ActivityState[]>> = {
  // planned → failed 合法：计划阶段判定前置条件不满足，就该如实记成失败，
  // 而不是用 cancelled 把"本来该做但没做成"掩盖成"主动取消"。
  planned: ['in-progress', 'failed', 'cancelled'],
  'in-progress': ['paused', 'completed', 'failed', 'cancelled'],
  paused: ['in-progress', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
}

/** 判断一次状态迁移是否合法。 */
export function canTransition(from: ActivityState, to: ActivityState): boolean {
  return TRANSITIONS[from].includes(to)
}

/** 模块级默认参数。 */
const DEFAULTS = {
  /** 切段时一段之内允许的最大连续时长系数（0.95 留 5% 余量，避免卡在上限边缘）。 */
  segmentSafetyRatio: 0.95,
  /** 段间歇手分钟数。 */
  breakMinutes: 20,
} as const

/** 切段结果。 */
export interface SplitPlan {
  /** 每段分钟数（按顺序）。 */
  readonly segments: readonly number[]
  /** 段间休息总分钟数。 */
  readonly breakMinutes: number
  /** 是否发生切段。 */
  readonly split: boolean
  /** 触发切段的约束（无切段时为 `undefined`）。 */
  readonly constraintId?: string
}

/**
 * 找到约束某活动类型的连续时长上限。
 *
 * 规则（顺序即优先级）：
 * 1. 只看 `kind: 'continuous-minutes'` 的约束；
 * 2. 有 `appliesTo` 的约束只在活动类型匹配时生效——「颈肩 90 分钟」不该去卡「左手夹持 40 分钟」；
 * 3. 同类型命中多条时取**最严的**；
 * 4. 没有任何约束声明 `appliesTo` 时按"约束全部"兼容处理（旧数据），但人设应当显式写。
 */
export function continuousLimitFor(
  model: WorldModel,
  activityKind: string
): BodyConstraint | undefined {
  const continuous = model.bodyConstraints.filter((c) => c.kind === 'continuous-minutes')
  if (continuous.length === 0) return undefined
  const scoped = continuous.filter((c) => c.appliesTo.length > 0)
  if (scoped.length > 0) {
    const matched = scoped.filter((c) => c.appliesTo.includes(activityKind))
    if (matched.length === 0) return undefined
    return matched.reduce((min, current) => (current.value < min.value ? current : min))
  }
  return continuous.reduce((min, current) => (current.value < min.value ? current : min))
}

/**
 * 按身体上限切段。
 *
 * @param plannedDurationMin 计划总时长
 * @param constraint 连续时长上限约束
 * @returns 段数、每段分钟、歇手总时长
 */
export function splitByBodyLimit(
  plannedDurationMin: number,
  constraint: BodyConstraint | undefined
): SplitPlan {
  if (!constraint || constraint.value <= 0) {
    return { segments: [plannedDurationMin], breakMinutes: 0, split: false }
  }
  const maxSegment = Math.max(1, Math.floor(constraint.value * DEFAULTS.segmentSafetyRatio))
  if (plannedDurationMin <= constraint.value) {
    return { segments: [plannedDurationMin], breakMinutes: 0, split: false }
  }
  const segments: number[] = []
  let remaining = plannedDurationMin
  while (remaining > 0) {
    const take = Math.min(maxSegment, remaining)
    segments.push(take)
    remaining -= take
  }
  return {
    segments,
    breakMinutes: (segments.length - 1) * DEFAULTS.breakMinutes,
    split: true,
    constraintId: constraint.constraintId,
  }
}

/** 活动计划输入（不含状态与修订，那些由引擎分配）。 */
export interface ActivityPlanInput {
  readonly activityId: string
  readonly title: string
  readonly description?: string
  readonly kind: string
  readonly placeId: string
  readonly plannedStartIso: string
  readonly plannedDurationMin: number
  readonly effort: number
  readonly socialLoad: number
  readonly prerequisites?: readonly string[]
  readonly projectId?: string
  /** 关联的未闭合线头（`loop-` 前缀，来自角色卡 lifeMaterial）。 */
  readonly loopId?: string
  readonly visibility?: ActivityRecord['visibility']
  /** 是否允许引擎自动切段；`false` 时超上限直接拒绝（用于"必须一次做完"的活动）。 */
  readonly allowSplit?: boolean
}

/** 拒绝：超身体上限且不允许切段。 */
export function rejectOversize(plan: ActivityPlanInput, constraint: BodyConstraint): Result<never> {
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENT',
      message:
        `活动 ${plan.activityId} 计划 ${plan.plannedDurationMin} 分钟，超过 ${constraint.constraintId} ` +
        `的连续上限 ${constraint.value} 分钟；请切段（allowSplit=true）或缩短时长`,
      retryable: false,
      detail: { plannedDurationMin: plan.plannedDurationMin, limit: constraint.value },
    },
  }
}

/** 非法迁移的错误信封。 */
export function illegalTransition(from: ActivityState, to: ActivityState): Result<never> {
  return {
    ok: false,
    error: {
      code: 'ILLEGAL_STATE',
      message: `活动状态不允许从 ${from} 迁移到 ${to}`,
      retryable: false,
      detail: { from, to },
    },
  }
}

/** 把 `ResourceDelta` 折算成可读文案（面板与分享都用同一套说法）。 */
export function describeDelta(delta: ResourceDelta | undefined): string {
  if (!delta) return '无变化'
  const parts: string[] = []
  if (delta.energy !== undefined) parts.push(`精力 ${delta.energy >= 0 ? '+' : ''}${delta.energy}`)
  if (delta.fatigue !== undefined) parts.push(`疲劳 ${delta.fatigue >= 0 ? '+' : ''}${delta.fatigue}`)
  if (delta.stress !== undefined) parts.push(`压力 ${delta.stress >= 0 ? '+' : ''}${delta.stress}`)
  if (delta.socialWillingness !== undefined)
    parts.push(`社交意愿 ${delta.socialWillingness >= 0 ? '+' : ''}${delta.socialWillingness}`)
  if (delta.sleepDebt !== undefined) parts.push(`睡眠债 ${delta.sleepDebt >= 0 ? '+' : ''}${delta.sleepDebt}`)
  if (delta.hunger !== undefined) parts.push(`饥饿 ${delta.hunger >= 0 ? '+' : ''}${delta.hunger}`)
  return parts.length === 0 ? '无变化' : parts.join('，')
}
