import { makeRng } from './random.ts'
import { novelSessionPace } from './novel-pace.ts'
import { creativeKindOf } from './creative-artifacts.ts'
import { shiftWeekSchedule, weekScopedBlockId } from './schedule-view.ts'
import { synthesizeWeek } from './schedule-synth.ts'
import {
  BROWSE_PLATFORM_KEYS,
  resolveLeisureWeights,
  type BrowsePlatformKey,
  type LifeScheduleSettings,
  type ResolvedLeisureWeights,
} from './generation-settings.ts'
import type { ScheduleBlock, WeekSchedule } from './schedule.ts'
import { creativeBlockId, type CreativePlan, type CreativeProject } from './creative-plan.ts'
import { isOpenAt, travelMinutesFrom } from '../world/spatial.ts'
import type { Place, WorldModel } from '../world/world-model.ts'

const DAY_MS = 86_400_000
const MINUTE_MS = 60_000
const GENERATED_PREFIX = 'daily-'

const dateMs = (date: string) => Date.parse(`${date}T00:00:00Z`)
const dateKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

function validDay(date: string): boolean {
  const ms = dateMs(date)
  return Number.isFinite(ms) && dateKey(ms) === date
}

/** Use the template's boundary where available, including weeks before it. */
export function periodFor(date: string, template?: WeekSchedule) {
  if (!validDay(date)) return undefined
  const time = dateMs(date)
  const anchor = template?.weekStart.slice(0, 10) ?? '1970-01-05'
  const base = validDay(anchor) ? dateMs(anchor) : dateMs('1970-01-05')
  const index = Math.floor((time - base) / (7 * DAY_MS))
  const start = dateKey(base + index * 7 * DAY_MS)
  return { start, index, days: Array.from({ length: 7 }, (_, i) => dateKey(dateMs(start) + i * DAY_MS)) }
}

function fitsAtHome(
  model: WorldModel,
  home: Place,
  offsetMinutes: number,
  blocks: readonly ScheduleBlock[],
  start: number,
  end: number,
  split?: ScheduleBlock,
): boolean {
  return isOpenAt(home, start, offsetMinutes) && isOpenAt(home, end, offsetMinutes) && blocks.every((block) => {
    if (block === split) return true
    const toHome = travelMinutesFrom(model, block.placeId, home.placeId) * MINUTE_MS
    const fromHome = travelMinutesFrom(model, home.placeId, block.placeId) * MINUTE_MS
    return Date.parse(block.endIso) + toHome <= start || Date.parse(block.startIso) - fromHome >= end
  })
}

function studyBlocks(
  blocks: readonly ScheduleBlock[],
  days: readonly string[],
  model: WorldModel,
  offset: string,
  offsetMinutes: number,
): readonly { readonly study: ScheduleBlock; readonly split?: ScheduleBlock }[] {
  const home = model.places.get(model.homePlaceId)
  if (home === undefined) return []
  return days.flatMap((day) => {
    const evening = (hour: string) => Date.parse(`${day}T${hour}:00${offset}`)
    const dayStart = evening('00:00')
    const dayEnd = dayStart + DAY_MS
    const scheduled = blocks.filter((block) => Date.parse(block.startIso) < dayEnd && Date.parse(block.endIso) > dayStart)
      .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
    if (scheduled.some((block) => /^(study|class|lesson)$/iu.test(block.activityKind))) return []
    const duration = 35 * MINUTE_MS
    const earliest = evening('17:30')
    const precedingSleep = scheduled.find((block) => block.activityKind === 'sleep' && Date.parse(block.startIso) < dayStart)
    const latest = Math.min(evening('22:00'), precedingSleep === undefined ? dayEnd : Date.parse(precedingSleep.startIso) + DAY_MS)
    const makeStudy = (start: number): ScheduleBlock => ({
      dateIso: day, blockId: `${GENERATED_PREFIX}study-reading-${day}`, activityKind: 'study',
      startIso: new Date(start).toISOString(), endIso: new Date(start + duration).toISOString(), placeId: home.placeId,
      effort: 2, socialLoad: 0, preconditions: [], failMode: 'none', conflictIds: [],
      expectedOutput: '自主阅读与整理资料',
      description: `在${home.name}留出一段阅读时间，挑一个想弄明白的问题，边读边记下可以查证的线索。`,
    })
    const fits = (start: number, end: number, split?: ScheduleBlock): boolean =>
      fitsAtHome(model, home, offsetMinutes, scheduled, start, end, split)
    for (let start = earliest; start + duration <= latest; start += 15 * MINUTE_MS) {
      if (fits(start, start + duration)) return [{ study: makeStudy(start) }]
    }
    for (const block of scheduled) {
      if (block.placeId !== home.placeId || block.activityKind !== 'rest' || block.conflictIds.length > 0 ||
        block.preconditions.length > 0 || block.effort > 1) continue
      const start = Math.max(earliest, Date.parse(block.startIso))
      const end = start + duration
      if (end > latest || end + 30 * MINUTE_MS > Date.parse(block.endIso) || !fits(start, end, block)) continue
      return [{ study: makeStudy(start), split: block }]
    }
    return []
  })
}

