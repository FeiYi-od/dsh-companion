/**
 * 世界事件生成器 · 计划外的"规律小事"与"偶发"
 *
 * 要解决的问题不是"不够随机"，而是三件事：
 *   1. 事件密度太低（一周 38 块，每天 5.4 块，像排班表不像日子）；
 *   2. 全部来自计划内（她的生活里没有意外）；
 *   3. 没有交互时世界只推进时间（等着被问才活）。
 *
 * 所以这里生成两类**计划外**事件：
 * - **规律小事**（`fragment`，占多数，几乎必然发生）：接水、等电梯、擦眼镜、翻找东西、同一动作第三遍……；
 * - **偶发**（`incident`，有概率但确定性种子）：镊子滑了、材料不够、同事临时来找、下雨改计划、走神。
 * 另有极少数**值得说**（`worth-telling`），是这一天里真的能讲给人听的一件。
 *
 * 三条硬约束（都是防"为了像真人反而更假"）：
 * 1. **不生成 `tool-receipt` 来源**——她的现实感不能靠补造"我真做了外部动作"；
 * 2. **不生成戏剧化事件**——真人一周的波折是"卡了三天没进展"，不是"每天一个危机"；
 * 3. **因果而不是随机**——每个偶发都挂在具体活动上（`causeRefs`），有后果的要改状态。
 *
 * 与 life 引擎的关系：本模块**只读**日程块、**只产出**待提交的事实草稿（`FactDraft`），
 * 不修改 `core/life` 的任何 API，也不自己动账本——由调用方决定何时 `commitMany`。
 */
import { makeRng } from '../life/random.ts'
import { bigFiveOf, scheduleBiasOf, type ScheduleBias } from '../life/schedule-bias.ts'
import { busyReplyKind } from '../life/reply-availability.ts'
import { isOpenAt } from './spatial.ts'
import type { Place, WorldModel } from './world-model.ts'

/* ------------------------------------------------------------------ */
/* 类型                                                                */
/* ------------------------------------------------------------------ */

/** 事件类别。比例目标：规律小事 ~70%、偶发 ~25%、值得说 ~5%。 */
export type HappeningKind = 'fragment' | 'incident' | 'worth-telling'
export type ReplyException = 'insomnia' | 'phone-break'

/** 事件造成的状态变化（**有后果才算事件**）。 */
export interface HappeningEffect {
  readonly target: 'energy' | 'mood' | 'blocker' | 'location' | 'schedule' | 'material'
  /** 变化量（数值型目标用）。 */
  readonly delta?: number
  /** 人话描述（进事实 `value.summary`，也用于分享素材）。 */
  readonly detail: string
}

/** 一条计划外事件。 */
export interface Happening {
  readonly happeningId: string
  readonly kind: HappeningKind
  readonly atIso: string
  readonly minutes: number
  readonly title: string
  /** 因果锚点：必须指向一个日程块 ID（或另一条已生成的偶发）。**不许为空**。 */
  readonly causeRefs: readonly string[]
  readonly effects: readonly HappeningEffect[]
  /** 能不能拿去分享（极少为 true）。 */
  readonly shareable: boolean
  /** Temporarily changes reply availability within this incident and its anchor block. */
  readonly replyException?: ReplyException
}

/** 日程块（调用方从 `core/life/schedule.ts` 读出后传入；本模块不反向依赖）。 */
export interface PlannedBlock {
  readonly blockId: string
  /** 本地时间的 ISO，含时区偏移。 */
  readonly startIso: string
  readonly endIso: string
  readonly activityKind: string
  readonly placeRef: string
  readonly title: string
}

/** 待提交的事实草稿（形状与 `LifeFact` 兼容，但不含第修订号——由账本提交时给）。 */
export interface FactDraft {
  readonly kind: 'activity' | 'body-state' | 'mood-state' | 'location' | 'environment'
  readonly key: string
  /** 值与 `LifeFact.value` 同口径：状态类事实就是字符串，结果类事实是对象。 */
  readonly value: string | number | boolean | Readonly<Record<string, unknown>>
  readonly atIso: string
  readonly sourceKind: 'simulated' | 'derived'
  readonly locator: string
}

