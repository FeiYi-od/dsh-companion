/**
 * 生活生成设置（2026-11-16）。
 *
 * ## 为什么单独一个文件
 *
 * 生活调度的原有设置包括节奏、感官细节、学习安排和世界事件。
 * 这四项独立但必须整体读写：
 *
 * - 面板存下来的是一个 JSON 对象，可能被别的版本写坏、被手改、残留旧字段；
 * - 缺字段时如果用默认值兜底，用户"关掉学习"的意图就会在升级后被
 *   默认的 `true` 悄悄覆盖 —— 这比直接拒绝更难查。
 *
 * 解析器要求原有字段齐全且类型一致，也接受可选的 B 站浏览开关和休息活动权重。
 * 旧版本未写入的选项由调用方应用默认值。解析失败返回 `undefined`，由调用方
 * 决定是回退默认、报错，还是提示用户 —— 这里不替调用方做决定。
 *
 * ## 纯函数
 *
 * 不读文件、不读环境、不读时钟、不写日志、不碰网络。返回值是全新的
 * 普通对象，调用方拿到后可以放心改动或序列化，不会污染
 * `DEFAULT_LIFE_SCHEDULE_SETTINGS`。
 */

import { MAX_MANUAL_CHAPTERS, type NovelReadingMode } from './novel-pace.ts'

/** 一天的生活节奏：越靠后日程越满。 */
export type LifeRhythm = 'relaxed' | 'balanced' | 'rich'

/** 合法节奏，按从松到满排列。 */
const RHYTHMS: readonly LifeRhythm[] = ['relaxed', 'balanced', 'rich']

/** 支持动态发现与兴趣亲和调度的在线浏览平台键。 */
export const BROWSE_PLATFORM_KEYS = ['bilibili', 'zhihu', 'douyin', 'xiaoheihe', 'tieba'] as const
export type BrowsePlatformKey = (typeof BROWSE_PLATFORM_KEYS)[number]

/**
 * 休息时间内各活动的相对权重，0 表示停用。
 *
 * 前三个键是旧格式的必填项（旧 JSON 必须原样往返），
 * `zhihu` / `xiaoheihe` / `novel` / `douyin` / `tieba` 是后续扩展的可选键：
 * 旧设置没有它们时由 `resolveLeisureWeights` 补默认值，持久化格式保持不变。
 */
export interface LeisureWeights {
  readonly bilibili: number
  readonly news: number
  readonly offline: number
  readonly zhihu?: number
  readonly douyin?: number
  readonly xiaoheihe?: number
  readonly tieba?: number
  readonly novel?: number
}

export const DEFAULT_LEISURE_WEIGHTS: LeisureWeights = Object.freeze({
  bilibili: 7,
  news: 6,
  offline: 3,
})

/** 八个休闲活动的完整权重（解析可选键后使用）。 */
export interface ResolvedLeisureWeights {
  readonly bilibili: number
  readonly news: number
  readonly offline: number
  readonly zhihu: number
  readonly douyin: number
  readonly xiaoheihe: number
  readonly tieba: number
  readonly novel: number
}

/** 新键的默认权重；`news` 与旧默认值不同，只有显式 resolve 时才采用。 */
export const EXTENDED_LEISURE_DEFAULTS: ResolvedLeisureWeights = Object.freeze({
  bilibili: 7,
  news: 5,
  offline: 3,
  zhihu: 4,
  douyin: 5,
  xiaoheihe: 3,
  tieba: 3,
  novel: 6,
})

/**
 * 生活生成设置。
 *
 * 原有字段保持必填，避免残缺数据被默认值悄悄覆盖。
 */
