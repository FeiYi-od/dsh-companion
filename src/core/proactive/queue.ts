/**
 * 主动层 · 统一队列（§08.22 §08.23）
 *
 * 为什么必须"统一"：陪伴底座里能有多个触发源（闹钟、心跳、分享素材到期、外部插件），
 * 各自发各自的就变成轰炸。这里把它们汇成**一条队列 + 一份预算**，由 `decideDelivery` 统一裁决。
 *
 * 保证（每条都有测试）：
 * - **幂等**：同一 `intentKey` 重复入队只算一条；重复 `tick` 也不会把同一条发两次；
 * - **不串目标**：投递目标由候选自己带的 `contactId/conversationId` 决定，队列不会改投；
 * - **去重跨平台**：`dedupeKey` 按**联系人**（不是会话/平台）去重，同一人绑了两个平台也只说一次；
 * - **预算按世界本地日**滚动，跨重启保留（快照带走计数与去重键）；
 * - **暂停/退出**：`muted` 一开，候选全部 drop，且不消耗预算。
 *
 * 失败语义：全部方法返回 `Result`（入队重复返回 `ALREADY_EXISTS` 之外的显式 `queued: false`）。
 * 超时行为：纯内存。
 */
import type { Result } from '../../contracts/common.ts'
import type { ProactiveGate } from '../../contracts/life-events.ts'
import { decideDelivery, scoreProactiveCandidate, type ProactiveCandidate, type ProactiveDecision, type ProactivePolicyConfig, type ProactiveShareMeta } from './policy.ts'

/** 队列内部候选（带入队时间与过期时刻）。 */
export interface QueuedCandidate extends ProactiveCandidate {
  readonly queuedAtMs: number
  /**
   * 过期时刻（epoch ms）。
   *
   * 为什么必须有：素材层有 36 小时 `isStale`，队列层原本没有，于是安静时段/冷却期
   * 攒下来的候选会一直留着——十小时后醒来照样发出去，体感是"它突然说一件早就过去了的事"。
   * 过期不是"作废"，是"这条机会的窗口关掉了"，语义与决策拒绝（dropped）不同，所以单独计数。
   */
  readonly expiresAtMs?: number
}

/** 投递结果（只产出意图，真正的发送在通道层）。 */
export interface DeliveryIntent {
  readonly intentKey: string
  readonly contactId?: string
  readonly conversationId: string
  readonly platform: string
  readonly materialIds: readonly string[]
  readonly discoveryText?: string
  readonly shareMeta?: ProactiveShareMeta
  readonly materialText?: string
  readonly dedupeKey: string
  readonly reason: string
}

/** 一次 tick 的结果。 */
export interface TickResult {
  readonly deliveries: readonly DeliveryIntent[]
  readonly held: readonly { readonly intentKey: string; readonly reason: string }[]
  readonly dropped: readonly { readonly intentKey: string; readonly reason: string }[]
  /**
   * 因过期被丢弃的候选。
   *
   * 与 `dropped` 分开：dropped 是"裁决说不发"，expired 是"窗口已经过去了"。
   * 混在一起会让"为什么这条没发"无法诊断。
   */
  readonly expired: readonly { readonly intentKey: string; readonly reason: string }[]
}

/** 队列快照（重启恢复）。 */
export interface QueueSnapshot {
  readonly version: 1
  readonly pending: readonly QueuedCandidate[]
  readonly deliveredIntentKeys: readonly string[]
  readonly deliveredDedupeKeys: readonly string[]
  readonly perContactCount: readonly (readonly [string, number])[]
  readonly globalCount: number
  readonly dayKey: string
  readonly lastShareAtMs?: number
  readonly muted: boolean
}

/** tick 的输入。 */
export interface TickInput {
  readonly nowMs: number
  /** 世界本地分钟数 0–1439。 */
  readonly localMinuteOfDay: number
  /** 世界本地日期键 `yyyy-mm-dd`，用于预算按日滚动。 */
  readonly dayKey: string
  /** 安静时段判定（由调用方按世界时区算好，避免队列自己去猜时区）。 */
  readonly quietHours: boolean
  /** 全局暂停（优先级高于队列内部 muted）。 */
  readonly muted?: boolean
  readonly chatForTarget?: (candidate: ProactiveCandidate) => Pick<ProactiveGate, 'chatActive' | 'minutesSinceLastChat' | 'lastChatLocalMinute'>
  readonly maxDeliveries?: number
  /** Evaluate both new and held material against current verified interests before sorting. */
  readonly review?: (candidate: QueuedCandidate) => { reason: string; score?: number }
}