function placeCreativeSessions(input: {
  readonly blocks: readonly ScheduleBlock[]
  readonly days: readonly string[]
  readonly plan: CreativePlan
  readonly model: WorldModel
  readonly characterId: string
  readonly offset: string
  readonly offsetMinutes: number
  readonly generatedFromMs?: number
}): readonly ScheduleBlock[] {
  const { model, days, offset, offsetMinutes, characterId, generatedFromMs } = input
  const home = model.places.get(model.homePlaceId)
  if (home === undefined || input.plan.projects.length === 0) return input.blocks

  const seed = `creative:${model.worldId}:${characterId}:${days[0]}`
  const projects = input.plan.projects.map((project) => ({
    project,
    rank: makeRng(`${seed}:project:${project.projectId}`)(),
    days: days.map((day) => ({ day, rank: makeRng(`${seed}:${project.projectId}:${day}`)() }))
      .sort((a, b) => a.rank - b.rank).map(({ day }) => day),
    sessions: [] as ScheduleBlock[],
  })).sort((a, b) => a.rank - b.rank)
  const placed = [...input.blocks]
  const usedDays = new Set(placed.filter((block) => block.activityKind === 'creative' && days.includes(block.dateIso))
    .map((block) => block.dateIso))
  const floor = generatedFromMs ?? Number.NEGATIVE_INFINITY
  const canSplit = (block: ScheduleBlock): boolean => block.placeId === home.placeId && block.activityKind === 'rest' &&
    block.effort <= 1 && block.socialLoad === 0 && block.preconditions.length === 0 && block.conflictIds.length === 0 &&
    Date.parse(block.startIso) >= floor &&
    (block.blockId.includes('-flex-') || /^(空闲|自由时间|留白|晚间空档)$/u.test(block.expectedOutput.trim()))

  const slotFor = (day: string, project: CreativeProject) => {
    const at = (time: string) => Date.parse(`${day}T${time}:00${offset}`)
    const dayStart = at('00:00')
    const overnight = placed.find((block) => block.activityKind === 'sleep' &&
      Date.parse(block.startIso) < dayStart && Date.parse(block.endIso) > dayStart)
    // Night sleep is assigned to the wake date. Use the preceding night's bedtime as a bound
    // even when this is the last day in the visible weekly schedule.
    const bedtime = overnight === undefined ? Infinity : Date.parse(overnight.startIso) + DAY_MS
    const windows = [[at('18:00'), Math.min(at('22:00'), bedtime)], [at('13:00'), at('16:30')]] as const
    const step = 5 * MINUTE_MS
    const duration = project.sessionMinutes * MINUTE_MS
    for (const [earliest, latest] of windows) {
      const startAt = Math.ceil(Math.max(earliest, floor) / step) * step
      for (let start = startAt; start + duration <= latest; start += step) {
        if (fitsAtHome(model, home, offsetMinutes, placed, start, start + duration)) return { start }
      }
    }
    for (const [earliest, latest] of windows) {
      for (const split of placed.filter(canSplit).sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))) {
        const before = Date.parse(split.startIso)
        const after = Date.parse(split.endIso)
        const start = Math.ceil(Math.max(earliest, before, floor) / step) * step
        const end = start + duration
        if (end > Math.min(latest, after) || after - before < duration + 15 * MINUTE_MS ||
          (start > before && start - before < 10 * MINUTE_MS) ||
          (end < after && after - end < 10 * MINUTE_MS)) continue
        if (fitsAtHome(model, home, offsetMinutes, placed, start, end, split)) return { start, split }
      }
    }
    return undefined
  }

  for (let round = 0; round < days.length && usedDays.size < days.length; round += 1) {
    const beforeRound = usedDays.size
    for (const { project, days: priority, sessions } of projects) {
      if (sessions.length >= project.sessionsPerWeek) continue
      for (const day of priority) {
        if (usedDays.has(day)) continue
        const slot = slotFor(day, project)
        if (slot === undefined) continue
        const block: ScheduleBlock = {
          blockId: creativeBlockId(project.projectId, day), dateIso: day, activityKind: 'creative',
          startIso: new Date(slot.start).toISOString(),
          endIso: new Date(slot.start + project.sessionMinutes * MINUTE_MS).toISOString(),
          placeId: home.placeId, effort: 2, socialLoad: 0, preconditions: [], conflictIds: [], failMode: 'none',
          expectedOutput: project.title,
        }
        const split = slot.split
        if (split !== undefined) {
          const index = placed.indexOf(split)
          const before = Date.parse(split.startIso) < slot.start
          const after = Date.parse(block.endIso) < Date.parse(split.endIso)
          placed.splice(index, 1,
            ...(before ? [{ ...split, endIso: block.startIso }] : []),
            ...(after ? [{ ...split, startIso: block.endIso, blockId: before ? split.blockId + '-after-creative' : split.blockId }] : []),
          )
        }
        sessions.push(block)
        placed.push(block)
        usedDays.add(day)
        break
      }
    }
    if (usedDays.size === beforeRound) break
  }

  const descriptions = new Map<string, string>()
  for (const { project, sessions } of projects) {
    const byDate = sessions.sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso))
    for (const [index, block] of byDate.entries()) {
      const opening = project.outline.length > 0 ? '对照提纲和已有稿件，找出这次能推进的一小段' : '理清手边材料，列下这一稿要解决的问题'
      const kind = creativeKindOf(project)
      const task = kind === 'script' || kind === 'game' ? (index === 0
        ? '挑一个可以独立验证的小功能，把它做成一份完整文件'
        : '沿用上一版的可用部分，处理一个边界或一项玩法反馈')
        : index === 0 ? opening : index === byDate.length - 1
          ? '回读已有稿件，修顺衔接，记下下一次要处理的地方'
          : '从上次停下的位置接着写，先推完手头的一小段'
      descriptions.set(block.blockId, `在${home.name}留${project.sessionMinutes}分钟做${project.format}《${project.title}》。${task}。创作方向：${project.purpose}`)
    }
  }
  return placed.map((block) => {
    const description = descriptions.get(block.blockId)
    return description === undefined ? block : { ...block, description }
  })
}

export interface PlatformAffinityBoost {
  readonly boost: number
  readonly focusTopic?: string
  readonly reason?: string
}

