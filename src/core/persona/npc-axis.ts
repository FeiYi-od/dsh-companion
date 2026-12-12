/**
 * NPC 关系轴（2026-11-09）。
 *
 * ## 三套字段的由来
 *
 * 这个项目里 NPC 的亲密度在三个地方出现过，形状各不相同：
 * ```
 * ① worldbook.npcNetwork[].relationshipAxis.{closeness,tension,trend}
 *    ← 真实数据用的是这套，量纲 0-5
 * ② WorldActor.{closeness,tension,trend}
 *    ← 日程生成器读这套，量纲 0-100
 * ③ persona.NpcDynamicFields.{intimacy,contactFrequency,relationState}
 *    ← 面板编辑用，量纲 0-100
 * ```
 * 三套并存的结果是**没有一处真正读写它** —— 面板改了不生效，生成器读了也不对。
 *
 * ## 这一层怎么解决
 *
 * ```
 * 对外统一 0-100（和 ② ③ 一致，也和项目里其它所有百分比字段一致）
 * 对内读写时按需在 0-5 ↔ 0-100 之间转换
 * ```
 * 0-5 是**存储格式**（用户手写 JSON 时 5 比 87 好写），
 * 0-100 是**计算格式**（和精力、热度、进度同一套刻度）。
 *
 * ## 为什么 trend 要单独算
 *
 * 数据里存着 `trend: 'drifting'`，但如果没人更新它，它就永远是写入时那个值 ——
 * 半年后仍然显示"在疏远"，而实际上可能早就和好了。
 * 所以 `trend` 应该**从最近的变化推**，而不是当独立字段维护。
 * 这里保留读取（用户手填的初值有意义），但结算时会用推算值覆盖。
 */

/** 存储用的量纲上限（`relationshipAxis.closeness` 是 0-5）。 */
export const STORED_AXIS_MAX = 5

/** 内部计算用的量纲上限。 */
export const INTERNAL_AXIS_MAX = 100

/** 原数据用的量纲。写回时必须用同一套，否则会改坏用户数据。 */
export type AxisScale = 'stored-5' | 'percent'

/** 一个 NPC 的关系轴。 */
export interface NpcAxis {
  /** 亲近度 0-100（内部格式）。 */
  readonly closeness: number
  /** 张力 0-100。越高越容易起摩擦。 */
  readonly tension: number
  readonly trend: NpcTrend
  /**
   * 原数据是哪种量纲。
   *
   * **必须记下来**：同样是 `45`，在 0-5 格式里是 225%（越界），
   * 在百分比格式里就是 45%。不记的话写回时无从判断该乘 20 还是原样写 ——
   * 而猜错的后果是把用户手写的 0-100 值改成 0-5（`45 → 2.25`），数据就毁了。
   */
  readonly scale: AxisScale
}

/** 关系的走向。 */
export type NpcTrend = 'improving' | 'stable' | 'drifting' | 'strained'

export const NPC_TRENDS: readonly NpcTrend[] = ['improving', 'stable', 'drifting', 'strained']

/**
 * 0-5 → 0-100。
 *
 * 认 `closeness: 87` 这种已经是百分比的值（有些用户会直接写 0-100），
 * 判据是**超过 5 就当成已是百分比**。这个启发式不完美，但比"统一乘 20"
 * 把 87 变成 1740 再夹到 100 要好 —— 至少 87 还是 87。
 */
export function toInternal(value: unknown, fallback = 50): { readonly value: number; readonly scale: AxisScale } {
  if (typeof value !== 'number' || !Number.isFinite(value)) return { value: fallback, scale: 'stored-5' }
  /* 超过 5 就当成已经是百分比了（0-5 格式里不可能出现 6） */
  if (value > STORED_AXIS_MAX) {
    return { value: Math.min(INTERNAL_AXIS_MAX, Math.max(0, value)), scale: 'percent' }
  }
  return {
    value: Math.min(INTERNAL_AXIS_MAX, Math.max(0, value * (INTERNAL_AXIS_MAX / STORED_AXIS_MAX))),
    scale: 'stored-5',
  }
}

