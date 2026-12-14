/**
 * 日程的时间口径工具（task-51）
 *
 * 这一层要解决的是一类**只在特定时区才炸**的问题：
 *
 * 日程块的 `dateIso` 是**本地日期**（角色所在时区，例如 `2026-11-06`），
 * 而 `startIso` 是**绝对时刻**（`2026-11-06T00:00:00.000Z` 可能是本地 08:00）。
 * 两者**不总是同一天**：
 *
 * ```
 * 本地 2026-11-06 07:00 +08:00  →  UTC 2026-11-05T23:00Z
 * ```
 *
 * 所以任何"取日期"的地方都必须取 `block.dateIso`，**绝不能 `startIso.slice(0, 10)`**。
 * 后者在 +08:00 的清晨会整体差一天——面板上就是"今天没有日程"，而实际有。
 *
 * 本文件提供三个只读工具：按本地日期取块、判断某天是否在本周覆盖范围内、块与已发生活动的关联状态。
 */
import type { Result } from '../../contracts/common.ts'
import type { ActivityRecord, ActivityState } from '../../contracts/life-events.ts'
import type { ScheduleDisruptionTrigger } from './dynamic-replanner.ts'
import type { LifeEngine } from './engine.ts'
import type { ScheduleBlock, WeekSchedule } from './schedule.ts'

/** 一天的日程视图。 */
export interface ScheduleDayView {
  readonly dateIso: string
  readonly blocks: readonly ScheduleBlock[]
  /**
   * 这一天的覆盖状态：
   * - `covered`：在日程覆盖范围内；
   * - `before-week` / `after-week`：超出范围（**不许静默返回空**，要能解释）；
   * - `no-blocks`：在本周内，但这一天确实没排块（例如休息日）。
   */
  readonly status: 'covered' | 'no-blocks' | 'before-week' | 'after-week'
  readonly reason?: string
}

/** 解析某天的日期键，避免调用方自己拼字符串时踩时区。 */
export function localDateKey(localDate: string): Result<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(localDate)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: `日期必须是 yyyy-mm-dd（收到 ${localDate}）`, retryable: false },
    }
  }
  return { ok: true, value: localDate }
}

/** 从 epoch ms 取**本地**日期键（按偏移量，不按 UTC）。 */
export function localDateKeyOf(atMs: number, offsetLabel = '+08:00'): string {
  const sign = offsetLabel.startsWith('-') ? -1 : 1
  const [hoursText, minutesText] = offsetLabel.replace(/^[+-]/, '').split(':')
  const offsetMinutes = sign * (Number(hoursText ?? 0) * 60 + Number(minutesText ?? 0))
  const shifted = new Date(atMs + offsetMinutes * 60_000)
  return shifted.toISOString().slice(0, 10)
}

/** Return each execution once if its actual time overlaps any requested local date. */
export function activitiesInLocalDates(
  activities: readonly ActivityRecord[],
  dateKeys: readonly string[],
  offsetLabel: string,
  nowMs: number,
): readonly ActivityRecord[] {
  const dayStarts = dateKeys
    .map((key) => Date.parse(`${key}T00:00:00${offsetLabel}`))
    .filter(Number.isFinite)
  return activities.filter((activity) => {
    const actual = activity.actual
    if (activity.state === 'planned' || actual === undefined) return false
    const actualStart = Date.parse(actual.startedAt ?? '')
    const actualEnd = Date.parse(actual.endedAt ?? '')
    const start = Number.isFinite(actualStart) ? actualStart : actualEnd
    if (!Number.isFinite(start)) return false
    const stop = Number.isFinite(actualEnd)
      ? actualEnd
      : activity.state === 'in-progress' ? nowMs : Date.parse(activity.updatedAt)
    const end = Number.isFinite(stop) ? Math.max(start, stop) : start
    return dayStarts.some((day) => start < day + 86_400_000 && (end === start ? start >= day : end > day))
  })
}

/**
 * 取某一天的日程块。
 *
 * @param dateIso **本地日期**（`yyyy-mm-dd`），与 `week-schedule.json` 里的 `date` 同口径
 */