const leisureActivities = {
  bilibili: { kind: 'bilibili-browse', title: '刷一会儿 B 站', description: '翻翻感兴趣的视频', minMin: 15, maxMin: 20 },
  news: { kind: 'news-browse', title: '浏览网页新闻', description: '找几篇想读的新闻', minMin: 15, maxMin: 20 },
  offline: { kind: 'offline-leisure', title: '线下放松', description: '放下屏幕歇一会儿', minMin: 15, maxMin: 25 },
  zhihu: { kind: 'zhihu-browse', title: '刷一会儿知乎', description: '看看感兴趣的话题和回答', minMin: 15, maxMin: 20 },
  douyin: { kind: 'douyin-browse', title: '刷一会儿抖音', description: '刷刷感兴趣的短视频和热梗', minMin: 15, maxMin: 25 },
  xiaoheihe: { kind: 'xiaoheihe-browse', title: '刷一会儿小黑盒', description: '逛逛游戏资讯和社区动态', minMin: 15, maxMin: 20 },
  tieba: { kind: 'tieba-browse', title: '逛一会儿贴吧', description: '看看常逛贴吧的新帖和讨论', minMin: 15, maxMin: 20 },
  novel: { kind: 'novel-reading', title: '上网看几集小说', description: '接着追更书架上的 TXT 小说', minMin: 25, maxMin: 40 },
} as const

type LeisureKey = keyof typeof leisureActivities
const LEISURE_KEYS: readonly LeisureKey[] = ['bilibili', 'news', 'offline', 'zhihu', 'douyin', 'xiaoheihe', 'tieba', 'novel']
const LEGACY_LEISURE_KEYS: readonly LeisureKey[] = ['bilibili', 'news', 'offline']
const EMPTY_LEISURE_EXCLUSION: ReadonlySet<LeisureKey> = new Set()
const BROWSE_PLATFORM_SET: ReadonlySet<string> = new Set(BROWSE_PLATFORM_KEYS)

interface LeisurePlacement {
  readonly block: ScheduleBlock
  readonly split?: ScheduleBlock
}

interface LeisureOptions {
  readonly legacy: boolean
  readonly extended: boolean
  readonly slots: number
  readonly character: Record<string, unknown>
  readonly generation?: Partial<LifeScheduleSettings>
  readonly platformAffinity?: Readonly<Partial<Record<BrowsePlatformKey, PlatformAffinityBoost>>>
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** 描述里用的短文本：压平空白并截断，避免把整段人设抄进日程。 */
function compactText(value: unknown, max: number): string {
  return typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim().slice(0, max) : ''
}

function readCharacterInterests(character: Record<string, unknown>): readonly { readonly name: string; readonly practice: string }[] {
  const v2 = asRecord(character['v2'])
  const raw = v2?.['interests'] ?? character['interests']
  if (!Array.isArray(raw)) return []
  return raw.flatMap((entry) => {
    const record = asRecord(entry)
    if (record === undefined) return []
    const name = compactText(record['name'], 24)
    if (name === '') return []
    return [{ name, practice: compactText(record['practice'], 80) }]
  })
}

/** 小说题材：优先用设置里的 novelTopics，其次从兴趣名/做法里推断，绝不凭空造书名。 */
function novelTopicsOf(character: Record<string, unknown>, generation?: Partial<LifeScheduleSettings>): readonly string[] {
  const configured = generation?.novelTopics ?? []
  const inferred = readCharacterInterests(character)
    .filter((interest) => /小说|网文|阅读|文学|科幻|悬疑|奇幻|言情|历史|轻小说/u.test(`${interest.name} ${interest.practice}`))
    .map((interest) => interest.name)
  const seen = new Set<string>()
  return [...configured, ...inferred].flatMap((topic) => {
    const value = compactText(topic, 24)
    if (value === '' || seen.has(value)) return []
    seen.add(value)
    return [value]
  }).slice(0, 3)
}

function uniquePlaces(places: readonly Place[]): readonly Place[] {
  const seen = new Set<string>()
  return places.filter((place) => {
    if (seen.has(place.placeId)) return false
    seen.add(place.placeId)
    return true
  })
}

/** 休闲地点：小说优先书房/图书馆，线下优先公园/社区，其余留在桌面。 */
function preferredPlacesForKey(key: LeisureKey, model: WorldModel, home: Place): readonly Place[] {
  const reachable = (place: Place): boolean =>
    Number.isFinite(place.travelMinFromHome) && place.travelMinFromHome <= 35
  if (key === 'offline') {
    const outdoor = [...model.places.values()].filter((place) => place.placeId !== home.placeId && reachable(place) &&
      (place.category === 'outdoor' || place.category === 'third' || place.category === 'outdoor_third' ||
        /公园|广场|社区|河边|湖畔|绿道|街区|散步|咖啡|茶馆/u.test(place.name)))
      .sort((a, b) => a.travelMinFromHome - b.travelMinFromHome)
    return uniquePlaces([...outdoor, home])
  }
  if (key === 'novel') {
    const quiet = [...model.places.values()].filter((place) => place.placeId !== home.placeId && reachable(place) &&
      (place.category === 'library' || place.category === 'study' || place.category === 'bookstore' ||
        /书房|图书|阅览|书店|自习|阅读|咖啡馆|书吧/u.test(place.name)))
      .sort((a, b) => a.travelMinFromHome - b.travelMinFromHome)
    return uniquePlaces([...quiet, home])
  }
  if (key === 'douyin' || key === 'tieba' || key === 'bilibili' || key === 'zhihu' || key === 'xiaoheihe' || key === 'news') {
    return [home]
  }
  return [home]
}

function fitsAtPlace(
  model: WorldModel,
  place: Place,
  offsetMinutes: number,
  blocks: readonly ScheduleBlock[],
  start: number,
  end: number,
  split?: ScheduleBlock,
): boolean {
  return isOpenAt(place, start, offsetMinutes) && isOpenAt(place, end, offsetMinutes) && blocks.every((block) => {
    if (block === split) return true
    const toPlace = travelMinutesFrom(model, block.placeId, place.placeId) * MINUTE_MS
    const fromPlace = travelMinutesFrom(model, place.placeId, block.placeId) * MINUTE_MS
    return Date.parse(block.endIso) + toPlace <= start || Date.parse(block.startIso) - fromPlace >= end
  })
}

function pickWeightedLeisure(
  keys: readonly LeisureKey[],
  weights: ResolvedLeisureWeights,
  excluded: ReadonlySet<LeisureKey>,
  draw: number,
): LeisureKey | undefined {
  let total = 0
  for (const key of keys) if (!excluded.has(key)) total += Math.max(0, weights[key])
  if (total <= 0) return undefined
  let remaining = draw * total
  let fallback: LeisureKey | undefined
  for (const key of keys) {
    if (excluded.has(key)) continue
    const weight = Math.max(0, weights[key])
    if (weight <= 0) continue
    fallback = key
    remaining -= weight
    if (remaining < 0) return key
  }
  return fallback
}

/** 旧模式保留 10/15 分钟的短块；扩展模式按各活动的 min/max 取整分钟。 */
function leisureDuration(key: LeisureKey, random: number, compat: boolean): number {
  if (compat) return random < 0.5 ? 10 : 15
  const activity = leisureActivities[key]
  return activity.minMin + Math.floor(random * (activity.maxMin - activity.minMin + 1))
}

function extendedLeisureWindows(
  slotIndex: number,
  at: (time: string) => number,
  eveningEnd: number,
): readonly (readonly [number, number])[] {
  const windows: readonly (readonly [number, number])[] = [
    [at('12:10'), at('14:00')],
    [at('15:00'), at('17:00')],
    [at('18:15'), Math.min(at('20:15'), eveningEnd)],
    [at('20:15'), Math.min(at('22:00'), eveningEnd)],
  ]
  if (windows.length === 0) return []
  const rotation = slotIndex % windows.length
  return [...windows.slice(rotation), ...windows.slice(0, rotation)]
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end - start >= 15 * MINUTE_MS)
}

