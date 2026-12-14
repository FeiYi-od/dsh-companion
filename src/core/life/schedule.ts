/**
 * 生活层 · 日程（§08.8）
 *
 * 作用域：把一周日程样例（`week-schedule.json`）读成引擎可用的时段表，并检出**未声明的**时段重叠。
 *
 * 硬规则（与 persona lint 同一条）：重叠必须显式声明在 `conflicts` 里，否则算排期错误而不是剧情。
 * 生活引擎不会自动"解决"冲突——契约 `ScheduleEntry.conflictsWith` 要求保留双方（§08.8 延误与补偿）。
 *
 * 时区：日程里的 `HH:MM` 是本地时间，`timezoneOffset` 显式传入（例如 `+08:00`），
 * 不靠系统时区推断——否则同一份样例在不同机器上跑出不同结果。
 *
 * 失败语义：解析失败返回 `INVALID_ARGUMENT` 与具体条目路径。
 * 超时行为：纯计算。
 */
import type { Result } from '../../contracts/common.ts'
import type { ScheduleDisruptionTrigger } from './dynamic-replanner.ts'
import { parseIso, toIso } from './time.ts'

/** 日程块。 */
export interface ScheduleBlock {
  readonly blockId: string
  readonly dateIso: string
  readonly startIso: string
  readonly endIso: string
  readonly activityKind: string
  readonly placeId: string
  readonly effort: number
  readonly socialLoad: number
  readonly preconditions: readonly string[]
  readonly expectedOutput: string
  readonly description?: string
  readonly failMode: string
  /** 该块参与的已声明冲突 ID。 */
  readonly conflictIds: readonly string[]
  /** 计划阶段的自然打算标题（如「打算整理下工具箱」）。 */
  readonly plannedTitle?: string
  /** 到点结算后生成的实际经历摘要（未来块不提前填充）。 */
  readonly actualSummary?: string
  /** 动态重排触发类型。 */
  readonly replanTrigger?: ScheduleDisruptionTrigger
  /** 动态重排的自然语言原因。 */
  readonly replanReason?: string
  /** 若该块替换了原有计划块，记录被更改的原计划标题。 */
  readonly replacedTitle?: string
  /** 分享外链队列 ID（`watch-shared-link` 块保留元信息）。 */
  readonly queueId?: string
  /** 分享外链平台名。 */
  readonly platform?: string
}

/** 已声明的冲突。 */
export interface DeclaredConflict {
  readonly conflictId: string
  readonly dateIso: string
  readonly blockIds: readonly [string, string]
  readonly type: string
  readonly resolution: string
  readonly cost: string
}