export interface LifeScheduleSettings {
  readonly rotateBrowsePlatforms?: boolean
  readonly allowPublicBrowsing?: boolean
  /** 一天排多满。 */
  readonly rhythm: LifeRhythm
  /** 是否在事件描述里写感官细节（气味、光线、温度……）。 */
  readonly sensoryDetails: boolean
  /** 是否安排学习活动。 */
  readonly enableStudy: boolean
  /** 是否生成世界事件（天气、新闻、节日……）。 */
  readonly enableWorldEvents: boolean
  /** 为晚间 B 站浏览预留时间，缺省关闭。 */
  readonly enableBilibiliBrowsing?: boolean
  /** 缺省时使用默认权重，保留旧设置的持久化格式。 */
  readonly leisureWeights?: LeisureWeights
  /** 是否安排知乎浏览（可选，缺省按权重决定）。 */
  readonly enableZhihuBrowsing?: boolean
  /** 是否安排抖音浏览（可选，缺省按权重决定）。 */
  readonly enableDouyinBrowsing?: boolean
  /** 是否安排小黑盒浏览（可选，缺省按权重决定）。 */
  readonly enableXiaoheiheBrowsing?: boolean
  /** 是否安排贴吧浏览（可选，缺省按权重决定）。 */
  readonly enableTiebaBrowsing?: boolean
  /** 是否安排小说阅读（可选，缺省按权重决定）。 */
  readonly enableNovelReading?: boolean
  readonly novelReadingMode?: NovelReadingMode
  /** 手动模式每次阅读章数，旧版显式章数沿用手动模式。 */
  readonly novelChaptersPerSession?: number
  /** 每天安排几个休闲块（1–4）。 */
  readonly dailyLeisureSlots?: number
  /** 每周安排几天学习（0–7；缺省沿用旧行为，整周可排）。 */
  readonly studyDaysPerWeek?: number
  /** 随机 NPC 社交出现频率（0–10；0 表示不排）。 */
  readonly socialFrequency?: number
  /** 小说偏好题材（最多 6 项，每项非空且不超过 24 字）。 */
  readonly novelTopics?: readonly string[]
  /**
   * 把知识库里的「经历过的事」写进生活账本（A7②，2026-11-19）。
   *
   * 打开后，她自动归档的视频/文章/小说/检索资料会在生活账本里留下一条
   * `knowledge.consumed.*` 的事实 —— 日程生成器读不到它（那条链路不读账本），
   * 但记忆检索和面板的「近期经历」能看到，于是「她昨天看了什么」有了结构化来源。
   *
   * **默认 `true`**：缺省时按开启处理，因为这条链路本来就是加密加固，
   * 而不是新功能 —— 用户不配置也该看到它工作。留开关是为了让人能一键关掉。
   */
  readonly knowledgeToLife?: boolean
}

const REQUIRED_FIELD_NAMES = [
  'rhythm',
  'sensoryDetails',
  'enableStudy',
  'enableWorldEvents',
] as const
const OPTIONAL_BOOLEAN_FIELD_NAMES = [
  'enableBilibiliBrowsing',
  'rotateBrowsePlatforms',
  'allowPublicBrowsing',
  'enableZhihuBrowsing',
  'enableDouyinBrowsing',
  'enableXiaoheiheBrowsing',
  'enableTiebaBrowsing',
  'enableNovelReading',
  // A7②（2026-11-19）：知识库经历 → 生活账本。缺省按 `true` 处理（见 `knowledgeToLifeEnabled`）。
  'knowledgeToLife',
] as const
const OPTIONAL_NUMBER_FIELDS = [
  { key: 'novelChaptersPerSession', min: 1, max: MAX_MANUAL_CHAPTERS },
  { key: 'dailyLeisureSlots', min: 1, max: 4 },
  { key: 'studyDaysPerWeek', min: 0, max: 7 },
  { key: 'socialFrequency', min: 0, max: 10 },
] as const
const FIELD_NAMES: ReadonlySet<string> = new Set([
  ...REQUIRED_FIELD_NAMES,
  ...OPTIONAL_BOOLEAN_FIELD_NAMES,
  ...OPTIONAL_NUMBER_FIELDS.map((field) => field.key),
  'leisureWeights',
  'novelReadingMode',
  'novelTopics',
])
const LEISURE_REQUIRED_KEYS = ['bilibili', 'news', 'offline'] as const
const LEISURE_OPTIONAL_KEYS = ['zhihu', 'douyin', 'xiaoheihe', 'tieba', 'novel'] as const
const LEISURE_KEYS = [...LEISURE_REQUIRED_KEYS, ...LEISURE_OPTIONAL_KEYS] as const
const MAX_NOVEL_TOPICS = 6
const MAX_NOVEL_TOPIC_LENGTH = 24

