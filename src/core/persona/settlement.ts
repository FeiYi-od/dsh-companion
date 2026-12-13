/**
 * 每日结算（Settlement）。
 *
 * ## 这个文件是整个"活起来"的核心
 *
 * 基座（`character.json`）是人填的初始值，`dynamic-state.json` 是生成器写的当前值。
 * 结算就是**从基座出发、按当天真的做了什么，把状态往前推一天**。
 *
 * ```
 * 人填的                结算                   生成器写的
 * heat: 60     ──→  今天没碰 → -0.5   ──→   heat: 59.5
 * skill: 30    ──→  今天练了 → +1.2   ──→   skill: 31.2
 * seniority: 75 ──→  今天上了班 → +1   ──→   seniority: 76
 * progress: 40 ──→  推进了相关活动 → +2 ──→  progress: 42
 * ```
 *
 * ## 三条设计原则
 *
 * ### ① 只增不减的东西要有上限
 *
 * `skill` / `seniority` / `progress` 都是 0-100 封顶。不封顶的话，
 * 她干三个月就全满，之后所有成长线都失去意义。
 *
 * ### ② 会掉的东西要掉得慢
 *
 * `heat` 每天最多掉 0.5-1（基座里的 `decayPerDay` 可调）。掉太快的话，
 * 用户出差一周回来发现她"什么都不爱了"，那不是真实感是惊吓。
 *
 * ### ③ 没做的事不要假装做了
 *
 * 某天日程没跑（`scheduleStatus: 'no-blocks'`）就不结算 ——
 * 宁可状态停一天，也不要凭空给她涨熟练度。**不知道就不动**。
 *
 * ## 为什么是纯函数
 *
 * 结算要能被测试反复跑、能重放、能在面板上"预览明天会变成什么"。
 * 有副作用就全做不了。写盘在 `dynamic-state.ts`。
 */

import type { NpcAxis, NpcContact } from './npc-axis.ts'
import { settleNpcAxis } from './npc-axis.ts'
import type { IdentitySlot, InterestSlot, LongTermGoalSlot } from './schema-v2.ts'
import { clamp, skillTierOf } from './schema-v2.ts'

/* ── 状态 ───────────────────────────────────────────────────────────────── */

/** 一个爱好/身份/目标的可变部分（其余字段在基座里不动）。 */
export interface DynamicState {
  /** 结算到哪一天了（`YYYY-MM-DD`）。重复结算同一天会被拒绝。 */
  readonly settledThrough: string
  readonly interests: Readonly<Record<string, { readonly heat: number; readonly skill: number }>>
  readonly identities: Readonly<Record<string, { readonly seniority: number; readonly status: string; readonly title?: string }>>
  readonly goals: Readonly<Record<string, { readonly progress: number; readonly archivedAt?: string }>>
  /**
   * NPC 关系轴（2026-11-09 加）。
   *
   * 值是 0-100 内部格式；`scale` 记住原数据量纲，写回时还原。
   * 没有记录的 NPC 读基座值 —— 和爱好/身份/目标同一套"缺就是基座"的语义。
   */
  readonly npcs: Readonly<Record<string, { readonly closeness: number; readonly tension: number; readonly trend: string; readonly scale: string }>>
  /** 最近 N 天的变化记录（面板上显示"最近发生了什么"）。 */
  readonly history: readonly SettlementDay[]
}

export interface SettlementDay {
  readonly date: string
  readonly changes: readonly StateChange[]
}

export interface StateChange {
  /** `interest` / `identity` / `goal`。 */
  readonly kind: string
  readonly id: string
  readonly field: string
  readonly from: number | string
  readonly to: number | string
  /** 人能看懂的一句话。 */
  readonly because: string
  /** 供日记等叙事场景使用的拟人化感受线索（不含内部数值或系统指标词）。 */
  readonly narrativeNote?: string
}

/** 空状态：所有值等于基座里的初始值。 */
export function emptyState(settledThrough: string): DynamicState {
  return { settledThrough, interests: {}, identities: {}, goals: {}, npcs: {}, history: [] }
}

