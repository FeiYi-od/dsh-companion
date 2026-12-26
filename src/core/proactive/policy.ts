/**
 * 主动层 · 判定策略（§08.21 §08.22）
 *
 * 这是"要不要现在主动说话"的**唯一裁决点**。输入是契约里的 `ProactiveGate` 快照 + 候选，
 * 输出只有三种：`deliver`（可以发）/ `hold`（现在不发，留着）/ `drop`（作废，不再考虑）。
 *
 * 顺序即优先级（前面的先判，命中就返回）：
 *   1. 暂停/退出 → drop，且不受任何预算影响
 *   2. 已分享去重 → drop（同一事件不重复说）
 *   3. 安静时段 → hold
 *   4. 冷却（距上次主动消息太近）→ hold
 *   5. 单联系人预算 → hold
 *   6. 全局预算 → hold
 *   7. 重要度不够 → drop（省得有话没话都开口）
 *
 * 失败语义：策略本身不失败；`gate` 里任一字段不可信（时间戳过期）按"不发"处理——宁可不打扰。
 * 超时行为：纯计算。
 */
import type { ProactiveGate } from '../../contracts/life-events.ts'
import { DEFAULT_SHARE_FREQUENCY } from '../../contracts/providers/panel-capabilities.ts'
import { shouldSendSituationalGreeting, weightedShareScore, type GreetingKind } from './sharing-score.ts'

/** 发现类分享的可选上下文元数据（供拟人化文案组装使用）。 */
export interface ProactiveShareMeta {
  readonly title?: string
  readonly source?: string
  readonly fromOwnerLink?: boolean
  readonly ownerNote?: string
  readonly keyPoints?: readonly string[]
  readonly relatedKnowledge?: readonly string[]
}

/** 候选分享。 */
export interface ProactiveCandidate {
  /** 投递意图键：同一受众 + 同一批素材 → 同键（去重用）。 */
  readonly intentKey: string
  readonly contactId?: string
  readonly conversationId: string
  readonly platform: string
  readonly materialIds: readonly string[]
  /** Untrusted public material for rewriting a discovery into a message. */
  readonly discoveryText?: string
  readonly shareMeta?: ProactiveShareMeta
  readonly sharingDesire?: number
  readonly shareValue?: number
  readonly greeting?: GreetingKind
  readonly materialText?: string
  /** 重要度 0–1（来自素材 `importance`）。 */
  readonly importance: number
  /** 关联度 0–1（与这个联系人的相关程度）。 */
  readonly relevance: number
  readonly createdAtMs: number
  /** 这条素材如果已经跟该联系人说过，写上它的去重键。 */
  readonly dedupeKey: string
  /**
   * 可选：这条机会的绝对过期时刻（epoch ms）。缺省由队列按存活时长算。
   *
   * 语义是"机会窗口"而不是"作废"：过期后不再投递，也不补发——与"忙完再顺延旧机会"相反。
   */
  readonly expiresAtMs?: number
}

/**
 * 策略配置（可在设置页配，§08.20 响应策略可配）。
 *
 * 作用域：主动消息"要不要现在开口"的唯一裁决输入。
 * 失败语义：配置字段缺失/类型不符时由调用方退回 `DEFAULT_POLICY`，本层不猜。
 * 超时行为：纯计算。
 */
export interface ProactivePolicyConfig {
  /**
   * 安静时段（本地时间 HH:MM），跨零点用 start > end 表示。
   *
   * **`null` = 不设安静时段**（2026-11-14）。
   * 为什么需要这个值：原来它只能是对象，于是"关掉安静时段"没法表达 ——
   * 用户半夜想验证主动消息时，只能改代码。测试里也需要一条"全天都能发"的配置。
   */
  readonly quietHours: { readonly start: string; readonly end: string } | null
  /** 距上次主动消息的冷却分钟数。 */
  readonly cooldownMinutes: number
  /** 单联系人每日主动消息上限。 */
  readonly perContactDailyBudget?: number | null
  /** 全局每日主动消息上限。 */
  readonly globalDailyBudget?: number | null
  readonly activeChatMinutes?: number
  /** 低于此分（重要度 + 关联度 的均值）就不说。 */
  readonly minScore: number
  /** 只在这些时段发（可选；与安静时段叠加）。 */
  readonly allowWindows?: readonly { readonly start: string; readonly end: string }[]
}

export const DEFAULT_ACTIVE_CHAT_MINUTES = 20

export function isChatSuppressed(gate: Pick<ProactiveGate, 'chatActive' | 'minutesSinceLastChat'>, minutes = DEFAULT_ACTIVE_CHAT_MINUTES): boolean {
  return gate.chatActive === true || (gate.minutesSinceLastChat !== undefined && gate.minutesSinceLastChat < minutes)
}

