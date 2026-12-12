/**
 * 日记自动触发（2026-11-09）。
 *
 * ## 用户的要求（当时的原话）
 *
 * 「每天根据当天发生的事写一篇，400 字以内，文风按人设，按年月日收录，
 * txt 存到插件目录，抬头带时间/天气/第几天」
 *
 * 宿主的生活调度 tick 调用这组判定，正文由 `diary-writer.ts` 生成。
 *
 * ## 什么时候写
 *
 * ```
 * 太早   当天还没发生什么，写出来是空话
 * 太晚   跨过午夜就变成"昨天的日记"，而且她该睡了
 * ```
 *
 * 所以默认在**晚上 21:00–23:30** 之间的第一次调度时写。如果用户在那个
 * 时段关着电脑，那就不写 —— **不补写**。补写的日记是编的，没有意义。
 *
 * ## 为什么不做「错过就补」
 *
 * 日记的价值在于「那天真的发生了什么」。补写只能拿到记忆里残存的碎片，
 * 硬凑一篇 400 字，读起来会比空白更假。
 *
 * 所以：**错过了就是错过了**。面板上能手动补，但自动不补。
 *
 * ## 怎么判断"该写了"
 *
 * 不用 cron（宿主没给定时器），用**每次调度时检查**：
 * ```
 * 1. 现在是当天吗？之前的 pending 清掉
 * 2. 已经在 21:00–23:30 里了吗？
 * 3. 今天写过吗？
 * 4. 有素材吗（当天有生活事件或对话）？
 * 5. 都满足 → 写
 * ```
 *
 * 使用陪伴世界的时区；主机时区可以与其不同。
 */

/** 调度窗口。 */
export interface DiaryWindow {
  /** 几点开始可以考虑写（24 小时制）。 */
  readonly startHour: number;
  /** 几点之后不再写（跨午夜用 > 24 表示）。 */
  readonly endHour: number;
}

export const DEFAULT_DIARY_WINDOW: DiaryWindow = { startHour: 21, endHour: 23.5 }

/** 该不该写。 */
export type DiaryDecision =
  | { readonly kind: 'write'; readonly date: string; readonly reason: string }
  | { readonly kind: 'skip'; readonly reason: string }

export interface DiaryDecisionInput {
  /** 现在几点（epoch ms）。 */
  readonly nowMs: number
  readonly offsetMinutes?: number
  /** 今天已经写过的日期（`YYYY-MM-DD`），没写过给 `undefined`。 */
  readonly writtenDate?: string
  /** 当天有没有素材（生活事件条数 / 对话条数）。 */
  readonly materialCount: number
  /**
   * 最近一次写日记的时间（epoch ms）。
   *
   * 用来防"同一天写两次" —— 即使 `writtenDate` 因为某种原因没更新。
   */
  readonly lastWrittenAtMs?: number
  readonly window?: DiaryWindow
  /** 素材少于这个数就不写。默认 1。 */
  readonly minMaterial?: number
}

/** 本地日期（`YYYY-MM-DD`）。 */
export function localDateOf(epochMs: number, offsetMinutes?: number): string {
  if (offsetMinutes !== undefined) {
    return new Date(epochMs + offsetMinutes * 60_000).toISOString().slice(0, 10)
  }
  const date = new Date(epochMs)
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${String(year)}-${month}-${day}`
}

/** 当前是当天的第几小时（含小数）。 */
function minuteOf(epochMs: number, offsetMinutes?: number): number {
  if (offsetMinutes !== undefined) {
    const date = new Date(epochMs + offsetMinutes * 60_000)
    return date.getUTCHours() * 60 + date.getUTCMinutes()
  }
  const date = new Date(epochMs)
  return date.getHours() * 60 + date.getMinutes()
}

function formatMinute(minute: number): string {
  return `${Math.floor(minute / 60)}:${String(Math.round(minute % 60)).padStart(2, '0')}`
}

/**
 * 决定现在要不要写日记。
 *
 * 纯函数：不读时钟、不碰文件，全从参数来 —— 便于测试和补历史。
 */
export function decideDiary(input: DiaryDecisionInput): DiaryDecision {
  const window = input.window ?? DEFAULT_DIARY_WINDOW
  const minMaterial = Math.max(1, input.minMaterial ?? 1)
  const date = localDateOf(input.nowMs, input.offsetMinutes)

  /* ① 今天已经写过 */
  if (input.writtenDate === date) {
    return { kind: 'skip', reason: '今天写过了' }
  }

  /* ② 时间窗口 */
  const minute = minuteOf(input.nowMs, input.offsetMinutes)
  if (minute < window.startHour * 60) {
    return { kind: 'skip', reason: `还没到点（${formatMinute(window.startHour * 60)} 之后才写）` }
  }
  if (minute >= window.endHour * 60) {
    /*
     * 过了窗口 —— **不补写**。
     *
     * 补写的日记只能拿到记忆碎片，硬凑一篇会比空白更假。
     */
    return { kind: 'skip', reason: `已到 ${formatMinute(window.endHour * 60)}，今天不写了` }
  }

  /* ③ 有没有素材 */
  if (input.materialCount < minMaterial) {
    return { kind: 'skip', reason: '今天没什么可写的' }
  }

  /* ④ 同一天别写两次（防 writtenDate 没更新的情况） */
  if (input.lastWrittenAtMs !== undefined && localDateOf(input.lastWrittenAtMs, input.offsetMinutes) === date) {
    return { kind: 'skip', reason: '今天写过了（按上次写入时间判）' }
  }

  return {
    kind: 'write',
    date,
    reason: `${formatMinute(minute)}，素材 ${String(input.materialCount)} 条`,
  }
}

/**
 * 判断"这一轮结束后要不要顺手写日记"。
 *
 * 用途：在插件的 tick 里调一次 ——
 * 不额外开定时器，不占宿主资源。
 */
export function shouldWriteDiaryNow(input: {
  readonly nowMs: number
  readonly offsetMinutes?: number
  readonly writtenDate?: string
  readonly materialCount: number
  readonly lastWrittenAtMs?: number
  /** 两次检查之间至少隔多久（毫秒），防每轮都判一次。默认 10 分钟。 */
  readonly minIntervalMs?: number
  /** 上次检查的时间。 */
  readonly lastCheckedAtMs?: number
}): DiaryDecision {
  const minIntervalMs = Math.max(60_000, input.minIntervalMs ?? 10 * 60_000)
  if (
    input.lastCheckedAtMs !== undefined &&
    input.nowMs - input.lastCheckedAtMs < minIntervalMs
  ) {
    return { kind: 'skip', reason: '刚检查过，等一会儿再说' }
  }
  return decideDiary({
    nowMs: input.nowMs,
    ...(input.offsetMinutes === undefined ? {} : { offsetMinutes: input.offsetMinutes }),
    ...(input.writtenDate === undefined ? {} : { writtenDate: input.writtenDate }),
    materialCount: input.materialCount,
    ...(input.lastWrittenAtMs === undefined ? {} : { lastWrittenAtMs: input.lastWrittenAtMs }),
  })
}