/** 读某个爱好的当前值（没有记录就用基座的初始值）。 */
export function heatOf(base: InterestSlot, state: DynamicState): number {
  return state.interests[base.interestId]?.heat ?? base.heat
}

export function skillOf(base: InterestSlot, state: DynamicState): number {
  return state.interests[base.interestId]?.skill ?? base.skill
}

export function seniorityOf(base: IdentitySlot, state: DynamicState): number {
  return state.identities[base.slotId]?.seniority ?? base.seniority
}

export function progressOf(base: LongTermGoalSlot, state: DynamicState): number {
  return state.goals[base.goalId]?.progress ?? base.progress
}

/* ── 当天做了什么 ───────────────────────────────────────────────────────── */

/** 从日程执行结果里抽出"结算需要的那部分"。 */
export interface DayActivity {
  readonly activityKind: string
  /** 做了多久（分钟）。影响涨多少。 */
  readonly minutes: number
  /** 这块的输出描述（用来和爱好/目标做语义匹配）。 */
  readonly expectedOutput?: string
}

/* ── 匹配规则 ───────────────────────────────────────────────────────────── */

/**
 * 一条活动是不是"在做这个爱好"。
 *
 * 用两组词交叉匹配：活动的 `activityKind` + `expectedOutput` 里出现爱好的
 * **名字片段**，或者爱好名字里出现活动的**动词**。
 *
 * 为什么不用精确 id：日程块的 `activityKind` 是 `scan-and-metadata` 这种
 * 英文短横线写法，而爱好名是「古籍修补」这种中文 —— 两套命名体系对不上。
 * 靠词匹配虽然粗，但**宁可多算也不要漏算**（漏算等于她的成长停滞）。
 */
export function activityMatchesInterest(activity: DayActivity, interest: InterestSlot): boolean {
  const haystack = `${activity.activityKind} ${activity.expectedOutput ?? ''}`.toLowerCase()
  const name = interest.name.toLowerCase()
  if (name.length === 0) return false

  /* ① 爱好名整体出现（「古籍修补」出现在输出描述里） */
  if (haystack.includes(name)) return true

  /* ② 爱好名的两字片段出现（「修补」→ 命中 repair 类活动） */
  for (let i = 0; i + 2 <= name.length; i += 1) {
    const piece = name.slice(i, i + 2)
    if (haystack.includes(piece)) return true
  }

  /*
   * ③ 活动名里的英文词，和爱好名有共享的语义 —— 用一张小映射表。
   * 只收常见的手艺类动词，不做通用翻译（那是另一个工程）。
   */
  const VERB_HINTS: Readonly<Record<string, readonly string[]>> = {
    repair: ['修', '补', '裱'],
    practice: ['练', '习'],
    scan: ['扫描', '整理', '录'],
    read: ['读', '看', '阅'],
    cook: ['做菜', '煮', '烧'],
    walk: ['走', '散步', '逛'],
    garden: ['种', '浇', '花', '草'],
  }
  for (const [token, pieces] of Object.entries(VERB_HINTS)) {
    if (!haystack.includes(token)) continue
    if (pieces.some((piece) => name.includes(piece))) return true
  }
  return false
}

/**
 * 当天是不是"在这个身份上上班"。
 *
 * 靠**时间落在班次内**判断，不靠活动名 —— 因为"上班"这件事的定义就是
 * 那段时间被占用了，而不是做了某类活动。
 */
export function worksAt(slot: IdentitySlot, dayType: 'workday' | 'weekend'): boolean {
  if (slot.status !== 'active') return false
  const rule = slot.schedule
  if (rule.days === 'weekday' && dayType === 'weekend') return false
  if (rule.days === 'weekend' && dayType === 'workday') return false
  /*
   * 不校验具体时段：`DayActivity` 里没有开始时间（日程块有，但结算层
   * 不依赖它 —— 那种耦合会让结算在"离线补算"时拿不到数据）。
   * 只要这天有活动、身份是 active、日期类型对得上，就算上了班。
   */
  return true
}

/* ── 结算 ───────────────────────────────────────────────────────────────── */

