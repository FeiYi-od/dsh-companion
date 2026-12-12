/**
 * 记忆核心 · 时间转换
 *
 * 约定（写死，别在两处各写一份）：
 * - **持久层**用 `epoch milliseconds`（INTEGER）：比较快、无时区歧义、索引友好；
 * - **契约层**用 `IsoTime`（RFC3339 字符串，`contracts/common.ts`）：JSON 往返安全；
 * - 边界只有本文件一处做转换。
 *
 * 失败语义：非法时间字符串返回 `undefined`（由调用方决定是 `INVALID_ARGUMENT` 还是按缺省处理），
 * 不抛错、不静默 `Date.now()` 兜底 —— 静默兜底会把"用户写的 2026-13-40"变成"现在"，污染时间线。
 */

/** 毫秒时间戳别名，避免各处写裸 number。 */
export type EpochMs = number

/** RFC3339 → epoch ms；非法输入返回 `undefined`。 */
export function isoToMs(iso: string): EpochMs | undefined {
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 必填时间：非法即抛。
 *
 * 用于"契约上必填、缺失即为调用方 bug"的位置（`recordedAt` / `now` 等）。
 */
export function requireIsoToMs(iso: string, field: string): EpochMs {
  const ms = isoToMs(iso)
  if (ms === undefined) {
    throw new TypeError(`invalid ISO time for ${field}: ${JSON.stringify(iso)}`)
  }
  return ms
}

/** epoch ms → RFC3339（UTC，毫秒精度）。 */
export function msToIso(ms: EpochMs): string {
  return new Date(ms).toISOString()
}

/** 可空版本：`null`/`undefined`/非法 → `undefined`。 */
export function msToIsoOrUndefined(ms: number | null | undefined): string | undefined {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return undefined
  return new Date(ms).toISOString()
}

/** 一天的毫秒数（衰减计算用）。 */
export const MS_PER_DAY = 86_400_000

/**
 * 距锚点的天数。
 *
 * @param anchorMs 衰减锚点（`last_recalled_at ?? occurred_at ?? recorded_at`）。
 * @param nowMs 评估时刻。
 * @returns 非负天数；锚点在未来的情况按 0 处理（未来承诺不该被"负衰减"加成）。
 */
export function ageInDays(anchorMs: number, nowMs: number): number {
  const delta = nowMs - anchorMs
  return delta > 0 ? delta / MS_PER_DAY : 0
}
