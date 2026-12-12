/**
 * 世界层 · 世界模型
 *
 * 作用域：把 persona 的世界书 + 角色卡读成生活引擎可以直接用的**只读**模型（§08.3、§08.6、§08.7）。
 * 为什么单独一层：世界事实（地点、通行时间、开放时段、NPC、里程碑、身体约束）属于人设，生活引擎
 * 只负责"在约束里推进"，不能一边推进一边改世界规则（§07.3 稳定层）。
 *
 * 加载即校验：缺字段直接失败并说清缺什么。宁可启动失败，也不要带着半个世界跑起来——
 * 半个世界会让生活模型凭空编地点与人物。
 *
 * 失败语义：`loadWorldModel` 返回 `Result`，`INVALID_ARGUMENT` 表示世界书/角色卡结构不达要求。
 * 超时行为：纯内存操作，无 IO（JSON 由调用方读取），不设超时。
 */
import type { Result, WorldActorId } from '../../contracts/common.ts'

/** 地点（世界书 `places[]` 的引擎视图）。 */
export interface Place {
  readonly placeId: string
  readonly name: string
  readonly category: string
  readonly indoor: boolean
  readonly travelMinFromHome: number
  /** 规范化后的开放区间，单位：从周一 0 点起的分钟数；`all-day` 记为 [0, 10080)。 */
  readonly openWindows: readonly OpenWindow[]
  readonly constraints: readonly string[]
}

/** 开放窗口。`dayStart`/`dayEnd` 用 0=周一 的日序号。 */
export interface OpenWindow {
  readonly dayStart: number
  readonly dayEnd: number
  readonly fromMin: number
  readonly toMin: number
}

/** 世界内人物（`Subject` 只能是 npc 前缀，与真实联系人 namespace 隔离）。 */
export interface WorldActor {
  readonly actorId: WorldActorId
  readonly name: string
  readonly relation: string
  readonly placeRefs: readonly string[]
  readonly closeness: number
  readonly tension: number
  readonly trend: string
}

/** 里程碑（事业线的截止点）。 */
export interface Milestone {
  readonly milestoneId: string
  readonly label: string
  readonly deliverable: string
  readonly dueAtMs: number
  readonly riskLevel: number
}

/** 身体约束（来自角色卡 `physicalConstraints`）。 */
export interface BodyConstraint {
  readonly constraintId: string
  readonly description: string
  readonly kind: string
  readonly value: number
  readonly unit: string
  /** 这条约束作用于哪类活动；缺省表示"全部活动"（旧数据兼容），但人设里应显式写。 */
  readonly appliesTo: readonly string[]
}

/** 与真实联系人隔离的受众档位（来自角色卡 `relationshipBoundaries.tiers`）。 */
export interface AudienceTier {
  readonly audience: string
  readonly openness: number
  readonly lifeDisclosure: string
  readonly visibleScopes: readonly string[]
  readonly topicsOffLimits: readonly string[]
}

/** 精力曲线采样点。 */
export interface EnergySample {
  readonly hour: number
  readonly energy: number
}

/** 世界模型：生活引擎的全部外部事实来源。 */
export interface WorldModel {
  readonly worldId: string
  readonly fidelity: string
  readonly timezone: string
  readonly season: string
  readonly places: ReadonlyMap<string, Place>
  readonly actors: ReadonlyMap<string, WorldActor>
  readonly milestones: readonly Milestone[]
  readonly trackId: string
  readonly hardConstraints: readonly string[]
  readonly bodyConstraints: readonly BodyConstraint[]
  readonly energyCurve: readonly EnergySample[]
  readonly sleepNeedHours: number
  readonly sleepWindow: { readonly earliest: string; readonly latest: string }
  readonly peakFocusWindows: readonly string[]
  readonly homePlaceId: string
  readonly tiers: ReadonlyMap<string, AudienceTier>
  /** 世界规则 ID → 陈述，供 `checkInvariants` 引用具体规则。 */
  readonly rules: ReadonlyMap<string, string>
  /** 未接通的外部数据源（首版天气/节日都在这里，不得编造）。 */
  readonly missingFeeds: readonly string[]
}

