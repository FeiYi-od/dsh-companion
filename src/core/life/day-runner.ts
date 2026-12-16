/**
 * 一天怎么过（task-51）
 *
 * 引擎只提供原子能力（`advanceTo` 推时钟、`runScheduledBlock` 跑一个块），
 * 但"她今天过了一天"需要把两者按日程顺序串起来。这个串联以前只在测试里手写过，
 * 结果就是**生产上没人调用它**——面板看不到活动，账本只有身体状态在动。
 *
 * 本模块提供一个可复用的 `runDay`：按当天日程块顺序推进时钟并执行，
 * 收尾再推进到第二天同一时刻（把夜间睡眠也补算掉）。
 *
 * 幂等与安全：
 * - 已经收束的块会跳过（`runScheduledBlock` 自己也是幂等的，这里再挡一层便于报告）；
 * - 单个块失败不影响其它块（失败本身就是"这天发生了什么"）；
 * - 全程不产生 `tool-receipt` 来源的事实（沿用 §08.19）。
 */
import type { LifeEngine } from './engine.ts'
import { blocksForDate } from './schedule-view.ts'

/**
 * 一次 `runDay` 最多补算几天。
 *
 * §06.3 要求补算上限必须是**显式**的：跳过几天是设计不是 bug，
 * 所以超出/没覆盖时要在结果里写出来，而不是让面板猜那 22 个 missed 是怎么来的。
 */
export const MAX_CATCHUP_DAYS = 1

/** 被跳过的日子（面板显示"有 N 天未补算"）。 */
export interface SkippedDay {
  readonly dateIso: string
  readonly reason: string
}

/** 一个块的执行结果。 */
export interface DayBlockOutcome {
  readonly blockId: string
  /**
   * 这个块在哪个地点执行（2026-11-09 加）。
   *
   * 加它是因为结算层要用它判断「这天见了谁」—— 日程块本身只在
   * `week-schedule.json` 里，而结算层拿不到那个文件。
   * 带上地点比让结算层反查整个日程表便宜得多。
   */
  readonly placeId?: string
  readonly status: 'ran' | 'skipped'
  readonly activityState?: string
  readonly reason?: string
  /** 到点结算后实时推演出的真实经历摘要（未到点块为 undefined）。 */
  readonly summary?: string
}

/** 一天的执行汇总。 */
export interface DayRunSummary {
  readonly dateIso: string
  /** 这一天在日程里有几块。 */
  readonly planned: number
  readonly ran: readonly DayBlockOutcome[]
  readonly skipped: readonly DayBlockOutcome[]
  /** 已开始但没收束的块（planned/in-progress/paused）。**不能谎报成 ran**。 */
  readonly stuck: readonly DayBlockOutcome[]
  /** 被跳过的日子（补算上限/日程过期/没排块）。空数组表示这一天真的跑过。 */
  readonly skippedDays: readonly SkippedDay[]
  /** 是否触发补算上限（面板据此提示）。 */
  readonly catchupLimitHit: boolean
  /** 事实增量（这一天结束时 - 开始时）。 */
  readonly factsAdded: number
  readonly bodyBefore: { readonly energy: number; readonly sleepDebtMin: number }
  readonly bodyAfter: { readonly energy: number; readonly sleepDebtMin: number }
  /** 推进过程中是否越过周末边界（日程已过期）。 */
  readonly scheduleStatus: 'covered' | 'no-blocks' | 'before-week' | 'after-week'
  readonly note?: string
}

/**
 * 跑完某一天。
 *
 * @param dateIso **本地日期**（`yyyy-mm-dd`，与 `week-schedule.json` 的 `date` 同口径）
 * @param offsetLabel 世界时区偏移，默认 `+08:00`
 */
