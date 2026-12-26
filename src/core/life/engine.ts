/**
 * 生活层 · 生活引擎（§08.1–§08.13）
 *
 * 唯一入口：一个 `LifeEngine` 实例 = 一个角色的全部生活状态 + 唯一事件账本。
 * 所有通道、所有会话读同一个实例产出的已提交事实（§00.9 §05.2 §08.1）。
 *
 * 分块职责：
 * - `ledger.ts` 事实与修订（唯一权威来源）
 * - `body.ts` 身体与情绪（变化必须关联到具体活动）
 * - `activity.ts` 活动状态机与身体上限硬约束
 * - `schedule.ts` 日程与显式冲突
 * - `projects.ts` 项目与未闭合线头
 * - `offline.ts` 有界离线补算
 * - `random.ts` 不可重抽的随机
 *
 * 失败语义：全部公开方法返回 `Result`；`CONFLICT_REVISION`（并发写）、`ILLEGAL_STATE`（非法迁移/
 * 前置条件不满足）、`INVALID_ARGUMENT`（超身体上限、地点不存在）三类必须由调用方显式处理。
 * 超时行为：本层不做 IO、不调模型；纯内存推进，因此没有超时，但也**不允许**在推进里插入
 * 浏览/工具动作（§08.13）。
 */
import type { Revision, Result } from '../../contracts/common.ts'
import type { VisibilityConstraint } from '../../contracts/identity.ts'
import { happeningsToFacts, type Happening } from '../world/happenings.ts'
import type {
  ActivityRecord,
  ActivityState,
  LifeEventRef,
  LifeFact,
  OfflineAdvanceResult,
} from '../../contracts/life-events.ts'
import { loadWorldModel, type WorldModel } from '../world/world-model.ts'
import { evaluatePreconditions, isOpenAt, travelMinutesFrom } from '../world/spatial.ts'
import {
  applyEffort,
  applyMeal,
  applyRest,
  baselineEnergyAt,
  decayToward,
  initialBody,
  isRunningLow,
  moodLabel,
  type BodyState,
} from './body.ts'
import {
  canTransition,
  continuousLimitFor,
  illegalTransition,
  rejectOversize,
  splitByBodyLimit,
  type ActivityPlanInput,
  type SplitPlan,
} from './activity.ts'
import { LifeLedger, defaultTrustFor, type FactInput, type LedgerSnapshot } from './ledger.ts'
import { applyOfflinePlan, planOfflineAdvance } from './offline.ts'
import {
  applyProgress,
  overdueProjects,
  projectsFromPersona,
  setBlockers,
  setMilestone,
  type ProjectState,
} from './projects.ts'
import { checkSuccess, makeRng } from './random.ts'
import { realizeBlockOutcome } from './dynamic-replanner.ts'
import {
  findUndeclaredOverlaps,
  nextBlockAfter,
  parseWeekSchedule,
  type ScheduleBlock,
  type WeekSchedule,
} from './schedule.ts'
import { diffMinutes, parseIso, parseUtcOffset, toIso } from './time.ts'

/** 引擎构造参数。 */
export interface LifeEngineOptions {
  /** 全局唯一活动身份（与 `botIdentityId` 契约同源）。 */
  readonly botIdentityId: string
  /** 角色卡（已解析 JSON）。 */
  readonly character: unknown
  /** 世界书（已解析 JSON）。 */
  readonly worldbook: unknown
  /** 一周日程（可选；不传则引擎只做时钟与边界，不做排期）。 */
  readonly weekSchedule?: unknown
  /** 起始时刻（ISO）。 */
  readonly nowIso: string
  /** 本地时区偏移，默认 `+08:00`。 */
  readonly timezoneOffset?: string
}

/** 观众视角（可见集合判定用）。 */
export interface ViewerContext {
  /** 契约 `AudienceRole` 六值之一。 */
  readonly role: string
  readonly contactId?: string
  readonly conversationId?: string
}

/** 给 Prompt 装配用的生活状态视图（`life-state-current` section 的原料）。 */
export interface LifeStateView {
  readonly atIso: string
  readonly locationPlaceId: string
  readonly locationName: string
  readonly activityTitle?: string
  readonly activityKind?: string
  readonly activityState?: ActivityState
  readonly energy: number
  readonly sleepDebtMin: number
  readonly stress: number
  readonly mood: string
  /** 心情数值（−2…2）。标签由它派生：面板显示它，才不会出现"标签说 calm、数值 −0.89"。 */
  readonly moodValue: number
  readonly runningLow: boolean
  readonly nextBlockTitle?: string
  readonly nextBlockAtIso?: string
  readonly unfinishedLoops: readonly string[]
  readonly overdue: readonly string[]
  readonly revision: Revision
}

/** 引擎快照（持久化/重启恢复用）。 */
export interface LifeEngineSnapshot {
  readonly version: 1
  readonly nowMs: number
  readonly body: BodyState
  readonly locationPlaceId: string
  readonly activities: readonly ActivityRecord[]
  readonly activityMeta?: Readonly<Record<string, ActivityMeta>>
  readonly projects: readonly ProjectState[]
  readonly ledger: LedgerSnapshot
}

/** 活动完成时的产出描述。 */
export interface CompleteInput {
  /** 完成比例 0–1（1 = 按计划做完；0.3 = 做了但只完成一点）。 */
  readonly progressRatio: number
  readonly summary: string
  /** 后续要做的事（保留未完成的事，§08.10）。 */
  readonly followUps?: readonly string[]
}

const PUBLIC: VisibilityConstraint = { scope: 'world-public' }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 生活引擎。 */
export class LifeEngine {
  readonly model: WorldModel
  readonly ledger: LifeLedger
  readonly botIdentityId: string
  readonly timezoneOffset: string
  /** 时区偏移（分钟），世界本地时间的一切判定都用它。 */
  readonly utcOffsetMinutes: number

  private nowMs: number
  private bodyState: BodyState
  private locationPlaceId: string
  private activities: Map<string, ActivityRecord>
  private activityMeta: Map<string, ActivityMeta>
  private projectList: ProjectState[]
  private weekSchedule?: WeekSchedule

  /**
   * 换周：安装该周日程（由 `shiftWeekSchedule()` 生成，日期 +7N **且块 ID 换后缀**）。
   *
   * 为什么必须同时换 ID：`blockId` 同时是**活动键**（`blockId === activityId`）。
   * 只平移日期而不换 ID，新一周的块会命中上一周的活动记录 → 面板显示"新的一天已经跑完了"，
   * 比"新的一天不开始"更难查（dev-life 原话）。
   *
   * 只换日程：时钟、身体、活动、账本一概不动。
   */
  replaceSchedule(schedule: WeekSchedule | undefined): void {
    /*
     * 块 ID 复用检测（2026-11-12 修）。

     *

     * ## 症状

     *

     * 日程是按人设**推导**的，块 ID 长这样：`syn-<周几>-<序号>`。
     * 换个算法、改个人设字段，推出来的还是同一批 ID（`syn-thu-1` / `syn-thu-2` …）。
     * 而 `blockId` 同时是**活动键**（`blockId === activityId`，见上面那段注释）。

     *

     * 于是 NAS 上出现这一幕：

     * ```text
     * 跑了一天 2026-11-12：块 0/7，事实 +0，跳过 7（已经收束（completed））
     * ```

     * 新日程的「睡觉 00:00–07:30」撞上旧日程同名块（当时是零长度的
     * `00:00–00:00`，`plannedDurationMin` 被 clamp 成 1）的 `completed` 记录，
     * `runDay` 整片跳过 —— **一天从第一块起就"已经过完"**。
     * `factsAdded` 永远是 0 → 账本没有事实 → 没有分享素材 → 主动队列永远空。

     *

     * ## 判据

     *

     * 同一个 `blockId`，但日程给的**计划时刻**或**计划时长**与活动记录对不上
     * → 那是**另一块**（日程被重排了），旧状态作废。
     * 两者都一致才保留 —— 那才是真的"这块已经跑过"。

     *

     * 只删对不上的那几条，不动时钟、身体、账本：日程换了不代表她过的那一天是假的。

     */
    const plannedById = new Map<string, { readonly startMs: number; readonly minutes: number; readonly replanned: boolean }>()
    /*
     * 同时登记**去周后缀**的 ID（2026-11-12）。
     *
     * `shiftWeekSchedule()` 给块 ID 加 `-w<N>` 后缀（`syn-thu-1` → `syn-thu-1-w0`），
     * 而 `activities` 里的键是**不带后缀**的那个（活动创建时用的是块自己的 ID）。
     * 只按原样匹配的话，`plannedById.get('syn-thu-1')` 永远 miss → 残留一条也清不掉，
     * 这个修复等于没写。
     */
    for (const block of schedule?.blocks ?? []) {
      const startMs = Date.parse(block.startIso)
      if (!Number.isFinite(startMs)) continue
      const endMs = Date.parse(block.endIso)
      const entry = {
        startMs,
        minutes: Number.isFinite(endMs) ? Math.max(1, Math.round((endMs - startMs) / 60_000)) : 0,
        replanned: block.replanTrigger !== undefined,
      }
      plannedById.set(block.blockId, entry)
      const base = block.blockId.replace(/-w\d+$/u, '')
      if (base !== block.blockId && !plannedById.has(base)) plannedById.set(base, entry)
    }

    for (const activityId of [...this.activities.keys()]) {
      const planned = plannedById.get(activityId)
      if (planned === undefined) continue
      const record = this.activities.get(activityId)
      if (record === undefined) continue
      const recordedRaw = record.plan.plannedStart
      const recordedStart = typeof recordedRaw === 'string' ? Date.parse(recordedRaw) : Number.NaN
      const sameStart = Number.isFinite(recordedStart) && recordedStart === planned.startMs
      const sameLength = record.plan.plannedDurationMin === planned.minutes
      const truncatedCompleted =
        sameStart &&
        planned.replanned &&
        record.state === 'completed' &&
        planned.minutes > 1 &&
        record.plan.plannedDurationMin !== undefined &&
        planned.minutes < record.plan.plannedDurationMin
      if ((sameStart && sameLength) || truncatedCompleted) continue
      this.activities.delete(activityId)
      this.activityMeta.delete(activityId)
    }

    this.weekSchedule = schedule
  }