/**
 * 0-100 → 原量纲（写回存储时用）。
 *
 * 按 `axis.scale` 还原，不猜 —— 见 `AxisScale` 的注释。
 */
export function toStored(value: number, scale: AxisScale = 'stored-5'): number {
  const clamped = Math.min(INTERNAL_AXIS_MAX, Math.max(0, value))
  if (scale === 'percent') return Math.round(clamped * 10) / 10
  return Math.round((clamped / (INTERNAL_AXIS_MAX / STORED_AXIS_MAX)) * 100) / 100
}

/** 认 trend；认不出给 `stable`（不猜"在变好"）。 */
export function normalizeTrend(value: unknown): NpcTrend {
  return typeof value === 'string' && (NPC_TRENDS as readonly string[]).includes(value)
    ? (value as NpcTrend)
    : 'stable'
}

/**
 * 从 `npcNetwork` 的一个条目里读关系轴。
 *
 * 两种形状都认：
 * ```
 * { relationshipAxis: { closeness, tension, trend } }   ← 真实数据
 * { closeness, tension, trend }                          ← 扁平写法
 * ```
 * 都没有时给中性值 —— **不猜**。`closeness` 缺失时用 50（"普通熟人"），
 * 比用 100（"至亲"）或 0（"陌生人"）都安全。
 */
export function npcAxisOf(entry: Record<string, unknown>): NpcAxis {
  const axis =
    typeof entry['relationshipAxis'] === 'object' && entry['relationshipAxis'] !== null
      ? (entry['relationshipAxis'] as Record<string, unknown>)
      : entry

  const closeness = toInternal(axis['closeness'], 50)
  const tension = toInternal(axis['tension'], 20)
  return {
    closeness: closeness.value,
    tension: tension.value,
    trend: normalizeTrend(axis['trend']),
    /*
     * 两个字段量纲不一致时以 closeness 为准 —— 亲近度是主字段，
     * 张力通常是同一个作者一起写的，不会混用。
     */
    scale: closeness.scale,
  }
}

/* ── 结算 ───────────────────────────────────────────────────────────────── */

/** 一天里对这个 NPC 的接触。 */
export interface NpcContact {
  readonly npcId: string
  /** 今天在同一个地点待了多久（分钟）。0 表示没碰到。 */
  readonly minutes: number
  /** 这天有没有起摩擦（日程块失败 / 冲突）。 */
  readonly friction?: boolean
}

/** 结算参数（调这个就能改"关系变化有多快"）。 */
export interface NpcSettleOptions {
  /** 每 60 分钟相处涨多少亲近度（默认 0.4，0-100 刻度）。 */
  readonly closenessPerHour?: number
  /** 相处时张力每天自然消解多少（默认 0.8）。 */
  readonly tensionRelief?: number
  /** 完全没见时亲近度掉多少（默认 0.3）。 */
  readonly neglectDecay?: number
  /** 起摩擦时张力涨多少（默认 6）。 */
  readonly frictionTension?: number
}

const DEFAULT_SETTLE: Required<NpcSettleOptions> = {
  closenessPerHour: 0.4,
  tensionRelief: 0.8,
  neglectDecay: 0.3,
  frictionTension: 6,
}

/**
 * 结算一天里某个 NPC 的关系变化。
 *
 * 规则刻意**慢**：满打满算相处 8 小时也只涨 3.2 点亲近度。
 * 理由和爱好热度一样 —— 关系该以"月"为单位变化，一天就变 20 点的话，
 * 用户一周不看就发现她跟所有人都是挚友或仇人了，那不是真实感是失控。
 */