export function blocksForDate(schedule: WeekSchedule, dateIso: string): ScheduleDayView {
  const dates = [...new Set(schedule.blocks.map((block) => block.dateIso))].sort()
  const first = dates[0]
  const last = dates[dates.length - 1]
  const blocks = schedule.blocks.filter((block) => block.dateIso === dateIso)

  if (blocks.length > 0) return { dateIso, blocks, status: 'covered' }
  if (first !== undefined && dateIso < first) {
    return {
      dateIso,
      blocks: [],
      status: 'before-week',
      reason: `本周日程从 ${first} 开始（weekStart=${first}），${dateIso} 还没排到`,
    }
  }
  if (last !== undefined && dateIso > last) {
    return {
      dateIso,
      blocks: [],
      status: 'after-week',
      reason: `本周日程只排到 ${last}，${dateIso} 属于下周（需要下一周日程，或按"本周日程已过期"处理）`,
    }
  }
  return {
    dateIso,
    blocks: [],
    status: 'no-blocks',
    reason: `${dateIso} 在本周范围内，但没有排日程块（休息日/空档）`,
  }
}

/** 一周的覆盖范围（面板显示"这周排到哪天"用）。 */
export function scheduleCoverage(schedule: WeekSchedule): {
  readonly weekStartIso?: string
  readonly weekEndIso?: string
  readonly days: number
  readonly blocks: number
} {
  const dates = [...new Set(schedule.blocks.map((block) => block.dateIso))].sort()
  const weekStartIso: string | undefined = schedule.weekStart ?? dates[0]
  const weekEndIso = dates[dates.length - 1]
  return {
    ...(weekStartIso === undefined ? {} : { weekStartIso }),
    ...(weekEndIso === undefined ? {} : { weekEndIso }),
    days: dates.length,
    blocks: schedule.blocks.length,
  }
}

/** 块在面板上的状态。 */
export type BlockPanelStatus =
  /** 还没到开始时间。 */
  | 'upcoming'
  /** 正在这段时间里，但还没有活动记录（没开始）。 */
  | 'due'
  /** 有活动，正在进行。 */
  | 'in-progress'
  /** 有活动，已完成。 */
  | 'done'
  /** 有活动，失败了。 */
  | 'failed'
  /** 已过结束时间，但没有活动记录（漏了）。 */
  | 'missed'

/**
 * 块与已发生活动的关联状态。
 *
 * 关联方式是 **`blockId` ↔ `activityId` 同源**（引擎跑块时直接用 blockId 当 activityId），
 * 所以这里不需要模糊匹配；找不到活动就是"没发生"，而不是"匹配失败"。
 */
export function blockPanelStatus(
  block: ScheduleBlock,
  activity: ActivityRecord | undefined,
  nowMs: number,
  options: { readonly daySkipReason?: string } = {}
): { readonly status: BlockPanelStatus; readonly activityId?: string; readonly reason?: string } {
  const startMs = Date.parse(block.startIso)
  const endMs = Date.parse(block.endIso)
  if (activity !== undefined) {
    const state: ActivityState = activity.state
    const status: BlockPanelStatus =
      state === 'completed'
        ? 'done'
        : state === 'failed'
          ? 'failed'
          : state === 'in-progress' || state === 'paused'
            ? 'in-progress'
            : state === 'cancelled'
              ? 'missed'
              : nowMs < startMs
                ? 'upcoming'
                : 'due'
    return { status, activityId: String(activity.activityId) }
  }
  if (nowMs < startMs) return { status: 'upcoming' }
  if (nowMs <= endMs) return { status: 'due' }
  // missed 必须有原因：三种成因的处理方式完全不同，不能都只叫 missed
  return {
    status: 'missed',
    reason:
      options.daySkipReason ??
      '块的时间窗口已过，且没有补算（那天引擎没跑这一天）',
  }
}

/** 块在阶段 4 日程流中的所处阶段。 */
export type CalendarBlockPhase = 'planned' | 'in-progress' | 'completed' | 'replanned' | 'skipped'

/** 面板要的一条日程块（字段名刻意只出现 blockId，避免与"已发生活动"混用）。 */
export interface CalendarBlockView {
  readonly blockId: string
  readonly dateIso: string
  readonly startIso: string
  readonly endIso: string
  readonly activityKind: string
  readonly placeId: string
  /** 这块打算产出什么（人话，面板标题）。 */
  readonly title: string
  readonly description?: string
  /** 面板状态：upcoming / due / in-progress / done / failed / missed。 */
  readonly status: BlockPanelStatus
  /** 阶段 4 生命周期：planned / in-progress / completed / replanned / skipped。 */
  readonly phase?: CalendarBlockPhase
  /** 计划阶段的自然打算标题（不剧透结局）。 */
  readonly plannedTitle?: string
  /** 结算后的实际经历摘要（仅 completed/failed 阶段填充）。 */
  readonly actualSummary?: string
  /** 若该块由动态重排调整过，记录中文原因与触发类型。 */
  readonly replanReason?: string
  readonly replanTrigger?: ScheduleDisruptionTrigger
  /** 若该块替换了原有计划块，记录被更改的原计划标题。 */
  readonly replacedTitle?: string
  /** 状态原因（missed/due 时给出人话，面板直接显示）。 */
  readonly reason?: string
  /**
   * 这块对应的**已发生活动**（没发生就是 undefined）。
   *
   * 注意：`activityId` 与 `blockId` 同源相等（引擎跑块时直接拿 blockId 当 activityId）。
   * 所以这里把它们分成两层而不是并列——并列会让人误以为是两个不同的标识，
   * 进而写下"两者键集合不相交"这种与我们设计相悖的断言。
   */
  readonly activity?: {
    readonly activityId: string
    readonly state: ActivityState
    readonly progressDelta?: number
  }
}

