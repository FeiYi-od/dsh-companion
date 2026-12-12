/**
 * 主动层 · 对话联动（§08.20）
 *
 * 作用域：把**当前生活状态**翻译成"这次该怎么回"的硬参数——延迟档位、消息条数、语气、开场话题。
 * 为什么单独一层：回复节奏属于"生活影响对话"，不该散在 prompt 文案里；写成参数才能被测试和配置。
 *
 * 输入只用生活引擎的只读视图（`LifeStateView`）+ 一个由引擎算好的 `asleep` 标记，
 * 所以本层与引擎实现解耦：引擎换实现，只要这些字段还在，联动手感就不变。
 * **时区/睡眠判定不在本层做**——那属于世界时钟（`body.ts` 的 `isInSleepWindow`），在这里重算会串味。
 *
 * 失败语义：纯函数，不失败；字段缺失时给保守默认（正常回、不主动挑话题）。
 * 超时行为：纯计算。
 */
import type { LifeStateView } from '../life/engine.ts'
import { clampDeferral, deadlineExtensionSeconds, type BusyStatus, type DeferralSpan } from '../policy/deferral.ts'

/** 响应策略配置（可在设置页配，§08.20「响应策略可配」）。 */
export interface ResponsePolicyConfig {
  /** 忙的时候最多发几条。 */
  readonly busyMaxChunks: number
  /** 精力低于此值时改用短句。 */
  readonly lowEnergyThreshold: number
  /** 距下一项日程不到这么多分钟就马上要出门。 */
  readonly soonBlockMinutes: number
  /** 忙的时候是否允许说"我在忙，等下回"。 */
  readonly allowBusyAck: boolean
  /** 睡得晚的时候最多发几条（她本来就该少说）。 */
  readonly afterHoursMaxChunks: number
  /** 忙的时候延迟区间（秒）；缺省 60–300，自动夹取到 0–900。 */
  readonly busyDeferSeconds?: DeferralSpan
  /** 马上要出门时的延迟区间（秒）；缺省 20–90。 */
  readonly soonDeferSeconds?: DeferralSpan
  /** 睡觉时段的延迟区间（秒）；缺省 300–900。 */
  readonly afterHoursDeferSeconds?: DeferralSpan
  /** 静默窗口（秒），参与整轮截止抬升；缺省 5。 */
  readonly quietWindowSeconds?: number
}

/** 默认策略：偏安静，不硬聊。 */
export const DEFAULT_RESPONSE_POLICY: ResponsePolicyConfig = {
  busyMaxChunks: 1,
  lowEnergyThreshold: 30,
  soonBlockMinutes: 30,
  allowBusyAck: true,
  afterHoursMaxChunks: 1,
}

/** 回复节奏档位。 */
export type LatencyHint = 'immediate' | 'normal' | 'short-delay' | 'long-delay' | 'after-hours'

/** 联动结果。 */
export interface ReplyShaping {
  readonly latency: LatencyHint
  readonly maxChunks: number
  readonly tone: 'normal' | 'terse' | 'warm'
  /** 建议开场话题（空表示不主动挑）。 */
  readonly leadTopic?: string
  /** 触发原因（可解释、可展示给用户看）。 */
  readonly reasons: readonly string[]
  /**
   * 有界延迟区间（秒）。`latency` 是语义标签，这里才是"到底多久"。
   *
   * 宿主按它算 `due_at`，**不要在自己的代码里 sleep**——延迟必须是可调度的定时器，
   * 卡住的协程在重启时就丢了（这也是"忙碌期不挪时间戳"的同一口径）。
   */
  readonly deferSeconds?: DeferralSpan
  /** 为容纳这次延迟，整轮截止需要抬升的秒数（已含静默窗口 + 1 秒余量，有上限）。 */
  readonly deadlineExtensionSeconds?: number
}

/** 联动输入。 */
export interface ReplyShapingInput {
  readonly state: LifeStateView
  readonly config?: ResponsePolicyConfig
  /** 是否处在睡眠时段；由引擎的 `isInSleepWindow` 算好传入，缺省按醒着处理。 */
  readonly asleep?: boolean
  /**
   * 忙碌状态；由 `core/policy` 的 `evaluateBusy` 算好传入。
   * **读取失败时它会给 `busy: false`（fail-open）**——本层不需要也不应该自己猜。
   */
  readonly busy?: BusyStatus
}