/** 生成参数。 */
export interface HappeningConfig {
  /**
   * 规律小事的间隔（分钟）。
   *
   * 为什么按时间而不是按块：按块插会得到"一天 18 件事"，而真人一天是几十件小事。
   * 事件密度由**时间**决定，日程块只用来决定"这件事发生在哪件事中间"。
   */
  readonly fragmentIntervalMinutes: { readonly min: number; readonly max: number }
  /** 每个日程块发生偶发的概率。 */
  readonly incidentChance: number
  /** 一天至少几条规律小事（防止日程很少时一天太空）。 */
  readonly minFragmentsPerDay: number
  /** 一天最多几条事件（**过密也是 Bot 感**）。 */
  readonly maxHappeningsPerDay: number
  /** 一天最多几条偶发（不搞"每天一个危机"）。 */
  readonly maxIncidentsPerDay: number
  /** 值得说的事件占全部事件的比例上限。 */
  readonly worthTellingShare: number
}

export const DEFAULT_HAPPENING_CONFIG: HappeningConfig = {
  fragmentIntervalMinutes: { min: 18, max: 26 },
  incidentChance: 0.28,
  minFragmentsPerDay: 12,
  maxHappeningsPerDay: 60,
  maxIncidentsPerDay: 5,
  worthTellingShare: 0.05,
}

/** 生成结果。 */
export interface DayPlan {
  readonly dateKey: string
  readonly happenings: readonly Happening[]
  readonly facts: readonly FactDraft[]
  readonly counts: {
    readonly fragment: number
    readonly incident: number
    readonly 'worth-telling': number
    readonly total: number
    readonly facts: number
  }
}

/* ------------------------------------------------------------------ */
/* 素材库                                                              */
/* ------------------------------------------------------------------ */

/** 规律小事：**必然发生**，不提供话题，但让一天有质感。 */
const FRAGMENTS: readonly { readonly title: string; readonly minutes: number; readonly effect: HappeningEffect }[] = [
  { title: '起身接水', minutes: 4, effect: { target: 'energy', delta: 1, detail: '接了杯水，顺手把杯子洗了' } },
  { title: '去洗手间', minutes: 5, effect: { target: 'energy', delta: 0, detail: '路上顺便看了眼窗外的雨' } },
  { title: '擦眼镜', minutes: 2, effect: { target: 'energy', delta: 1, detail: '镜片上有手印，擦了半天还是花的' } },
  { title: '翻找镊子', minutes: 6, effect: { target: 'energy', delta: -1, detail: '镊子不知道被放到哪去了，翻了三个抽屉' } },
  { title: '等电梯', minutes: 3, effect: { target: 'energy', delta: 0, detail: '电梯在一楼停了很久才上来' } },
  { title: '看窗外发呆', minutes: 3, effect: { target: 'mood', delta: 1, detail: '窗外那棵树掉了满地叶子' } },
  { title: '整理桌面', minutes: 5, effect: { target: 'energy', delta: 1, detail: '把裁纸刀、镊子、毛笔按顺序摆回去' } },
  { title: '第三遍做同一件事', minutes: 8, effect: { target: 'energy', delta: -2, detail: '同一处补纸做了第三遍，还是有一点点不平' } },
  { title: '接了个推销电话', minutes: 2, effect: { target: 'mood', delta: -1, detail: '一个听不懂的电话，说两句就挂了' } },
  { title: '给绿萝浇水', minutes: 2, effect: { target: 'mood', delta: 1, detail: '顺手给窗台的绿萝浇了水' } },
]

/** 偶发：**有后果**，挂到具体活动上。`blocker` 类会改线头卡点。 */
const INCIDENTS: readonly {
  readonly title: string
  readonly minutes: number
  readonly effect: HappeningEffect
  readonly shareable: boolean
}[] = [
  { title: '镊子滑了一下', minutes: 5, effect: { target: 'blocker', detail: '镊子滑了，那一页边缘被带出一道折痕' }, shareable: false },
  { title: '补纸颜色不对', minutes: 12, effect: { target: 'material', detail: '补纸比原件白一档，得重新找一张' }, shareable: true },
  { title: '同事临时来找', minutes: 18, effect: { target: 'energy', delta: -3, detail: '隔壁组的人来问上个月的借展单' }, shareable: false },
  { title: '被叫去开个短会', minutes: 25, effect: { target: 'schedule', detail: '临时被叫去开了二十分钟会，手上的活断了' }, shareable: false },
  { title: '下起雨来', minutes: 1, effect: { target: 'schedule', detail: '外面突然下雨，原本要出门的事改到明天' }, shareable: true },
  { title: '走神想起别的事', minutes: 6, effect: { target: 'mood', delta: -1, detail: '手上有活，脑子里在想父亲那通没回的电话' }, shareable: true },
  { title: '裁纸刀钝了', minutes: 4, effect: { target: 'material', detail: '裁纸刀切到第三张就拉不开了，得换刀片' }, shareable: false },
  { title: '路上遇到熟人', minutes: 10, effect: { target: 'mood', delta: 1, detail: '在楼下遇到做装裱的邻居，聊了两句' }, shareable: true },
]