/** 默认设置：均衡节奏，其余全开。 */
export const DEFAULT_LIFE_SCHEDULE_SETTINGS: LifeScheduleSettings = {
  rhythm: 'balanced',
  sensoryDetails: true,
  enableStudy: true,
  enableWorldEvents: true,
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

/** 普通对象（且不是数组、不是 null）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isRhythm(value: unknown): value is LifeRhythm {
  return typeof value === 'string' && (RHYTHMS as readonly string[]).includes(value)
}

function isLeisureWeight(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 10
}

/**
 * 把可能缺省的可选权重补齐成完整六键。
 *
 * 旧设置（3 键）会保留 `bilibili` / `news` / `offline` 的传入值，
 * 只给新键补默认；完全不传时使用 `EXTENDED_LEISURE_DEFAULTS`。
 * 返回新对象，不污染冻结的默认常量。
 */
export function resolveLeisureWeights(weights?: LeisureWeights): ResolvedLeisureWeights {
  const pick = (key: keyof ResolvedLeisureWeights): number => {
    const value = weights?.[key]
    return isLeisureWeight(value) ? value : EXTENDED_LEISURE_DEFAULTS[key]
  }
  return {
    bilibili: pick('bilibili'),
    news: pick('news'),
    offline: pick('offline'),
    zhihu: pick('zhihu'),
    douyin: pick('douyin'),
    xiaoheihe: pick('xiaoheihe'),
    tieba: pick('tieba'),
    novel: pick('novel'),
  }
}

function parseLeisureWeights(value: unknown): LeisureWeights | undefined {
  if (!isRecord(value) || !LEISURE_REQUIRED_KEYS.every((key) => hasOwn(value, key)) ||
    Object.keys(value).some((key) => !LEISURE_KEYS.some((known) => known === key))) return undefined
  const { bilibili, news, offline } = value
  if (!isLeisureWeight(bilibili) || !isLeisureWeight(news) || !isLeisureWeight(offline)) return undefined
  const parsed: { -readonly [K in keyof LeisureWeights]: LeisureWeights[K] } = { bilibili, news, offline }
  for (const key of LEISURE_OPTIONAL_KEYS) {
    if (!hasOwn(value, key)) continue
    const weight = value[key]
    if (!isLeisureWeight(weight)) return undefined
    parsed[key] = weight
  }
  return parsed
}

/**
 * 解析一份可能来自 API 或持久化的设置。
 *
 * 原有字段必须是对象自己的属性。可选的开关、权重、频率与题材列表
 * 存在时必须符合各自格式；旧版 3 键 JSON 往返后仍只含那 3 个键。
 *
 * 返回的是显式构造的普通对象，不含原型上的可疑内容，可直接交给
 * `JSON.stringify` 原样回写。
 */
export function parseLifeScheduleSettings(value: unknown): LifeScheduleSettings | undefined {
  if (!isRecord(value)) return undefined

  if (!REQUIRED_FIELD_NAMES.every((key) => hasOwn(value, key)) ||
    Object.keys(value).some((key) => !FIELD_NAMES.has(key))) return undefined

  const rhythm = value.rhythm
  if (!isRhythm(rhythm)) return undefined

  const sensoryDetails = value.sensoryDetails
  const enableStudy = value.enableStudy
  const enableWorldEvents = value.enableWorldEvents
  if (
    typeof sensoryDetails !== 'boolean' ||
    typeof enableStudy !== 'boolean' ||
    typeof enableWorldEvents !== 'boolean'
  ) {
    return undefined
  }

  const parsed: { -readonly [K in keyof LifeScheduleSettings]: LifeScheduleSettings[K] } = {
    rhythm, sensoryDetails, enableStudy, enableWorldEvents,
  }

  for (const key of OPTIONAL_BOOLEAN_FIELD_NAMES) {
    if (!hasOwn(value, key)) continue
    const enabled = value[key]
    if (typeof enabled !== 'boolean') return undefined
    parsed[key] = enabled
  }

  const hasLeisureWeights = hasOwn(value, 'leisureWeights')
  if (hasLeisureWeights) {
    const leisureWeights = parseLeisureWeights(value.leisureWeights)
    if (leisureWeights === undefined) return undefined
    parsed.leisureWeights = leisureWeights
  }

  for (const field of OPTIONAL_NUMBER_FIELDS) {
    if (!hasOwn(value, field.key)) continue
    const number = value[field.key]
    if (typeof number !== 'number' || !Number.isInteger(number) || number < field.min || number > field.max) {
      return undefined
    }
    parsed[field.key] = number
  }

  if (hasOwn(value, 'novelReadingMode')) {
    if (value.novelReadingMode !== 'auto' && value.novelReadingMode !== 'manual') return undefined
    parsed.novelReadingMode = value.novelReadingMode
  }

  if (hasOwn(value, 'novelTopics')) {
    const topics = value.novelTopics
    if (!Array.isArray(topics) || topics.length > MAX_NOVEL_TOPICS) return undefined
    const valid = topics.every((topic: unknown) =>
      typeof topic === 'string' && topic.trim().length > 0 && topic.length <= MAX_NOVEL_TOPIC_LENGTH)
    if (!valid) return undefined
    parsed.novelTopics = (topics as readonly string[]).slice()
  }

  return parsed
}

/**
 * 「知识库经历 → 生活账本」是否开启（A7②，2026-11-19）。
 *
 * 只有**显式**写成 `false` 才算关。`undefined`（老设置文件、从没改过这一项）
 * 一律按开启处理 —— 这是新增链路，不是需要用户去打开的选项。
 * 单独抽成函数而不是塞进 `DEFAULT_LIFE_SCHEDULE_SETTINGS`：那个常量是冻结的
 * 「必须写出全部必填字段」的对象，往里加键会改变旧设置的往返序列化结果。
 */
export function knowledgeToLifeEnabled(settings?: LifeScheduleSettings): boolean {
  return settings?.knowledgeToLife !== false
}

export interface LifeSchedulePreviewBlock {
  readonly blockId: string
  readonly title: string
  readonly startIso: string
  readonly endIso: string
  readonly kind: string
  readonly placeName?: string
  readonly description?: string
}

export interface LifeSchedulePreview {
  readonly dateKey: string
  readonly current: { readonly blocks: readonly LifeSchedulePreviewBlock[]; readonly worldEvents: boolean }
  readonly proposed: { readonly blocks: readonly LifeSchedulePreviewBlock[]; readonly worldEvents: boolean }
}