const LOW_MOOD_TONES = new Set(['low-key-anxious', 'reserved'])

/**
 * 由生活状态推出回复节奏。
 *
 * 优先级（前面的先命中）：
 *   睡觉 > 正在忙 > 精力低 > 马上要出门 > 情绪低 > 情绪好 > 默认
 */
export function shapeReply(input: ReplyShapingInput): ReplyShaping {
  const config = input.config ?? DEFAULT_RESPONSE_POLICY
  const state = input.state
  const reasons: string[] = []

  if (input.asleep === true) {
    return withDeferral(config, config.afterHoursDeferSeconds ?? { minSeconds: 300, maxSeconds: 900 }, {
      latency: 'after-hours',
      maxChunks: config.afterHoursMaxChunks,
      tone: 'terse',
      reasons: ['这个点她已经睡了，回得慢且短'],
    })
  }

  if (state.activityState === 'in-progress' || state.activityState === 'paused') {
    reasons.push(`正在做「${state.activityTitle ?? '手上的活'}」`)
    if (input.busy?.busy === true && input.busy.untilIso !== undefined) {
      reasons.push(`日程上这一步到 ${input.busy.untilIso} 才结束`)
    }
    return withDeferral(config, config.busyDeferSeconds ?? { minSeconds: 60, maxSeconds: 300 }, {
      latency: 'long-delay',
      maxChunks: config.busyMaxChunks,
      tone: 'terse',
      reasons,
      ...(config.allowBusyAck ? { leadTopic: '我在忙，等下回' } : {}),
    })
  }

  if (state.energy < config.lowEnergyThreshold || state.runningLow) {
    reasons.push(`精力 ${state.energy}，说话会短`)
    return { latency: 'short-delay', maxChunks: 2, tone: 'terse', reasons }
  }

  if (
    state.nextBlockAtIso !== undefined &&
    minutesUntil(state.nextBlockAtIso, state.atIso) <= config.soonBlockMinutes
  ) {
    reasons.push(`马上要去「${state.nextBlockTitle ?? '下一项'}」`)
    return withDeferral(config, config.soonDeferSeconds ?? { minSeconds: 20, maxSeconds: 90 }, {
      latency: 'short-delay',
      maxChunks: 2,
      tone: 'normal',
      reasons,
    })
  }

  if (LOW_MOOD_TONES.has(state.mood)) {
    reasons.push('情绪偏低，不拿工作开场')
    return withDeferral(config, IMMEDIATE_SPAN, { latency: 'normal', maxChunks: 2, tone: 'normal', reasons })
  }

  if (state.mood === 'content' || state.mood === 'warm') {
    reasons.push('状态不错，可以多说两句')
    return withDeferral(config, IMMEDIATE_SPAN, {
      latency: 'immediate',
      maxChunks: 3,
      tone: 'warm',
      reasons,
      ...(state.unfinishedLoops.length > 0 ? { leadTopic: '手上的活' } : {}),
    })
  }

  return withDeferral(config, IMMEDIATE_SPAN, { latency: 'normal', maxChunks: 2, tone: 'normal', reasons: ['常态回复'] })
}

/**
 * 不延迟的区间。
 *
 * 为什么"常态"也要给一个 0–5 秒的区间而不是省略：宿主不该有两个分支（"有延迟"与"没延迟"），
 * 否则它得自己对缺省值做假设——那又回到"宿主猜多久"。
 */
const IMMEDIATE_SPAN = { minSeconds: 0, maxSeconds: 5 } as const

function minutesUntil(targetIso: string, nowIso: string): number {
  return Math.round((Date.parse(targetIso) - Date.parse(nowIso)) / 60_000)
}

/**
 * 给结果挂上有界延迟与截止抬升。
 *
 * **本函数只能加"多久"，不能加"要不要"**：`ReplyShaping` 里根本没有"静音/跳过"这种字段，
 * 所以"忙碌只影响何时、不影响是否"是**构造上成立**的，不靠调用方自觉。
 */
function withDeferral(
  config: ResponsePolicyConfig,
  span: DeferralSpan,
  shaping: Omit<ReplyShaping, 'deferSeconds' | 'deadlineExtensionSeconds'>
): ReplyShaping {
  const clamped = clampDeferral(span)
  return {
    ...shaping,
    deferSeconds: clamped.span,
    deadlineExtensionSeconds: deadlineExtensionSeconds(clamped.span, config.quietWindowSeconds ?? 5),
  }
}
