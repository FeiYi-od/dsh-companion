/**
 * 世界层 · 空间与前置条件
 *
 * 作用域：地点可达性、开放时段判定、活动前置条件求值（§08.3、§08.7）。
 * 关键约束：**地点移动与活动耗时是硬约束**，不是叙事装饰——不可达就不许开始，超时就只能失败或取消。
 *
 * 失败语义：本模块不抛异常，全部用返回值表达"能不能"；调用方（生活引擎）负责把它翻译成
 * 活动的 `planned` / `failed` 状态与 `outcome.reason`。
 * 超时行为：纯计算，无 IO。
 */
import { localMinuteOfDay, localWeekday } from '../../core/life/time.ts'
import type { Place, WorldModel } from './world-model.ts'

/** 前置条件求值结果。 */
export interface PreconditionResult {
  /**
   * 是否可以开始。
   *
   * 只有**机器可判定的条件失败**才会阻止开始（`unmet` 非空）。无法机器判定的条件（自由文本、
   * 缺失的环境读数）进 `unverified`：它们不阻塞，但必须显式登记，**不许当成已满足**——
   * 这是 §08.12「缺失不编造」与"世界还得能跑"之间的分界。
   */
  readonly ok: boolean
  /** 确定不满足的条件（阻塞）。 */
  readonly unmet: readonly string[]
  /** 无法判定的条件（不阻塞，但要登记，不许声称已验证）。 */
  readonly unverified: readonly string[]
}

/** 一天中的分钟数。 */
export const MINUTES_PER_DAY = 24 * 60

/**
 * 把 epoch ms 转成"从周一 0 点起的周内分钟数"。
 *
 * @param offsetMinutes 世界本地时区偏移（分钟）；不传按 UTC 处理
 */
export function weeklyMinuteOf(atMs: number, offsetMinutes = 0): number {
  return localWeekday(atMs, offsetMinutes) * MINUTES_PER_DAY + localMinuteOfDay(atMs, offsetMinutes)
}

/** 判断某时刻地点是否开放。时间按 UTC 计算（世界时钟统一用 UTC，展示层再本地化）。 */
export function isOpenAt(place: Place, atMs: number, offsetMinutes = 0): boolean {
  const weekMin = weeklyMinuteOf(atMs, offsetMinutes)
  const dayIndex = Math.floor(weekMin / MINUTES_PER_DAY)
  const minuteOfDay = weekMin % MINUTES_PER_DAY
  for (const window of place.openWindows) {
    if (window.dayStart === 0 && window.dayEnd === 6 && window.fromMin === 0) {
      return true // all-day
    }
    if (dayIndex < window.dayStart || dayIndex > window.dayEnd) continue
    if (minuteOfDay >= window.fromMin && minuteOfDay <= window.toMin) return true
  }
  return false
}

/**
 * 从居所到某地点的通行时间（分钟）。
 *
 * 说明：世界书只登记"从居所出发"的通行时间。从别处出发时按三角绕行估算（两段相加的一半），
 * 这是一个**显式建模的近似**，写在这里而不是散落在业务代码里，便于日后替换成真实空间图。
 */
export function travelMinutesFrom(model: WorldModel, fromPlaceId: string, toPlaceId: string): number {
  if (fromPlaceId === toPlaceId) return 0
  const home = model.places.get(model.homePlaceId)
  const from = model.places.get(fromPlaceId)
  const to = model.places.get(toPlaceId)
  if (!to) return Number.POSITIVE_INFINITY
  if (!from) return to.travelMinFromHome
  if (from.placeId === model.homePlaceId) return to.travelMinFromHome
  const baseline = home?.travelMinFromHome ?? 0
  return Math.max(5, Math.round((from.travelMinFromHome + to.travelMinFromHome - baseline) / 2))
}

/** 单个前置条件。
 *
 * 支持的形式（世界/人设里能写得出来、也能机器判定）：
 * - `humidity:50±5`：交给调用方提供的环境读数判定
 * - `energy>=40`：精力阈值
 * - `place-open`：目标地点在计划时刻开放
 * - `reachable-in:30`：通行时间不超过 30 分钟
 * - 其它自由文本：**不可机器判定**，记入 `unmet` 的 `unverifiable` 而不是假装满足
 */
export interface PreconditionContext {
  readonly model: WorldModel
  readonly atMs: number
  readonly placeId: string
  readonly fromPlaceId: string
  readonly energy: number
  /** 世界本地时区偏移（分钟）。 */
  readonly utcOffsetMinutes?: number
  /** 已验证的环境读数；缺省表示未知（§08.12：缺失时不编造）。 */
  readonly humidity?: number
}

export function evaluatePreconditions(
  preconditions: readonly string[],
  ctx: PreconditionContext
): PreconditionResult {
  const unmet: string[] = []
  const unverified: string[] = []
  for (const raw of preconditions) {
    const cond = raw.trim()
    if (cond === '' || cond === '无') continue

    if (cond === 'place-open') {
      const place = ctx.model.places.get(ctx.placeId)
      if (!place || !isOpenAt(place, ctx.atMs, ctx.utcOffsetMinutes ?? 0))
        unmet.push(`${cond}：${ctx.placeId} 此刻不开放`)
      continue
    }

    const energyMatch = /^energy>=(\d+)$/.exec(cond)
    if (energyMatch) {
      const threshold = Number(energyMatch[1])
      if (ctx.energy < threshold) unmet.push(`${cond}：当前精力 ${ctx.energy}`)
      continue
    }

    const reachMatch = /^reachable-in:(\d+)$/.exec(cond)
    if (reachMatch) {
      const limit = Number(reachMatch[1])
      const need = travelMinutesFrom(ctx.model, ctx.fromPlaceId, ctx.placeId)
      if (need > limit) unmet.push(`${cond}：需 ${need} 分钟`)
      continue
    }

    const humidityMatch = /^humidity:(\d+)(?:±(\d+))?$/.exec(cond)
    if (humidityMatch) {
      const target = Number(humidityMatch[1])
      const tolerance = humidityMatch[2] ? Number(humidityMatch[2]) : 0
      if (ctx.humidity === undefined) {
        // 环境读数未知：不臆测为满足，也不假称已核验——登记为 unverified
        unverified.push(`${cond}：环境读数未知（unknown-external）`)
      } else if (Math.abs(ctx.humidity - target) > tolerance) {
        unmet.push(`${cond}：实际湿度 ${ctx.humidity}`)
      }
      continue
    }

    // 自由文本条件（"师父周三在"这类）无法机器判定：登记为 unverified，不当成满足也不阻塞
    unverified.push(`${cond}：无法机器判定，需人工/世界事件确认`)
  }
  return { ok: unmet.length === 0, unmet, unverified }
}
