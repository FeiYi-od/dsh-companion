/**
 * 生活层 · 时间工具
 *
 * 作用域：世界时钟与账本里的时间换算。**全部按 UTC 毫秒计算**，展示层再本地化——
 * 契约 `IsoTime` 规定 UTC、毫秒精度（common.ts），所以内部不做时区推断。
 *
 * 失败语义：`parseIso` 对不合格输入返回 `undefined`，调用方必须自己决定是拒绝还是回退，
 * 不允许静默用 `Date.now()` 顶替（那会让"时间未知"变成"时间是现在"）。
 * 超时行为：纯计算。
 */

/** 一分钟的毫秒数。 */
export const MINUTE_MS = 60_000

/** 一小时的毫秒数。 */
export const HOUR_MS = 60 * MINUTE_MS

/** 一天的毫秒数（不含夏令时调整，世界时钟不处理 DST）。 */
export const DAY_MS = 24 * HOUR_MS

/** 解析 ISO 时间戳为 epoch ms；不合法返回 `undefined`。 */
export function parseIso(value: string): number | undefined {
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

/** epoch ms 转契约要求的 UTC ISO 字符串（毫秒精度）。 */
export function toIso(ms: number): string {
  return new Date(ms).toISOString()
}

/** 加分钟，返回新 epoch ms。 */
export function addMinutes(ms: number, minutes: number): number {
  return ms + minutes * MINUTE_MS
}

/** 两个时刻相差的分钟数（可正可负，四舍五入到整分）。 */
export function diffMinutes(fromMs: number, toMs: number): number {
  return Math.round((toMs - fromMs) / MINUTE_MS)
}

/** 解析 `HH:MM` 为当日分钟数；不合法返回 `undefined`。 */
export function parseClock(value: string): number | undefined {
  const match = /^([0-2][0-9]):([0-5][0-9])$/.exec(value)
  if (!match) return undefined
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23) return undefined
  return hour * 60 + minute
}

/** 取某时刻当日的 UTC 分钟数（0–1439）。 */
export function minuteOfDay(ms: number): number {
  const date = new Date(ms)
  return date.getUTCHours() * 60 + date.getUTCMinutes()
}

/** 判断某时刻是否落在 `[fromMinuteOfDay, toMinuteOfDay)` 区间内（支持跨零点）。 */
export function isWithinDailyWindow(ms: number, fromMinuteOfDay: number, toMinuteOfDay: number): boolean {
  const now = minuteOfDay(ms)
  if (fromMinuteOfDay <= toMinuteOfDay) return now >= fromMinuteOfDay && now < toMinuteOfDay
  return now >= fromMinuteOfDay || now < toMinuteOfDay
}

/**
 * 解析 `+08:00` / `-05:30` 形式的偏移量为分钟数。
 *
 * 为什么必须显式传：世界时钟统一存 UTC，但"几点开门""几点睡觉"是世界**本地**概念。
 * 靠系统时区推断会让同一份样例在不同机器上跑出不同结果。
 */
export function parseUtcOffset(value: string): number {
  const match = /^([+-])([0-2][0-9]):([0-5][0-9])$/.exec(value)
  if (!match) return 0
  const sign = match[1] === '-' ? -1 : 1
  return sign * (Number(match[2]) * 60 + Number(match[3]))
}

/** 把 epoch ms 折算到给定偏移下的"本地日内分钟数"（0–1439）。 */
export function localMinuteOfDay(ms: number, offsetMinutes: number): number {
  const shifted = ms + offsetMinutes * MINUTE_MS
  const date = new Date(shifted)
  return date.getUTCHours() * 60 + date.getUTCMinutes()
}

/** 把 epoch ms 折算到给定偏移下的本地星期（0=周一）。 */
export function localWeekday(ms: number, offsetMinutes: number): number {
  const date = new Date(ms + offsetMinutes * MINUTE_MS)
  return (date.getUTCDay() + 6) % 7
}

/** 相对于 `anchor` 的日内分钟偏移（用于把"周几加时刻"折成绝对时间）。 */
export function startOfUtcDay(ms: number): number {
  const date = new Date(ms)
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate())
}