/** 值得说：一天最多一两条，且七天不重复（由调用方传入已用集合）。 */
const WORTH_TELLING: readonly {
  readonly title: string
  readonly minutes: number
  readonly effect: HappeningEffect
}[] = [
  { title: '终于把那一页压平了', minutes: 15, effect: { target: 'blocker', detail: '压了三天的那一页终于平了，边缘也没再翘' }, },
  { title: '找到了一张对得上的补纸', minutes: 10, effect: { target: 'material', detail: '翻到一张旧纸，颜色和厚度都对得上' }, },
  { title: '那本样书有了新眉目', minutes: 12, effect: { target: 'blocker', detail: '样书的纸样找到了相似批次，可能要能对上' }, },
  { title: '父亲回消息了', minutes: 3, effect: { target: 'mood', delta: 3, detail: '父亲回了消息，只说了一句"我这边好"' }, },
  { title: '拍了张旧工具的照片', minutes: 5, effect: { target: 'mood', delta: 1, detail: '给那把用了十年的镊子拍了张照' }, },
  { title: '把三件事写进计划表', minutes: 8, effect: { target: 'mood', delta: 1, detail: '把下周要交的三件事列进了计划表' }, },
  { title: '发现电 kettle 底座坏了', minutes: 6, effect: { target: 'energy', delta: -1, detail: '电水壶底座接触不良，得换个新的' }, },
]

/* ------------------------------------------------------------------ */
/* 生成                                                                */
/* ------------------------------------------------------------------ */

function isoAt(ms: number): string {
  return new Date(ms).toISOString()
}

function countSpan(span: { readonly min: number; readonly max: number }, roll: number): number {
  const lower = Math.min(span.min, span.max)
  const upper = Math.max(span.min, span.max)
  return Math.round(lower + (upper - lower) * roll)
}

/**
 * 生成一天的计划外事件。
 *
 * 确定性：种子为 `ambient:${dateKey}:${blockId}:${index}`，同一输入重放得到同一序列。
 * 已生成的日期由调用方通过 `alreadyGenerated` 传入，用来保证"时钟推进不重复生成"。
 */
