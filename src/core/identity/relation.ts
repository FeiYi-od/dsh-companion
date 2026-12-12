/**
 * 关系与好感度（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「后台标记人物关系，只能设置一个主人，其他好感度最高也只能是朋友，
 * 最低是拉黑，好感度模块模仿 astrbot_plugin_private_companion 的做法，
 * 而且要实现多平台识别（就是理解不同平台的账号归属同一个人，
 * 好感度和记忆共享）」
 *
 * ## 多平台识别已经在了
 *
 * `Contact.identities` 就是「一个联系人挂多个平台识别键」，
 * `ContactStore.link()` / `split()` 是显式的跨平台合并。所以
 * 「不同平台的账号归属同一个人」这件事**不用重做** —— 好感度和记忆
 * 挂在 `contactId` 上，多平台天然共享。
 *
 * 本文件补的是**关系等级 + 好感度**，以及三条硬约束。
 *
 * ## 三条硬约束
 *
 * ```
 * ① 只能一个主人      第二个想设 owner 的直接失败
 * ② 非主人封顶朋友    friend 档好感度最高 80，冲不到 100
 * ③ 最低拉黑          blocked 档好感度归零，且不再主动找她
 * ```
 *
 * ## 为什么上限要按等级 clamp，而不是"自由涨"
 *
 * 因为好感度是**关系的温度**，不是积分。一个熟人涨到 100 分却没升级关系，
 * 那 100 分就没有意义 —— 用户会觉得「都这么高了怎么还把我当熟人」。
 *
 * 所以设计成**双闸门**：
 * ```
 * 好感度涨到当前等级上限     → 不再涨，等她升级关系
 * 升级关系（如 friend）       → 上限抬高，可以继续涨
 * ```
 * 这样「升级」才是一个有意义的动作，而不是自动发生的。
 *
 * ## 好感度怎么变
 *
 * 见 `adjustFavorability()`：模型可以通过工具加减，但**永远被 clamp**。
 * 她不能自己把谁设成主人 —— 那是用户在后台做的决定。
 */

/** 关系等级（从高到低）。 */
export const RELATION_TIERS = ['owner', 'friend', 'acquaintance', 'stranger', 'blocked'] as const
export type RelationTier = (typeof RELATION_TIERS)[number]

/** 等级的中文标签（面板用）。 */
export const TIER_LABELS: Readonly<Record<RelationTier, string>> = {
  owner: '主人',
  friend: '朋友',
  acquaintance: '熟人',
  stranger: '陌生人',
  blocked: '拉黑',
}

/**
 * 每个等级的好感度上限。
 *
 * **`friend` 是 80 不是 100** —— 用户明确要求「其他好感度最高也只能是朋友」。
 * 100 只留给主人那一个位置。
 */
export const TIER_CEILING: Readonly<Record<RelationTier, number>> = {
  owner: 100,
  friend: 80,
  acquaintance: 55,
  stranger: 30,
  blocked: 0,
}

/** 各等级的起始好感度（新建联系人 / 改等级时的基准）。 */
export const TIER_BASELINE: Readonly<Record<RelationTier, number>> = {
  owner: 60,
  friend: 50,
  acquaintance: 30,
  stranger: 15,
  blocked: 0,
}

/** 好感度范围。 */
export const FAVORABILITY_MIN = 0
export const FAVORABILITY_MAX = 100

/** 默认等级：陌生人。 */
export const DEFAULT_RELATION_TIER: RelationTier = 'stranger'

const isTier = (value: unknown): value is RelationTier =>
  typeof value === 'string' && (RELATION_TIERS as readonly string[]).includes(value)

/** 宽松解析等级；认不出退回 `stranger`。 */
export function normalizeTier(value: unknown): RelationTier {
  return isTier(value) ? value : DEFAULT_RELATION_TIER
}

/** 把好感度夹进该等级允许的范围。 */
export function clampFavorability(value: unknown, tier: RelationTier): number {
  const raw = typeof value === 'number' && Number.isFinite(value) ? value : TIER_BASELINE[tier]
  const ceiling = TIER_CEILING[tier]
  if (ceiling === 0) return FAVORABILITY_MIN
  return Math.min(ceiling, Math.max(FAVORABILITY_MIN, Math.round(raw)))
}

/** 关系是否"亲近"（可以主动找她、可以分享生活细节）。 */
export function isCloseTier(tier: RelationTier): boolean {
  return tier === 'owner' || tier === 'friend'
}