function findLeisureSlot(input: {
  readonly blocks: readonly ScheduleBlock[]
  readonly windows: readonly (readonly [number, number])[]
  readonly model: WorldModel
  readonly offsetMinutes: number
  readonly length: number
  readonly place: Place
  readonly splitCandidates: readonly ScheduleBlock[]
}): { readonly start: number; readonly split?: ScheduleBlock } | undefined {
  const { blocks, windows, model, offsetMinutes, length, place, splitCandidates } = input
  for (const [earliest, latest] of windows) {
    for (const split of splitCandidates) {
      const start = Math.max(earliest, Date.parse(split.startIso))
      const end = start + length
      if (end > Math.min(latest, Date.parse(split.endIso))) continue
      if (fitsAtPlace(model, place, offsetMinutes, blocks, start, end, split)) return { start, split }
    }
    for (let start = earliest; start + length <= latest; start += 5 * MINUTE_MS) {
      if (fitsAtPlace(model, place, offsetMinutes, blocks, start, start + length)) return { start }
    }
  }
  return undefined
}

function leisureDetail(
  key: LeisureKey,
  place: Place,
  fallback: string,
  interestNames: readonly string[],
  novelTopics: readonly string[],
  chapters: number | undefined,
  focusTopic = '',
): string {
  const placeName = place.name
  const hint = interestNames.filter((name) => name.length > 0).slice(0, 2).join('、')
  const focusSuffix = focusTopic === '' ? '' : `，顺便接着追「${focusTopic}」`
  switch (key) {
    case 'bilibili':
      return `在${placeName}点开 B 站，${hint === '' ? '翻翻首页推荐的视频' : `翻翻${hint}相关的视频`}，看到有意思的标题就先记下来${focusSuffix}`
    case 'zhihu':
      return `在${placeName}打开知乎，${hint === '' ? '刷几条感兴趣的话题和回答' : `看看${hint}相关的话题和回答`}，遇到有启发的就多读一会儿${focusSuffix}`
    case 'douyin':
      return `在${placeName}刷一会儿抖音，${hint === '' ? '看看首页推荐的短视频和热梗' : `刷刷${hint}相关的短视频和热梗`}，看到有趣的就顺手点个赞${focusSuffix}`
    case 'xiaoheihe':
      return `在${placeName}逛逛小黑盒，看看游戏资讯和社区动态${hint === '' ? '' : `，顺便留意${hint}的新消息`}${focusSuffix}`
    case 'tieba':
      return `在${placeName}逛逛贴吧，${hint === '' ? '看看常逛贴吧的新帖和讨论' : `看看${hint}相关贴吧的新帖和讨论`}，有意思的帖子就点进去读读${focusSuffix}`
    case 'novel': {
      const topic = novelTopics.slice(0, 2).join('、')
      const pace = chapters === undefined ? '按书长和本周阅读次数自动分章' : `每次最多读 ${chapters} 章`
      return `在${placeName}接着读书架上的小说，${pace}。${topic === '' ? '' : `最近偏爱${topic}题材，`}遇到喜欢的段落就停下来多读两遍`
    }
    case 'news':
      return `在${placeName}翻翻网页新闻，${hint === '' ? '挑几篇想读的报道' : `挑几篇和${hint}有关的报道`}，把值得留意的记下来`
    case 'offline':
      return `离开屏幕去${placeName}${/公园|广场|社区|河|湖|街|绿道/u.test(placeName) ? '走走' : '坐一会儿'}，让眼睛和脑子都歇一歇`
    default:
      return `在${placeName}歇一会儿，${fallback}`
  }
}