  private constructor(params: {
    model: WorldModel
    ledger: LifeLedger
    botIdentityId: string
    timezoneOffset: string
    utcOffsetMinutes: number
    nowMs: number
    body: BodyState
    locationPlaceId: string
    activities: Map<string, ActivityRecord>
    projects: ProjectState[]
    weekSchedule?: WeekSchedule
  }) {
    this.model = params.model
    this.ledger = params.ledger
    this.botIdentityId = params.botIdentityId
    this.timezoneOffset = params.timezoneOffset
    this.utcOffsetMinutes = params.utcOffsetMinutes
    this.nowMs = params.nowMs
    this.bodyState = params.body
    this.locationPlaceId = params.locationPlaceId
    this.activities = params.activities
    this.activityMeta = new Map()
    this.projectList = params.projects
    if (params.weekSchedule !== undefined) this.weekSchedule = params.weekSchedule
  }

  /** 创建引擎。世界书/角色卡/日程任一不合格即失败，不带半个世界跑。 */
  static create(options: LifeEngineOptions): Result<LifeEngine> {
    const modelResult = loadWorldModel(options.worldbook, options.character)
    if (!modelResult.ok) return modelResult
    const model = modelResult.value

    const nowMs = parseIso(options.nowIso)
    if (nowMs === undefined) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `nowIso 不是合法时间: ${options.nowIso}`, retryable: false },
      }
    }

    const timezoneOffset = options.timezoneOffset ?? '+08:00'
    let weekSchedule: WeekSchedule | undefined
    if (options.weekSchedule !== undefined) {
      const parsed = parseWeekSchedule(options.weekSchedule, timezoneOffset)
      if (!parsed.ok) return parsed
      const overlaps = findUndeclaredOverlaps(parsed.value)
      if (overlaps.length > 0) {
        const first = overlaps[0]
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENT',
            message: `日程存在未声明的时段重叠：${first?.dateIso ?? ''} ${first?.a ?? ''} × ${first?.b ?? ''}`,
            retryable: false,
            detail: { overlapCount: overlaps.length },
          },
        }
      }
      weekSchedule = parsed.value
    }

    const ledger = new LifeLedger({ botIdentityId: options.botIdentityId, worldId: model.worldId })
    const body = initialBody(model, nowMs, parseUtcOffset(timezoneOffset))
    const projects = [...projectsFromPersona(model, options.character)]
    const engine = new LifeEngine({
      model,
      ledger,
      botIdentityId: options.botIdentityId,
      timezoneOffset,
      utcOffsetMinutes: parseUtcOffset(timezoneOffset),
      nowMs,
      body,
      locationPlaceId: model.homePlaceId,
      activities: new Map(),
      projects,
      ...(weekSchedule === undefined ? {} : { weekSchedule }),
    })
    const placed = engine.recordBody(engine.nowIso(), 'initial')
    if (!placed.ok) return placed
    return { ok: true, value: engine }
  }

  /* ------------------------------ 只读视图 ------------------------------ */

  get nowMsValue(): number {
    return this.nowMs
  }

  get body(): BodyState {
    return this.bodyState
  }

  get location(): string {
    return this.locationPlaceId
  }

  get revision(): Revision {
    return this.ledger.revision
  }

  get schedule(): WeekSchedule | undefined {
    return this.weekSchedule
  }

  get projects(): readonly ProjectState[] {
    return this.projectList
  }

  /** 当前时刻 ISO（UTC）。 */
  nowIso(): string {
    return toIso(this.nowMs)
  }

  /** 取活动记录。 */
  activity(activityId: string): ActivityRecord | undefined {
    return this.activities.get(activityId)
  }

  /** 全部活动（按创建时间）。 */
  allActivities(): readonly ActivityRecord[] {
    return [...this.activities.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))
  }

  /**
   * 收束已过期 ≥5 分钟的僵尸活动（m153）。
   *
   * 为什么需要：`in-progress` 活动一旦不在当天 `weekSchedule.blocks` 里，`runDay` 就再也不会
   * 结算它，于是它以 Map 插入顺序第一条的身份**永久劫持** `stateView()` 的 `activity*` 字段
   * （线上残留了 3 天前的 `replan-link-2026-12-13-2`）。
   *
   * 收束条件（全部满足）：
   * - `state` 是 `in-progress` / `paused`；
   * - 计划结束时刻有限且 `plannedEndMs + 5min <= refMs`；
   * - 不对应任何**尚未结束**的日程块（块结束时刻 `> refMs`）。
   *
   * 标题命中联调测试占位（`/联调测试|自动清理/u`）直接 `cancelled`，避免污染生活记录；
   * 其余收束为 `completed`。返回收束数量。
   */
  closeStaleActivities(nowMs?: number): number {
    const refMs = nowMs ?? this.nowMs
    if (!Number.isFinite(refMs)) return 0
    let closed = 0
    for (const [activityId, record] of [...this.activities.entries()]) {
      if (record.state !== 'in-progress' && record.state !== 'paused') continue
      const plannedEndMs = plannedEndMsOf(record)
      if (!Number.isFinite(plannedEndMs)) continue
      if (plannedEndMs + STALE_GRACE_MIN * 60_000 > refMs) continue
      // 仍在进行中的日程块（块还没到结束时刻）是正常活动，不能动。
      if (this.blockRunningAt(activityId, refMs)) continue
      if (this.closeStaleRecord(activityId, record, plannedEndMs)) closed += 1
    }
    return closed
  }

  /**
   * 当前真正还在进行的活动：忽略已过计划时段（≥5 分钟宽限）的僵尸记录；
   * 同批候选里取开始时刻最新的一条，绝不让旧僵尸劫持当前状态。
   */
  private runningActivity(): ActivityRecord | undefined {
    let best: ActivityRecord | undefined
    for (const record of this.activities.values()) {
      if (record.state !== 'in-progress' && record.state !== 'paused') continue
      const plannedEndMs = plannedEndMsOf(record)
      if (Number.isFinite(plannedEndMs) && plannedEndMs + STALE_GRACE_MIN * 60_000 <= this.nowMs) continue
      if (best === undefined) {
        best = record
        continue
      }
      if (startedMsOf(record) > startedMsOf(best)) best = record
    }
    return best
  }

  /** 该活动是否对应一个尚未结束的日程块（块结束时刻晚于参考时刻）。 */
  private blockRunningAt(activityId: string, refMs: number): boolean {
    const blocks = this.weekSchedule?.blocks
    if (blocks === undefined) return false
    const block = blocks.find((b) => b.blockId === activityId)
    if (block === undefined) return false
    const endMs = Date.parse(block.endIso)
    return Number.isFinite(endMs) && endMs > refMs
  }

  /**
   * 把过期记录直接收束为终态。
   *
   * 不走 `transition` 的原因：状态机里 `paused → completed` 非法，而僵尸活动常常停在
   * `paused`/`in-progress` 上，必须两种都能收束。账本键名仍与 `transition` 保持一致。
   */
  private closeStaleRecord(activityId: string, record: ActivityRecord, plannedEndMs: number): boolean {
    const placeholder = STALE_PLACEHOLDER_PATTERN.test(record.plan.title)
    const to: ActivityState = placeholder ? 'cancelled' : 'completed'
    const stamp = toIso(plannedEndMs)
    const startedMs = startedMsOf(record)
    const elapsedMin = Number.isFinite(startedMs)
      ? Math.max(0, Math.round((plannedEndMs - startedMs) / 60_000))
      : Math.max(1, record.plan.plannedDurationMin ?? 60)
    const outcome = {
      ...(record.outcome ?? {}),
      summary:
        record.outcome?.summary ??
        (placeholder ? '联调测试占位活动，已过计划时段自动清理' : '已过计划时段自动收束'),
      failed: record.outcome?.failed ?? false,
      progressDelta: record.outcome?.progressDelta ?? 0,
      followUps: [...(record.outcome?.followUps ?? [])],
    }
    const stateFact = this.ledger.commit({
      kind: 'activity',
      key: `activity.${activityId}.state`,
      value: to,
      validFrom: stamp,
      source: this.sourceFact('simulated', activityId),
      visibility: record.visibility,
    })
    if (!stateFact.ok) return false
    this.activities.set(activityId, {
      ...record,
      state: to,
      actual: { ...(record.actual ?? {}), endedAt: stamp, elapsedMin },
      outcome,
      revision: stateFact.value.revision,
      updatedAt: stamp,
    })
    const outcomeFact = this.ledger.commit({
      kind: 'activity',
      key: `activity.${activityId}.outcome`,
      value: {
        state: to,
        summary: outcome.summary,
        reason: outcome.reason ?? '',
        progressDelta: outcome.progressDelta,
        followUps: [...outcome.followUps],
      },
      validFrom: stamp,
      source: this.sourceFact('simulated', `${activityId}.outcome`),
      visibility: record.visibility,
    })
    return outcomeFact.ok
  }

  /** 给 Prompt 装配用的状态视图。 */
  private socialMood?: () => number

  /** A transient social effect is recomputed on read. Never compound it into a saved body snapshot. */
  setSocialMood(read: () => number): void { this.socialMood = read }

  stateView(includeSocialMood = true): LifeStateView {
    const delta = includeSocialMood ? this.socialMood?.() ?? 0 : 0
    const mood = Math.max(-2, Math.min(2, this.bodyState.mood + (Number.isFinite(delta) ? delta : 0)))
    // m153：优先「未过期的、最新开始的」进行中活动；只剩过期僵尸时不返回它。
    const running = this.runningActivity()
    const nextBlock = this.weekSchedule ? nextBlockAfter(this.weekSchedule, this.nowMs) : undefined
    const overdue = overdueProjects(this.projectList, this.nowMs).map(
      (item) => `${item.project.projectId}/${item.milestone.id} 逾期 ${item.lateByMin} 分钟`
    )
    const home = this.model.places.get(this.locationPlaceId)
    return {
      atIso: this.nowIso(),
      locationPlaceId: this.locationPlaceId,
      locationName: home?.name ?? this.locationPlaceId,
      ...(running
        ? {
            activityTitle: running.plan.title,
            activityKind: this.activityKindOf(running),
            activityState: running.state,
          }
        : {}),
      energy: Math.round(this.bodyState.energy),
      sleepDebtMin: Math.round(this.bodyState.sleepDebtMin),
      stress: Math.round(this.bodyState.stress),
      mood: moodLabel(mood),
      moodValue: Math.round(mood * 100) / 100,
      runningLow: isRunningLow(this.bodyState),
      ...(nextBlock ? { nextBlockTitle: nextBlock.expectedOutput, nextBlockAtIso: nextBlock.startIso } : {}),
      unfinishedLoops: this.projectList.filter((p) => p.blockers.length > 0).map((p) => p.projectId),
      overdue,
      revision: this.ledger.revision,
    }
  }

  /* ------------------------------ 事实写入 ------------------------------ */

  private sourceFact(kind: 'simulated' | 'derived' | 'imagined', locator?: string): FactInput['source'] {
    return {
      kind,
      trust: kind === 'simulated' ? 'authorized-persona' : kind === 'imagined' ? 'model-candidate' : 'authorized-persona',
      ...(locator === undefined ? {} : { locator }),
      at: this.nowIso(),
    }
  }

  /** 记录身体与情绪事实（一次活动/休息/时间流逝后调用）。 */
  private recordBody(atIso: string, cause: string): Result<readonly LifeFact[]> {
    const source = this.sourceFact('derived', cause)
    const inputs: FactInput[] = [
      { kind: 'body-state', key: 'body.energy', value: Math.round(this.bodyState.energy), validFrom: atIso, source, visibility: PUBLIC },
      {
        kind: 'body-state',
        key: 'body.sleepDebt',
        value: this.bodyState.sleepDebtMin,
        validFrom: atIso,
        source,
        visibility: PUBLIC,
      },
      { kind: 'body-state', key: 'body.fatigue', value: Math.round(this.bodyState.fatigue), validFrom: atIso, source, visibility: PUBLIC },
      { kind: 'body-state', key: 'body.stress', value: Math.round(this.bodyState.stress), validFrom: atIso, source, visibility: PUBLIC },
      { kind: 'body-state', key: 'body.hunger', value: Math.round(this.bodyState.hunger), validFrom: atIso, source, visibility: PUBLIC },
      { kind: 'mood-state', key: 'mood.level', value: Math.round(this.bodyState.mood * 100) / 100, validFrom: atIso, source, visibility: PUBLIC },
      {
        kind: 'mood-state',
        key: 'mood.label',
        value: moodLabel(this.bodyState.mood),
        validFrom: atIso,
        source,
        visibility: PUBLIC,
      },
      {
        kind: 'mood-state',
        key: 'mood.socialWillingness',
        value: Math.round(this.bodyState.socialWillingness),
        validFrom: atIso,
        source,
        visibility: PUBLIC,
      },
    ]
    return this.ledger.commitMany(inputs)
  }

  /** Record the start or completion of simulated events. Physical effects apply on completion. */
  recordWorldHappenings(events: readonly Happening[], phase: 'start' | 'complete' = 'complete'): Result<readonly LifeFact[]> {
    const drafts = happeningsToFacts(events, phase)
    const result = this.ledger.commitMany(drafts.map((draft) => ({
      kind: draft.kind, key: draft.key, value: draft.value, validFrom: draft.atIso,
      source: this.sourceFact(draft.sourceKind, draft.locator), visibility: PUBLIC,
    })))
    if (!result.ok || phase === 'start') return result
    let energy = 0
    let mood = 0
    for (const event of events) {
      if (event.kind === 'fragment') continue
      for (const effect of event.effects) {
        const delta = effect.delta ?? 0
        if (!Number.isFinite(delta)) continue
        if (effect.target === 'energy') energy += Math.min(5, Math.max(-5, delta))
        if (effect.target === 'mood') mood += Math.min(0.25, Math.max(-0.25, delta * 0.12))
      }
    }
    if (energy === 0 && mood === 0) return result
    this.bodyState = {
      ...this.bodyState,
      energy: Math.min(100, Math.max(0, this.bodyState.energy + energy)),
      mood: Math.min(2, Math.max(-2, this.bodyState.mood + mood)),
    }
    const body = this.recordBody(this.nowIso(), 'world-happenings')
    return body.ok ? result : body
  }

  private recordLocation(atIso: string, placeId: string): Result<LifeFact> {
    return this.ledger.commit({
      kind: 'location',
      key: 'location.current',
      value: placeId,
      validFrom: atIso,
      source: this.sourceFact('simulated', placeId),
      visibility: PUBLIC,
    })
  }

  /* ------------------------------ 时钟与移动 ------------------------------ */

  /**
   * 推进时钟到指定时刻（含离线补算）。
   *
   * 语义：从当前时刻到目标时刻，按 `planOfflineAdvance` 有界补算身体状态；
   * 不生成任何"她做了什么"的事实——离线期间只有时间流逝，没有活动。
   */
  /**
   * 把世界时钟**对齐**到真实时间（2026-11-12）。
   *
   * ## 为什么必须有一个能倒退的入口
   *
   * `advanceTo()` 拒绝倒退（防止"过完的日子被重过一遍"），这个原则是对的。
   * 代价是：**一旦时钟被推到真实时间前面，就永久卡死** ——
   * 之后每次 tick 的 `advanceTo(真实时间)` 都返回 `ILLEGAL_STATE`，
   * 而调用处用 `try/catch` 包着：**返回错误不抛异常**，于是什么日志都没有。
   *
   * NAS 上实测到的就是这一幕：
   *
   * ```text
   * world: 2026-11-12T16:58:50Z   real: 2026-11-12T08:51:31Z
   * 75 秒后：world 没动，real 正常走 —— 差 8 小时且恒定
   * ```
   *
   * ## 危害不止"她以为几点了"
   *
   * `lifeState` 会照着这个时刻写「现在是 周五 00:58，精力 19」，
   * 模型读到之后改用深夜语气体回话 —— 用户看到的就是"人设没生效"。
   * 所以时钟漂移是**人设问题**，不是日志问题。
   *
   * ## 语义
   *
   * 只改时钟本身：**不动身体、不动账本、不动活动**。
   * 倒退等于"承认刚才那个时刻是错的"，而不是"把那段日子重过一遍"。
   */
  resyncClock(targetIso: string): Result<{ readonly from: string; readonly to: string }> {
    const targetMs = parseIso(targetIso)
    if (targetMs === undefined) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `时间不合法: ${targetIso}`, retryable: false },
      }
    }
    const from = this.nowIso()
    if (targetMs === this.nowMs) return { ok: true, value: { from, to: from } }
    this.nowMs = targetMs
    return { ok: true, value: { from, to: toIso(targetMs) } }
  }

  advanceTo(targetIso: string): Result<OfflineAdvanceResult & { readonly body: BodyState }> {
    const targetMs = parseIso(targetIso)
    if (targetMs === undefined) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `时间不合法: ${targetIso}`, retryable: false },
      }
    }
    if (targetMs < this.nowMs) {
      return {
        ok: false,
        error: {
          code: 'ILLEGAL_STATE',
          message: `世界时钟不能倒退：当前 ${this.nowIso()}，目标 ${targetIso}`,
          retryable: false,
        },
      }
    }
    if (targetMs === this.nowMs) {
      return {
        ok: true,
        value: {
          from: this.nowIso(),
          to: targetIso,
          bounded: false,
          factIds: [],
          skippedReasons: ['时间未前进'],
          revision: this.ledger.revision,
          body: this.bodyState,
        },
      }
    }

    const plan = planOfflineAdvance({
      model: this.model,
      fromMs: this.nowMs,
      toMs: targetMs,
      utcOffsetMinutes: this.utcOffsetMinutes,
    })
    const applied = applyOfflinePlan(plan, this.bodyState, this.model, this.utcOffsetMinutes)
    this.bodyState = applied.body
    this.nowMs = plan.reachedMs

    const advanceFact = this.ledger.commit({
      kind: 'environment',
      key: 'clock.offline-advance',
      value: {
        from: toIso(plan.fromMs),
        to: toIso(plan.reachedMs),
        bounded: plan.bounded,
        sleepMinutes: applied.sleepMinutes,
        awakeMinutes: applied.awakeMinutes,
        summary: applied.summary,
      },
      validFrom: toIso(plan.reachedMs),
      source: this.sourceFact('derived', 'offline-advance'),
      visibility: PUBLIC,
    })
    if (!advanceFact.ok) return advanceFact
    const bodyFacts = this.recordBody(toIso(plan.reachedMs), 'offline-advance')
    if (!bodyFacts.ok) return bodyFacts

    // m153：时钟一推进，顺手收束已过期 ≥5 分钟且不在未结束日程块内的僵尸活动。
    this.closeStaleActivities(this.nowMs)

    return {
      ok: true,
      value: {
        from: toIso(plan.fromMs),
        to: toIso(plan.reachedMs),
        bounded: plan.bounded,
        factIds: ['fact', advanceFact.value.factId, ...bodyFacts.value.map((f) => f.factId)].slice(1) as unknown as LifeEventIdList,
        skippedReasons: plan.skippedReasons,
        revision: this.ledger.revision,
        body: this.bodyState,
      },
    }
  }

  /** 移动到某地点（含通行耗时）。不可达则失败。 */
  moveTo(placeId: string, atIso?: string): Result<{ readonly arrivedAt: string; readonly travelMin: number }> {
    const place = this.model.places.get(placeId)
    if (!place) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `地点不存在: ${placeId}`, retryable: false },
      }
    }
    const travelMin = travelMinutesFrom(this.model, this.locationPlaceId, placeId)
    if (!Number.isFinite(travelMin)) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `从 ${this.locationPlaceId} 到 ${placeId} 不可达`, retryable: false },
      }
    }
    const departMs = atIso ? parseIso(atIso) ?? this.nowMs : this.nowMs
    if (departMs > this.nowMs) {
      const advanced = this.advanceTo(toIso(departMs))
      if (!advanced.ok) return advanced
    }
    const arriveMs = this.nowMs + travelMin * 60_000
    if (travelMin > 0) {
      this.bodyState = applyEffort(this.bodyState, {
        effort: 1,
        socialLoad: 1,
        minutes: travelMin,
        baselineEnergy: baselineEnergyAt(this.model, this.nowMs, this.utcOffsetMinutes),
      })
      this.bodyState = { ...this.bodyState, atMs: arriveMs }
      this.nowMs = arriveMs
    }
    this.locationPlaceId = placeId
    const located = this.recordLocation(toIso(this.nowMs), placeId)
    if (!located.ok) return located
    const bodyFacts = this.recordBody(toIso(this.nowMs), `travel:${placeId}`)
    if (!bodyFacts.ok) return bodyFacts
    return { ok: true, value: { arrivedAt: toIso(this.nowMs), travelMin } }
  }

  /* ------------------------------ 活动状态机 ------------------------------ */

  /**
   * 计划一次活动（不消耗资源，只落一条 `planned`）。
   *
   * 身体上限检查在这里：超 `continuous-minutes` 且 `allowSplit !== true` 直接拒绝；
   * 允许切段时返回切段计划，实际执行由 `startActivity` 逐段推进。
   */
  planActivity(input: ActivityPlanInput): Result<{ readonly record: ActivityRecord; readonly splitPlan: SplitPlan }> {
    const place = this.model.places.get(input.placeId)
    if (!place) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: `地点不存在: ${input.placeId}`, retryable: false },
      }
    }
    if (this.activities.has(input.activityId)) {
      const existing = this.activities.get(input.activityId)
      return {
        ok: false,
        error: {
          code: 'ALREADY_EXISTS',
          message: `活动已存在: ${input.activityId}`,
          retryable: false,
          ...(existing ? { detail: { state: existing.state } } : {}),
        },
      }
    }
    const constraint = continuousLimitFor(this.model, input.kind)
    const splitPlan = splitByBodyLimit(input.plannedDurationMin, constraint)
    if (splitPlan.split && input.allowSplit !== true) {
      if (constraint) return rejectOversize(input, constraint)
    }

    const record: ActivityRecord = {
      activityId: input.activityId as ActivityRecord['activityId'],
      botIdentityId: this.botIdentityId as ActivityRecord['botIdentityId'],
      state: 'planned',
      plan: {
        title: input.title,
        ...(input.description === undefined ? {} : { description: input.description }),
        locationKey: input.placeId,
        prerequisites: input.prerequisites ?? [],
        plannedStart: input.plannedStartIso,
        plannedDurationMin: input.plannedDurationMin,
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
      },
      revision: this.ledger.revision,
      createdAt: toIso(this.nowMs),
      updatedAt: toIso(this.nowMs),
      visibility: input.visibility ?? PUBLIC,
    }
    const fact = this.ledger.commit({
      kind: 'activity',
      key: `activity.${input.activityId}.state`,
      value: 'planned',
      validFrom: toIso(this.nowMs),
      source: this.sourceFact('simulated', input.activityId),
      visibility: record.visibility,
    })
    if (!fact.ok) return fact
    const planned: ActivityRecord = { ...record, revision: fact.value.revision }
    this.activities.set(planned.activityId, planned)
    this.activityMeta.set(planned.activityId, {
      kind: input.kind,
      effort: input.effort,
      socialLoad: input.socialLoad,
    })
    return { ok: true, value: { record: planned, splitPlan } }
  }

  /**
   * 开始活动：校验迁移、地点可达、前置条件。前置条件不满足返回 `ILLEGAL_STATE`（带 unmet 明细）。
   *
   * @param options.untilMs 截止时刻（epoch ms，实时 tick 才有）：只封顶时钟与派生时刻，
   *   通行/活动的耗能仍按完整时长结算。不传 = 旧行为（不做任何截断）。
   */
  startActivity(activityId: string, options: WriteLimit = {}): Result<ActivityRecord> {
    const limit = options.untilMs
    const record = this.activities.get(activityId)
    if (!record) return notFound(activityId)
    if (!canTransition(record.state, 'in-progress')) return illegalTransition(record.state, 'in-progress')

    const placeId = record.plan.locationKey ?? this.locationPlaceId
    const place = this.model.places.get(placeId)
    if (!place) return notFound(placeId)
    const travelMin = travelMinutesFrom(this.model, this.locationPlaceId, placeId)
    const startMs = this.nowMs + travelMin * 60_000
    const preconditions = evaluatePreconditions(record.plan.prerequisites ?? [], {
      model: this.model,
      atMs: startMs,
      placeId,
      fromPlaceId: this.locationPlaceId,
      energy: this.bodyState.energy,
      utcOffsetMinutes: this.utcOffsetMinutes,
    })
    if (!preconditions.ok) {
      return {
        ok: false,
        error: {
          code: 'ILLEGAL_STATE',
          message: `前置条件不满足：${preconditions.unmet.join('；')}`,
          retryable: false,
          detail: { unmet: preconditions.unmet.length },
        },
      }
    }
    // 无法机器判定的条件：登记到事实里（unverified），既不阻塞也不冒充已验证（§08.12）
    if (preconditions.unverified.length > 0) {
      const noted = this.ledger.commit({
        kind: 'activity',
        key: `activity.${activityId}.unverified`,
        value: { unverified: [...preconditions.unverified] },
        validFrom: toIso(this.nowMs),
        source: this.sourceFact('derived', 'precondition-unverified'),
        visibility: record.visibility,
      })
      if (!noted.ok) return noted
    }
    if (!isOpenAt(place, startMs, this.utcOffsetMinutes)) {
      return {
        ok: false,
        error: { code: 'ILLEGAL_STATE', message: `${place.name} 此刻不开放`, retryable: false },
      }
    }

    if (travelMin > 0) {
      // 通行耗能按完整时长结算（截止不缩减身体代价）；
      // 只有时钟增量封顶：到达/开始时刻不越过截止，也不把已经走过的时钟回拨。
      this.bodyState = applyEffort(this.bodyState, {
        effort: 1,
        socialLoad: 1,
        minutes: travelMin,
        baselineEnergy: baselineEnergyAt(this.model, this.nowMs, this.utcOffsetMinutes),
      })
      this.nowMs = Math.max(this.nowMs, clampToLimit(startMs, limit))
      this.locationPlaceId = placeId
      const located = this.recordLocation(toIso(this.nowMs), placeId)
      if (!located.ok) return located
    } else if (placeId !== this.locationPlaceId) {
      this.locationPlaceId = placeId
      const located = this.recordLocation(toIso(this.nowMs), placeId)
      if (!located.ok) return located
    }

    const base: ActivityRecord = {
      ...record,
      state: 'in-progress',
      actual: { startedAt: toIso(this.nowMs), locationKey: placeId },
      updatedAt: toIso(this.nowMs),
    }
    const fact = this.ledger.commit({
      kind: 'activity',
      key: `activity.${activityId}.state`,
      value: 'in-progress',
      validFrom: toIso(this.nowMs),
      source: this.sourceFact('simulated', activityId),
      visibility: record.visibility,
    })
    if (!fact.ok) return fact
    const updated: ActivityRecord = { ...base, revision: fact.value.revision }
    this.activities.set(activityId, updated)
    return { ok: true, value: updated }
  }

  /** 暂停活动（in-progress → paused）。 */
  pauseActivity(activityId: string): Result<ActivityRecord> {
    return this.transition(activityId, 'paused', (record) => ({ ...record }))
  }

  /** 取消活动（planned/in-progress/paused → cancelled）。 */
  cancelActivity(activityId: string, reason: string): Result<ActivityRecord> {
    return this.transition(activityId, 'cancelled', (record) => ({
      ...record,
      outcome: { summary: reason, failed: false, reason },
    }))
  }

  /** 失败（in-progress/paused → failed）。必须给原因，且允许后续调整。 */
  failActivity(activityId: string, reason: string, followUps?: readonly string[], options: WriteLimit = {}): Result<ActivityRecord> {
    const record = this.activities.get(activityId)
    if (!record) return notFound(activityId)
    if (!canTransition(record.state, 'failed')) return illegalTransition(record.state, 'failed')
    const limit = options.untilMs
    // 只有真正开始过的活动才会消耗精力；计划阶段就失败的，只记失败原因，不扣体力
    const started = record.actual?.startedAt !== undefined
    const elapsed = started
      ? options.blockEndMs !== undefined
        ? (record.plan.plannedDurationMin ?? this.elapsedMinutes(record))
        : this.elapsedMinutes(record)
      : 0
    if (started) {
      const endMs = options.blockEndMs ?? this.nowMs + elapsed * 60_000
      const targetAtMs = Math.max(this.nowMs, clampToLimit(endMs, limit))
      // 活动耗能按实际时长完整结算；截止只封顶时钟增量，不缩减身体代价。
      this.applyActivityBodyEffect(record, elapsed, targetAtMs)
      this.nowMs = targetAtMs
      this.bodyState = { ...this.bodyState, atMs: this.nowMs }
    }
    const transitioned = this.transition(
      activityId,
      'failed',
      (current) => ({
        ...current,
        // 记录里写的是实际做过的分钟数；截止限制只作用于时钟与账本时刻
        actual: { ...(current.actual ?? {}), endedAt: toIso(this.nowMs), elapsedMin: elapsed },
        outcome: {
          summary: reason,
          failed: true,
          reason,
          progressDelta: 0,
          followUps: followUps ?? ['重新安排一个更短的时间块'],
        },
      }),
      true
    )
    // 情绪代价发生在"意识到没做成"之后，所以落在 endedAt 之后（时序可断言）
    if (transitioned.ok) this.applySetback(started ? this.effortOf(record) : 1, started)
    return transitioned
  }

  /** 完成（in-progress/paused → completed）。`progressRatio` 表达"做了但没做完"。 */
  completeActivity(activityId: string, input: CompleteInput, options: WriteLimit = {}): Result<ActivityRecord> {
    const record = this.activities.get(activityId)
    if (!record) return notFound(activityId)
    if (!canTransition(record.state, 'completed')) return illegalTransition(record.state, 'completed')
    const limit = options.untilMs
    const elapsed =
      options.blockEndMs !== undefined
        ? (record.plan.plannedDurationMin ?? this.elapsedMinutes(record))
        : this.elapsedMinutes(record)
    const endMs = options.blockEndMs ?? this.nowMs + elapsed * 60_000
    const targetAtMs = Math.max(this.nowMs, clampToLimit(endMs, limit))
    // 活动耗能按实际时长完整结算；截止只封顶时钟增量，不缩减身体代价。
    this.applyActivityBodyEffect(record, elapsed, targetAtMs)
    this.nowMs = targetAtMs
    this.bodyState = { ...this.bodyState, atMs: this.nowMs }

    const projectId = record.plan.projectId
    if (projectId !== undefined) {
      this.projectList = this.projectList.map((project) =>
        project.projectId === projectId ? applyProgress(project, input.progressRatio * 0.25) : project
      )
    }
    return this.transition(
      activityId,
      'completed',
      (current) => ({
        ...current,
        // 记录里写的是实际做过的分钟数；截止限制只作用于时钟与账本时刻
        actual: { ...(current.actual ?? {}), endedAt: toIso(this.nowMs), elapsedMin: elapsed },
        outcome: {
          summary: input.summary,
          failed: false,
          progressDelta: input.progressRatio,
          ...(input.followUps === undefined ? {} : { followUps: input.followUps }),
        },
      }),
      true
    )
  }

  private transition(
    activityId: string,
    to: ActivityState,
    patch: (record: ActivityRecord) => ActivityRecord,
    skipEffort = false
  ): Result<ActivityRecord> {
    const record = this.activities.get(activityId)
    if (!record) return notFound(activityId)
    if (!canTransition(record.state, to)) return illegalTransition(record.state, to)
    const next = patch(record)
    // 时刻只取已经封顶过的时钟；截止不在这里二次传递或事后改时钟。
    const stamp = toIso(this.nowMs)
    const fact = this.ledger.commit({
      kind: 'activity',
      key: `activity.${activityId}.state`,
      value: to,
      validFrom: stamp,
      source: this.sourceFact('simulated', activityId),
      visibility: record.visibility,
    })
    if (!fact.ok) return fact
    const updated: ActivityRecord = { ...next, state: to, revision: fact.value.revision, updatedAt: stamp }
    this.activities.set(activityId, updated)
    // 终态写一条 outcome 事实：分享素材与追问链都要靠它回答"结果是什么、为什么没成"（§08.14 §08.17）
    if ((to === 'completed' || to === 'failed' || to === 'cancelled') && updated.outcome !== undefined) {
      const outcomeFact = this.ledger.commit({
        kind: 'activity',
        key: `activity.${activityId}.outcome`,
        value: {
          state: to,
          summary: updated.outcome.summary ?? '',
          reason: updated.outcome.reason ?? '',
          progressDelta: updated.outcome.progressDelta ?? 0,
          followUps: [...(updated.outcome.followUps ?? [])],
        },
        validFrom: stamp,
        source: this.sourceFact('simulated', `${activityId}:outcome`),
        visibility: record.visibility,
      })
      if (!outcomeFact.ok) return outcomeFact
    }
    if (!skipEffort) {
      const bodyFacts = this.recordBody(stamp, `activity:${activityId}:${to}`)
      if (!bodyFacts.ok) return bodyFacts
    }
    return { ok: true, value: updated }
  }

  private elapsedMinutes(record: ActivityRecord): number {
    const startedMs = record.actual?.startedAt ? Date.parse(record.actual.startedAt) : this.nowMs
    const planned = record.plan.plannedDurationMin ?? 60
    const elapsed = Math.max(0, diffMinutes(startedMs, this.nowMs))
    return elapsed === 0 ? planned : Math.min(elapsed, planned)
  }

  private applyActivityBodyEffect(record: ActivityRecord, minutes: number, targetAtMs: number): void {
    if (minutes <= 0) return
    const kind = this.activityKindOf(record)
    const effort = this.effortOf(record)
    if (kind === 'sleep') {
      const beforeEnergy = this.bodyState.energy
      const anchorStartMs = targetAtMs - minutes * 60_000
      const restored = applyRest(
        { ...this.bodyState, atMs: anchorStartMs },
        minutes,
        this.model,
        'sleep',
        this.utcOffsetMinutes
      )
      this.bodyState = {
        ...restored,
        energy: Math.max(beforeEnergy, restored.energy),
        atMs: targetAtMs,
      }
      return
    }
    if (kind === 'meal') {
      this.bodyState = applyMeal(this.bodyState, { minutes, atMs: targetAtMs })
      return
    }
    if (kind === 'rest' && effort <= 1) {
      this.bodyState = applyRest(this.bodyState, minutes, this.model, 'rest', this.utcOffsetMinutes)
      this.bodyState = { ...this.bodyState, atMs: targetAtMs }
      return
    }
    this.bodyState = applyEffort(this.bodyState, {
      effort,
      socialLoad: this.socialLoadOf(record),
      minutes,
      baselineEnergy: baselineEnergyAt(this.model, this.nowMs, this.utcOffsetMinutes),
    })
    this.bodyState = { ...this.bodyState, atMs: targetAtMs }
  }

  private activityKindOf(record: ActivityRecord): string {
    const meta = this.activityMeta.get(record.activityId)
    if (meta !== undefined) return meta.kind
    const block = this.weekSchedule?.blocks.find((b) => b.blockId === record.activityId)
    if (block !== undefined) return block.activityKind
    const text = `${record.plan.title} ${record.activityId}`
    if (/\b(sleep|nap)\b|睡觉|睡眠|午睡/i.test(text)) return 'sleep'
    if (/\bmeal\b|早饭|午饭|晚饭|早餐|午餐|晚餐|吃饭|用餐/i.test(text)) return 'meal'
    if (/\brest\b|休息|歇息/i.test(text)) return 'rest'
    return 'unknown'
  }

  private effortOf(record: ActivityRecord): number {
    const meta = this.activityMeta.get(record.activityId)
    if (meta !== undefined) return meta.effort
    const block = this.weekSchedule?.blocks.find((b) => b.blockId === record.activityId)
    if (block !== undefined) return block.effort
    const raw = record.plan.title
    const match = /effort:(\d+(?:\.\d+)?)/.exec(raw)
    return match?.[1] ? Number(match[1]) : 3
  }

  private socialLoadOf(record: ActivityRecord): number {
    const meta = this.activityMeta.get(record.activityId)
    if (meta !== undefined) return meta.socialLoad
    const block = this.weekSchedule?.blocks.find((b) => b.blockId === record.activityId)
    if (block !== undefined) return block.socialLoad
    const match = /social:(\d+(?:\.\d+)?)/.exec(record.plan.title)
    return match?.[1] ? Number(match[1]) : 0
  }

  /* ------------------------------ 休息 ------------------------------ */

  /**
   * 居家互动只在当前时刻记一次身体变化。临时清醒的展示和到期恢复由宿主负责，
   * 进行中的睡眠照常结算。被叫醒默认补记 3 分钟睡债，单次最多 5 分钟。
   */
  reactAtHome(kind: 'wake' | 'annoy' | 'comfort', awakeMinutes = 3): Result<{ readonly body: BodyState }> {
    const effects = { wake: [-0.12, 3], annoy: [-0.06, 1], comfort: [0.05, -1] } as const
    if (!Object.hasOwn(effects, kind)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '未知的居家互动', retryable: false } }
    }
    if (kind === 'wake' && (!Number.isFinite(awakeMinutes) || awakeMinutes <= 0)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '清醒时长必须是正的有限分钟数', retryable: false } }
    }
    const before = this.bodyState
    const [moodDelta, stressDelta] = effects[kind]
    this.bodyState = {
      ...before,
      mood: Math.min(2, Math.max(-2, before.mood + moodDelta)),
      stress: Math.min(100, Math.max(0, before.stress + stressDelta)),
      sleepDebtMin: kind === 'wake'
        ? Math.min(2400, Math.max(0, before.sleepDebtMin) + Math.min(5, awakeMinutes))
        : before.sleepDebtMin,
    }
    const recorded = this.recordBody(this.nowIso(), `home:${kind}`)
    if (!recorded.ok) {
      this.bodyState = before
      return recorded
    }
    return { ok: true, value: { body: this.bodyState } }
  }

  /** 休息或睡眠（抵睡眠债的只有 `sleep`）。 */
  rest(minutes: number, kind: 'rest' | 'sleep'): Result<{ readonly body: BodyState; readonly endedAt: string }> {
    if (!(minutes > 0)) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '休息时长必须大于 0', retryable: false } }
    }
    this.bodyState = applyRest(this.bodyState, minutes, this.model, kind, this.utcOffsetMinutes)
    this.nowMs += minutes * 60_000
    this.bodyState = { ...this.bodyState, atMs: this.nowMs }
    const fact = this.ledger.commit({
      kind: 'activity',
      key: 'activity.rest.last',
      value: { kind, minutes, endedAt: toIso(this.nowMs) },
      validFrom: toIso(this.nowMs),
      source: this.sourceFact('simulated', `rest:${kind}`),
      visibility: PUBLIC,
    })
    if (!fact.ok) return fact
    const bodyFacts = this.recordBody(toIso(this.nowMs), `rest:${kind}`)
    if (!bodyFacts.ok) return bodyFacts
    return { ok: true, value: { body: this.bodyState, endedAt: toIso(this.nowMs) } }
  }

  /* ------------------------------ 日程驱动 ------------------------------ */

  /**
   * 丢掉某个块的活动记录（2026-11-12）。
   *
   * 存在的理由：块 ID 是 `syn-<周几>-<序号>` 这种**位置名**，日程重排后还是同一批名字，
   * 而 `runScheduledBlock()` 的幂等是**按 ID** 判的 —— 新排的块一调用就返回旧记录，
   * 永远不会真的执行。删掉旧记录等于"这块没跑过"。
   *
   * 只影响这一个键：不动账本、不动时钟、不动身体。
   *
   * @returns 真的删掉了才返回 true（没这条记录说明本来就不用清）
   */
  resetActivity(blockId: string): boolean {
    this.activityMeta.delete(blockId)
    return this.activities.delete(blockId)
  }

  /**
   * 执行一个日程块：计划 → 校验 → 按不可重抽的随机决定成败 → 落账。
   *
   * 幂等：同一 `blockId` 第二次调用直接返回已有活动，不重复执行（防重复唤醒，§08.23）。
   * 若传入 `untilMs` 且块正在进行中（`endMs > untilMs`），先停在 `in-progress` 并更新地点，
   * 直到 `untilMs >= endMs` 再一次性结算并收束。
   */
  runScheduledBlock(blockId: string, options: WriteLimit = {}): Result<ActivityRecord> {
    if (!this.weekSchedule) {
      return {
        ok: false,
        error: { code: 'UNSUPPORTED_CAPABILITY', message: '本引擎未加载日程', retryable: false },
      }
    }
    const block = this.weekSchedule.blocks.find((b) => b.blockId === blockId)
    if (!block) {
      return {
        ok: false,
        error: { code: 'NOT_FOUND', message: `日程块不存在: ${blockId}`, retryable: false },
      }
    }
    const startMs = Date.parse(block.startIso)
    const endMs = Date.parse(block.endIso)
    const ongoing = options.untilMs !== undefined && endMs > options.untilMs
    const existing = this.activities.get(blockId)
    if (existing) {
      if (existing.state !== 'in-progress') return { ok: true, value: existing }
      if (ongoing) return { ok: true, value: existing }
    } else {
      if (startMs > this.nowMs) {
        const advanced = this.advanceTo(block.startIso)
        if (!advanced.ok) return advanced
      }
      // 截止（实时 tick 才有）原样沿这条链传给 start/complete/fail，在写时钟之前封顶；
      // 不传 = 离线补算/手动调用，保持旧语义。
      const blockProjectId = this.projectForBlock(block)?.projectId
      const planned = this.planActivity({
        activityId: block.blockId,
        title: block.expectedOutput,
        ...(block.description === undefined ? {} : { description: block.description }),
        kind: block.activityKind,
        placeId: block.placeId,
        plannedStartIso: block.startIso,
        plannedDurationMin: Math.max(1, Math.round((endMs - startMs) / 60_000)),
        effort: block.effort,
        socialLoad: block.socialLoad,
        prerequisites: block.preconditions,
        ...(blockProjectId === undefined ? {} : { projectId: blockProjectId }),
        allowSplit: true,
      })
      if (!planned.ok) return planned

      const started = this.startActivity(block.blockId, options)
      if (!started.ok) {
        // 前置条件不满足：记为 failed（blocked），原因写清是哪个条件
        const failed = this.failActivity(
          block.blockId,
          `没能开始：${started.error.message}`,
          ['把前置条件写清楚，或在日程里拆短'],
          options
        )
        if (!failed.ok) return failed
        return { ok: true, value: failed.value }
      }

      if (ongoing) {
        return { ok: true, value: started.value }
      }
    }

    const settleOptions: WriteLimit = existing ? { ...options, blockEndMs: endMs } : options
    // 日常块（吃饭/休息/睡眠）不做成败抽签：这些块失败了通常是排期问题，不是运气问题
    const dailyBlock = block.activityKind === 'meal' || block.activityKind === 'rest' || block.activityKind === 'sleep'
    const probability = dailyBlock ? 1 : this.successProbability(block)
    const verdict = checkSuccess(
      this.ledger,
      {
        purposeKey: `${block.blockId}:outcome`,
        purpose: 'activity-outcome',
        seedText: `${this.model.worldId}|${block.blockId}|${block.dateIso}`,
        atIso: this.nowIso(),
      },
      probability
    )
    if (verdict.success) {
      const ratio = this.bodyState.energy < 30 ? 0.6 : 1
      const realized = realizeBlockOutcome({
        block,
        energy: this.bodyState.energy,
        sleepDebtMin: this.bodyState.sleepDebtMin,
        mood: this.bodyState.mood,
        stress: this.bodyState.stress,
        placeName: this.model.places.get(block.placeId)?.name,
        progressRatio: ratio,
        ...(options.weather === undefined ? {} : { weather: options.weather }),
        ...(options.recentOwnerTopic === undefined ? {} : { recentOwnerTopic: options.recentOwnerTopic }),
        ...(options.pendingSharedLinkTitle === undefined ? {} : { pendingSharedLinkTitle: options.pendingSharedLinkTitle }),
        ...(options.recentHighlights === undefined ? {} : { recentHighlights: options.recentHighlights }),
        random: makeRng(`${this.model.worldId}|${block.blockId}|${block.dateIso}|${Math.round(verdict.roll * 10_000)}`),
      })
      const done = this.completeActivity(block.blockId, {
        progressRatio: ratio,
        summary: realized.summary,
        ...(realized.followUps === undefined ? {} : { followUps: realized.followUps }),
      }, settleOptions)
      if (!done.ok) return done
      return { ok: true, value: done.value }
    }
    // 抽签没中 ≠ 什么都没做。
    // 手艺人一天里最常见的是"做了一半、卡住、明天继续"，不是"彻底失败"。
    // 只有结构性不可行（effort 极高且精力见底）才记 failed，其余记 partial。
    const formattedFailMode = formatFailMode(block.failMode)
    const hardFail = block.effort >= 4 && this.bodyState.energy < 20
    if (!hardFail) {
      const partialRatio = 0.2 + (verdict.roll % 0.4)
      const realized = realizeBlockOutcome({
        block,
        energy: this.bodyState.energy,
        sleepDebtMin: this.bodyState.sleepDebtMin,
        mood: this.bodyState.mood,
        stress: this.bodyState.stress,
        placeName: this.model.places.get(block.placeId)?.name,
        progressRatio: partialRatio,
        ...(options.weather === undefined ? {} : { weather: options.weather }),
        ...(options.recentOwnerTopic === undefined ? {} : { recentOwnerTopic: options.recentOwnerTopic }),
        ...(options.pendingSharedLinkTitle === undefined ? {} : { pendingSharedLinkTitle: options.pendingSharedLinkTitle }),
        ...(options.recentHighlights === undefined ? {} : { recentHighlights: options.recentHighlights }),
        random: makeRng(`${this.model.worldId}|${block.blockId}|${block.dateIso}|partial|${Math.round(verdict.roll * 10_000)}`),
      })
      const summary = formattedFailMode
        ? `${realized.summary.replace(/。$/u, '')}（中途${formattedFailMode}）。`
        : realized.summary
      const partial = this.completeActivity(block.blockId, {
        progressRatio: partialRatio,
        summary,
        ...(realized.followUps === undefined ? {} : { followUps: realized.followUps }),
      }, settleOptions)
      if (!partial.ok) return partial
      return { ok: true, value: partial.value }
    }
    const failReason = formattedFailMode ?? '中途被打断，暂时没能做完'
    const failed = this.failActivity(block.blockId, failReason, [
      '换一个更短的时间块重做',
      `记录失败原因：${failReason}`,
    ], settleOptions)
    if (!failed.ok) return failed
    return { ok: true, value: failed.value }
  }

  /**
   * 一次挫折对身体的代价（失败/做坏了/被卡住都走这里）。
   *
   * 为什么必须存在："失败"如果只改活动状态、不改身体，就会出现"五件事没做成但压力 0、心情 calm"——
   * 那不是人，是状态机。代价按投入量缩放：越用力的事卡住越难受。
   */
  private applySetback(effort: number, started: boolean): void {
    const stressDelta = started ? Math.min(9, 2 + effort * 1.6) : 2
    const moodDelta = started ? -0.2 - Math.min(0.3, effort * 0.06) : -0.1
    const before = this.bodyState
    this.bodyState = {
      ...before,
      stress: Math.min(100, Math.max(0, before.stress + stressDelta)),
      mood: Math.min(2, Math.max(-2, before.mood + moodDelta)),
      fatigue: Math.min(100, Math.max(0, before.fatigue + (started ? effort : 0.5))),
    }
    // 身体变化只走 recordBody：它同时写 body.* / mood.level / mood.label，
    // 保证"面板读到的标签"与"账本里的数值"永远是同一批事实。
    // 之前这里自造了 `mood.value` 这个第三个键，面板读它会看到过期的 -0.89。
    this.recordBody(toIso(this.nowMs), 'setback')
  }

  /** 成功概率：体力、卡点、逾期都往下压，且结果被账本锁定不可重抽。 */
  private successProbability(block: ScheduleBlock): number {
    // 她是个认真手艺人：常态下大部分事是做完的。所以基线高，惩罚线性且不叠加。
    // 旧公式在低精力时 `<40` 与 `<25` 两档各扣 0.15（-0.30），叠上卡点与逾期能压到 0.25——
    // 于是"一天 5/6 失败"，那不是林栖，是个失控的人。
    let probability = 0.93 - block.effort * 0.03
    // 低负荷的日常块（吃饭、休息）几乎不会"失败"，否则生活迹近随机噪声
    if (block.effort <= 1) probability = Math.max(probability, 0.97)
    const lowEnergy = Math.max(0, 40 - this.bodyState.energy) * 0.008
    probability -= Math.min(0.18, lowEnergy)
    if (this.bodyState.sleepDebtMin > 180) probability -= 0.05
    const project = this.projectForBlock(block)
    if (project && project.blockers.length > 0) probability -= 0.05
    if (overdueProjects(this.projectList, this.nowMs).length > 0) probability -= 0.03
    // 下限 0.35：再累也不至于"几乎必然失败"，否则失败率就成了体力的复读机
    return Math.min(0.97, Math.max(0.35, probability))
  }

  private projectForBlock(block: ScheduleBlock): ProjectState | undefined {
    const direct = this.projectList.find((p) => p.projectId === block.blockId)
    if (direct) return direct
    const byMilestone = this.projectList.find((p) =>
      p.milestones.some((m) => block.blockId.includes(m.id.replace(/^ms-/, '')))
    )
    if (byMilestone) return byMilestone
    // 动态合成块（如 `推进「...」` / `记挂着「...」`）按标题与描述片段匹配对应未闭合线头或目标
    const haystack = `${block.expectedOutput ?? ''} ${block.description ?? ''}`.trim()
    if (haystack.length >= 4) {
      const quoted = /「([^」]{4,36})」/u.exec(haystack)?.[1]?.replace(/[…\.]+$/u, '').trim()
      const nonTrack = this.projectList.filter((p) => p.projectId !== this.model.trackId)
      if (quoted !== undefined && quoted.length >= 4) {
        const byQuote = nonTrack.find((p) =>
          p.title.includes(quoted) || p.milestones.some((m) => m.title.includes(quoted)),
        )
        if (byQuote) return byQuote
      }
      const byTitle = nonTrack.find((p) => {
        const stem = p.title.replace(/[「」《》“”（）()，。！？；：\s]/gu, '').slice(0, 8)
        return stem.length >= 5 && haystack.includes(stem)
      })
      if (byTitle) return byTitle
    }
    return this.projectList.find((p) => p.projectId === this.model.trackId)
  }

  /** 把一个项目标记为"卡点解除/换新卡点"（线头闭合的唯一入口）。 */
  resolveLoop(projectId: string, milestoneId: string | undefined, newBlockers: readonly string[]): Result<ProjectState> {
    const project = this.projectList.find((p) => p.projectId === projectId)
    if (!project) {
      return { ok: false, error: { code: 'NOT_FOUND', message: `项目不存在: ${projectId}`, retryable: false } }
    }
    let updated = setBlockers(project, newBlockers)
    if (milestoneId !== undefined) updated = setMilestone(updated, milestoneId, true)
    this.projectList = this.projectList.map((p) => (p.projectId === projectId ? updated : p))
    const fact = this.ledger.commit({
      kind: 'project',
      key: `project.${projectId}.state`,
      value: { progress: updated.progress, blockers: [...updated.blockers] },
      validFrom: toIso(this.nowMs),
      source: this.sourceFact('simulated', projectId),
      visibility: PUBLIC,
    })
    if (!fact.ok) return fact
    return { ok: true, value: updated }
  }

  /* ------------------------------ 可见集合 ------------------------------ */

  /**
   * 按观众视角过滤事实（§05.8 §05.9）。
   *
   * 规则：先用角色卡 `relationshipBoundaries.tiers[].visibleScopes` 得到该受众可看的
   * `MemoryScope` 集合，再对每条事实做分区判定；`contact_private` 还要求归属联系人一致，
   * `group_public` 要求归属会话一致。**人格文件不是权限的第二套实现**：tier 缺失即返回空集。
   */
  factsFor(viewer: ViewerContext): readonly LifeFact[] {
    const tier = this.model.tiers.get(viewer.role)
    if (!tier) return []
    const allowed = new Set(tier.visibleScopes)
    return this.ledger.all.filter((fact) => {
      const scope = fact.visibility.scope
      if (scope === 'bot-autobiography') return allowed.has('world-public') || allowed.has('bot-autobiography')
      if (!allowed.has(scope)) return false
      if (scope === 'contact_private') return fact.visibility.ownerContactId === viewer.contactId
      if (scope === 'group_public') return fact.visibility.ownerConversationId === viewer.conversationId
      return true
    })
  }

  /** 事实 → 记忆侧引用（`LifeEventRef`，契约冻结形状）。 */
  eventRef(factId: string): LifeEventRef | undefined {
    const fact = this.ledger.byId(factId)
    return fact ? this.ledger.toEventRef(fact) : undefined
  }

  /* ------------------------------ 快照 ------------------------------ */

  /** 导出快照（重启恢复用）。 */
  snapshot(): LifeEngineSnapshot {
    const activityMeta =
      this.activityMeta.size > 0 ? Object.fromEntries(this.activityMeta.entries()) : undefined
    return {
      version: 1,
      nowMs: this.nowMs,
      body: { ...this.bodyState },
      locationPlaceId: this.locationPlaceId,
      activities: [...this.activities.values()].map((a) => ({ ...a })),
      ...(activityMeta === undefined ? {} : { activityMeta }),
      projects: this.projectList.map((p) => ({ ...p })),
      ledger: this.ledger.snapshot(),
    }
  }

  /** 从快照恢复（修订号、事实、随机结果全部还原）。 */
  /**
   * 把世界时钟**回夹**到不晚于给定时刻（只用于"快照里的时钟跑到未来"这种不合法状态）。
   *
   * 为什么必须只降不升：`advanceTo` 不能倒退，一旦快照的 `nowMs` 跑到未来，
   * 每次 tick 的 `advanceTo(真实时间)` 都是往回走 → 空转；而 tick 又按真实时间算日期，
   * 于是 `runDay(过去那天)` 把所有块判成"已经收束" —— 新的一天永远不开始。
   *
   * 只改时钟：身体、活动、账本都是"发生过"的记录，退回时间**不伪造也不删除历史**。
   *
   * @param atMs 目标时刻（epoch ms）；晚于当前时刻时**不做任何事**（本方法绝不向前推时钟）
   */
  clampClockTo(atMs: number): void {
    if (Number.isFinite(atMs) && atMs < this.nowMs) this.nowMs = atMs
  }

  restoreSnapshot(snapshot: LifeEngineSnapshot): void {
    this.nowMs = snapshot.nowMs
    this.bodyState = { ...snapshot.body }
    this.locationPlaceId = snapshot.locationPlaceId
    this.activities = new Map(snapshot.activities.map((a) => [a.activityId, { ...a }]))
    this.activityMeta = new Map(Object.entries(snapshot.activityMeta ?? {}))
    this.projectList = snapshot.projects.map((p) => ({ ...p }))
    this.ledger.restore(snapshot.ledger)
  }

  /** 用同一份人设与快照重建引擎（模拟进程重启）。 */
  static revive(options: LifeEngineOptions, snapshot: LifeEngineSnapshot): Result<LifeEngine> {
    const created = LifeEngine.create(options)
    if (!created.ok) return created
    created.value.restoreSnapshot(snapshot)
    return created
  }

  /** 把身体状态按真实流逝时间追平（不产生活动事实）。 */
  syncClock(): void {
    if (this.bodyState.atMs === this.nowMs) return
    this.bodyState = decayToward(this.bodyState, this.model, this.nowMs, this.utcOffsetMinutes)
  }
}