/** 一天的日历视图（面板直接渲染这个）。 */
export interface CalendarDayView {
  readonly dateIso: string
  readonly status: ScheduleDayView['status']
  readonly reason?: string
  readonly blocks: readonly CalendarBlockView[]
  /** 一天汇总：面板顶部的"3 件已完成 / 1 件卡住"。 */
  readonly summary: {
    readonly total: number
    readonly done: number
    readonly failed: number
    readonly inProgress: number
    readonly upcoming: number
  }
}

/**
 * 从引擎生成"面板可以直接用"的一天日历。
 *
 * 为什么要有这个函数：装配侧以前自己拼（拿 `snapshot().activities` 当 blocks），
 * 结果字段名混用、日期用 UTC 切片、状态对不上——**一次拼错就是"日程永远是空的"**。
 * 现在装配侧只调这一个函数，拼错的机会就没了。
 */
export function calendarBlocksFrom(
  engine: Pick<LifeEngine, 'schedule' | 'activity' | 'nowMsValue'>,
  dateIso: string
): CalendarDayView {
  const schedule = engine.schedule
  if (schedule === undefined) {
    return {
      dateIso,
      status: 'no-blocks',
      reason: '引擎没有加载日程',
      blocks: [],
      summary: { total: 0, done: 0, failed: 0, inProgress: 0, upcoming: 0 },
    }
  }
  const view = blocksForDate(schedule, dateIso)
  const blocks: CalendarBlockView[] = view.blocks.map((block) => {
    const activity = engine.activity(block.blockId)
    const panel = blockPanelStatus(block, activity, engine.nowMsValue)
    const settled = activity !== undefined && (activity.state === 'completed' || activity.state === 'failed')
    const phase: CalendarBlockPhase =
      activity !== undefined
        ? settled
          ? 'completed'
          : activity.state === 'cancelled'
            ? 'skipped'
            : activity.state === 'in-progress' || activity.state === 'paused' || panel.status === 'due'
              ? 'in-progress'
              : block.replanTrigger !== undefined
                ? 'replanned'
                : 'planned'
        : panel.status === 'missed'
          ? 'skipped'
          : panel.status === 'due'
            ? 'in-progress'
            : block.replanTrigger !== undefined
              ? 'replanned'
              : 'planned'
    const plannedTitle = block.plannedTitle ?? block.expectedOutput
    const actualSummary = settled ? (activity.outcome?.summary ?? block.actualSummary) : undefined
    return {
      blockId: block.blockId,
      dateIso: block.dateIso,
      startIso: block.startIso,
      endIso: block.endIso,
      activityKind: block.activityKind,
      placeId: block.placeId,
      title: block.expectedOutput,
      ...(block.description === undefined ? {} : { description: block.description }),
      status: panel.status,
      phase,
      plannedTitle,
      ...(actualSummary === undefined ? {} : { actualSummary }),
      ...(block.replanReason === undefined ? {} : { replanReason: block.replanReason }),
      ...(block.replanTrigger === undefined ? {} : { replanTrigger: block.replanTrigger }),
      ...(block.replacedTitle === undefined ? {} : { replacedTitle: block.replacedTitle }),
      ...(panel.reason === undefined ? {} : { reason: panel.reason }),
      ...(activity === undefined
        ? {}
        : {
            activity: {
              activityId: String(activity.activityId),
              state: activity.state,
              ...(activity.outcome?.progressDelta === undefined
                ? {}
                : { progressDelta: activity.outcome.progressDelta }),
            },
          }),
    }
  })
  return {
    dateIso,
    status: view.status,
    ...(view.reason === undefined ? {} : { reason: view.reason }),
    blocks,
    summary: {
      total: blocks.length,
      done: blocks.filter((block) => block.status === 'done').length,
      failed: blocks.filter((block) => block.status === 'failed').length,
      inProgress: blocks.filter((block) => block.status === 'in-progress').length,
      upcoming: blocks.filter((block) => block.status === 'upcoming' || block.status === 'due').length,
    },
  }
}