/**
 * 候选默认存活时长（分钟）。
 *
 * 取值依据：安静时段最长约 9 小时（23:00–08:00），配 6 小时意味着**跨一个安静时段还有效、
 * 跨两个就作废**——正好是"早上说昨晚的事"可以、"晚上说早上的事"不行。
 * 需要更保守就按候选单独给 `expiresAtMs`。
 */
export const DEFAULT_CANDIDATE_TTL_MINUTES = 360

const contactKeyOf = (candidate: ProactiveCandidate): string =>
  candidate.contactId ?? candidate.conversationId

/** 统一主动队列。 */
export class ProactiveQueue {
  private readonly config: ProactivePolicyConfig
  private pending = new Map<string, QueuedCandidate>()
  private deliveredIntentKeys = new Set<string>()
  private deliveredDedupeKeys = new Set<string>()
  private perContactCount = new Map<string, number>()
  private globalCount = 0
  private dayKey = ''
  private lastShareAtMs: number | undefined
  private muted = false

  constructor(config: ProactivePolicyConfig) {
    this.config = config
  }

  /** 暂停/恢复主动消息。 */
  setMuted(muted: boolean): void {
    this.muted = muted
  }

  /** 是否已暂停。 */
  get isMuted(): boolean {
    return this.muted
  }

  /**
   * 入队。同一 `intentKey` 或已说过的 `dedupeKey` 都不会重复入队。
   *
   * @param ttlMinutes 存活时长；缺省 `DEFAULT_CANDIDATE_TTL_MINUTES`。候选自带 `expiresAtMs` 时以它为准。
   */
  enqueue(
    candidate: ProactiveCandidate,
    nowMs: number,
    ttlMinutes: number = DEFAULT_CANDIDATE_TTL_MINUTES
  ): Result<{ readonly queued: boolean; readonly reason: string }> {
    if (this.deliveredIntentKeys.has(candidate.intentKey)) {
      return { ok: true, value: { queued: false, reason: '这条意图已经投递过（幂等）' } }
    }
    if (this.deliveredDedupeKeys.has(candidate.dedupeKey)) {
      return { ok: true, value: { queued: false, reason: '这条素材已经跟这个联系人说过' } }
    }
    if (this.pending.has(candidate.intentKey)) {
      return { ok: true, value: { queued: false, reason: '已在队列中' } }
    }
    // 已排队但还没发出去的同一条素材，也不要再排一次（跨平台同人只排一条）
    for (const queued of this.pending.values()) {
      if (queued.dedupeKey === candidate.dedupeKey) {
        return { ok: true, value: { queued: false, reason: '同一条素材已在这个联系人的队列里' } }
      }
    }
    this.pending.set(candidate.intentKey, {
      ...candidate,
      queuedAtMs: nowMs,
      expiresAtMs: candidate.expiresAtMs ?? Math.min(nowMs, candidate.createdAtMs) + Math.max(1, ttlMinutes) * 60_000,
    })
    return { ok: true, value: { queued: true, reason: '已入队' } }
  }

