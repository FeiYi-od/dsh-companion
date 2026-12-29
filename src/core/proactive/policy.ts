/** 主动投递只依据当前机会、聊天状态和安全开关判断。历史条数仅供统计。 */
import type { ProactiveGate } from '../../contracts/life-events.ts'
import { shouldSendSituationalGreeting, weightedShareScore, type GreetingKind } from './sharing-score.ts'

export interface ShareFeedback {
  warmth: number
  silent: number
  moodDelta: number
  greetingMoodDelta?: number
  busy: boolean
  interests: string[]
  state: string
  reason: string
  prompt: string
  pending: number
}

export interface SharePersona {
  mood: number
  energy: number
  extraversion: number
  openness: number
}

const bounded = (value: number | undefined, low: number, high: number, fallback: number) =>
  value !== undefined && Number.isFinite(value) ? Math.min(high, Math.max(low, value)) : fallback

/** 只读取反馈模块已核实的轮次。待回应会降低开新话题的意愿，不产生额外情绪。 */
export function adaptiveSharingDesire(feedback?: ShareFeedback, persona?: SharePersona) {
  const warmth = bounded(feedback?.warmth, 0, 1, 0.5)
  const energy = bounded(persona?.energy, 0, 100, 50)
  const mood = bounded((persona?.mood ?? 0) + ((feedback?.moodDelta ?? 0) - (feedback?.greetingMoodDelta ?? 0)), -2, 2, 0)
  const traits = 16 * (bounded(persona?.extraversion, 0, 1, 0.5) - 0.5)
    + 12 * (bounded(persona?.openness, 0, 1, 0.5) - 0.5)
  const silent = bounded(feedback?.silent, 0, 4, 0)
  const pending = bounded(feedback?.pending, 0, 2, 0)
  const desire = 58 + traits + 0.3 * (energy - 50) + 6 * mood + 48 * (warmth - 0.5) - 8 * silent - 10 * pending
  return Math.round(bounded(desire, 0, 100, 58))
}

/** 发现类分享的可选上下文元数据（供拟人化文案组装使用）。 */
export interface ProactiveShareMeta {
  readonly title?: string
  readonly source?: string
  readonly publicLink?: string
  readonly fromOwnerLink?: boolean
  readonly ownerNote?: string
  readonly keyPoints?: readonly string[]
  readonly relatedKnowledge?: readonly string[]
}

/** 候选分享。 */
export type InitiativePurpose = 'company' | 'greeting' | 'life' | 'interest' | 'followup'
export interface ProactiveCandidate {
  readonly purpose?: InitiativePurpose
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
  readonly care?: import('./initiative.ts').GreetingCare
  readonly dailyDiscovery?: boolean
  /** Opaque host-issued revision. An earlier plan is invalid after a new owner turn. */
  readonly threadRef?: string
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
 * @param reviewedScore 本轮复核已按最新意愿筛选的分数，避免入队时的旧意愿再次否决。
 */
export function decideDelivery(
  gate: ProactiveGate,
  candidate: ProactiveCandidate,
  config: ProactivePolicyConfig,
  alreadySharedKeys: ReadonlySet<string>,
  localMinuteOfDay: number,
  reviewedScore?: number,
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

  const { score, threshold } = reviewedScore === undefined
    ? scoreProactiveCandidate(candidate, config.minScore)
    : { score: reviewedScore, threshold: config.minScore }
  if (!Number.isFinite(score) || score < threshold) {
    return { decision: 'drop', reason: `不够值得说（${score.toFixed(2)} < ${threshold}）` }
  }
  return { decision: 'deliver', reason: `值得说（${score.toFixed(2)}）` }
}

export function scoreProactiveCandidate(candidate: ProactiveCandidate, minScore: number, legacyMinScore?: number) {
  // Older callers passed the daily count before the threshold. It no longer affects either value.
  minScore = legacyMinScore ?? minScore
  if (candidate.sharingDesire === undefined || candidate.shareValue === undefined) {
    return { score: (candidate.importance + candidate.relevance) / 2, threshold: minScore }
  }
  const { score, threshold } = weightedShareScore({
    sharingDesire: candidate.sharingDesire, shareValue: candidate.shareValue,
    // The legacy helper also supports per-day fatigue. Only topic feedback affects initiative here.
    relevance: candidate.relevance, sharedTodayCount: 0,
  })
  return { score, threshold: Math.max(threshold, minScore) }
}