/**
 * 关联自检：装配侧测试用它断言"日历与活动没有错配"。
 *
 * **该断言什么**：同源相等（`activity.activityId === block.blockId`）＋状态不矛盾。
 * **不要断言"两者键集合不相交"**——我们的设计就是同源，相反应当相等；
 * 不相交的断言只会在"两个不同实体"的模型下成立（那是别人的设计，不是我们的）。
 */
export function calendarActivityLinkage(view: CalendarDayView): {
  readonly mismatched: readonly string[]
  readonly statusContradictions: readonly string[]
} {
  const mismatched: string[] = []
  const statusContradictions: string[] = []
  for (const block of view.blocks) {
    if (block.activity !== undefined && block.activity.activityId !== block.blockId) {
      mismatched.push(`${block.blockId} ≠ ${block.activity.activityId}`)
    }
    if (block.activity !== undefined && (block.status === 'upcoming' || block.status === 'missed')) {
      statusContradictions.push(`${block.blockId}: 有活动却是 ${block.status}`)
    }
    if (
      block.activity === undefined &&
      (block.status === 'done' || block.status === 'failed' || block.status === 'in-progress')
    ) {
      statusContradictions.push(`${block.blockId}: 没有活动却是 ${block.status}`)
    }
  }
  return { mismatched, statusContradictions }
}

/** 一周的毫秒数。 */
const WEEK_MS = 7 * 86_400_000

/** 把 `dateIso` 平移 n 天（纯日期算术，不涉及时区）。 */
/** 平移一个 ISO 串的**日期部分**，保留时间与偏移（`weekStart` 是带 +08:00 的完整 ISO）。 */
function shiftIsoDate(iso: string, days: number): string {
  if (iso.length < 10) return iso
  return `${addDays(iso.slice(0, 10), days)}${iso.slice(10)}`
}

function addDays(dateIso: string, days: number): string {
  const parsed = Date.parse(`${dateIso}T00:00:00Z`)
  if (!Number.isFinite(parsed)) return dateIso
  return new Date(parsed + days * 86_400_000).toISOString().slice(0, 10)
}

/** 第 N 周用的块 ID 规则：第 0 周保持原 ID，之后加 `-wN` 后缀。 */
export function weekScopedBlockId(blockId: string, weekIndex: number): string {
  return weekIndex === 0 ? blockId : `${blockId}-w${weekIndex}`
}

/**
 * 把"模板周"平移成第 N 周（滚周）。
 *
 * 为什么需要它：`week-schedule.json` 只有**一周模板**（日期写死在 11-02…11-08）。
 * 世界走过 11-08 之后，`blocksForDate` 会一直返回 `after-week`，`runDay` 一天 0 块——
 * 现象就是"新的一天永远不开始"。
 *
 * 为什么**不能只平移日期**：块的 `blockId` 不含周次，而引擎的活动键**就是 blockId**
 * （`blockId === activityId`）。只改日期会让第 2 周命中第 1 周的活动记录，
 * `runDay` 于是把新块报成"已经收束（completed）"——**看着像跑过了，其实这周什么都没做**。
 * 所以平移必须**同时换 ID**（`-w2` 后缀），让活动键保持唯一。
 *
 * @param weekIndex 0 = 模板周本身；1 = 下一周（+7 天）
 */
export function shiftWeekSchedule(schedule: WeekSchedule, weekIndex: number): WeekSchedule {
  if (weekIndex === 0) return schedule
  const shiftMs = weekIndex * WEEK_MS
  const blocks: ScheduleBlock[] = schedule.blocks.map((block) => ({
    ...block,
    blockId: weekScopedBlockId(block.blockId, weekIndex),
    dateIso: addDays(block.dateIso, weekIndex * 7),
    startIso: new Date(Date.parse(block.startIso) + shiftMs).toISOString(),
    endIso: new Date(Date.parse(block.endIso) + shiftMs).toISOString(),
    conflictIds: block.conflictIds.map((id) => `${id}-w${weekIndex}`),
  }))
  return {
    ...schedule,
    weekStart: shiftIsoDate(schedule.weekStart || schedule.blocks[0]?.dateIso || '1970-01-01', weekIndex * 7),
    blocks,
    conflicts: schedule.conflicts.map((conflict) => ({
      ...conflict,
      conflictId: `${conflict.conflictId}-w${weekIndex}`,
      dateIso: addDays(conflict.dateIso, weekIndex * 7),
      blockIds: [
        weekScopedBlockId(conflict.blockIds[0], weekIndex),
        weekScopedBlockId(conflict.blockIds[1], weekIndex),
      ] as readonly [string, string],
    })),
  }
}
