/**
 * 通用策略 · 有界延迟与忙碌判定
 *
 * 作用域：两类与"时机"有关的通用策略，放在 `core/policy` 而不是某个业务模块，
 * 因为对话、主动、分享都要用同一套口径：
 *
 * 1. **有界延迟**：延迟必须是**数字 + 上下界**，不是一个"很久"的形容词。
 *    没有数字，宿主只能自己猜多久，测试也无法断言。
 * 2. **忙碌判定**：忙碌是**礼貌问题不是安全问题**，所以读取失败时一律视为"不忙"（fail-open）——
 *    宁可多回一句，也不要因为一次日历读取失败把整轮对话静音。
 *
 * 两条硬规则（写进类型里，不靠注释约束）：
 * - **忙碌只影响"何时"，不影响"是否"**：本层的产物只有延后秒数与截止抬升，没有"闭嘴"这种字段；
 * - **延迟不得越过整轮截止**：`deadlineExtensionSeconds` 同时覆盖"本次延迟"和"延迟后再留一个静默窗口 + 1 秒"，
 *   且有全局上限，保证不会因为延迟把消息丢掉。
 *
 * 失败语义：不失败；参数越界按夹取处理并给出 `clamped: true`。
 * 超时行为：纯计算。
 */

/** 单次延迟的硬上限（秒）。与"整轮截止最多抬升"同一量级，超过这个数就该走异步而不是延迟。 */
export const MAX_DEFERRAL_SECONDS = 900

/** 延迟区间（秒）。`min === max === 0` 表示不延迟。 */
export interface DeferralSpan {
  readonly minSeconds: number
  readonly maxSeconds: number
}

/** 夹取结果。 */
export interface ClampedDeferral {
  readonly span: DeferralSpan
  /** 是否发生过夹取/交换（面板可提示"配置被夹到合法范围"）。 */
  readonly clamped: boolean
}

/**
 * 把任意输入夹到 `[0, 900]` 且 `min <= max`。
 *
 * 上下界写反时**交换**而不是报错：配置写反不该让整轮回复失败（与"坏配置回落默认"同口径）。
 */
export function clampDeferral(span: Partial<DeferralSpan> | undefined): ClampedDeferral {
  const rawMin = toNonNegative(span?.minSeconds)
  const rawMax = toNonNegative(span?.maxSeconds)
  const minSeconds = Math.min(rawMin, rawMax)
  const maxSeconds = Math.max(rawMin, rawMax)
  const span0: DeferralSpan = {
    minSeconds: Math.min(minSeconds, MAX_DEFERRAL_SECONDS),
    maxSeconds: Math.min(maxSeconds, MAX_DEFERRAL_SECONDS),
  }
  const clamped =
    span?.minSeconds === undefined ||
    span?.maxSeconds === undefined ||
    rawMin !== minSeconds ||
    rawMax !== maxSeconds ||
    maxSeconds > MAX_DEFERRAL_SECONDS ||
    minSeconds > maxSeconds
  return { span: span0, clamped }
}

function toNonNegative(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value < 0) return 0
  return Math.round(value)
}

/**
 * 为容纳一次延迟，整轮截止需要抬升的秒数。
 *
 * 组成：`延迟上界 + 静默窗口 + 1 秒余量`，这样"延迟结束 → 再静默一个窗口 → 才判定到期"的一定发生在截止之前，
 * 不会出现"延迟把消息拖过期"的丢消息。总长仍受 `MAX_DEFERRAL_SECONDS` 约束。
 */
export function deadlineExtensionSeconds(span: DeferralSpan, quietWindowSeconds = 5): number {
  const total = span.maxSeconds + Math.max(0, Math.round(quietWindowSeconds)) + 1
  return Math.min(MAX_DEFERRAL_SECONDS, total)
}

/* ------------------------------------------------------------------ */
/* 忙碌判定                                                            */
/* ------------------------------------------------------------------ */

/** 一次有界读取的结果（成功给条目，失败给原因）。 */
export type BoundedRead<T> =
  | { readonly ok: true; readonly items: readonly T[] }
  | { readonly ok: false; readonly reason: string }

/** 忙碌判定结果。 */
export interface BusyStatus {
  readonly busy: boolean
  /** 忙碌到什么时候（ISO）；`busy` 为 false 时缺省。 */
  readonly untilIso?: string
  /** 判定依据，便于诊断为什么"说它忙"。 */
  readonly reason: 'busy' | 'not-busy' | 'disabled' | 'read-failed' | 'unreadable-item'
}

/**
 * 由日程条目判定是否忙碌。
 *
 * @param read 有界读取结果。**失败一律视为不忙**（fail-open）：忙碌是礼貌不是安全，
 *             一次日历读取失败不该让整轮对话静音。
 * @param isBusyNow 条目是否覆盖当前时刻（调用方持有时间与条目结构的知识）
 * @param untilOf 取条目的结束时刻
 * @param enabled 总开关；关闭时直接 `disabled`
 */
export function evaluateBusy<T>(
  read: BoundedRead<T>,
  isBusyNow: (item: T) => boolean,
  untilOf: (item: T) => string | undefined,
  enabled = true
): BusyStatus {
  if (!enabled) return { busy: false, reason: 'disabled' }
  if (!read.ok) return { busy: false, reason: 'read-failed' }
  const matching = read.items.filter((item) => {
    try {
      return isBusyNow(item)
    } catch {
      return false // 单条损坏不影响整体判定
    }
  })
  if (matching.length === 0) {
    return { busy: false, reason: read.items.length === 0 ? 'not-busy' : 'not-busy' }
  }
  const untils = matching
    .map((item) => {
      try {
        return untilOf(item)
      } catch {
        return undefined
      }
    })
    .filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)))
  if (untils.length === 0) return { busy: true, reason: 'unreadable-item' }
  const latest = untils.sort((a, b) => Date.parse(b) - Date.parse(a))[0]
  return { busy: true, reason: 'busy', ...(latest === undefined ? {} : { untilIso: latest }) }
}