/** `LifeEventId[]` 的类型别名（避免在引擎里散落断言）。 */
type LifeEventIdList = OfflineAdvanceResult['factIds']

interface ActivityMeta {
  readonly kind: string
  readonly effort: number
  readonly socialLoad: number
}

const FAIL_MODE_LABELS: Readonly<Record<string, string>> = {
  interrupted: '中途被打断',
  tired: '太累了没撑住',
  fatigue: '精力没跟上',
  distracted: '走了神，没收住',
  blocked: '中间卡住了',
  overtime: '时间不够用',
  skipped: '临时跳过去了',
}

function formatFailMode(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed.toLowerCase() === 'none') return undefined
  return FAIL_MODE_LABELS[trimmed.toLowerCase()] ?? trimmed
}

/**
 * 写入截止（实时 tick 才有）：`untilMs` 是 epoch ms，只限制时钟增量及由它派生的时间戳。
 * 通行/活动的耗能仍按完整时长结算。
 *
 * 只沿 `runDay → runScheduledBlock → start/complete/failActivity` 这条链传；
 * 不传（离线补算、手动活动）= 旧行为，不做任何截断。
 */
export interface WriteLimit {
  readonly untilMs?: number
  /** 结算正在进行中的日程块时传入，用于按完整块时长与结束时刻收尾。 */
  readonly blockEndMs?: number
  /** 实时推演上下文（天气、刚和主人聊的话题、待看外链、近期高光防重）。 */
  readonly weather?: string
  readonly recentOwnerTopic?: string
  readonly pendingSharedLinkTitle?: string
  readonly recentHighlights?: readonly string[]
}