export function planDay(input: {
  readonly dateKey: string
  readonly blocks: readonly PlannedBlock[]
  readonly config?: HappeningConfig
  readonly world?: { readonly model: WorldModel; readonly character: unknown; readonly offsetMinutes?: number }
  /** 已经生成过的日期键（天粒度去重；命中则返回空计划）。 */
  readonly alreadyGenerated?: readonly string[]
  /** 七天窗口内已经用过的"值得说"标题（保证不重复）。 */
  readonly usedWorthTelling?: readonly string[]
}): DayPlan {
  const config = input.config ?? DEFAULT_HAPPENING_CONFIG
  if (input.world !== undefined) return planInWorld(input, input.world, config)
  const empty: DayPlan = {
    dateKey: input.dateKey,
    happenings: [],
    facts: [],
    counts: { fragment: 0, incident: 0, 'worth-telling': 0, total: 0, facts: 0 },
  }
  if ((input.alreadyGenerated ?? []).includes(input.dateKey)) return empty
  if (input.blocks.length === 0) return empty

  const happenings: Happening[] = []
  let incidentCount = 0

  const sorted = [...input.blocks].sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))

  /** 找出包含某时刻的块；落在空隙里就挂到最近的块（避免孤儿）。 */
  const anchorFor = (atMs: number): PlannedBlock => {
    const containing = sorted.find((block) => atMs >= Date.parse(block.startIso) && atMs <= Date.parse(block.endIso))
    if (containing !== undefined) return containing
    let nearest = sorted[0] as PlannedBlock
    let bestGap = Number.POSITIVE_INFINITY
    for (const block of sorted) {
      const gap = Math.min(Math.abs(atMs - Date.parse(block.startIso)), Math.abs(atMs - Date.parse(block.endIso)))
      if (gap < bestGap) {
        bestGap = gap
        nearest = block
      }
    }
    return nearest
  }

  // 规律小事：沿"当天第一块开始 → 最后一块结束"这段时间铺，间隔 18–26 分钟。
  // 密度由时间决定而不是由块数决定——否则每天的"日子感"会被日程的稀疏程度绑死。
  const dayStartMs = Date.parse((sorted[0] as PlannedBlock).startIso)
  const dayEndMs = Date.parse((sorted[sorted.length - 1] as PlannedBlock).endIso)
  let cursorMs = dayStartMs + 8 * 60_000
  let fragmentIndex = 0
  while (cursorMs < dayEndMs && fragmentIndex < config.maxHappeningsPerDay) {
    const gapRoll = makeRng(`ambient:${input.dateKey}:gap:${fragmentIndex}`)()
    const interval = countSpan(config.fragmentIntervalMinutes, gapRoll) * 60_000
    const pickRoll = makeRng(`ambient:${input.dateKey}:f:${fragmentIndex}`)()
    const template = FRAGMENTS[Math.floor(pickRoll * FRAGMENTS.length) % FRAGMENTS.length] as (typeof FRAGMENTS)[number]
    const anchor = anchorFor(cursorMs)
    happenings.push({
      happeningId: `${input.dateKey}-f${fragmentIndex}`,
      kind: 'fragment',
      atIso: isoAt(cursorMs),
      minutes: template.minutes,
      title: template.title,
      causeRefs: [anchor.blockId],
      effects: [template.effect],
      shareable: false,
    })
    fragmentIndex += 1
    cursorMs += interval
  }

  for (const block of sorted) {
    const startMs = Date.parse(block.startIso)
    const spanMinutes = Math.max(1, Math.round((Date.parse(block.endIso) - startMs) / 60_000))

    // 偶发：概率触发，但**每天有上限**（不搞每天一个危机）
    const chance = makeRng(`ambient:${input.dateKey}:${block.blockId}:incident`)()
    if (chance < config.incidentChance && incidentCount < config.maxIncidentsPerDay) {
      const pickRoll = makeRng(`ambient:${input.dateKey}:${block.blockId}:incident-pick`)()
      const template = INCIDENTS[Math.floor(pickRoll * INCIDENTS.length) % INCIDENTS.length] as (typeof INCIDENTS)[number]
      incidentCount += 1
      happenings.push({
        happeningId: `${input.dateKey}-${block.blockId}-i0`,
        kind: 'incident',
        atIso: isoAt(startMs + Math.round(spanMinutes * 0.4) * 60_000),
        minutes: template.minutes,
        title: template.title,
        causeRefs: [block.blockId],
        effects: [template.effect],
        shareable: template.shareable,
      })
    }
  }

  // 一天至少 N 条小事：日程很少时也要有日子感（挂到第一个块上，避免孤儿）
  const anchor = input.blocks[0] as PlannedBlock
  let guard = 0
  while (
    happenings.filter((happening) => happening.kind === 'fragment').length < config.minFragmentsPerDay &&
    happenings.length < config.maxHappeningsPerDay &&
    guard < 40
  ) {
    guard += 1
    const pickRoll = makeRng(`ambient:${input.dateKey}:fill:${guard}`)()
    const template = FRAGMENTS[Math.floor(pickRoll * FRAGMENTS.length) % FRAGMENTS.length] as (typeof FRAGMENTS)[number]
    happenings.push({
      happeningId: `${input.dateKey}-fill-${guard}`,
      kind: 'fragment',
      atIso: anchor.startIso,
      minutes: template.minutes,
      title: template.title,
      causeRefs: [anchor.blockId],
      effects: [template.effect],
      shareable: false,
    })
  }

  // 值得说：占比 ~5%，且不与七天窗口内已用标题重复
  const used = new Set(input.usedWorthTelling ?? [])
  const available = WORTH_TELLING.filter((entry) => !used.has(entry.title))
  const wanted = Math.max(1, Math.round(happenings.length * config.worthTellingShare))
  for (let index = 0; index < Math.min(wanted, available.length); index += 1) {
    const pickRoll = makeRng(`ambient:${input.dateKey}:wt:${index}`)()
    const template = available[Math.floor(pickRoll * available.length) % available.length] as (typeof WORTH_TELLING)[number]
    if (used.has(template.title)) continue
    used.add(template.title)
    happenings.push({
      happeningId: `${input.dateKey}-wt-${index}`,
      kind: 'worth-telling',
      atIso: anchor.endIso,
      minutes: template.minutes,
      title: template.title,
      causeRefs: [anchor.blockId],
      effects: [template.effect],
      shareable: true,
    })
  }

  // 密度上限：过密也是 Bot 感（真人不会一天记 60 件事）
  const capped = happenings
    .sort((a, b) => Date.parse(a.atIso) - Date.parse(b.atIso))
    .slice(0, config.maxHappeningsPerDay)

  const facts = happeningsToFacts(capped)
  return {
    dateKey: input.dateKey,
    happenings: capped,
    facts,
    counts: {
      fragment: capped.filter((happening) => happening.kind === 'fragment').length,
      incident: capped.filter((happening) => happening.kind === 'incident').length,
      'worth-telling': capped.filter((happening) => happening.kind === 'worth-telling').length,
      total: capped.length,
      facts: facts.length,
    },
  }
}

const worldRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const labelOf = (value: unknown): string => typeof value === 'string' ? value.trim().slice(0, 60) : ''

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE
const replyExceptionKind = (block: PlannedBlock): ReplyException | undefined => {
  const activity = busyReplyKind(block.activityKind)
  if (activity === 'sleep' && !/午睡|小睡|\bnap\b/iu.test(block.activityKind + ' ' + block.title)) return 'insomnia'
  if (activity === 'class') return 'phone-break'
  return undefined
}

function planReplyException(input: {
  readonly block: PlannedBlock
  readonly start: number
  readonly end: number
  readonly place: Place
  readonly dateKey: string
  readonly offset: number
  readonly seed: string
  readonly bias: ScheduleBias
  readonly strength: number
}): Happening | undefined {
  const { block, place, dateKey, offset, seed, bias, strength, start, end } = input
  const replyException = replyExceptionKind(block)
  if (replyException === undefined || !(strength > 0)) return undefined
  const sleep = replyException === 'insomnia'
  const span = end - start
  if (span < (sleep ? 180 : 25) * MINUTE) return undefined
  // The seed uses the actual block interval, so a sleep block intersecting two local
  // dates only gets one roll. Its owning date comes from the result's onset.
  const random = makeRng(`${seed}:${block.blockId}:${start}:${end}:${replyException}`)
  const chance = sleep ? 0.075 * bias.volatilityBias : 0.075 / Math.sqrt(bias.routineBias)
  if (random() >= Math.min(0.15, chance) * strength) return undefined
  const minutes = sleep ? 8 + Math.floor(random() * 5) : 2 + Math.floor(random() * 2)
  const earliest = start + (sleep ? 20 : 5) * MINUTE
  const latest = end - (minutes + (sleep ? 25 : 5)) * MINUTE
  const candidate = earliest + Math.floor((latest - earliest) * random() / MINUTE) * MINUTE
  const localMs = candidate + offset * MINUTE
  if (isoAt(localMs).slice(0, 10) !== dateKey) return undefined
  const midnight = (Math.floor(localMs / DAY) + 1) * DAY - offset * MINUTE
  const at = Math.min(candidate, midnight - (minutes + 1) * MINUTE)
  if (at < earliest || !isOpenAt(place, at, offset) || !isOpenAt(place, at + (minutes - 1) * MINUTE, offset)) {
    return undefined
  }
  const title = sleep
    ? (at - start < 60 * MINUTE ? '躺了一会儿还没睡着' : '睡了一阵又醒了')
    : '趁课堂停顿看了眼手机'
  return {
    happeningId: `${dateKey}-${block.blockId}-${replyException}`,
    kind: 'incident', atIso: isoAt(at), minutes, title, causeRefs: [block.blockId], shareable: false, replyException,
    effects: sleep
      ? [{ target: 'energy', delta: -2, detail: `在${place.name}醒着待了一阵，这段休息有点断续。` }]
      : [{ target: 'mood', detail: `在${place.name}等课堂继续时瞄了眼手机，随后把注意力转回课上。` }],
  }
}