function extendedLeisureBlocks(
  blocks: readonly ScheduleBlock[],
  days: readonly string[],
  model: WorldModel,
  home: Place,
  characterId: string,
  offset: string,
  offsetMinutes: number,
  weights: ResolvedLeisureWeights,
  options: LeisureOptions,
): readonly LeisurePlacement[] {
  const slots = Math.max(1, Math.min(4, Math.trunc(options.slots)))
  const { chaptersPerSession: chapters } = novelSessionPace(options.generation ?? {})
  const interests = readCharacterInterests(options.character)
  const interestNames = interests.map((interest) => interest.name)
  const topics = novelTopicsOf(options.character, options.generation)
  const placements: LeisurePlacement[] = []

  for (const day of days) {
    if (blocks.some((block) => block.dateIso === day &&
      LEISURE_KEYS.some((key) => leisureActivities[key].kind === block.activityKind))) continue
    const at = (time: string): number => Date.parse(`${day}T${time}:00${offset}`)
    const dayStart = at('00:00')
    const overnight = blocks.find((block) => block.activityKind === 'sleep' &&
      Date.parse(block.startIso) < dayStart && Date.parse(block.endIso) > dayStart)
    const eveningEnd = Math.min(at('22:00'), overnight === undefined ? Infinity : Date.parse(overnight.startIso) + DAY_MS)
    const random = makeRng('leisure:' + model.worldId + ':' + characterId + ':' + day)
    const working = [...blocks]
    const chosen = new Set<LeisureKey>()
    const usedSplitIds = new Set<string>()

    const rotation = options.generation?.rotateBrowsePlatforms
      ? rotatingPlatforms(day, slots, weights) : []
    // 保留权重抽取。若本周还没排上，最后两天尝试留一个时段，避免平台轮换占满整周。
    const reserveNovel = weights.novel > 0 && day >= days[days.length - 2]! &&
      !placements.some(({ block }) => block.activityKind === 'novel-reading')
    for (let slot = 0; slot < slots; slot += 1) {
      const draw = random()
      const weighted = pickWeightedLeisure(LEISURE_KEYS, weights, chosen, draw)
      const key = (reserveNovel && slot === slots - 1 && !chosen.has('novel')) || (slots === 1 && weighted === 'novel')
        ? 'novel' : rotation[slot] ?? weighted
      if (key === undefined) break
      chosen.add(key)
      const affinity = BROWSE_PLATFORM_SET.has(key) ? options.platformAffinity?.[key as BrowsePlatformKey] : undefined
      const focusTopic = affinity !== undefined && affinity.boost >= 3 && typeof affinity.focusTopic === 'string'
        ? affinity.focusTopic.trim()
        : ''
      const baseMinutes = leisureDuration(key, random(), false)
      const minutes = focusTopic !== '' ? Math.min(40, baseMinutes + 10) : baseMinutes
      const length = minutes * MINUTE_MS
      const windows = extendedLeisureWindows(slot, at, eveningEnd)
      const splitCandidates = blocks.filter((block) => block.dateIso === day && block.placeId === home.placeId &&
        block.activityKind === 'rest' && block.preconditions.length === 0 && block.conflictIds.length === 0 &&
        block.effort <= 1 && !usedSplitIds.has(block.blockId))
      let placement: { readonly start: number; readonly place: Place; readonly split?: ScheduleBlock } | undefined
      for (const place of preferredPlacesForKey(key, model, home)) {
        const found = findLeisureSlot({
          blocks: working, windows, model, offsetMinutes, length, place,
          splitCandidates: place.placeId === home.placeId ? splitCandidates : [],
        })
        if (found === undefined) continue
        placement = { start: found.start, place, ...(found.split === undefined ? {} : { split: found.split }) }
        break
      }
      if (placement === undefined) continue

      const activity = leisureActivities[key]
      const title = key !== 'novel' ? activity.title : chapters === undefined ? '读小说（自动分章）' : `读小说（最多 ${chapters} 章）`
      const block: ScheduleBlock = {
        blockId: GENERATED_PREFIX + activity.kind + '-' + day,
        dateIso: day,
        activityKind: activity.kind,
        startIso: new Date(placement.start).toISOString(),
        endIso: new Date(placement.start + length).toISOString(),
        placeId: placement.place.placeId,
        effort: 1,
        socialLoad: 0,
        preconditions: [],
        conflictIds: [],
        failMode: 'none',
        expectedOutput: title,
        description: leisureDetail(key, placement.place, activity.description, interestNames, topics, chapters, focusTopic),
      }
      const split = placement.split
      if (split !== undefined) {
        usedSplitIds.add(split.blockId)
        const index = working.indexOf(split)
        if (index >= 0) {
          const before = Date.parse(split.startIso) < placement.start
          const after = Date.parse(block.endIso) < Date.parse(split.endIso)
          working.splice(index, 1,
            ...(before ? [{ ...split, endIso: block.startIso }] : []),
            ...(after ? [{ ...split, startIso: block.endIso, blockId: before ? split.blockId + '-after-leisure' : split.blockId }] : []),
          )
        }
      }
      working.push(block)
      placements.push({ block, ...(split === undefined ? {} : { split }) })
    }
  }
  return placements
}