/**
 * 时钟不越过截止（无截止时原样返回）。**在改时钟之前**调用，不是事后回拨。
 * 调用方再与当前时刻取大，保证任何情况下都不倒退。
 */
function clampToLimit(ms: number, limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return ms
  return Math.min(ms, limit)
}

function notFound(id: string): Result<never> {
  return { ok: false, error: { code: 'NOT_FOUND', message: `未找到: ${id}`, retryable: false } }
}

/** 便于外部构造 `FactInput` 的默认来源（与账本同一套可信等级）。 */
export { defaultTrustFor }
/* ------------------------- 僵尸活动收束（m153） ------------------------- */

/** 计划结束时刻之后允许的宽限（分钟）：超过它才算"僵尸"。 */
const STALE_GRACE_MIN = 5

/** 联调测试 / 自动清理留下的占位活动标题（不该污染生活记录）。 */
const STALE_PLACEHOLDER_PATTERN = /联调测试|自动清理/u

/** 活动的计划结束时刻（ms）；`plannedStart` 缺失时回退到 `actual.startedAt` / `createdAt`，确保无僵尸可绕过收束。 */
function plannedEndMsOf(record: ActivityRecord): number {
  const startMs = startedMsOf(record)
  const fallbackMs = Number.isFinite(startMs) ? startMs : Date.parse(record.createdAt)
  if (!Number.isFinite(fallbackMs)) return Number.NaN
  const minutes = Math.max(1, record.plan.plannedDurationMin ?? 60)
  return fallbackMs + minutes * 60_000
}

/** 活动的开始时刻（ms）：优先实际开始，其次计划开始；不可解析时为 -Infinity。 */
function startedMsOf(record: ActivityRecord): number {
  const actual = record.actual?.startedAt
  const actualMs = actual === undefined ? Number.NaN : Date.parse(actual)
  if (Number.isFinite(actualMs)) return actualMs
  const plannedStart = record.plan.plannedStart
  const plannedMs = plannedStart === undefined ? Number.NaN : Date.parse(plannedStart)
  return Number.isFinite(plannedMs) ? plannedMs : Number.NEGATIVE_INFINITY
}

export type { FactInput, LedgerSnapshot, ProjectState, ScheduleBlock, WeekSchedule }
export type { BodyState, LifeFact }
export { isRecord as isPlainRecord }