export const DEFAULT_POLICY: ProactivePolicyConfig = {
  quietHours: { start: '23:00', end: '08:00' },
  cooldownMinutes: DEFAULT_SHARE_FREQUENCY.intervalHours * 60,
  perContactDailyBudget: DEFAULT_SHARE_FREQUENCY.dailyLimit,
  globalDailyBudget: DEFAULT_SHARE_FREQUENCY.dailyLimit,
  activeChatMinutes: DEFAULT_ACTIVE_CHAT_MINUTES,
  minScore: 0.42,
}

/** 裁决结果。 */
export interface ProactiveDecision {
  readonly decision: 'deliver' | 'hold' | 'drop'
  readonly reason: string
}

const toMinutes = (clock: string): number => {
  const [h, m] = clock.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** 判断某本地分钟数是否落在 `[start, end)` 内（支持跨零点）。 */
export function inWindow(minuteOfDay: number, start: string, end: string): boolean {
  const from = toMinutes(start)
  const to = toMinutes(end)
  if (from === to) return true
  if (from < to) return minuteOfDay >= from && minuteOfDay < to
  return minuteOfDay >= from || minuteOfDay < to
}

/**
 * 单次裁决。
 *
 * @param gate 契约快照（`quietHours` / `minutesSinceLastShare` / `budgetUsed` / `muted`）
 * @param candidate 候选
 * @param config 策略
 * @param alreadySharedKeys 已经跟该联系人说过的事件去重键（跨重启保留）
 * @param localMinuteOfDay 评估时刻的**世界本地**分钟数（0–1439）
 */
export function decideDelivery(
  gate: ProactiveGate,
  candidate: ProactiveCandidate,
  config: ProactivePolicyConfig,
  alreadySharedKeys: ReadonlySet<string>,
  localMinuteOfDay: number
): ProactiveDecision {
  // 1. 暂停/退出
  if (gate.muted) return { decision: 'drop', reason: '已退出或暂停主动消息' }

  // 2. 已分享去重（同一事件不重复说，跨平台绑定后也只说一次）
  if (alreadySharedKeys.has(candidate.dedupeKey)) {
    return { decision: 'drop', reason: '这条已经跟他说过了' }
  }
  if (isChatSuppressed(gate, config.activeChatMinutes)) {
    return { decision: 'hold', reason: '正在聊天中，暂不发独立主动推送' }
  }
  if (candidate.greeting !== undefined && !shouldSendSituationalGreeting({
    kind: candidate.greeting, sharingDesire: candidate.sharingDesire ?? 0.58, localMinute: localMinuteOfDay,
    ...(gate.minutesSinceLastChat === undefined ? {} : { minutesSinceLastChat: gate.minutesSinceLastChat }),
    ...(gate.lastChatLocalMinute === undefined ? {} : { lastChatLocalMinute: gate.lastChatLocalMinute }),
  })) return { decision: 'drop', reason: '现在不适合发问候' }

  // 3. 安静时段（`null` 表示策略层不设限，只认调用方传的 `gate.quietHours`）
  if (
    gate.quietHours ||
    (config.quietHours !== null && inWindow(localMinuteOfDay, config.quietHours.start, config.quietHours.end))
  ) {
    return { decision: 'hold', reason: '安静时段（不打扰）' }
  }
  if (config.allowWindows && config.allowWindows.length > 0) {
    const allowed = config.allowWindows.some((w) => inWindow(localMinuteOfDay, w.start, w.end))
    if (!allowed) return { decision: 'hold', reason: '不在允许主动的时段内' }
  }

  // 4. 冷却
  if (
    gate.minutesSinceLastShare !== undefined &&
    gate.minutesSinceLastShare < config.cooldownMinutes
  ) {
    return {
      decision: 'hold',
      reason: `距上次主动消息只有 ${Math.round(gate.minutesSinceLastShare)} 分钟（冷却 ${config.cooldownMinutes}）`,
    }
  }

  // 5/6. 预算
  if (gate.budgetUsed.perContact >= (config.perContactDailyBudget ?? Infinity)) {
    return { decision: 'hold', reason: '这个联系人今天的主动预算用完了' }
  }
  if (gate.budgetUsed.global >= (config.globalDailyBudget ?? Infinity)) {
    return { decision: 'hold', reason: '全局主动预算用完了' }
  }

  // 7. 分数
  const { score, threshold } = scoreProactiveCandidate(candidate, gate.budgetUsed.perContact, config.minScore)
  if (!Number.isFinite(score) || score < threshold) {
    return { decision: 'drop', reason: `不够值得说（${score.toFixed(2)} < ${threshold}）` }
  }
  return { decision: 'deliver', reason: `值得说（${score.toFixed(2)}）` }
}

export function scoreProactiveCandidate(candidate: ProactiveCandidate, sharedTodayCount: number, minScore: number) {
  if (candidate.sharingDesire === undefined || candidate.shareValue === undefined) {
    return { score: (candidate.importance + candidate.relevance) / 2, threshold: minScore }
  }
  const { score, threshold } = weightedShareScore({
    sharingDesire: candidate.sharingDesire, shareValue: candidate.shareValue,
    relevance: candidate.relevance, sharedTodayCount,
  })
  return { score, threshold: Math.max(threshold, minScore) }
}