function leisureBlocks(
  blocks: readonly ScheduleBlock[],
  days: readonly string[],
  model: WorldModel,
  characterId: string,
  offset: string,
  offsetMinutes: number,
  weights: ResolvedLeisureWeights,
  options: LeisureOptions,
): readonly LeisurePlacement[] {
  const home = model.places.get(model.homePlaceId)
  if (home === undefined) return []
  const keys = options.extended ? LEISURE_KEYS : LEGACY_LEISURE_KEYS
  const total = keys.reduce((sum, key) => sum + Math.max(0, weights[key]), 0)
  if (total <= 0) return []
  if (options.extended) {
    return extendedLeisureBlocks(blocks, days, model, home, characterId, offset, offsetMinutes, weights, options)
  }

  const { legacy } = options
  const candidates = days.map((day) => {
    const random = makeRng((legacy ? 'bilibili-browse:' : 'leisure:') + model.worldId + ':' + characterId + ':' + day)
    return { day, priority: random(), draw: legacy ? 0 : random(), duration: random() < 0.5 ? 10 : 15 }
  }).sort((a, b) => a.priority - b.priority).slice(0, legacy ? 3 : 5)

  return candidates.flatMap(({ day, duration, draw }) => {
    if (blocks.some((block) => block.dateIso === day && keys.some((key) => leisureActivities[key].kind === block.activityKind))) return []
    const chosen = pickWeightedLeisure(keys, weights, EMPTY_LEISURE_EXCLUSION, draw)
    if (chosen === undefined) return []
    const activity = leisureActivities[chosen]
    const at = (time: string) => Date.parse(`${day}T${time}:00${offset}`)
    const length = duration * MINUTE_MS
    const dayStart = at('00:00')
    const overnight = blocks.find((block) => block.activityKind === 'sleep' &&
      Date.parse(block.startIso) < dayStart && Date.parse(block.endIso) > dayStart)
    const eveningEnd = Math.min(at('22:00'), overnight === undefined ? Infinity : Date.parse(overnight.startIso) + DAY_MS)
    const build = (start: number): ScheduleBlock => ({
      blockId: GENERATED_PREFIX + activity.kind + '-' + day, dateIso: day, activityKind: activity.kind,
      startIso: new Date(start).toISOString(), endIso: new Date(start + length).toISOString(),
      placeId: home.placeId, effort: 1, socialLoad: 0, preconditions: [], conflictIds: [], failMode: 'none',
      expectedOutput: legacy ? 'B 站浏览时间' : activity.title,
      description: legacy ? '晚上在' + home.name + '留十来分钟，看看有没有感兴趣的视频。'
        : '在' + home.name + '歇十来分钟，' + activity.description + '。',
    })
    const eligible = legacy ? [] : blocks.filter((block) => block.dateIso === day && block.placeId === home.placeId &&
      block.activityKind === 'rest' && block.preconditions.length === 0 && block.conflictIds.length === 0 && block.effort <= 1)
    const windows: readonly (readonly [number, number])[] =
      legacy ? [[at('18:45'), eveningEnd]] : [[at('18:45'), eveningEnd], [at('12:15'), at('14:00')]]
    for (const [earliest, latest] of windows) {
      for (const split of eligible) {
        const start = Math.max(earliest, Date.parse(split.startIso))
        if (start + length <= Math.min(latest, Date.parse(split.endIso)) &&
          fitsAtHome(model, home, offsetMinutes, blocks, start, start + length, split)) return [{ block: build(start), split }]
      }
      for (let start = earliest; start + length <= latest; start += 5 * MINUTE_MS) {
        if (fitsAtHome(model, home, offsetMinutes, blocks, start, start + length)) return [{ block: build(start) }]
      }
    }
    return []
  })
}

/** Anchor the rotation to the calendar, so previews, adjacent weeks and restarts agree. */
export function rotatingPlatforms(day: string, slots: number, weights: ResolvedLeisureWeights): BrowsePlatformKey[] {
  const pool = BROWSE_PLATFORM_KEYS.filter(key => weights[key] > 0)
  if (!pool.length || slots < 1) return []
  const ordinal = Math.floor(Date.parse(day + 'T00:00:00Z') / DAY_MS)
  if (!Number.isFinite(ordinal)) return []
  const count = Math.min(pool.length, slots >= 3 ? 2 : 1)
  const start = ((ordinal * count) % pool.length + pool.length) % pool.length
  return Array.from({length: count}, (_, index) => pool[(start + index) % pool.length]!)
}