export function settleNpcAxis(
  axis: NpcAxis,
  contact: NpcContact,
  options: NpcSettleOptions = {},
): { readonly next: NpcAxis; readonly because: string } {
  const config = { ...DEFAULT_SETTLE, ...options }
  const met = contact.minutes > 0

  let closeness = axis.closeness
  let tension = axis.tension
  const reasons: string[] = []

  if (met) {
    closeness = Math.min(INTERNAL_AXIS_MAX, closeness + config.closenessPerHour * (contact.minutes / 60))
    /* 见面会消解张力 —— 但只在没起摩擦的时候 */
    if (contact.friction !== true) {
      tension = Math.max(0, tension - config.tensionRelief)
    }
    reasons.push(`见了 ${String(Math.round(contact.minutes))} 分钟`)
  } else {
    closeness = Math.max(0, closeness - config.neglectDecay)
    reasons.push('没见')
  }

  if (contact.friction === true) {
    tension = Math.min(INTERNAL_AXIS_MAX, tension + config.frictionTension)
    reasons.push('起了摩擦')
  }

  const trend = trendOf(axis, { closeness, tension, trend: axis.trend, scale: axis.scale })

  return {
    next: { closeness, tension, trend, scale: axis.scale },
    because: reasons.join('，'),
  }
}

/**
 * 从变化推出 trend。
 *
 * 阈值刻意宽（±2 点）：一天之内的细微波动不该改变"在变好/在疏远"的判断，
 * 那应该反映**一段时间**的走向。
 */
export function trendOf(before: NpcAxis, after: NpcAxis): NpcTrend {
  /*
   * 先看绝对张力 ——「张力高」比「张力在涨」是更具体的状态描述。
   *
   * 顺序反了会怎样：张力从 20 飙到 75 时 `delta` 是 -27.5，先命中 `drifting`，
   * 于是 `strained` 那条分支永远走不到。一个 75 张力的关系说成"在疏远"没错，
   * 但"绷着"更准 —— 疏远是走向，绷着是状态。
   */
  if (after.tension >= 70) return 'strained'

  let delta = 0
  /* 亲近度变化为主，张力变化为辅（张力涨同样是坏消息） */
  delta += after.closeness - before.closeness
  delta -= (after.tension - before.tension) * 0.5

  if (delta > 2) return 'improving'
  if (delta < -2) return 'drifting'
  return before.trend
}

/* ── 给日程生成器用 ─────────────────────────────────────────────────────── */

/**
 * 某个 NPC 的"想见面程度"（0-2，1.0 是中性）。
 *
 * 日程生成器用它调制社交概率：亲近度高、张力低 → 更可能安排见面。
 * 和 `scheduleBias` 的权重同一套刻度，可以直接相乘。
 *
 * ```
 * closeness 100, tension 0   → 1.8（很想见）
 * closeness 50,  tension 20  → 1.0（中性）
 * closeness 10,  tension 80  → 0.4（不想见）
 * ```
 */
export function meetDesireOf(axis: NpcAxis): number {
  const pull = (axis.closeness - 50) / 50
  const push = (axis.tension - 20) / 80
  const raw = 1 + pull * 0.8 - push * 0.6
  return Math.min(1.8, Math.max(0.4, raw))
}

/**
 * 从「已经是百分比」的关系数据造轴。
 *
 * 用于 `WorldActor`（`closeness` / `tension` 明确是 0-100）——
 * **不能走 `npcAxisOf`**：那条路会把 `closeness: 5` 当成 0-5 格式转成 100，
 * 而 `WorldActor` 里的 5 意思是「很疏远」。两套数据源的量纲不同，混用会得到
 * 完全相反的关系判断。
 */
export function percentAxisOf(input: {
  readonly closeness?: unknown
  readonly tension?: unknown
  readonly trend?: unknown
}): NpcAxis {
  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value)
      ? Math.min(INTERNAL_AXIS_MAX, Math.max(0, value))
      : fallback
  return {
    closeness: num(input.closeness, 50),
    tension: num(input.tension, 20),
    trend: normalizeTrend(input.trend),
    scale: 'percent',
  }
}