/** 关系是否被拉黑（不再主动联系、不记新记忆）。 */
export function isBlockedTier(tier: RelationTier): boolean {
  return tier === 'blocked'
}

/**
 * 好感度变化的一条记录。
 *
 * 记下来是为了让「她为什么对这个人这么好」有据可查 ——
 * 只存一个数字的话，用户看到 78 分不知道是怎么来的。
 */
export interface FavorabilityChange {
  readonly at: string
  /** 变化量（正负）。 */
  readonly delta: number
  /** 变化前后的值。 */
  readonly from: number
  readonly to: number
  /** 原因（一句话）。 */
  readonly reason?: string
  /** 谁改的（`user` / `bot`）。 */
  readonly by: 'user' | 'bot'
}

/**
 * 常见的好感度变化量（给模型一个参考刻度）。
 *
 * 写死几个常量是为了让「+1」和「+5」之间有稳定的语义 ——
 * 否则模型今天给 +1 明天给 +10，好感度就失真了。
 */
export const FAVORABILITY_DELTAS = {
  /** 普通聊天。 */
  chat: 1,
  /** 分享了私人的事。 */
  share: 2,
  /** 帮了她 / 解决了她的问题。 */
  help: 3,
  /** 记住她说过的细节。 */
  remember: 2,
  /** 长时间没联系（每天）。 */
  neglect: -1,
  /** 冒犯 / 骂人。 */
  offend: -5,
  /** 说了伤人的话。 */
  hurt: -8,
  /** 纪念日 / 特别的日子。 */
  anniversary: 5,
} as const

/**
 * 校验「设成主人」是否允许。
 *
 * 返回 `undefined` 表示允许；返回字符串是拒绝原因。
 *
 * ## 为什么允许「把当前主人再设一次」
 *
 * 因为幂等。用户点两次保存不该报错。
 */
export function checkOwnerUnique(input: {
  readonly nextOwnerId: string
  readonly currentOwnerId: string | undefined
}): string | undefined {
  if (input.currentOwnerId === undefined) return undefined
  if (input.currentOwnerId === input.nextOwnerId) return undefined
  return `已经有一个主人了（${input.currentOwnerId}）。要换主人，先把原来那个改掉`
}

/**
 * 好感度的一次调整（纯函数，不碰存储）。
 *
 * 返回夹紧后的新值 + 是否被上限截住。
 */
export function applyFavorabilityChange(input: {
  readonly current: number
  readonly tier: RelationTier
  readonly delta: number
}): { readonly next: number; readonly clamped: boolean; readonly actualDelta: number } {
  const before = clampFavorability(input.current, input.tier)
  const desired = before + input.delta
  const next = clampFavorability(desired, input.tier)
  return {
    next,
    clamped: next !== Math.round(desired),
    actualDelta: next - before,
  }
}


/* ── 进 prompt 的渲染（2026-11-09）────────────────────────────────────────── */

/** 渲染进 prompt 需要的材料。 */
export interface RelationForPrompt {
  readonly displayName: string
  readonly tier: RelationTier
  readonly favorability: number
  /** 是不是当前对话对象（"你正在和这个人说话"）。 */
  readonly isCurrent?: boolean
}

/**
 * 每个等级配一句**行为指令**。
 *
 * 为什么不直接用数字当主体：「好感 80」对模型没有语义，它不知道该
 * 热情到什么程度。「可以撒娇、可以说真心话」才是可执行的。
 *
 * 数字只作补充 —— 而且只在小括号里，避免模型把它当成"进度条要冲满"。
 */
const TIER_BEHAVIOR: Readonly<Record<RelationTier, string>> = {
  owner: '这是你最亲近的人。可以撒娇、可以说真心话、可以抱怨，不用端着。他让你做的事优先。',
  friend: '这是你愿意主动搭理的人。语气放松，可以开玩笑，可以分享自己的事，但保留一点分寸。',
  acquaintance: '这是认识但不算熟的人。礼貌、友好、不冷淡，但不要主动分享私事，也不要太热络。',
  stranger: '这是不熟的人。客气但保持距离，不要掏心窝子，不要主动找他聊。',
  blocked: '这个人被拉黑了。冷淡、简短、不主动、不分享任何私事。他说话可以敷衍地应一声就结束。',
}

/**
 * 渲染一段关系说明，接在人设后面。
 *
 * `current` 是**当前对话对象**，`others` 是记忆里其他有分量的人（最多 6 个）。
 */