  /**
   * 跑一次裁决。
   *
   * 只有 `deliver` 的候选会被移出队列并消耗预算；`hold` 留在队列里等下次；`drop` 直接作废。
   * 注意：**这里只是"允许发"，不是"已发"**——真正投递由通道层执行后调 `markDelivered`。
   */
  tick(input: TickInput, localMinuteOfDayForGate = input.localMinuteOfDay): Result<TickResult> {
    this.beginDay(input.dayKey)

    const deliveries: DeliveryIntent[] = []
    const held: { intentKey: string; reason: string }[] = []
    const dropped: { intentKey: string; reason: string }[] = []
    const expired: { intentKey: string; reason: string }[] = []

    // 先清过期：过期项绝不能进入裁决（否则会被当成"还得缓一缓"留在队列里继续变旧）
    for (const [intentKey, queued] of [...this.pending.entries()]) {
      if (queued.expiresAtMs === undefined || queued.expiresAtMs > input.nowMs) continue
      this.pending.delete(intentKey)
      const ageMinutes = Math.round((input.nowMs - queued.queuedAtMs) / 60_000)
      expired.push({
        intentKey,
        reason: `机会已过期：在队 ${ageMinutes} 分钟，超过存活上限`,
      })
    }

    const reviewed = new Map<string, { reason: string; score?: number }>()
    if (input.review) for (const candidate of this.pending.values()) {
      const result = input.review(candidate)
      if (result.score === undefined) {
        dropped.push({ intentKey: candidate.intentKey, reason: result.reason })
        this.pending.delete(candidate.intentKey)
      } else reviewed.set(candidate.intentKey, result)
    }
    const score = (candidate: ProactiveCandidate) =>
      reviewed.get(candidate.intentKey)?.score ??
        scoreProactiveCandidate(candidate, this.sharedToday(contactKeyOf(candidate), input.dayKey), this.config.minScore).score
    const ordered = [...this.pending.values()].sort((a, b) =>
      (input.maxDeliveries === undefined ? 0 : score(b) - score(a)) || a.queuedAtMs - b.queuedAtMs)
    for (const candidate of ordered) {
      const contactKey = contactKeyOf(candidate)
      const gate: ProactiveGate = {
        botIdentityId: 'bot' as ProactiveGate['botIdentityId'],
        ...(candidate.contactId === undefined
          ? {}
          : { contactId: candidate.contactId as ProactiveGate['contactId'] }),
        conversationId: candidate.conversationId as ProactiveGate['conversationId'],
        quietHours: input.quietHours,
        ...input.chatForTarget?.(candidate),
        ...(this.lastShareAtMs === undefined
          ? {}
          : { minutesSinceLastShare: (input.nowMs - this.lastShareAtMs) / 60_000 }),
        budgetUsed: {
          perContact: (this.perContactCount.get(contactKey) ?? 0) +
            deliveries.filter(item => (item.contactId ?? item.conversationId) === contactKey).length,
          global: this.globalCount + deliveries.length,
        },
        muted: this.muted || input.muted === true,
        evaluatedAt: new Date(input.nowMs).toISOString(),
      }

      const decision: ProactiveDecision = decideDelivery(
        gate,
        candidate,
        this.config,
        this.deliveredDedupeKeys,
        localMinuteOfDayForGate
      )

      if (decision.decision === 'deliver') {
        if (deliveries.length >= (input.maxDeliveries ?? Infinity) || (deliveries.length && this.config.cooldownMinutes > 0)) continue
        this.pending.delete(candidate.intentKey)
        deliveries.push({
          intentKey: candidate.intentKey,
          ...(candidate.contactId === undefined ? {} : { contactId: candidate.contactId }),
          conversationId: candidate.conversationId,
          platform: candidate.platform,
          materialIds: candidate.materialIds,
          ...(candidate.discoveryText === undefined ? {} : { discoveryText: candidate.discoveryText }),
          ...(candidate.shareMeta === undefined ? {} : { shareMeta: candidate.shareMeta }),
          ...(candidate.materialText === undefined ? {} : { materialText: candidate.materialText }),
          dedupeKey: candidate.dedupeKey,
          reason: reviewed.get(candidate.intentKey)?.reason ?? decision.reason,
        })
        continue
      }
      if (decision.decision === 'drop') {
        this.pending.delete(candidate.intentKey)
        dropped.push({ intentKey: candidate.intentKey, reason: decision.reason })
        continue
      }
      held.push({ intentKey: candidate.intentKey, reason: decision.reason })
    }

    return { ok: true, value: { deliveries, held, dropped, expired } }
  }

  /**
   * 标记某条意图**已被通道层投递**。
   *
   * 这一步才计预算、记去重键、更新"距上次主动消息"。传 `state: 'failed'` 时不消耗去重键，
   * 这样失败的消息下次还能再试（但不会重复计预算——预算只对成功的计）。
   */
  markDelivered(
    intentKey: string,
    dedupeKey: string,
    atMs: number,
    state: 'acked' | 'failed' | 'uncertain' = 'acked',
    dayKey?: string,
    contactKey?: string,
  ): void {
    if (this.deliveredIntentKeys.has(intentKey)) return
    this.deliveredIntentKeys.add(intentKey)
    if (state === 'failed') return
    // 记下投递发生在哪个世界本地日：否则第一次 tick 的"跨日重置"会把刚花的预算抹掉
    if (dayKey !== undefined) this.beginDay(dayKey)
    this.deliveredDedupeKeys.add(dedupeKey)
    this.lastShareAtMs = Math.max(this.lastShareAtMs ?? atMs, atMs)
    const contactKeyFromIntent = contactKey ?? intentKey.split(':')[1] ?? 'unknown'
    this.perContactCount.set(contactKeyFromIntent, (this.perContactCount.get(contactKeyFromIntent) ?? 0) + 1)
    this.globalCount += 1
  }