export function runDay(
  engine: LifeEngine,
  dateIso: string,
  options: {
    readonly offsetLabel?: string
    readonly stopAfter?: number
    readonly untilIso?: string
    readonly weather?: string
    readonly recentOwnerTopic?: string
    readonly pendingSharedLinkTitle?: string
    readonly recentHighlights?: readonly string[]
  } = {}
): DayRunSummary {
  const offsetLabel = options.offsetLabel ?? '+08:00'
  // m153：先把过期 ≥5 分钟的僵尸活动收束掉。
  // 为什么要在这里做：不在当天 `weekSchedule.blocks` 里的 `in-progress` 活动永远不会被
  // `runDay` 结算，会以 Map 插入顺序第一条永久劫持 `stateView()` 的 activity* 字段。
  const staleRefMs =
    options.untilIso === undefined ? engine.nowMsValue : Date.parse(options.untilIso)
  engine.closeStaleActivities(Number.isFinite(staleRefMs) ? staleRefMs : engine.nowMsValue)
  // `untilIso`（m21）：**跑到此刻为止**，而不是"跑完一整天 + 推到次日 08:00"。
  //
  // 为什么必须给这个口子：生产 tick 传的是**真实时间**，而原实现在收尾时把引擎推到
  // "次日 08:00（+08:00）" —— 于是引擎时钟比真实时间**超前约 9 小时**，
  // 下一次 tick 的 `advanceTo(真实时间)` 是往回走，`advanceTo` 不能倒退 → 什么也不做，
  // `runDay` 又判定这一天已跑过 → **tick 变成空转，她永远停在那一秒**。
  //
  // 硬约束（冒烟里断言）：跑完后 `engine.nowIso()` 不得晚于 `untilIso`。
  const untilMs = options.untilIso === undefined ? undefined : Date.parse(options.untilIso)
  const schedule = engine.schedule
  if (schedule === undefined) {
    return {
      dateIso,
      planned: 0,
      ran: [],
      skipped: [],
      stuck: [],
      skippedDays: [{ dateIso, reason: '引擎没有加载日程，这一天无法补算' }],
      catchupLimitHit: false,
      factsAdded: 0,
      bodyBefore: { energy: 0, sleepDebtMin: 0 },
      bodyAfter: { energy: 0, sleepDebtMin: 0 },
      scheduleStatus: 'no-blocks',
      note: '引擎没有加载日程',
    }
  }

  const view = blocksForDate(schedule, dateIso)
  const before = engine.stateView()
  const factsBefore = engine.ledger.all.length
  const ran: DayBlockOutcome[] = []
  const skipped: DayBlockOutcome[] = []
  const stuck: DayBlockOutcome[] = []

  const blocks = [...view.blocks].sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
  const limit = options.stopAfter === undefined ? blocks.length : Math.min(blocks.length, options.stopAfter)
  const highlights: string[] = [...(options.recentHighlights ?? [])]

  for (const block of blocks.slice(0, limit)) {
    const startMs = Date.parse(block.startIso)
    const endMs = Date.parse(block.endIso)
    // 给了 `untilIso` 时：
    // - 还没开始的块 → 跳过；
    // - 正在进行中的块（`startMs <= untilMs < endMs`）→ 标记为 `in-progress` 并立即更新地点，
    //   但不提前结算耗能，等后续 tick 到 `untilMs >= endMs` 时再一次性收束。
    if (untilMs !== undefined && startMs > untilMs) {
      skipped.push({ blockId: block.blockId, placeId: block.placeId, status: 'skipped', reason: '还没开始（untilIso 之前未到）' })
      continue
    }
    const ongoing = untilMs !== undefined && endMs > untilMs
    // 先把时钟推到块开始（离线补算会写身体/环境事实——这正是"没人交互也在过日子"）
    if (startMs > engine.nowMsValue) {
      const advanced = engine.advanceTo(block.startIso)
      if (!advanced.ok) {
        skipped.push({ blockId: block.blockId, placeId: block.placeId, status: 'skipped', reason: `时钟推进失败：${advanced.error.message}` })
        continue
      }
    }
    let existing = engine.activity(block.blockId)
    if (existing !== undefined && (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'in-progress')) {
      /*
       * 同名不等于同一块（2026-11-12）。
       *
       * 块 ID 是 `syn-<周几>-<序号>` 这种**位置名** —— 日程重排（改人设、换合成算法、
       * 修好一个排期 bug）之后还是同一批名字。只按 ID 判"已经跑过"，
       * 新排的块会被整片跳过：
       *
       * ```text
       * 跑了一天 2026-11-12：块 0/7，事实 +0，跳过 7（已经收束（completed））
       * ```
       *
       * 一天从第一块起就"已经过完"，`factsAdded` 永远是 0 ——
       * 账本没事实 → 没有分享素材 → 主动队列永远空。
       *
       * `LifeEngine.replaceSchedule()` 装日程时会清掉这些残留；这里是第二道闸：
       * 万一清理没跑到（老快照、换周路径），也别让旧记录挡住新块。
       */
      const recordedStart =
        typeof existing.plan.plannedStart === 'string' ? Date.parse(existing.plan.plannedStart) : Number.NaN
      const plannedStart = startMs
      const plannedMinutes = Math.max(1, Math.round((endMs - plannedStart) / 60_000))
      const sameBlock =
        Number.isFinite(recordedStart) &&
        recordedStart === plannedStart &&
        existing.plan.plannedDurationMin === plannedMinutes
      if (sameBlock && existing.state !== 'in-progress') {
        skipped.push({ blockId: block.blockId, placeId: block.placeId, status: 'skipped', reason: `已经收束（${existing.state}）` })
        continue
      }
      if (!sameBlock) {
        /* 计划对不上 → 旧日程的残留，清掉再跑 */
        engine.resetActivity(block.blockId)
        existing = undefined
      }
    }
    if (existing !== undefined) {
      if (existing.state === 'in-progress') {
        if (ongoing) {
          skipped.push({
            blockId: block.blockId,
            placeId: block.placeId,
            status: 'skipped',
            activityState: existing.state,
            reason: '正在进行中（等结束后结算）',
          })
          continue
        }
      } else {
        // 已计划/已暂停但没收束：runScheduledBlock 会直接返回旧记录（不再判定），
        // 此时记成 ran 就是撒谎（面板看到"跑了"但状态永远 in-progress）。如实报 stuck。
        stuck.push({
          placeId: block.placeId,
          blockId: block.blockId,
          status: 'skipped',
          activityState: existing.state,
          reason: `已开始未收束（${existing.state}）——需要结算或重排`,
        })
        continue
      }
    }
    const result = engine.runScheduledBlock(
      block.blockId,
      // 截止只沿块的实时写入路径传给 start/complete/fail；完整耗能不变，
      // 只封顶时钟与派生时间戳（旧版会让时钟超前 188 分钟）。
      {
        ...(untilMs === undefined ? {} : { untilMs }),
        ...(options.weather === undefined ? {} : { weather: options.weather }),
        ...(options.recentOwnerTopic === undefined ? {} : { recentOwnerTopic: options.recentOwnerTopic }),
        ...(options.pendingSharedLinkTitle === undefined ? {} : { pendingSharedLinkTitle: options.pendingSharedLinkTitle }),
        ...(highlights.length === 0 ? {} : { recentHighlights: highlights }),
      }
    )
    if (!result.ok) {
      skipped.push({ blockId: block.blockId, placeId: block.placeId, status: 'skipped', reason: result.error.message })
      continue
    }
    if (result.value.state === 'in-progress') {
      skipped.push({
        blockId: block.blockId,
        placeId: block.placeId,
        status: 'skipped',
        activityState: result.value.state,
        reason: '正在进行中（等结束后结算）',
      })
      continue
    }
    const summaryText = result.value.outcome?.summary
    if (summaryText !== undefined && summaryText.trim() !== '') {
      highlights.push(summaryText)
      if (highlights.length > 8) highlights.shift()
    }
    ran.push({
      blockId: block.blockId,
      placeId: block.placeId,
      status: 'ran',
      activityState: result.value.state,
      ...(summaryText === undefined ? {} : { summary: summaryText }),
    })
  }

  // 收尾推进：
  // - 给了 `untilIso` → 只推进到那一刻（**绝不越过真实时间**）；
  // - 没给 → 保留旧行为（推进到次日 08:00，让夜间睡眠进账），用于"离线补算整天"的场景。
  const tailTargetIso =
    options.untilIso !== undefined
      ? options.untilIso
      : `${nextDate(dateIso)}T08:00:00${offsetLabel}`
  const advancedTail =
    Date.parse(tailTargetIso) > engine.nowMsValue ? engine.advanceTo(tailTargetIso) : { ok: true as const, value: undefined }
  if (!advancedTail.ok) {
    return {
      dateIso,
      planned: blocks.length,
      ran,
      skipped,
      stuck,
      factsAdded: engine.ledger.all.length - factsBefore,
      bodyBefore: { energy: before.energy, sleepDebtMin: before.sleepDebtMin },
      bodyAfter: { energy: engine.stateView().energy, sleepDebtMin: engine.stateView().sleepDebtMin },
      scheduleStatus: view.status,
      skippedDays: [{ dateIso, reason: '收尾推进失败，这一天未完整补算' }],
      catchupLimitHit: true,
      note: `收尾推进失败：${advancedTail.error.message}`,
    }
  }

  const after = engine.stateView()
  return {
    dateIso,
    planned: blocks.length,
    ran,
    skipped,
    stuck,
    skippedDays:
      view.status === 'covered' && blocks.length > 0
        ? []
        : [{ dateIso, reason: view.reason ?? '这一天没有排块，未补算' }],
    catchupLimitHit: view.status !== 'covered' || blocks.length === 0,
    factsAdded: engine.ledger.all.length - factsBefore,
    bodyBefore: { energy: before.energy, sleepDebtMin: before.sleepDebtMin },
    bodyAfter: { energy: after.energy, sleepDebtMin: after.sleepDebtMin },
    scheduleStatus: view.status,
    ...(view.reason === undefined ? {} : { note: view.reason }),
  }
}

/** 日期 +1 天（按 `yyyy-mm-dd` 算术，不涉及时区）。 */
export function nextDate(dateIso: string): string {
  const parsed = Date.parse(`${dateIso}T00:00:00Z`)
  return new Date(parsed + 86_400_000).toISOString().slice(0, 10)
}

/** 连跑 N 天（用于"一周过去她变了没有"这类断言）。 */
export function runDays(
  engine: LifeEngine,
  startDateIso: string,
  days: number,
  options: { readonly offsetLabel?: string } = {}
): readonly DayRunSummary[] {
  const summaries: DayRunSummary[] = []
  let dateIso = startDateIso
  for (let index = 0; index < days; index += 1) {
    summaries.push(runDay(engine, dateIso, options))
    dateIso = nextDate(dateIso)
  }
  return summaries
}