export function buildRotatingWeek(input: {
  readonly date: string
  readonly template?: WeekSchedule
  readonly model: WorldModel
  readonly character: Record<string, unknown>
  readonly offset: string
  readonly offsetMinutes: number
  readonly scheduleStudy: boolean
  readonly scheduleBilibiliBrowsing?: boolean
  readonly leisureWeights?: LifeScheduleSettings['leisureWeights']
  readonly creativePlan?: CreativePlan
  readonly generation?: Partial<LifeScheduleSettings> & Pick<LifeScheduleSettings, 'rhythm' | 'sensoryDetails'>
  readonly generatedFromMs?: number
  readonly skeletonOnly?: boolean
  readonly recentActivityTitles?: readonly string[]
  readonly dynamicEntropy?: number
  readonly connectedBrowsePlatforms?: readonly BrowsePlatformKey[]
  readonly platformAffinity?: Readonly<Partial<Record<BrowsePlatformKey, PlatformAffinityBoost>>>
}): WeekSchedule | undefined {
  const period = periodFor(input.date, input.template)
  if (period === undefined) return undefined
  const { start, index, days } = period
  const characterId = String(input.character['characterId'] ?? '')
  const generation = input.generation
  const studyDays = (() => {
    const count = generation?.studyDaysPerWeek
    if (count === undefined || count >= 7) return days
    if (count <= 0) return []
    const seed = `study-days:${input.model.worldId}:${characterId}:${days[0]}`
    const ranked = days.map((day) => ({ day, rank: makeRng(`${seed}:${day}`)() }))
      .sort((a, b) => a.rank - b.rank)
    const picked = new Set(ranked.slice(0, count).map(({ day }) => day))
    return days.filter((day) => picked.has(day))
  })()
  const seed = Math.floor(makeRng(`schedule:${input.model.worldId}:${String(input.character['characterId'] ?? '')}:${start}`)() * 0x7fffffff)
  const generated = synthesizeWeek({
    model: input.model, character: input.character, weekStart: start, seed,
    ...(input.generation === undefined ? {} : { generation: input.generation }),
    ...(input.skeletonOnly === undefined ? {} : { skeletonOnly: input.skeletonOnly }),
    ...(input.recentActivityTitles === undefined ? {} : { recentActivityTitles: input.recentActivityTitles }),
    ...(input.dynamicEntropy === undefined ? {} : { dynamicEntropy: input.dynamicEntropy }),
  })
  const blocks: ScheduleBlock[] = generated.ok ? generated.value.days.flatMap((day) => day.blocks).map((block) => {
    const overnight = block.end < block.start
    // 夜间睡眠由醒来的那天结算。当天的定时推进才会在睡眠结束后处理它。
    const startDate = overnight && block.activityKind === 'sleep' ? dateKey(dateMs(block.dateIso) - DAY_MS) : block.dateIso
    const endDate = overnight && block.activityKind !== 'sleep' ? dateKey(dateMs(block.dateIso) + DAY_MS) : block.dateIso
    return {
      dateIso: block.dateIso,
      blockId: GENERATED_PREFIX + weekScopedBlockId(block.blockId, index),
      startIso: `${startDate}T${block.start}:00${input.offset}`,
      endIso: `${endDate}T${block.end}:00${input.offset}`,
      activityKind: block.activityKind, placeId: block.placeId, effort: block.effort, socialLoad: block.socialLoad,
      preconditions: [], expectedOutput: block.title, failMode: 'none', conflictIds: [],
      ...(block.plannedTitle === undefined ? {} : { plannedTitle: block.plannedTitle }),
      ...(block.description === undefined ? {} : { description: block.description }),
    }
  }) : []
  const base: WeekSchedule | undefined = blocks.length > 0
    ? { weekStart: start, weekLabel: input.template?.weekLabel ?? '', blocks, conflicts: [] }
    : input.template === undefined ? undefined : shiftWeekSchedule(input.template, index)
  if (base === undefined) return undefined
  const available = ({ blockId, startIso }: ScheduleBlock) => input.generatedFromMs === undefined ||
    !blockId.startsWith(GENERATED_PREFIX) || Date.parse(startIso) >= input.generatedFromMs
  const study = input.scheduleStudy ? studyBlocks(base.blocks, studyDays, input.model, input.offset, input.offsetMinutes)
    .filter(({ study: block, split }) => available(block) && (split === undefined || available(split))) : []
  const placements = new Map(study.flatMap(({ split, study: block }) => split === undefined ? [] : [[split.blockId, block]] as const))
  const regular = base.blocks.flatMap((block) => {
    const placed = placements.get(block.blockId)
    if (placed === undefined) return [block]
    const before = Date.parse(placed.startIso) - Date.parse(block.startIso) >= 10 * MINUTE_MS
    const after = { ...block, blockId: before ? block.blockId + '-after-study' : block.blockId, startIso: placed.endIso }
    return before ? [{ ...block, endIso: placed.startIso }, after] : [after]
  })
  const withStudy = [...regular, ...study.map(({ study: block }) => block)]
  const placed = input.creativePlan === undefined ? withStudy : placeCreativeSessions({
    blocks: withStudy, days: days.filter((day) => input.creativePlan?.startsOn === undefined || day >= input.creativePlan.startsOn),
    plan: input.creativePlan, model: input.model, characterId,
    offset: input.offset, offsetMinutes: input.offsetMinutes,
    ...(input.generatedFromMs === undefined ? {} : { generatedFromMs: input.generatedFromMs }),
  })
  const hasConnectedBrowse = input.connectedBrowsePlatforms !== undefined && input.connectedBrowsePlatforms.length > 0
  const hasExplicitDouyin =
    (input.leisureWeights !== undefined && hasOwn(input.leisureWeights, 'douyin')) ||
    (generation !== undefined && hasOwn(generation, 'enableDouyinBrowsing')) ||
    input.platformAffinity?.douyin !== undefined
  const hasExplicitTieba =
    (input.leisureWeights !== undefined && hasOwn(input.leisureWeights, 'tieba')) ||
    (generation !== undefined && hasOwn(generation, 'enableTiebaBrowsing')) ||
    input.platformAffinity?.tieba !== undefined
  const hasAnyAffinityBoost =
    input.platformAffinity !== undefined &&
    BROWSE_PLATFORM_KEYS.some((platform) => (input.platformAffinity?.[platform]?.boost ?? 0) > 0)

  const hasExtendedWeights = input.leisureWeights !== undefined &&
    (hasOwn(input.leisureWeights, 'zhihu') ||
      hasOwn(input.leisureWeights, 'xiaoheihe') ||
      hasOwn(input.leisureWeights, 'douyin') ||
      hasOwn(input.leisureWeights, 'tieba') ||
      hasOwn(input.leisureWeights, 'novel'))
  const hasNovelSettings = generation !== undefined && (generation.enableNovelReading === true ||
    hasOwn(generation, 'novelReadingMode') || hasOwn(generation, 'novelChaptersPerSession'))
  const hasExtendedGeneration = generation !== undefined && (
    hasNovelSettings ||
    hasOwn(generation, 'enableZhihuBrowsing') ||
    hasOwn(generation, 'enableXiaoheiheBrowsing') ||
    hasOwn(generation, 'enableDouyinBrowsing') ||
    hasOwn(generation, 'enableTiebaBrowsing') ||
    hasOwn(generation, 'enableNovelReading') ||
    hasOwn(generation, 'dailyLeisureSlots'))
  const extended = hasExtendedWeights || hasExtendedGeneration || hasConnectedBrowse || hasExplicitDouyin || hasExplicitTieba || hasAnyAffinityBoost
  const legacy = input.leisureWeights === undefined && !hasNovelSettings && !hasConnectedBrowse && !hasExplicitDouyin && !hasExplicitTieba && !hasAnyAffinityBoost
  const wantsLeisure = input.leisureWeights !== undefined || input.scheduleBilibiliBrowsing === true || extended
  let leisure: readonly LeisurePlacement[] = []
  if (wantsLeisure) {
    const resolved = resolveLeisureWeights(input.leisureWeights)
    const boostOf = (platform: BrowsePlatformKey): number =>
      Math.max(0, Math.min(10, Math.round(input.platformAffinity?.[platform]?.boost ?? 0)))

    let effective: ResolvedLeisureWeights
    if (legacy) {
      effective = { bilibili: 1, news: 0, offline: 0, zhihu: 0, douyin: 0, xiaoheihe: 0, tieba: 0, novel: 0 }
    } else if (input.connectedBrowsePlatforms !== undefined) {
      const connectedSet = new Set<BrowsePlatformKey>(input.connectedBrowsePlatforms)
      const toggleOf = (platform: BrowsePlatformKey): boolean | undefined => {
        switch (platform) {
          case 'bilibili':
            return hasOwn(generation ?? {}, 'enableBilibiliBrowsing')
              ? generation?.enableBilibiliBrowsing
              : (input.scheduleBilibiliBrowsing === true ? true : undefined)
          case 'zhihu': return generation?.enableZhihuBrowsing
          case 'douyin': return generation?.enableDouyinBrowsing
          case 'xiaoheihe': return generation?.enableXiaoheiheBrowsing
          case 'tieba': return generation?.enableTiebaBrowsing
        }
      }
      const browseWeight = (platform: BrowsePlatformKey): number => {
        const toggle = toggleOf(platform)
        if (toggle === false || resolved[platform] === 0) return 0
        const boost = boostOf(platform)
        if (connectedSet.has(platform) || (toggle === true && generation?.allowPublicBrowsing !== false)) {
          return resolved[platform] > 0 || boost > 0 ? resolved[platform] + boost : 0
        }
        return 0
      }
      effective = {
        ...resolved,
        bilibili: browseWeight('bilibili'),
        zhihu: browseWeight('zhihu'),
        douyin: browseWeight('douyin'),
        xiaoheihe: browseWeight('xiaoheihe'),
        tieba: browseWeight('tieba'),
        novel: generation?.enableNovelReading === false ? 0 : resolved.novel,
      }
    } else {
      const bilibiliBoost = boostOf('bilibili')
      const bilibiliEnabled =
        generation?.enableBilibiliBrowsing !== false &&
        (generation?.enableBilibiliBrowsing === true ||
          input.scheduleBilibiliBrowsing === true ||
          (input.scheduleBilibiliBrowsing !== false && bilibiliBoost > 0))
      const zhihuBoost = boostOf('zhihu')
      const xiaoheiheBoost = boostOf('xiaoheihe')
      const douyinBoost = boostOf('douyin')
      const tiebaBoost = boostOf('tieba')
      effective = {
        ...resolved,
        bilibili: bilibiliEnabled && (resolved.bilibili > 0 || bilibiliBoost > 0) ? resolved.bilibili + bilibiliBoost : 0,
        zhihu: generation?.enableZhihuBrowsing === false ? 0 : (resolved.zhihu > 0 || zhihuBoost > 0 ? resolved.zhihu + zhihuBoost : 0),
        douyin: hasExplicitDouyin && generation?.enableDouyinBrowsing !== false && (resolved.douyin > 0 || douyinBoost > 0)
          ? resolved.douyin + douyinBoost
          : 0,
        xiaoheihe: generation?.enableXiaoheiheBrowsing === false ? 0 : (resolved.xiaoheihe > 0 || xiaoheiheBoost > 0 ? resolved.xiaoheihe + xiaoheiheBoost : 0),
        tieba: hasExplicitTieba && generation?.enableTiebaBrowsing !== false && (resolved.tieba > 0 || tiebaBoost > 0)
          ? resolved.tieba + tiebaBoost
          : 0,
        novel: generation?.enableNovelReading === false ? 0 : resolved.novel,
      }
    }
    leisure = leisureBlocks(placed, days, input.model, characterId, input.offset, input.offsetMinutes, effective, {
      legacy,
      extended,
      slots: generation?.dailyLeisureSlots ?? 2,
      character: input.character,
      ...(generation === undefined ? {} : { generation }),
      ...(input.platformAffinity === undefined ? {} : { platformAffinity: input.platformAffinity }),
    }).filter(({ block, split }) => available(block) && (split === undefined || available(split)))
  }
  const replacements = new Map(leisure.flatMap(({ block, split }) => split === undefined ? [] : [[split.blockId, block]] as const))
  const remaining = placed.flatMap((block) => {
    const chosen = replacements.get(block.blockId)
    if (chosen === undefined) return [block]
    const before = Date.parse(chosen.startIso) > Date.parse(block.startIso)
    const after = Date.parse(block.endIso) > Date.parse(chosen.endIso)
    return [
      ...(before ? [{ ...block, endIso: chosen.startIso }] : []),
      ...(after ? [{ ...block, blockId: before ? block.blockId + '-after-leisure' : block.blockId, startIso: chosen.endIso }] : []),
    ]
  })
  return { ...base, blocks: [...remaining, ...leisure.map(({ block }) => block)]
    .filter(available).sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso)) }
}