/** 解析结果。 */
export interface WeekSchedule {
  readonly weekStart: string
  readonly weekLabel: string
  readonly blocks: readonly ScheduleBlock[]
  readonly conflicts: readonly DeclaredConflict[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/** 把 `date` + `HH:MM` + 偏移量折成 epoch ms。 */
function atLocal(dateIso: string, clock: string, timezoneOffset: string): number | undefined {
  return parseIso(`${dateIso}T${clock}:00${timezoneOffset}`)
}

/**
 * 解析一周日程。
 *
 * @param raw `week-schedule.json` 的已解析内容
 * @param timezoneOffset 本地时区偏移，默认 `+08:00`
 */
export function parseWeekSchedule(raw: unknown, timezoneOffset = '+08:00'): Result<WeekSchedule> {
  if (!isRecord(raw)) return fail(['日程不是对象'])
  const problems: string[] = []
  const blocks: ScheduleBlock[] = []
  const conflicts: DeclaredConflict[] = []

  for (const rawDay of asArray(raw['days'])) {
    if (!isRecord(rawDay)) continue
    const dateIso = asString(rawDay['date'])
    if (!dateIso) {
      problems.push('days[] 缺少 date')
      continue
    }
    const dayConflicts: DeclaredConflict[] = []
    for (const rawConflict of asArray(rawDay['conflicts'])) {
      if (!isRecord(rawConflict)) continue
      const between = asArray(rawConflict['between']).map((b) => asString(b))
      const [first, second] = between
      if (!first || !second) {
        problems.push(`${dateIso}: conflicts[] 的 between 不足两项`)
        continue
      }
      dayConflicts.push({
        conflictId: asString(rawConflict['conflictId'], `${dateIso}-cf`),
        dateIso,
        blockIds: [first, second],
        type: asString(rawConflict['type'], 'unknown'),
        resolution: asString(rawConflict['resolution']),
        cost: asString(rawConflict['cost']),
      })
    }
    conflicts.push(...dayConflicts)

    for (const rawBlock of asArray(rawDay['blocks'])) {
      if (!isRecord(rawBlock)) continue
      const blockId = asString(rawBlock['blockId'])
      const start = asString(rawBlock['start'])
      const end = asString(rawBlock['end'])
      const startMs = atLocal(dateIso, start, timezoneOffset)
      const endMs = atLocal(dateIso, end, timezoneOffset)
      if (!blockId || startMs === undefined || endMs === undefined || endMs <= startMs) {
        problems.push(`${dateIso}: 日程块 ${blockId || '(空)'} 时间不合法`)
        continue
      }
      const conflictIds = dayConflicts
        .filter((c) => c.blockIds.includes(blockId))
        .map((c) => c.conflictId)
      blocks.push({
        blockId,
        dateIso,
        startIso: toIso(startMs),
        endIso: toIso(endMs),
        activityKind: asString(rawBlock['activityKind'], 'unknown'),
        placeId: asString(rawBlock['placeRef'], ''),
        effort: asNumber(rawBlock['effort'], 1),
        socialLoad: asNumber(rawBlock['socialLoad'], 0),
        preconditions: asArray(rawBlock['preconditions']).map((p) => asString(p)),
        expectedOutput: asString(rawBlock['expectedOutput'], '无'),
        ...(typeof rawBlock['description'] === 'string' && rawBlock['description'].trim()
          ? { description: rawBlock['description'].trim().slice(0, 280) } : {}),
        failMode: asString(rawBlock['failMode'], ''),
        conflictIds,
      })
    }
  }

  if (problems.length > 0) return fail(problems)
  return {
    ok: true,
    value: {
      weekStart: asString(raw['weekStart'])
        ? `${asString(raw['weekStart'])}T00:00:00${timezoneOffset}`
        : blocks[0]?.startIso ?? toIso(0),
      weekLabel: asString(raw['weekLabel'], ''),
      blocks: blocks.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso)),
      conflicts,
    },
  }
}

/** 检出未声明的时段重叠（同一日期内两块的区间相交且没有对应 conflict 声明）。 */
export function findUndeclaredOverlaps(
  schedule: WeekSchedule
): readonly { readonly dateIso: string; readonly a: string; readonly b: string }[] {
  const result: { dateIso: string; a: string; b: string }[] = []
  const byDate = new Map<string, ScheduleBlock[]>()
  for (const block of schedule.blocks) {
    const list = byDate.get(block.dateIso) ?? []
    list.push(block)
    byDate.set(block.dateIso, list)
  }
  for (const [dateIso, list] of byDate) {
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i]
        const b = list[j]
        if (!a || !b) continue
        const overlap = Date.parse(a.startIso) < Date.parse(b.endIso) && Date.parse(b.startIso) < Date.parse(a.endIso)
        if (!overlap) continue
        const declared = schedule.conflicts.some(
          (c) => c.blockIds.includes(a.blockId) && c.blockIds.includes(b.blockId)
        )
        if (!declared) result.push({ dateIso, a: a.blockId, b: b.blockId })
      }
    }
  }
  return result
}

/** 取某时刻之后（含）最近的一个日程块。 */
export function nextBlockAfter(schedule: WeekSchedule, atMs: number): ScheduleBlock | undefined {
  return schedule.blocks.find((block) => Date.parse(block.startIso) >= atMs)
}

/** 取某段时间内被日程块覆盖的总分钟数（用于"工时统计"与延误判断）。 */
export function scheduledMinutesBetween(
  schedule: WeekSchedule,
  fromMs: number,
  toMs: number,
  kindFilter?: string
): number {
  let total = 0
  for (const block of schedule.blocks) {
    if (kindFilter !== undefined && block.activityKind !== kindFilter) continue
    const start = Math.max(Date.parse(block.startIso), fromMs)
    const end = Math.min(Date.parse(block.endIso), toMs)
    if (end > start) total += Math.round((end - start) / 60_000)
  }
  return total
}

function fail(problems: readonly string[]): Result<never> {
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENT',
      message: `日程解析失败：${problems.slice(0, 5).join('；')}`,
      retryable: false,
      detail: { problemCount: problems.length },
    },
  }
}