function planInWorld(
  input: Parameters<typeof planDay>[0],
  context: NonNullable<Parameters<typeof planDay>[0]['world']>,
  config: HappeningConfig,
): DayPlan {
  const { dateKey } = input
  const happenings: Happening[] = []
  let incidentCount = 0
  let fragments = 0
  let worthTelling = 0
  const model = context.model
  const character = worldRecord(context.character)
  const identity = worldRecord(character['identity'])
  const occupation = labelOf(worldRecord(identity['occupation'])['title']) || labelOf(identity['occupation'])
  const worldSeed = `world:${model.worldId}:${labelOf(character['characterId'])}`
  const seed = `${worldSeed}:${dateKey}`
  const bias = scheduleBiasOf(bigFiveOf(character))
  const strength = Math.min(1, Math.max(0, config.incidentChance / DEFAULT_HAPPENING_CONFIG.incidentChance))
  const offset = context.offsetMinutes ?? 480
  const used = new Set(input.usedWorthTelling)
  const skip = input.alreadyGenerated?.includes(dateKey) === true
  const blocks = skip ? [] : [...input.blocks].sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
  const incidentLimit = Math.min(3, config.maxIncidentsPerDay)
  const usedReplyExceptions = new Set<ReplyException>()
  const usedFragmentTitles = new Set<string>()
  const usedIncidentTitles = new Set<string>()
  const pickDistinct = (pool: readonly string[], usedSet: Set<string>, rng: () => number): string => {
    const fresh = pool.filter((item) => !usedSet.has(item))
    const list = fresh.length > 0 ? fresh : pool
    const chosen = list[Math.floor(rng() * list.length)] ?? pool[0] ?? '歇了片刻'
    usedSet.add(chosen)
    return chosen
  }
  const FRAGMENTS_BY_KIND = {
    job: [
      '把刚才用过的资料归位',
      '顺手记下两条待核对的要点',
      '起身倒了杯热水活动了下肩颈',
      '清掉桌面上用完的草稿和便签',
      '把刚理顺的思路补写进备忘',
      '核对了一下接下来的时间安排',
    ],
    meal: [
      '趁热慢慢把这顿饭吃完',
      '饭后顺手擦了擦台面',
      '泡了杯热茶顺顺口',
      '把餐具收到水槽边冲了一下',
    ],
    practice: [
      '停下来回看刚才练过的一段',
      '顺手把灵感记了几笔',
      '换了个更顺手的节奏接着试',
      '活动了一下手腕和手指',
      '把用完的工具摆回顺手的位置',
    ],
    social: [
      '顺口聊起最近各自碰上的趣事',
      '临别前约好下回有空再碰面',
      '记下了对方顺嘴提过的一条推荐',
    ],
    outdoor: [
      '在路边停了一会儿透透气',
      '留意到街角光影和风向变了',
      '放慢脚步顺路看了看沿途的店',
      '找了处安静的角落站着歇了片刻',
    ],
    indoor: [
      '起身伸了个懒腰活动肩背',
      '去倒了杯温水顺便看了眼窗外',
      '顺手把桌面零碎物件理整齐',
      '换了首轻一点的背景音乐',
      '翻了翻之前记下的小本子',
      '停下来发了会儿呆让脑子放空',
      '顺手给设备充上电理顺线缆',
      '擦了擦屏幕和手边常用的物件',
    ],
  } as const
  const INCIDENTS_BY_KIND = {
    job: [
      '遇到一处需要重新核对的细节',
      '临时翻找一份旧记录耽搁了片刻',
      '发现前一步的顺序可以调得更顺',
      '收到一条需要稍后跟进的提醒',
    ],
    practice: [
      '卡在一个小细节上多试了两遍',
      '中途忽然冒出个新想法顺手试了下',
      '发现顺手的材料快用完了记下待补',
    ],
    outdoor: [
      '临时绕了条人少些的路走',
      '在半路停下来躲了阵风',
      '顺路多逛了一小段才折返',
    ],
    indoor: [
      '顺手处理了件突然想起的小事',
      '手边工具找了一小会儿才翻出来',
      '被窗外一阵动静分散了会儿注意',
      '临时记起件明天要用的东西顺手备好',
    ],
  } as const
  for (const block of blocks) {
    if (happenings.length >= config.maxHappeningsPerDay || incidentCount >= incidentLimit) break
    const place = model.places.get(block.placeRef)
    const start = Date.parse(block.startIso)
    const end = Date.parse(block.endIso)
    if (place === undefined || !Number.isFinite(start) || !Number.isFinite(end)) continue
    const interruption = planReplyException({ block, start, end, place, dateKey, offset, seed: worldSeed, bias, strength })
    if (interruption?.replyException === undefined || usedReplyExceptions.has(interruption.replyException)) continue
    usedReplyExceptions.add(interruption.replyException)
    happenings.push(interruption)
    incidentCount++
  }
  for (const block of blocks) {
    const place = model.places.get(block.placeRef)
    const start = Date.parse(block.startIso)
    const end = Date.parse(block.endIso)
    if (place === undefined || !Number.isFinite(start) || !Number.isFinite(end) || end - start < 8 * 60_000 ||
      /sleep|nap|睡觉|睡眠|午睡/iu.test(block.activityKind + ' ' + block.title) ||
      new Date(start + offset * 60_000).toISOString().slice(0, 10) !== dateKey) continue
    const random = makeRng(`${seed}:${block.blockId}`)
    const add = (kind: HappeningKind, position: number, minutes: number, title: string, effect: HappeningEffect) => {
      if (happenings.length >= config.maxHappeningsPerDay) return false
      const at = start + Math.floor((end - start - minutes * 60_000) * position)
      if (at < start || !isOpenAt(place, at, offset) || !isOpenAt(place, at + minutes * 60_000, offset)) return false
      happenings.push({ happeningId: `${dateKey}-${block.blockId}-${kind}`, kind,
        atIso: isoAt(at), minutes, title, effects: [effect], causeRefs: [block.blockId], shareable: kind === 'worth-telling' })
      return true
    }
    const placeName = labelOf(place.name)
    const taskName = labelOf(block.title)
    const job = /work|class|study|lesson|project|goal-review/iu.test(block.activityKind)
    const isMeal = /meal/iu.test(block.activityKind)
    const isPractice = /practice|creative/iu.test(block.activityKind)
    const isSocial = /social/iu.test(block.activityKind)
    if (fragments < Math.min(8, config.minFragmentsPerDay) && random() < 0.8) {
      const pool = job
        ? FRAGMENTS_BY_KIND.job
        : isMeal
          ? FRAGMENTS_BY_KIND.meal
          : isPractice
            ? FRAGMENTS_BY_KIND.practice
            : isSocial
              ? FRAGMENTS_BY_KIND.social
              : !place.indoor
                ? FRAGMENTS_BY_KIND.outdoor
                : FRAGMENTS_BY_KIND.indoor
      const title = pickDistinct(pool, usedFragmentTitles, random)
      const contextPrefix = taskName !== '' && !isMeal ? `在${placeName}「${taskName}」间隙，` : `在${placeName}，`
      if (add('fragment', 0.22 + random() * 0.28, 3 + Math.floor(random() * 4), title, { target: 'mood', detail: `${contextPrefix}${title}。` })) fragments++
    }
    if (incidentCount >= incidentLimit || random() >= config.incidentChance) continue
    const peers = [...model.actors.values()].filter((actor) => actor.placeRefs.includes(place.placeId) && labelOf(actor.name) !== '')
    const peer = peers[Math.floor(random() * peers.length)]
    const incPool = job
      ? INCIDENTS_BY_KIND.job
      : isPractice
        ? INCIDENTS_BY_KIND.practice
        : !place.indoor
          ? INCIDENTS_BY_KIND.outdoor
          : INCIDENTS_BY_KIND.indoor
    const metPeer = peer !== undefined && random() < 0.35 && !usedIncidentTitles.has(`遇到${labelOf(peer.name)}`)
    const title = metPeer
      ? `遇到${labelOf(peer.name)}`
      : pickDistinct(incPool, usedIncidentTitles, random)
    if (metPeer) usedIncidentTitles.add(title)
    const detail = title.startsWith('遇到一处')
      ? `在${placeName}做「${taskName || occupation || '手上的事'}」时留了一处待复核。`
      : metPeer
        ? `在${placeName}偶遇了${labelOf(peer.name)}，顺带聊了几句近况。`
        : `在${placeName}${taskName !== '' ? `「${taskName}」期间` : ''}，${title}，原先的节奏稍有变化。`
    if (add('incident', 0.52 + random() * 0.23, 5, title,
      title.startsWith('遇到一处') ? { target: 'energy', delta: -2, detail } : { target: 'mood', delta: metPeer ? 2 : -1, detail })) incidentCount++
    const candidate = `${placeName}${taskName !== '' ? `「${taskName}」` : ''}的小进展`
    if (worthTelling === 0 && (job || isPractice || !place.indoor) && !used.has(candidate) && random() < Math.max(config.worthTellingShare, 0.18) &&
      add('worth-telling', 0.84, 4, candidate, { target: 'mood', delta: 2, detail: `在${placeName}做「${taskName || occupation || '手上的事'}」时顺出了一处挺有意思的小进展。` })) worthTelling++
  }
  happenings.sort((a, b) => Date.parse(a.atIso) - Date.parse(b.atIso))
  const facts = happeningsToFacts(happenings)
  return { dateKey, happenings, facts, counts: { fragment: fragments, incident: incidentCount,
    'worth-telling': worthTelling, total: happenings.length, facts: facts.length } }
}