export interface SettleInput {
  /**
   * 基座里参与结算的那三组。
   *
   * 只取这三组而不是整个 PersonaV2 —— 结算不该知道大五人格、外貌、语气，
   * 那些是"她怎么反应"，不是"她今天长了多少"。
   */
  readonly base: {
    readonly interests: readonly InterestSlot[]
    readonly identities: readonly IdentitySlot[]
    readonly goals: readonly LongTermGoalSlot[]
  }
  /**
   * NPC 的基座关系（从 `worldbook.npcNetwork` 读）。
   *
   * 空数组表示这个世界没有 NPC —— 此时整块跳过，不影响其它结算。
   */
  readonly npcBase?: readonly {
    readonly npcId: string
    /** 已归一化过的轴（`npcAxisOf` 的输出）。 */
    readonly axis: NpcAxis
  }[]
  /** 当天和每个 NPC 的接触情况。 */
  readonly npcContacts?: readonly NpcContact[]
  readonly state: DynamicState
  readonly date: string
  readonly dayType: 'workday' | 'weekend'
  /** 当天真的跑过的活动。空数组 = 什么都没做（照常衰减）。 */
  readonly activities: readonly DayActivity[]
  /** 日程没跑（`no-blocks` 等）时传 true —— 状态原地不动。 */
  readonly skipped?: boolean
  /** 现在时间，用于生命周期触发器的日期比较。 */
  readonly nowIso: string
}

export interface SettleResult {
  readonly next: DynamicState
  readonly changes: readonly StateChange[]
}

/** 每个活动每 30 分钟涨多少熟练度（封顶由 clamp 处理）。 */
const SKILL_PER_HALF_HOUR = 0.4
/** 做了的话热度回升多少（一次活动，不是按分钟）。 */
const HEAT_BOOST = 2
/** 上了班资历涨多少。 */
const SENIORITY_PER_DAY = 1
/** 推进了目标，进度涨多少。 */
const GOAL_STEP = 1.5

/**
 * 结算一天。
 *
 * **幂等**：`state.settledThrough >= input.date` 时直接返回原状态 ——
 * 同一天跑两次不会双倍增长。这一点很关键：`tick` 可能一分钟跑一次。
 */