export function renderRelationPrompt(input: {
  readonly current?: RelationForPrompt
  readonly others?: readonly RelationForPrompt[]
}): string {
  const lines: string[] = []
  const current = input.current

  if (current !== undefined) {
    const tier = current.tier
    lines.push('【你现在在和谁说话】')
    lines.push(
      `${current.displayName}（${TIER_LABELS[tier]}，好感 ${String(current.favorability)}/${String(TIER_CEILING[tier])}）`,
    )
    lines.push('')
    lines.push(TIER_BEHAVIOR[tier])
    if (tier !== 'owner' && tier !== 'blocked' && current.favorability >= TIER_CEILING[tier]) {
      lines.push('（好感已经到当前关系的上限了 —— 再亲近需要关系本身变化，不是靠聊得多。）')
    }
  }

  const others = (input.others ?? []).filter((item) => item.isCurrent !== true).slice(0, 6)
  if (others.length > 0) {
    if (lines.length > 0) lines.push('')
    lines.push('【你记得的其他人】')
    for (const item of others) {
      lines.push(`- ${item.displayName}：${TIER_LABELS[item.tier]}（好感 ${String(item.favorability)}）`)
    }
  }

  return lines.join('\n')
}


/* ── 自然衰减（2026-11-09）────────────────────────────────────────────── */

/**
 * 好感度衰减的参数。
 *
 * ## 为什么要有衰减
 *
 * 只涨不跌的好感度是积分，不是关系。真实的关系**会淡** ——
 * 半年没联系的人，再见面时不会还跟以前一样熟。
 *
 * ## 怎么衰减
 *
 * ```
 * 主人      不衰减（那是最亲近的人，不该因为几天没聊就掉）
 * 朋友      每 7 天没互动 -1
 * 熟人      每 5 天没互动 -1
 * 陌生人    每 3 天没互动 -1
 * 拉黑      恒为 0，不参与
 * ```
 *
 * 上限：**每个等级最多掉到该等级的基准值**。朋友掉到 50（基准）就不再掉 ——
 * 关系本身没变，只是热度退了。要再掉就得关系降级。
 */
export const DECAY_RULES: Readonly<Record<RelationTier, { readonly daysPerPoint: number; readonly floor: number }>> = {
  /* `daysPerPoint: 0` = 不衰减 */
  owner: { daysPerPoint: 0, floor: 100 },
  friend: { daysPerPoint: 7, floor: 50 },
  acquaintance: { daysPerPoint: 5, floor: 30 },
  stranger: { daysPerPoint: 3, floor: 15 },
  blocked: { daysPerPoint: 0, floor: 0 },
}

/**
 * 算一次衰减。
 *
 * 纯函数。返回该减多少、减完是多少。
 *
 * `lastInteractionAtMs` 是最后一次互动的时刻 —— 距离现在多少天决定衰减量。
 */
export function computeDecay(input: {
  readonly tier: RelationTier
  readonly favorability: number
  readonly lastInteractionAtMs: number
  readonly nowMs: number
}): { readonly decayed: number; readonly next: number; readonly reason: string } {
  const rule = DECAY_RULES[input.tier]
  const current = clampFavorability(input.favorability, input.tier)

  /* 不衰减的等级 */
  if (rule.daysPerPoint <= 0) {
    return { decayed: 0, next: current, reason: input.tier === 'owner' ? '主人不衰减' : '拉黑恒为 0' }
  }

  const days = Math.floor((input.nowMs - input.lastInteractionAtMs) / 86_400_000)
  if (days < rule.daysPerPoint) {
    return { decayed: 0, next: current, reason: `才 ${String(days)} 天没聊，还没到衰减线` }
  }

  /* 已经在地板上了 */
  if (current <= rule.floor) {
    return { decayed: 0, next: current, reason: `已经到 ${String(rule.floor)}（该等级的基准），不再掉` }
  }

  const points = Math.floor(days / rule.daysPerPoint)
  const next = Math.max(rule.floor, current - points)
  return {
    decayed: current - next,
    next,
    reason: `${String(days)} 天没互动，-${String(current - next)}（地板 ${String(rule.floor)}）`,
  }
}

/** 一个联系人是否"该衰减"了（给 tick 快速筛选）。 */
export function shouldDecay(input: {
  readonly tier: RelationTier
  readonly favorability: number
  readonly lastInteractionAtMs: number
  readonly nowMs: number
}): boolean {
  return computeDecay(input).decayed > 0
}