/**
 * 事件 → 事实草稿。
 *
 * 每条事件至少 2 条事实（事件本身 + 一个后果），值得说的给 3 条。
 * **来源只允许 `simulated` / `derived`**：这条约束替代了"补造外部动作"的诱惑。
 */
export function happeningsToFacts(happenings: readonly Happening[], phase: 'start' | 'complete' = 'complete'): FactDraft[] {
  const drafts: FactDraft[] = []
  for (const happening of happenings) {
    const atIso = happening.replyException !== undefined && phase === 'complete'
      ? isoAt(Date.parse(happening.atIso) + happening.minutes * MINUTE)
      : happening.atIso
    // 键与值沿用引擎的活动事实形状（`activity.<id>.state` / `.outcome`）：
    // 这样"近期经历"生成器不需要为计划外事件开特例就能读到它们。
    drafts.push({
      kind: 'activity',
      key: `activity.${happening.happeningId}.state`,
      value: phase === 'start' ? 'in-progress' : 'completed',
      atIso,
      sourceKind: 'simulated',
      locator: happening.happeningId,
    })
    if (phase === 'start') continue
    drafts.push({
      kind: 'activity',
      key: `activity.${happening.happeningId}.outcome`,
      value: {
        state: 'completed',
        summary: happening.effects[0]?.detail ?? happening.title,
        progressDelta: 1,
        minutes: happening.minutes,
        causeRefs: [...happening.causeRefs],
        shareable: happening.shareable,
        ambient: happening.kind,
      },
      atIso,
      sourceKind: 'simulated',
      locator: happening.happeningId,
    })
    for (const effect of happening.effects) {
      const kind: FactDraft['kind'] =
        effect.target === 'energy'
          ? 'body-state'
          : effect.target === 'mood'
            ? 'mood-state'
            : effect.target === 'location'
              ? 'location'
              : 'activity'
      drafts.push({
        kind,
        key: `ambient.effect.${effect.target}`,
        value: {
          detail: effect.detail,
          ...(effect.delta === undefined ? {} : { delta: effect.delta }),
          from: happening.happeningId,
        },
        atIso,
        sourceKind: 'derived',
        locator: happening.happeningId,
      })
    }
    if (happening.kind === 'worth-telling') {
      drafts.push({
        kind: 'activity',
        key: 'ambient.worth-telling',
        value: { title: happening.title, detail: happening.effects[0]?.detail ?? happening.title },
        atIso,
        sourceKind: 'simulated',
        locator: happening.happeningId,
      })
    }
  }
  return drafts
}

/** 孤儿检查：每条偶发/值得说都必须能追到真实存在的日程块。 */
export function findOrphans(
  happenings: readonly Happening[],
  blocks: readonly PlannedBlock[]
): readonly Happening[] {
  const known = new Set(blocks.map((block) => block.blockId))
  return happenings.filter(
    (happening) => happening.causeRefs.length === 0 || happening.causeRefs.some((ref) => !known.has(ref))
  )
}