const DAY_MIN = 24 * 60
const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const

function parseOpenWindow(raw: string): OpenWindow | null {
  if (raw === 'all-day') return { dayStart: 0, dayEnd: 6, fromMin: 0, toMin: DAY_MIN - 1 }
  const match = /^([a-z]{3})(?:-([a-z]{3}))? ([0-2][0-9]):([0-5][0-9])-([0-2][0-9]):([0-5][0-9])$/.exec(raw)
  if (!match) return null
  const [, from, to, fromH, fromM, toH, toM] = match
  const dayStart = WEEKDAYS.indexOf(from as (typeof WEEKDAYS)[number])
  const dayEnd = to ? WEEKDAYS.indexOf(to as (typeof WEEKDAYS)[number]) : dayStart
  if (dayStart < 0 || dayEnd < 0) return null
  return {
    dayStart,
    dayEnd,
    fromMin: Number(fromH) * 60 + Number(fromM),
    toMin: Number(toH) * 60 + Number(toM),
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)

const asNumber = (value: unknown, fallback = 0): number =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/**
 * 睡眠时长兜底（2026-11-12）。
 *
 * ## 症状
 *
 * NAS 上 `character.json` 写着 `rhythm.sleepNeedHours: 0`，
 * 而 `asNumber` 认为 0 是**合法数字**，于是照收。连锁反应：
 *
 * ```text
 * sleepStart   = minutesOf('00:00') + shift调整 = 0
 * sleepMinutes = 0 * 60 = 0
 * wakeMinutes  = 0 + 0 = 0
 * → 睡觉块 00:00–00:00（零长度）
 * → 早饭 wakeMinutes + 40 = 00:40（凌晨吃早饭）
 * ```
 *
 * 零长度块在 `runDay` 里一律判成 already-closed，于是**一天从第一块起就"已经结束"**：
 * `ran: []`、`factsAdded: 0` → 账本没有事实 → 没有分享素材 → 主动队列永远空。
 * 面板上「还没有分享记录（她还没主动发过东西）」就是这条链的终点。
 *
 * ## 为什么是兜底而不是报错
 *
 * 0 小时睡眠不是人设，是手误或导入时丢了字段。整份人设不该因为一个数就加载失败
 * —— 那会让她连话都不说。取一个普通人的值继续跑，比罢工好。
 *
 * 上限 14 小时也是同理：>14 的写法基本是"天数写成小时"（比如 24 表示全天）。
 */

const DEFAULT_SLEEP_NEED_HOURS = 7.5

function normalizeSleepNeedHours(value: unknown): number {
  const raw = asNumber(value, DEFAULT_SLEEP_NEED_HOURS)
  if (raw < 3 || raw > 14) return DEFAULT_SLEEP_NEED_HOURS
  return raw
}

/**
 * 入睡时刻兜底（同上）。
 *
 * `sleepWindow.earliest` 必须是 `HH:MM`；解析不出来时退回 22:00。
 * 否则 `minutesOf` 拿到 NaN，`hhmmOf(NaN)` 得到 `'NaN:NaN'`，日程整块失效。
 */
function normalizeSleepWindow(value: unknown): { readonly earliest: string; readonly latest: string } {
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const hhmm = (raw: unknown, fallback: string): string => {
    if (typeof raw !== 'string') return fallback
    return /^\d{1,2}:\d{2}$/.test(raw.trim()) ? raw.trim() : fallback
  }
  return { earliest: hhmm(record['earliest'], '22:00'), latest: hhmm(record['latest'], '23:59') }
}


/**
 * 由世界书与角色卡构造世界模型。
 *
 * @param worldbook `persona/original/worldbook.json` 的已解析内容
 * @param character `persona/original/character.json` 的已解析内容
 * @returns 世界模型；任一必需字段缺失/类型不符时返回 `INVALID_ARGUMENT` 并列出问题清单
 */
export function loadWorldModel(worldbook: unknown, character: unknown): Result<WorldModel> {
  const problems: string[] = []
  if (!isRecord(worldbook)) return fail(['worldbook 不是对象'])
  if (!isRecord(character)) return fail(['character 不是对象'])

  const worldId = asString(worldbook['worldId'])
  if (!worldId) problems.push('worldbook.worldId 缺失')

  const places = new Map<string, Place>()
  for (const rawPlace of asArray(worldbook['places'])) {
    if (!isRecord(rawPlace)) {
      problems.push('places 里存在非对象条目')
      continue
    }
    const placeId = asString(rawPlace['placeId'])
    if (!placeId) {
      problems.push('places[] 缺少 placeId')
      continue
    }
    const openWindows: OpenWindow[] = []
    for (const rawWindow of asArray(rawPlace['openingHours'])) {
      const parsed = parseOpenWindow(asString(rawWindow))
      if (parsed) openWindows.push(parsed)
      else problems.push(`${placeId}.openingHours 无法解析: ${String(rawWindow)}`)
    }
    if (openWindows.length === 0) problems.push(`${placeId}.openingHours 为空`)
    places.set(placeId, {
      placeId,
      name: asString(rawPlace['name'], placeId),
      category: asString(rawPlace['category'], 'unknown'),
      indoor: rawPlace['indoor'] === true,
      travelMinFromHome: asNumber(rawPlace['travelMinFromHome'], 0),
      openWindows,
      constraints: asArray(rawPlace['constraints']).map((c) => asString(c)),
    })
  }
  if (places.size === 0) problems.push('worldbook.places 为空：没有地点就无法约束移动与活动耗时')

  const actors = new Map<string, WorldActor>()
  for (const rawActor of asArray(worldbook['npcNetwork'])) {
    if (!isRecord(rawActor)) continue
    const npcId = asString(rawActor['npcId'])
    if (!npcId) {
      problems.push('npcNetwork[] 缺少 npcId')
      continue
    }
    if (!npcId.startsWith('npc-')) {
      problems.push(`${npcId} 不以 npc- 开头：世界内人物与真实联系人必须分命名空间（§08.6）`)
      continue
    }
    const axis = isRecord(rawActor['relationshipAxis']) ? rawActor['relationshipAxis'] : {}
    actors.set(npcId, {
      actorId: npcId as WorldActorId,
      name: asString(rawActor['name'], npcId),
      relation: asString(rawActor['relation'], 'unknown'),
      placeRefs: asArray(rawActor['placeRefs']).map((p) => asString(p)),
      closeness: asNumber(axis['closeness'], 1),
      tension: asNumber(axis['tension'], 0),
      trend: asString(axis['trend'], 'stable'),
    })
  }
  if (actors.size === 0) problems.push('worldbook.npcNetwork 为空：社会关系无法推进（§08.6）')

  const career = isRecord(worldbook['careerTrack']) ? worldbook['careerTrack'] : {}
  const milestones: Milestone[] = []
  for (const raw of asArray(career['milestones'])) {
    if (!isRecord(raw)) continue
    const milestoneId = asString(raw['milestoneId'])
    const deadline = asString(raw['deadlineAnchor'])
    const dueAtMs = Date.parse(`${deadline}T23:59:00+08:00`)
    if (!milestoneId || Number.isNaN(dueAtMs)) {
      problems.push(`milestones[] 缺少 milestoneId 或 deadlineAnchor 不合法: ${milestoneId}`)
      continue
    }
    milestones.push({
      milestoneId,
      label: asString(raw['label'], milestoneId),
      deliverable: asString(raw['deliverable'], ''),
      dueAtMs,
      riskLevel: asNumber(raw['riskLevel'], 3),
    })
  }
  if (milestones.length === 0) problems.push('careerTrack.milestones 为空：项目线没有截止点')

  const rhythm = isRecord(character['rhythm']) ? character['rhythm'] : {}
  const energyCurve: EnergySample[] = asArray(rhythm['energyCurve'])
    .filter(isRecord)
    .map((sample) => ({ hour: asNumber(sample['hour'], 0), energy: asNumber(sample['energy'], 50) }))
  if (energyCurve.length < 4) problems.push('character.rhythm.energyCurve 采样点少于 4 个')

  const bodyConstraints: BodyConstraint[] = []
  for (const raw of asArray(character['physicalConstraints'])) {
    if (!isRecord(raw)) continue
    const limit = isRecord(raw['limit']) ? raw['limit'] : {}
    bodyConstraints.push({
      constraintId: asString(raw['constraintId'], 'unknown'),
      description: asString(raw['description'], ''),
      kind: asString(limit['kind'], 'unknown'),
      value: asNumber(limit['value'], 0),
      unit: asString(limit['unit'], ''),
      appliesTo: asArray(raw['appliesTo']).map((k) => asString(k)),
    })
  }

  const tiers = new Map<string, AudienceTier>()
  const boundaries = isRecord(character['relationshipBoundaries']) ? character['relationshipBoundaries'] : {}
  for (const raw of asArray(boundaries['tiers'])) {
    if (!isRecord(raw)) continue
    const audience = asString(raw['audience'])
    if (!audience) {
      problems.push('relationshipBoundaries.tiers[] 缺少 audience')
      continue
    }
    tiers.set(audience, {
      audience,
      openness: asNumber(raw['openness'], 1),
      lifeDisclosure: asString(raw['lifeDisclosure'], 'minimal'),
      visibleScopes: asArray(raw['visibleScopes']).map((s) => asString(s)),
      topicsOffLimits: asArray(raw['topicsOffLimits']).map((s) => asString(s)),
    })
  }
  if (tiers.size === 0) problems.push('relationshipBoundaries.tiers 为空：受众边界缺失，无法算可见集合')

  const rules = new Map<string, string>()
  for (const raw of asArray(worldbook['rules'])) {
    if (!isRecord(raw)) continue
    const ruleId = asString(raw['ruleId'])
    if (ruleId) rules.set(ruleId, asString(raw['statement']))
  }
  if (rules.size === 0) problems.push('worldbook.rules 为空：世界硬规则缺失')

  const environment = isRecord(worldbook['environment']) ? worldbook['environment'] : {}
  const missingFeeds = asArray(environment['missingFeeds']).map((f) => asString(f))

  const livingSpace = isRecord(worldbook['livingSpace']) ? worldbook['livingSpace'] : {}
  const meta = isRecord(worldbook['meta']) ? worldbook['meta'] : {}
  const epoch = isRecord(worldbook['epoch']) ? worldbook['epoch'] : {}
  const sleepWindow = isRecord(rhythm['sleepWindow']) ? rhythm['sleepWindow'] : {}

  const homePlaceId = asString(livingSpace['residencePlaceId'])
  if (!homePlaceId || !places.has(homePlaceId)) {
    problems.push(`livingSpace.residencePlaceId 未能在 places 中解析: ${homePlaceId || '(空)'}`)
  }

  if (problems.length > 0) return fail(problems)

  return {
    ok: true,
    value: {
      worldId,
      fidelity: asString(meta['fidelity'], 'simulated'),
      timezone: asString(meta['timezone'], 'UTC'),
      season: asString(epoch['season'], 'unknown'),
      places,
      actors,
      milestones,
      trackId: asString(career['trackId'], 'unknown'),
      hardConstraints: asArray(career['hardConstraints']).map((c) => asString(c)),
      bodyConstraints,
      energyCurve,
      sleepNeedHours: normalizeSleepNeedHours(rhythm['sleepNeedHours']),
      sleepWindow: normalizeSleepWindow(sleepWindow),
      peakFocusWindows: asArray(rhythm['peakFocusWindows']).map((w) => asString(w)),
      homePlaceId,
      tiers,
      rules,
      missingFeeds,
    },
  }
}

function fail(problems: readonly string[]): Result<never> {
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENT',
      message: `世界模型加载失败：${problems.slice(0, 6).join('；')}`,
      retryable: false,
      detail: { problemCount: problems.length },
    },
  }
}