export function settleDay(input: SettleInput): SettleResult {
  const { base, state, date } = input

  /* 已结算过这一天（或更晚）→ 不动。第一天的 settledThrough 是空串。 */
  if (state.settledThrough.length > 0 && state.settledThrough >= date) {
    return { next: state, changes: [] }
  }

  /* 日程没跑 → 状态原地不动，但把日期推进（否则会永远重复检查） */
  if (input.skipped === true) {
    return { next: { ...state, settledThrough: date }, changes: [] }
  }

  const changes: StateChange[] = []

  /* ── 爱好：热度与熟练度 ─────────────────────────────────────────────── */
  const interests: Record<string, { heat: number; skill: number }> = { ...state.interests }
  for (const slot of base.interests) {
    const currentHeat = interests[slot.interestId]?.heat ?? slot.heat
    const currentSkill = interests[slot.interestId]?.skill ?? slot.skill

    /* 这天做了多久这件爱好 */
    let minutes = 0
    for (const activity of input.activities) {
      if (activityMatchesInterest(activity, slot)) minutes += activity.minutes
    }

    let nextHeat: number
    let nextSkill: number
    let because: string
    let heatNarrativeNote: string
    const interestLabel = slot.name.trim() ? `「${slot.name.trim()}」` : '这件事'

    if (minutes > 0) {
      nextHeat = clamp(currentHeat + HEAT_BOOST, 0, 100)
      nextSkill = clamp(currentSkill + SKILL_PER_HALF_HOUR * (minutes / 30), 0, 100)
      because = `这天做了 ${String(Math.round(minutes))} 分钟`
      heatNarrativeNote = `今天抽空碰了碰${interestLabel}，越做越投入`
    } else {
      nextHeat = clamp(currentHeat - slot.decayPerDay, 0, 100)
      nextSkill = currentSkill
      because = slot.decayPerDay > 0 ? `没碰，热度 -${String(slot.decayPerDay)}` : '没碰，但这个不会降温'
      heatNarrativeNote =
        slot.decayPerDay > 0
          ? `今天一直没顾上碰${interestLabel}，手生了点，也没前阵子那么上头了`
          : `今天没顾上碰${interestLabel}，不过心里还惦记着`
    }

    if (Math.abs(nextHeat - currentHeat) > 0.01) {
      changes.push({
        kind: 'interest',
        id: slot.interestId,
        field: 'heat',
        from: Math.round(currentHeat * 10) / 10,
        to: Math.round(nextHeat * 10) / 10,
        because,
        narrativeNote: heatNarrativeNote,
      })
    }
    if (Math.abs(nextSkill - currentSkill) > 0.01) {
      const before = skillTierOf(currentSkill)
      const after = skillTierOf(nextSkill)
      changes.push({
        kind: 'interest',
        id: slot.interestId,
        field: 'skill',
        from: Math.round(currentSkill * 10) / 10,
        to: Math.round(nextSkill * 10) / 10,
        because: before === after ? because : `熟练度跨档：${before} → ${after}`,
        narrativeNote:
          before === after
            ? `练了一会儿${interestLabel}，手感比之前顺了些`
            : `练着${interestLabel}突然摸出了点新门道，比以前顺手多了`,
      })
    }
    interests[slot.interestId] = { heat: nextHeat, skill: nextSkill }
  }

  /* ── 身份：资历 ─────────────────────────────────────────────────────── */
  const identities: Record<string, { seniority: number; status: string; title?: string }> = { ...state.identities }
  for (const slot of base.identities) {
    const current = identities[slot.slotId]?.seniority ?? slot.seniority
    const currentStatus = identities[slot.slotId]?.status ?? slot.status
    /* 只要这天有活动就算上了班 —— 见 worksAt 的注释 */
    const worked = input.activities.length > 0 && worksAt(slot, input.dayType)

    if (!worked) {
      identities[slot.slotId] = { seniority: current, status: currentStatus }
      continue
    }
    const next = clamp(current + SENIORITY_PER_DAY, 0, 100)
    identities[slot.slotId] = { seniority: next, status: currentStatus }
    changes.push({
      kind: 'identity',
      id: slot.slotId,
      field: 'seniority',
      from: Math.round(current * 10) / 10,
      to: Math.round(next * 10) / 10,
      because: '这天上了班',
      narrativeNote: '今天照常去上了班',
    })
  }

  /* ── 目标：进度 ─────────────────────────────────────────────────────── */
  const goals: Record<string, { progress: number; archivedAt?: string }> = { ...state.goals }
  for (const goal of base.goals) {
    const current = goals[goal.goalId]?.progress ?? goal.progress
    /*
     * 已归档的目标保持不变 —— **不能 `continue`**：
     * 那会让 `goals[id]` 完全不写，读的时候拿到 undefined，
     * 面板上就显示成"没有进度"而不是"100% 已归档"。
     */
    if (goal.archivedAt !== undefined) {
      goals[goal.goalId] = { progress: current, archivedAt: goal.archivedAt }
      continue
    }

    /*
     * 目标进度按"这天有没有推进相关活动"涨。
     * 判断方式和爱好一样（词匹配）—— 目标描述里往往含关键动作词。
     */
    const advanced = input.activities.some((activity) => {
      const haystack = `${activity.activityKind} ${activity.expectedOutput ?? ''}`
      const words = goal.statement
      /* 目标里的两字片段出现在活动里 → 算推进 */
      for (let i = 0; i + 2 <= words.length; i += 1) {
        if (haystack.includes(words.slice(i, i + 2))) return true
      }
      return false
    })

    if (!advanced) {
      goals[goal.goalId] = { ...goals[goal.goalId], progress: current }
      continue
    }
    const next = clamp(current + GOAL_STEP, 0, 100)
    const reached = next >= 100 && current < 100
    goals[goal.goalId] = {
      progress: next,
      ...(reached ? { archivedAt: input.nowIso } : goals[goal.goalId]?.archivedAt === undefined ? {} : { archivedAt: goals[goal.goalId]?.archivedAt }),
    }
    changes.push({
      kind: 'goal',
      id: goal.goalId,
      field: 'progress',
      from: Math.round(current * 10) / 10,
      to: Math.round(next * 10) / 10,
      because: reached ? '做完了，归档' : '这天推进了一点',
      narrativeNote: reached ? '手头惦记的那件事总算收尾做完了' : '手头惦记的事今天往前挪了一点',
    })
  }

  /* ── 生命周期触发器 ─────────────────────────────────────────────────── */
  for (const slot of base.identities) {
    const record = identities[slot.slotId]
    if (record === undefined) continue
    for (const transition of slot.transitions) {
      const hit =
        transition.when === 'date-reached'
          ? transition.at !== undefined && input.nowIso.slice(0, 10) >= transition.at
          : transition.when === 'seniority-reached'
            ? transition.threshold !== undefined && record.seniority >= transition.threshold
            : false
      if (!hit) continue
      if (record.status === transition.to && transition.nextTitle === undefined) continue

      const before = record.title ?? slot.title
      const after = transition.nextTitle ?? before
      identities[slot.slotId] = {
        seniority: record.seniority,
        status: transition.to,
        ...(transition.nextTitle === undefined ? {} : { title: transition.nextTitle }),
      }
      changes.push({
        kind: 'identity',
        id: slot.slotId,
        field: 'status',
        from: before,
        to: after,
        because: `触发条件满足（${transition.when}）`,
        narrativeNote: after !== before ? `近来的状态有了些变化，现在是${after}了` : '近来的步调稍微换了个阶段',
      })
      break
    }
  }

  /*
   * ── NPC 关系（2026-11-09 加）─────────────────────────────────────────────
   *
   * 关系轴以前**没有任何地方读写** —— 面板改了不生效，
   * 日程生成器读了也拿到写入时的旧值。这块补上"每天真的会变"。
   *
   * 变化刻意慢（相处 8 小时最多涨 3.2 点）：关系该以月为单位变化，
   * 一天涨 20 点的话用户一周不看就发现她跟所有人都是挚友或仇人了。
   */
  const npcs: Record<string, { closeness: number; tension: number; trend: string; scale: string }> = {
    ...state.npcs,
  }
  for (const npc of input.npcBase ?? []) {
    const current: NpcAxis = (() => {
      const saved = state.npcs[npc.npcId]
      if (saved === undefined) return npc.axis
      return {
        closeness: saved.closeness,
        tension: saved.tension,
        trend: saved.trend as NpcAxis['trend'],
        scale: saved.scale as NpcAxis['scale'],
      }
    })()

    const contact = (input.npcContacts ?? []).find((item) => item.npcId === npc.npcId)
    const settled = settleNpcAxis(current, contact ?? { npcId: npc.npcId, minutes: 0 })

    npcs[npc.npcId] = {
      closeness: settled.next.closeness,
      tension: settled.next.tension,
      trend: settled.next.trend,
      scale: settled.next.scale,
    }

    /* 只在变化够大时记一笔 —— 每天 ±0.3 全记下来会淹没真正重要的变化 */
    if (Math.abs(settled.next.closeness - current.closeness) >= 0.5) {
      changes.push({
        kind: 'npc',
        id: npc.npcId,
        field: 'closeness',
        from: Math.round(current.closeness * 10) / 10,
        to: Math.round(settled.next.closeness * 10) / 10,
        because: settled.because,
        narrativeNote:
          contact && contact.minutes > 0
            ? contact.friction === true
              ? '今天跟熟人碰了面，中间有点别扭没完全聊开'
              : '今天跟熟人待了一会儿，比之前熟络了些'
            : contact?.friction === true
              ? '今天没怎么碰面，心里的疙瘩还没散'
              : '这阵子没怎么碰面，联系稍微淡了些',
      })
    }
  }

  const day: SettlementDay = { date, changes }
  return {
    next: {
      settledThrough: date,
      interests,
      identities,
      goals,
      npcs,
      /* 只留最近 30 天 —— 面板只看最近，留太多只是让文件变大 */
      history: [...state.history, day].slice(-30),
    },
    changes,
  }
}