  /** 通道层真的发出了一条（不是队列产生的，例如人主动问"你在干嘛"后的顺带分享）。 */
  recordExternalShare(contactKey: string, atMs: number): void {
    this.perContactCount.set(contactKey, (this.perContactCount.get(contactKey) ?? 0) + 1)
    this.globalCount += 1
    this.lastShareAtMs = atMs
  }

  markSharedInChat(_contactKey: string, dedupeKeys: readonly string[], _atMs: number, dayKey: string): boolean {
    const fresh = dedupeKeys.filter((key) => !this.deliveredDedupeKeys.has(key))
    if (fresh.length === 0) return false
    this.beginDay(dayKey)
    for (const key of fresh) this.deliveredDedupeKeys.add(key)
    for (const [intentKey, pending] of this.pending) {
      if (this.deliveredDedupeKeys.has(pending.dedupeKey)) this.pending.delete(intentKey)
    }
    // A normal answer retires the material without consuming a standalone share.
    return true
  }

  sharedToday(contactKey: string, dayKey: string): number {
    return this.dayKey === dayKey ? this.perContactCount.get(contactKey) ?? 0 : 0
  }

  private beginDay(dayKey: string): void {
    if (this.dayKey !== '' && this.dayKey !== dayKey) {
      this.perContactCount.clear()
      this.globalCount = 0
    }
    this.dayKey = dayKey
  }

  /** 队内待发数量（可观测性，§13.4）。 */
  get size(): number {
    return this.pending.size
  }

  /** 是否已经跟某联系人说过某条素材。 */
  hasSaid(dedupeKey: string): boolean {
    return this.deliveredDedupeKeys.has(dedupeKey)
  }

  /** 队列里最老的一条还能活多久（负数=已过期但还没被 tick 清掉）。可观测性用。 */
  oldestExpiryMs(): number | undefined {
    let oldest: number | undefined
    for (const queued of this.pending.values()) {
      if (queued.expiresAtMs === undefined) continue
      if (oldest === undefined || queued.expiresAtMs < oldest) oldest = queued.expiresAtMs
    }
    return oldest
  }

  /** 预算使用情况快照。 */
  stats(): {
    readonly pending: number
    readonly globalUsed: number
    readonly perContact: ReadonlyMap<string, number>
    readonly said: number
  } {
    return {
      pending: this.pending.size,
      globalUsed: this.globalCount,
      perContact: new Map(this.perContactCount),
      said: this.deliveredDedupeKeys.size,
    }
  }

  /** 导出快照。 */
  snapshot(): QueueSnapshot {
    return {
      version: 1,
      pending: [...this.pending.values()].map((c) => ({ ...c })),
      deliveredIntentKeys: [...this.deliveredIntentKeys],
      deliveredDedupeKeys: [...this.deliveredDedupeKeys],
      perContactCount: [...this.perContactCount.entries()],
      globalCount: this.globalCount,
      dayKey: this.dayKey,
      ...(this.lastShareAtMs === undefined ? {} : { lastShareAtMs: this.lastShareAtMs }),
      muted: this.muted,
    }
  }

  /** 从快照恢复：预算、去重键、暂停状态一并还原，防止重启后重复轰炸。 */
  restore(snapshot: QueueSnapshot): void {
    this.pending = new Map(snapshot.pending.map((c) => [c.intentKey, { ...c }]))
    this.deliveredIntentKeys = new Set(snapshot.deliveredIntentKeys)
    this.deliveredDedupeKeys = new Set(snapshot.deliveredDedupeKeys)
    this.perContactCount = new Map(snapshot.perContactCount.map(([key, value]) => [key, value]))
    this.globalCount = snapshot.globalCount
    this.dayKey = snapshot.dayKey
    this.lastShareAtMs = snapshot.lastShareAtMs
    this.muted = snapshot.muted
  }
}
