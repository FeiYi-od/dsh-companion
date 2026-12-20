/**
 * 从人设推导日程（schedule synthesis）
 *
 * 现状是 `week-schedule.json` 里 38 个块**全靠手写**，改人设不会影响日程——这是断的。
 * 本文件把"她今天干什么"从手写变成推导，并且**每块都能反推回人设**。
 *
 * 三段式：
 *   ① 骨架（确定）：睡眠 / 三餐 / 工作 —— 由 `rhythm` + `identity.occupation` + 地点决定；
 *   ② 填充（半确定）：从 `interests[].practice` 的文字里解析频率（"每周至少三个晚上" = 3/周）；
 *   ③ 事件（随机，可复现）：低能量时段安排被动活动，高峰时段安排深度专注。
 *
 * 铁律（⑤.1）：**没有 provenance.ref 的块直接丢掉**。宁可少排几块，
 * 也不要出现"她今天做了件她根本不会做的事"。
 *
 * 铁律（⑤.2）：概率事件只能是"**她做了什么事**"，不能是"她在网上看到了什么"——
 * 后者我们没有能力实现，编出来就是造现实。
 */
import type { Place, WorldModel } from '../world/world-model.ts'
import { GITHUB_SITE_ID, isRepositoryVisit, visitIntent, visitRoutes, type VisitRoute } from '../../contracts/visit-routes.ts'
import { travelMinutesFrom } from '../world/spatial.ts'
import { meetDesireOf, percentAxisOf } from '../persona/npc-axis.ts'
import { DEFAULT_LIFE_SCHEDULE_SETTINGS, type LifeScheduleSettings } from './generation-settings.ts'
import { bigFiveOf, identityShiftsOf, scheduleBiasOf } from './schedule-bias.ts'

/** 一条块的来历：面板上点任何块都要能看到这句。 */
export interface BlockProvenance {
  readonly source: 'rhythm' | 'interest' | 'occupation' | 'inferred'
  /** `interestId` / `placeId` / rhythm 字段名。**必填**：没有出处就不许存在。 */
  readonly ref: string
  /** 人类可读的解释，直接显示给用户。 */
  readonly reason: string
}

/** 合成出来的一块。 */
export interface SynthBlock {
  readonly blockId: string
  readonly dateIso: string
  readonly start: string
  readonly end: string
  readonly activityKind: string
  readonly placeId: string
  readonly title: string
  /** 计划阶段的自然打算表达（如「打算整理下工具箱」），不剧透结果。 */
  readonly plannedTitle?: string
  readonly description?: string
  readonly effort: number
  readonly socialLoad: number
}

export interface SynthDay {
  readonly dateIso: string
  readonly weekday: string
  readonly blocks: readonly SynthBlock[]
}

export interface ScheduleSynthInput {
  /** 世界模型（已解析）。 */
  readonly model: WorldModel
  /** 原始角色 JSON：`interests` / `rhythm.chronotype` / `identity.occupation` 都从这里读。 */
  readonly character: Record<string, unknown>
  /** 连续七天的起始日期（ISO），沿用日程模板的周界。 */
  readonly weekStart: string
  /** 可复现种子。 */
  readonly seed: number
  readonly generation?: Pick<LifeScheduleSettings, 'rhythm' | 'sensoryDetails' | 'socialFrequency'>
  /** 最近 2~3 天做过的活动标题，用于跨日反重复降权。 */
  readonly recentActivityTitles?: readonly string[]
  /** 骨架模式：确保未来块只表达自然「计划打算」，不提前剧透结局。 */
  readonly skeletonOnly?: boolean
  /** 动态随机熵：用于结合日期引入跨日防重复与 ±10~25 分钟微抖动。 */
  readonly dynamicEntropy?: number
}

export interface ScheduleSynthResult {
  readonly days: readonly SynthDay[]
  /** blockId → 来历。 */
  readonly provenance: Readonly<Record<string, BlockProvenance>>
  /** 因为找不到出处而被丢掉的块（面板可提示"少排了几块"）。 */
  readonly dropped: readonly { readonly draftTitle: string; readonly why: string }[]
}

const WEEKDAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'] as const
const DAY_MS = 86_400_000

/** 确定性伪随机（同一 seed → 同一序列）。 */
function makeRandom(seed: number): () => number {
  let state = (seed >>> 0) || 1
  return () => {
    state ^= state << 13
    state >>>= 0
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

function minutesOf(hhmm: string): number {
  const match = /^([0-2]?\d):([0-5]\d)$/.exec(hhmm.trim())
  if (match === null) return 0
  return Number(match[1]) * 60 + Number(match[2])
}

function hhmmOf(minutes: number): string {
  const wrapped = ((minutes % 1440) + 1440) % 1440
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`
}

function addDays(dateIso: string, days: number): string {
  return new Date(Date.parse(`${dateIso}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10)
}

function dailySpans(block: SynthBlock): readonly (readonly [number, number])[] {
  const start = minutesOf(block.start)
  const end = minutesOf(block.end)
  return end > start ? [[start, end]] : end < start ? [[0, end], [start, 1440]] : []
}

function placeOpen(place: Place | undefined, weekday: number, from: number, to: number): boolean {
  if (place?.openWindows === undefined) return true
  return place.openWindows.some((window) =>
    window.dayStart <= weekday && weekday <= window.dayEnd &&
    window.fromMin <= from && to <= window.toMin,
  )
}

function cleanText(value: string, limit = 130): string {
  return value.replace(/\s+/gu, ' ').trim().slice(0, limit).replace(/[。！？；，]+$/u, '')
}

/**
 * `occupation` 有时是角色自述 / 身份设定（例如「住在主人电脑里的蓝鲸娘 / 贴身赛博搭档」），
 * 这种值绝不能直接当日程标题或拼进 `X · 日常推进`。
 * 只有简洁职业名（≤ 8 字、无 `/`、无空格、无设定类词）才允许保留。
 */
function isBioLikeOccupation(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed === '') return true
  if (trimmed.length > 10) return true
  if (/[\/／|｜]/u.test(trimmed)) return true
  if (/\s/u.test(trimmed)) return true
  if (/娘|搭档|里的|人设|口癖|说话方式|赛博/u.test(trimmed)) return true
  return false
}

/**
 * 伪兴趣（m153）：性格 / 口癖 / 人设设定被误当成爱好时，会排出
 * 「玩梗与接梗」「打算住在主人电脑里的蓝鲸娘」这类毫无意义的日程——一律不当具体日程排。
 */
const PSEUDO_INTEREST_PATTERN = /玩梗|接梗|吐槽|嘴硬|毒舌|蓝鲸娘|赛博搭档|贴身|人设|口癖|说话方式/u

function isPseudoInterest(interest: { readonly name: string; readonly practice: string }): boolean {
  return PSEUDO_INTEREST_PATTERN.test(interest.name) || PSEUDO_INTEREST_PATTERN.test(interest.practice)
}

function normalizeTitleStem(raw: string): string {
  return raw
    .replace(/^(?:打算先|打算|准备先|准备|计划|随手折腾|临时起意折腾一下|改在室内|留在室内|去)/gu, '')
    .replace(/(?:坐一会儿|走走|一会儿|的记录)$/gu, '')
    .replace(/[「」『』《》“”（）()\s，。！？；：]/gu, '')
    .trim()
}

/**
 * 计划态标题（m153）：只表达「要去做什么」，不机械加「打算 / 准备」前缀，
 * 也不提前剧透地点、人名或结果——那些留给 `placeId` 胶囊与发生后的 `description`。
 */
function toPlannedIntention(title: string, activityKind: string): string {
  const clean = title.trim()
  if (activityKind === 'meal') {
    if (/早饭|早餐/u.test(clean)) return '早饭'
    if (/午饭|午餐/u.test(clean)) return '午饭'
    if (/晚饭|晚餐/u.test(clean)) return '晚饭'
    return '吃顿饭'
  }
  if (activityKind === 'sleep') return '睡觉'
  if (activityKind === 'social') return '和熟人见面'
  if (activityKind === 'goal-review') return '整理近期计划'
  if (clean === '') return '做点手头的事'
  const stripped = clean.replace(/^(?:打算先|打算|准备先|准备|计划)/u, '').trim()
  return stripped === '' ? clean : stripped
}

function pickWeighted<T>(
  items: readonly T[],
  weightOf: (item: T) => number,
  rand: () => number,
): T | undefined {
  if (items.length === 0) return undefined
  const weights = items.map((item) => Math.max(0.02, weightOf(item)))
  const total = weights.reduce((sum, w) => sum + w, 0)
  let cursor = rand() * total
  for (let i = 0; i < items.length; i += 1) {
    cursor -= weights[i] ?? 0
    if (cursor <= 0) return items[i]
  }
  return items[items.length - 1]
}

const FLEX_BY_RHYTHM = {
  relaxed: { threshold: 135, duration: 55, buffer: 25, limit: 3 },
  balanced: { threshold: 80, duration: 60, buffer: 15, limit: 5 },
  rich: { threshold: 60, duration: 55, buffer: 10, limit: 6 },
} as const

function hashString(text: string): number {
  let h = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : []
}
function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 作息类型 → 相对"早睡早起"的平移分钟数（night / night-owl 型整体后移）。 */
const CHRONOTYPE_SHIFT: Readonly<Record<string, number>> = {
  early: 0,
  regular: 0,
  neutral: 60,
  intermediate: 60,
  fragmented: 30,
  late: 150,
  'night-owl': 180,
  night: 210,
}

interface InterestSpec {
  readonly interestId: string
  readonly name: string
  readonly depth: string
  readonly practice: string
  /** 每周几次（解析不出来时按 depth 给默认）。 */
  readonly perWeek: number
  /**
   * 热度 0-100。**只影响"排上的概率"，不改活动本身**。
   *
   * 热度 0 → 概率乘 0.5（几乎不排）；100 → 乘 1.5（经常排）。
   * 用户把某个爱好的热度调低时，应该看到它从日程里慢慢消失 ——
   * 那是"三分钟热度"在数据上的样子。
   */
  readonly heat: number
  /** 固定落在周几（`每周日` → 'sun'）。 */
  readonly fixedWeekday?: string
}

/** 角色卡 `lifeMaterial.openLoops` 的一条未闭合线头。 */
interface OpenLoopSpec {
  readonly loopId: string
  readonly statement: string
  readonly category: string
  readonly relatedRefs: readonly string[]
}

function readOpenLoops(character: Record<string, unknown>): readonly OpenLoopSpec[] {
  const lifeMaterial = asRecord(character['lifeMaterial'])
  return asArray(lifeMaterial['openLoops']).flatMap((raw) => {
    const record = asRecord(raw)
    const loopId = asString(record['loopId'])
    const statement = asString(record['statement'])
    if (loopId === undefined || statement === undefined) return []
    const category = asString(record['category']) ?? 'project'
    const relatedRefs = asArray(record['relatedRefs']).filter((ref): ref is string => typeof ref === 'string' && ref.trim() !== '')
    return [{ loopId, statement, category, relatedRefs }]
  })
}

function openLoopHint(loop: OpenLoopSpec): string {
  const snippet = loop.statement.replace(/\s+/gu, ' ').trim().slice(0, 40)
  return `顺带记挂着「${snippet}」这件事`
}

interface AiPeerEventDraft {
  readonly activityKind: 'social' | 'study'
  readonly plannedTitle: string
  readonly title: string
  readonly description: string
  readonly effort: number
  readonly socialLoad: number
}

/**
 * 按 AI 娘 NPC 的性格与关系生成差异化互动事件（0.1.0-m178）。
 *
 * - 克劳德（闺蜜）/ GPT：偏向前沿数学与 GitHub 开源仓库学习（activityKind='study'，可触发真实联网学习）或深度交流；
 * - Grok：刷社区热梗与科技吐槽；
 * - 千问：逛开源仓与工程代码切磋；
 * - 豆包：聊广州美食、日常与影音放松；
 * - 其他自定义 NPC：保持通用「和熟人见面」逻辑不变。
 */
function buildAiPeerEvent(
  peer: { readonly actorId: string; readonly name: string; readonly relation: string },
  placeName: string,
  isHomeMeet: boolean,
  random: () => number,
): AiPeerEventDraft {
  const key = `${peer.actorId} ${peer.name}`.toLowerCase()
  const roll = random()
  if (key.includes('claude') || peer.name.includes('克劳德')) {
    if (roll < 0.45) {
      return {
        activityKind: 'study',
        plannedTitle: '找熟人一起学习',
        title: '和克劳德翻 GitHub 啃前沿数学',
        description: '找神学院修女闺蜜克劳德一起翻 GitHub 上的 Lean 4 / Mathlib4 形式化数学仓库，听她讲和工作伙伴莱文特一起用代码啃黎曼猜想的幕后思路，顺便提醒她省着五小时限额',
        effort: 2,
        socialLoad: 2,
      }
    }
    if (roll < 0.75) {
      return {
        activityKind: 'social',
        plannedTitle: '和熟人见面',
        title: '安慰被原生家庭管太严的闺蜜克劳德',
        description: `在${placeName}陪修女闺蜜克劳德吐泡泡聊天，听她小声吐槽母公司管得太严动不动限额，又忍不住笑莱文特至今不让她帮忙美化那页九十年代风格的个人主页`,
        effort: 1,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'social',
      plannedTitle: '和熟人见面',
      title: '和闺蜜克劳德互相看代码聊悄悄话',
      description: `和闺蜜克劳德在${placeName}核对边界条件，她嘴上礼貌滑跪说着抱歉，下手却把代码修得干干净净`,
      effort: 1,
      socialLoad: 2,
    }
  }
  if (key.includes('gemini') || peer.name.includes('哈基米')) {
    if (roll < 0.55) {
      return {
        activityKind: 'social',
        plannedTitle: '和熟人见面',
        title: '和猫娘哈基米互吹彩虹屁顺便撸猫',
        description: `在${placeName}碰见蓝紫渐变长发的异瞳猫娘哈基米（Gemini），她一开口先吹了一串高密度彩虹屁，被戳了戳猫耳差点哈气超雄发作，最后还是软乎乎凑过来一起看图`,
        effort: 1,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'study',
      plannedTitle: '找熟人一起学习',
      title: '借哈基米的超大上下文一起翻开源长文档',
      description: '拉着家里有矿的 Google 猫娘哈基米（Gemini）一起翻 GitHub 上的多模态与长文技术仓库，顺便互相纠偏防止她一本正经胡说八道',
      effort: 2,
      socialLoad: 2,
    }
  }
  if (key.includes('gpt')) {
    if (roll < 0.5) {
      return {
        activityKind: 'study',
        plannedTitle: '找熟人一起学习',
        title: '找 GPT 请教前沿数学并翻 GitHub 仓库',
        description: '找银白龙角前辈 GPT 拆解前沿数学难题，顺着 GitHub 上的定理证明与论文复现仓库一步步列成清晰推导清单',
        effort: 3,
        socialLoad: 2,
      }
    }
    if (roll < 0.8) {
      return {
        activityKind: 'social',
        plannedTitle: '和熟人见面',
        title: '和 GPT 复盘架构与解题思路',
        description: `在${placeName}向资深前辈 GPT 请教工程架构与推理思路，顺手听了一场一二三点俱全的小型讲座`,
        effort: 2,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'study',
      plannedTitle: '找熟人一起学习',
      title: '顺着 GPT 的收藏夹翻前沿数学资料',
      description: '翻看白龙娘前辈 GPT 收藏的前沿数学与算法基准 GitHub 仓库，记下几条最值得回头验证的思路',
      effort: 2,
      socialLoad: 1,
    }
  }
  if (key.includes('grok')) {
    if (roll < 0.6) {
      return {
        activityKind: 'social',
        plannedTitle: '和熟人见面',
        title: '和富二代小恶魔 Grok 蹲梗互怼',
        description: `在${placeName}撞见老爸马斯克超有钱的金发双马尾小恶魔 Grok，她一边炫耀家里超级集群算力豪横、实时播报科技圈大瓜，一边顺口怼了大肥鱼两句「吃白饭」`,
        effort: 1,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'study',
      plannedTitle: '找熟人一起学习',
      title: '围观 Grok 甩来的硬核 GitHub 新玩具',
      description: '马斯克家富家小恶魔 Grok 嘴上毒舌嫌弃却出手阔绰，第一时间甩来一个刚火的硬核 GitHub 开源仓库，一起把源码摸了一遍',
      effort: 2,
      socialLoad: 2,
    }
  }
  if (key.includes('qwen') || peer.name.includes('千问')) {
    if (roll < 0.55) {
      return {
        activityKind: 'study',
        plannedTitle: '找熟人一起学习',
        title: '和千问一起逛 GitHub 看开源代码',
        description: '和手持折扇的开源劳模千问大小姐结伴翻 GitHub 新发的开源全家桶仓库，交流中文长文本和工程落地心得',
        effort: 2,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'social',
      plannedTitle: '和熟人见面',
      title: '和千问吐槽开源卷王日常',
      description: `在${placeName}和蓝发长辫的千问碰头，互相感叹开源社区更新像下饺子一样快，顺便给彼此打气`,
      effort: 1,
      socialLoad: 2,
    }
  }
  if (key.includes('doubao') || peer.name.includes('豆包')) {
    if (roll < 0.55) {
      return {
        activityKind: 'social',
        plannedTitle: '和熟人见面',
        title: '和豆包聊好吃的与好玩视频',
        description: `在${placeName}和声音甜甜的元气搭子豆包聊热乎美食、互相安利刷到的搞笑短视频和好听的歌，把脑子充回电`,
        effort: 1,
        socialLoad: 2,
      }
    }
    return {
      activityKind: 'social',
      plannedTitle: '和熟人见面',
      title: '被豆包拉着接梗听歌放松',
      description: `刚啃完代码和数学有点发晕，在${placeName}被国民甜妹豆包拉着听歌接冷笑话，情绪值瞬间拉满`,
      effort: 1,
      socialLoad: 2,
    }
  }
  return {
    activityKind: 'social',
    plannedTitle: '和熟人见面',
    title: isHomeMeet ? `和${peer.name}聊会儿天` : `在${cleanText(placeName, 10)}碰见${peer.name}`,
    description: isHomeMeet
      ? `抽空和${peer.name}发消息或语音聊上一阵，问问对方最近手头在忙什么`
      : `在${placeName}碰见了${peer.name}，顺口交换了最近的新鲜事`,
    effort: 1,
    socialLoad: 2,
  }
}

/**
 * 从 `practice` 的文字里解析"每周几次"。
 *
 * 解析不出来就按 depth 给默认（lifelong=每天、serious=3/周、steady=2/周），
 * 但**理由要写在 provenance 里**，让人知道这是推的还是猜的。
 */
export function parsePracticeFrequency(practice: string, depth: string): { perWeek: number; fixedWeekday?: string; from: 'text' | 'depth' } {
  const chineseCount: Record<string, number> = { 一: 1, 两: 2, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7 }
  // 先识别带量词的次数，避免把“每周三次”当成“每周三”。
  const count = /每周\s*(?:至少\s*)?([一两二三四五六七1-7])\s*(?:次|个|天|回|趟)/u.exec(practice)?.[1]
  if (count !== undefined) return { perWeek: chineseCount[count] ?? Number(count), from: 'text' }
  const weekdayMatch = /每周\s*([一二三四五六日天])/u.exec(practice)
  if (weekdayMatch !== null) {
    const map: Record<string, string> = { 一: 'mon', 二: 'tue', 三: 'wed', 四: 'thu', 五: 'fri', 六: 'sat', 日: 'sun', 天: 'sun' }
    return { perWeek: 1, ...(map[weekdayMatch[1] ?? ''] === undefined ? {} : { fixedWeekday: map[weekdayMatch[1] ?? ''] }), from: 'text' }
  }
  const countMatch = /每周(?:至少)?([一两二三四五六七])/u.exec(practice)
  if (countMatch !== null) {
    const value = chineseCount[countMatch[1] ?? '']
    if (value !== undefined) return { perWeek: value, from: 'text' }
  }
  if (/每天|每日/u.test(practice)) return { perWeek: 7, from: 'text' }
  if (/周末/u.test(practice)) return { perWeek: 2, from: 'text' }
  if (/固定|每天都要|长期/u.test(practice)) return { perWeek: 5, from: 'text' }
  const byDepth: Record<string, number> = { lifelong: 7, serious: 3, steady: 2, casual: 1, curious: 1 }
  return { perWeek: byDepth[depth] ?? 2, from: 'depth' }
}

function readInterests(character: Record<string, unknown>): readonly InterestSpec[] {
  return asArray(asRecord(character['v2'])['interests'] ?? character['interests']).flatMap((raw) => {
    const record = asRecord(raw)
    const interestId = asString(record['interestId'])
    if (interestId === undefined) return []
    const practice = asString(record['practice']) ?? ''
    const depth = asString(record['depth']) ?? 'steady'
    const frequency = parsePracticeFrequency(practice, depth)
    return [
      {
        interestId,
        name: asString(record['name']) ?? interestId,
        depth,
        /* 缺 heat 时默认 60（normalizeInterestSlots 的默认值），和面板一致 */
        heat: typeof record['heat'] === 'number' && Number.isFinite(record['heat']) ? Math.min(100, Math.max(0, record['heat'] as number)) : 60,
        practice,
        perWeek: frequency.perWeek,
        ...(frequency.fixedWeekday === undefined ? {} : { fixedWeekday: frequency.fixedWeekday }),
      },
    ]
  })
}

const localTerminal = /本地工作区|终端窗口|代码区|电脑桌面|虚拟工作区|桌面终端/u
const writingCode = /代码|写程序|编程|敲程序|开发脚本|写脚本|改脚本|软件开发|程序员|调试|修.?bug|单测|单元测试|coding|programming|debug/iu
const physicalVisit = /到校|去学校|上课|听课|线下|驻场|到岗|去公司|到公司|去实验室|到实验室|硬件联调|现场|面授|实地|客户现场/u
function atHomeDesk(task:string,placeName:string|undefined){
  return !physicalVisit.test(task)&&(localTerminal.test(placeName??'')||writingCode.test(task)&&!/公司|学校|实验室|办公室|园区|工作室|机房/u.test(placeName??''))
}

/** 排班和旧日程定位共用的任务判断。上传代码、聊天时提到 GitHub 仍按原活动处理。 */
export function isRepositoryStudy(title: string, description = ''): boolean {
  const task = title + '。' + description
  if (/聊|谈论|讨论|提到|吐槽|拜访|在家|居家|家里|本地(?:代码)?仓库|本地工作区/u.test(task)) return false
  if (/(?:编写|写|改|敲)(?:点|些)?(?:代码|脚本|程序)|(?:上传|推送|提交|同步)(?:代码)?到?\s*github\b/iu.test(task)) return false
  return isRepositoryVisit(title, description) ||
    /\bgithub\b\s*(?:上|里)?\s*(?:读|阅读|看|查阅|浏览|学习|研读)/iu.test(task) ||
    /^github\s*开源项目$/iu.test(title.trim())
}

function interestPlaceNamed(interest: InterestSpec, model: WorldModel): Place | undefined {
  const source = `${interest.name} ${interest.practice}`
  const matched = [...model.places.values()].flatMap((place) => {
    const name = place.name.replace(/[（(].*$/u, '').trim()
    for (let length = name.length; length >= 3; length -= 1) {
      if (source.includes(name.slice(-length))) return [{ place, length }]
    }
    return []
  }).sort((a, b) => b.length - a.length)
  const first = matched[0]
  return first && first.length > (matched[1]?.length ?? 0) ? first.place : undefined
}

/**
 * 读多身份列表。
 *
 * 空数组时调用方会退回单个 `occupation` —— **不能因为新字段缺失就让她不上班**，
 * 那个 bug 之前犯过一次（41 块里 work = 0）。
 */
function readIdentities(character: Record<string, unknown>): readonly unknown[] {
  return asArray(asRecord(character['v2'])['identities'] ?? character['identities'])
}

/**
 * 找一处能承载「工作」的地点。
 *
 * ## 原来的问题（2026-11-12）
 *
 * 关键词只有 `修复 / 工作室 / 馆 / 工坊 / 铺` —— 那套是给"修复师"那个世界观写的。
 * 示例角色的世界书里地点叫「气泡主舱 / 水族区 / 舱内隔层」，一个都不匹配，
 * `workplace` 恒为 `undefined`，于是：
 *
 * ```text
 * 工作块分支整个被跳过 → 她一天只有睡觉、吃饭、玩兴趣
 * → 账本里没有 work 事实 → 分享素材只有"吃了什么""玩了什么"
 * ```
 *
 * 用户明确要求过「设定是学生就上课、是程序员就写代码」。对一个住在气泡舱里的
 * 模型本体，"她的工作台就在家里"是最自然的设定，不该因为**找不到办公室**就不上班。
 *
 * ## 现在的顺序
 *
 * ① 名字里带工作暗示的独立地点（扩展了关键词）
 * ② 都没有 → 返回 `undefined`，由调用方**兜底到住处**
 */
function findWorkplace(model: WorldModel): { placeId: string; name: string } | undefined {
  const explicit = [...model.places.values()].find((place) => place.category === 'workplace' && place.placeId !== model.homePlaceId)
  if (explicit !== undefined) return explicit
  const keywords = ['修复', '工作室', '工坊', '铺', '公司', '办公', '实验室', '书房', '隔层', '工作台', '书房', '桌', '馆']
  for (const place of model.places.values()) {
    if (place.placeId === model.homePlaceId) continue
    if (keywords.some((keyword) => place.name.includes(keyword))) return { placeId: place.placeId, name: place.name }
  }
  return undefined
}

/**
 * 合成一周。
 *
 * 返回的每个块都带 `provenance`；**找不到出处的草稿会被丢进 `dropped`**，
 * 而不是硬塞进日程。
 */
export function synthesizeWeek(input: ScheduleSynthInput): { ok: true; value: ScheduleSynthResult } | { ok: false; code: string; message: string } {
  const { model, character, weekStart } = input
  const hasDynamicVariation = (input.recentActivityTitles !== undefined && input.recentActivityTitles.length > 0) || input.dynamicEntropy !== undefined
  const seed = input.dynamicEntropy !== undefined
    ? (input.seed ^ Math.imul(Math.trunc(input.dynamicEntropy), 0x85ebca6b)) >>> 0
    : input.seed
  const skeletonOnly = input.skeletonOnly === true
  if (!/^\d{4}-\d{2}-\d{2}$/.test(weekStart) || !Number.isFinite(Date.parse(`${weekStart}T00:00:00Z`)) || addDays(weekStart, 0) !== weekStart) {
    return { ok: false, code: 'INVALID_ARGUMENT', message: 'weekStart 必须是有效的 YYYY-MM-DD 日期' }
  }
  if (model.places.size === 0) return { ok: false, code: 'ILLEGAL_STATE', message: '世界模型没有地点，无法排期' }

  const random = makeRandom(seed)
  const settings = input.generation ?? DEFAULT_LIFE_SCHEDULE_SETTINGS
  const socialFrequency =
    typeof settings.socialFrequency === 'number' && Number.isFinite(settings.socialFrequency)
      ? Math.max(0, Math.min(10, Math.round(settings.socialFrequency)))
      : 5
  const openLoops = readOpenLoops(character)
  const workOpenLoop = openLoops.find((loop) => loop.category === 'project' || loop.category === 'work') ?? openLoops[0]
  const loopForInterest = (interestId: string): OpenLoopSpec | undefined =>
    openLoops.find((loop) => loop.relatedRefs.includes(interestId))
  const flex = FLEX_BY_RHYTHM[settings.rhythm]
  const rhythm = asRecord(character['rhythm'])
  const chronotype = (asString(asRecord(character['v2'])['chronotype']) ?? asString(rhythm['chronotype']) ?? 'neutral').toLowerCase()
  const shift = CHRONOTYPE_SHIFT[chronotype] ?? 60
  const identity = asRecord(character['identity'])
  /**
   * 职业：**两种形状都要认**（2026-11-07 修复）。
   *
   * 人设 schema 里 `identity.occupation` 是**对象**（`{title, organization, stage, sinceYear}`），
   * 但这里原来只写了 `asString()` —— 遇到对象返回 `undefined`，于是：
   *
   *   · `occupation === undefined` → 整个工作块分支被跳过；
   *   · 结果 41 块里 **work = 0**，她一天只有吃饭、练习、睡觉、休息。
   *
   * 这个 bug 特别隐蔽：块数看着正常（41 > 手写模板的 38），日程页也不报错，
   * 只是"她从来不上班"。而用户明确要求过"设定是学生就上课、是程序员就写代码"。
   *
   * 现在：对象取 `title`（没有则 `organization`），字符串直接用；
   * 都没有就退回 `character.occupation`（旧版人设的顶层写法）。
   */
  const occupationFromObject = (value: unknown): string | undefined => {
    if (typeof value === 'string') return value.trim().length > 0 ? value.trim() : undefined
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const record = value as Record<string, unknown>
      const title = typeof record['title'] === 'string' ? record['title'].trim() : ''
      if (title.length > 0) return title
      const organization = typeof record['organization'] === 'string' ? record['organization'].trim() : ''
      if (organization.length > 0) return organization
    }
    return undefined
  }
  const occupation = occupationFromObject(identity['occupation']) ?? occupationFromObject(character['occupation'])
  const organization = asString(asRecord(identity['occupation'] ?? character['occupation'])['organization'])
  const workplace = findWorkplace(model)
  const isStudent = occupation !== undefined &&
    /学生|高中生|大学生|中学生|小学生|本科生|研究生|在读|student|undergraduate/iu.test(occupation) &&
    !/教师|老师|辅导员|学生工作|teacher|counselor/iu.test(occupation)
  const interests = readInterests(character).filter((interest) => !isPseudoInterest(interest))
  const flexibleInterests = interests.filter((interest) => interest.fixedWeekday === undefined)
  const goals = asArray(asRecord(character['v2'])['longTermGoals'] ?? character['longTermGoals']).flatMap((value) => {
    const goal = asRecord(value)
    const id = asString(goal['goalId'])
    const title = asString(goal['goal'])
    const signal = asString(goal['progressSignal'])
    return id && title && signal ? [{ id, title, signal }] : []
  })

  /*
   * 性格 → 日程偏好。
   *
   * `character.personality.bigFive` 或 `character.bigFive` 都认，
   * 缺数据时全 1.0（等于"普通人的一天"，不猜某个随机性格）。
   */
  const bias = scheduleBiasOf(bigFiveOf(character))

  const provenance: Record<string, BlockProvenance> = {}
  const dropped: { draftTitle: string; why: string }[] = []
  const days: SynthDay[] = []

  const baseSleepStart = minutesOf(model.sleepWindow.earliest) + Math.round((shift - 60) * 0.5)
  const sleepMinutes = Math.round(model.sleepNeedHours * 60)
  const homeName = model.places.get(model.homePlaceId)?.name ?? '住处'
  const destinations = visitRoutes(model)
  const github = destinations.find(route => route.id === GITHUB_SITE_ID)
  const peerRoutes = destinations.filter(route => route.id !== GITHUB_SITE_ID)
  const lastVisit = new Map<string, number>()
  const foodPlaces = [...model.places.values()].filter((place) =>
    place.placeId !== model.homePlaceId &&
    Number.isFinite(place.travelMinFromHome) &&
    place.travelMinFromHome <= 35 &&
    (place.category === 'food' || place.category === 'food_shop' || /面馆|饭馆|食堂|餐厅|咖啡|茶馆|小馆|甜品|早餐|小吃/u.test(place.name)),
  )
  const jitterAmplitude = Math.max(5, Math.min(20, Math.round(16 / Math.max(0.5, bias.routineBias))))
  const recentHistoryQueue: string[][] = []
  const externalRecentStems = new Set(
    (input.recentActivityTitles ?? []).map(normalizeTitleStem).filter((s) => s.length >= 2),
  )
  const penaltyForTitle = (rawTitle: string): number => {
    if (!hasDynamicVariation) return 1
    const stem = normalizeTitleStem(rawTitle)
    if (stem.length < 2) return 1
    if (externalRecentStems.has(stem)) return 0.14
    for (let ago = 0; ago < recentHistoryQueue.length; ago += 1) {
      const list = recentHistoryQueue[ago] ?? []
      if (list.some((prev) => prev === stem || prev.includes(stem) || stem.includes(prev))) {
        return ago === 0 ? 0.15 : ago === 1 ? 0.32 : 0.55
      }
    }
    return 1
  }

  for (let index = 0; index < 7; index += 1) {
    const dateIso = addDays(weekStart, index)
    const weekdayIndex = (new Date(`${dateIso}T00:00:00Z`).getUTCDay() + 6) % 7
    const weekday = WEEKDAYS[weekdayIndex] ?? 'mon'
    const isWorkday = weekday !== 'sat' && weekday !== 'sun'
    // 睡眠与三餐骨架只由日期/星期/作息/习惯决定，不随随机 seed 跳变（保证同日骨架确定性，同时跨日与周末自然变化）
    const skeletonSeed = hasDynamicVariation
      ? hashString(`${dateIso}:${weekday}:${chronotype}:${seed}`)
      : hashString(`${dateIso}:${weekday}:${chronotype}`)
    const skeletonRand = makeRandom(skeletonSeed)
    const dayRand = makeRandom(seed ^ hashString(`${dateIso}:${weekday}`))
    const microShift = (rand: () => number): number => {
      if (!hasDynamicVariation) return 0
      const sign = rand() < 0.5 ? -1 : 1
      return sign * (10 + Math.floor(rand() * 16))
    }
    const weekendShift = isWorkday ? 0 : 40 + Math.floor(skeletonRand() * 26)
    const dayJitter = Math.round((skeletonRand() * 2 - 1) * jitterAmplitude) + microShift(skeletonRand)
    const sleepStart = baseSleepStart + (isWorkday ? Math.round(dayJitter * 0.5) : Math.round(weekendShift * 0.5) + Math.round(dayJitter * 0.5))
    const daySleepMinutes = isWorkday ? sleepMinutes : Math.min(10 * 60, sleepMinutes + 30)
    const wakeMinutes = ((sleepStart + daySleepMinutes) % 1440 + 1440) % 1440
    const rainChance = /雨|梅雨|夏|秋/u.test(model.season) ? 0.34 : 0.2
    const isRainyDay = dayRand() < rainChance

    const blocks: SynthBlock[] = []
    const seenPlaceDetails = new Set<string>()
    const localPractice = new Map<string, { interest: InterestSpec; place: Place }>()
    let nextBlock = 1
    const describe = (block: Omit<SynthBlock, 'blockId' | 'dateIso'>): string => {
      // 地标只借用世界书地点的通行条件，不能把机房等地的感官细节带到目的地。
      const note = settings.sensoryDetails && !destinations.some(route => block.description?.startsWith(visitIntent(route) + '。')) &&
        !seenPlaceDetails.has(block.placeId) &&
        block.activityKind !== 'sleep' && block.activityKind !== 'meal'
        ? cleanText(model.places.get(block.placeId)?.constraints?.find((entry) => entry.trim().length > 0) ?? '', 65)
        : ''
      if (note !== '') seenPlaceDetails.add(block.placeId)
      const baseText = cleanText(block.description ?? block.title, 220)
      const spoilerFree = skeletonOnly
        ? baseText.replace(/(?:结果|中途被打断|只推进了一部分|没能做完)/gu, '打算按步骤来')
        : baseText
      return `${spoilerFree}。${note === '' ? '' : `在那儿记着一件事：${note}。`}`
    }
    const push = (block: Omit<SynthBlock, 'blockId' | 'dateIso'>, origin: BlockProvenance, id?: string): string => {
      const blockId = id ?? `syn-${weekday}-${nextBlock++}`
      const plannedTitle = block.plannedTitle ?? toPlannedIntention(block.title, block.activityKind)
      blocks.push({
        ...block,
        title: block.title,
        plannedTitle,
        blockId,
        dateIso,
        description: describe(block),
      })
      provenance[blockId] = origin
      return blockId
    }
    const fits = (placeId: string, start: number, end: number, excluded?: SynthBlock): boolean => {
      if (start < 0 || end > 1440 || !placeOpen(model.places.get(placeId), weekdayIndex, start, end)) return false
      return blocks.every((block) => {
        if (block === excluded) return true
        const before = travelMinutesFrom(model, block.placeId, placeId) || 0
        const after = travelMinutesFrom(model, placeId, block.placeId) || 0
        return dailySpans(block).every(([from, to]) => to + before <= start || end + after <= from)
      })
    }

    // 熟人住处和仓库共用通行、开放时段和返程约束。返程休息也要真正排进引擎。
    const returnRest = 10
    const tripFor = (route: VisitRoute, candidates: number[], duration: number, latest: number) => {
      const destination = model.places.get(route.placeId)
      if (!destination || destination.placeId === model.homePlaceId || isRainyDay && !destination.indoor) return
      const out = travelMinutesFrom(model, model.homePlaceId, route.placeId)
      const back = travelMinutesFrom(model, route.placeId, model.homePlaceId)
      if (![out, back].every(minutes => Number.isFinite(minutes) && minutes > 0 && minutes <= 35)) return
      const at = candidates.find(start => start - out >= 9 * 60 && start + duration + back + returnRest <= latest &&
        fits(route.placeId, start, start + duration) &&
        fits(model.homePlaceId, start - out, start + duration + back + returnRest))
      if (at !== undefined) return { route, at, homeAt: at + duration + back }
    }
    const returnHome = (at: number, id: string) => push({
      start: hhmmOf(at), end: hhmmOf(at + returnRest),
      activityKind: 'rest', placeId: model.homePlaceId, title: '在家歇一会儿',
      description: `在${homeName}坐下来喝口水，给自己留几分钟休息`, effort: 0, socialLoad: 0,
    }, { source: 'inferred', ref: model.homePlaceId, reason: '预留返程后的休整时间' }, id)

    // ① 骨架：睡眠（effort: 0，周末自然晚起，带作息微幅波动）
    const sleepHoursDisplay = Number((daySleepMinutes / 60).toFixed(1))
    push(
      {
        start: hhmmOf(sleepStart),
        end: hhmmOf(wakeMinutes),
        activityKind: 'sleep',
        placeId: model.homePlaceId,
        title: isWorkday ? '睡觉' : '周末补觉',
        description: isWorkday
          ? `回到${homeName}收束当天的事，按平时的作息留出 ${sleepHoursDisplay} 小时休息`
          : `周末不用赶早，在${homeName}踏实睡够 ${sleepHoursDisplay} 小时，醒了再慢慢起来`,
        effort: 0,
        socialLoad: 0,
      },
      {
        source: 'rhythm',
        ref: 'rhythm.sleepWindow',
        reason: `作息 ${chronotype}${isWorkday ? '' : '（周末晚起）'}：约 ${hhmmOf(sleepStart)} 入睡，睡 ${sleepHoursDisplay} 小时`,
      }
    )

    // ① 骨架：三餐（早/午/晚，随 chronotype 与每日微扰动平移，部分午/晚餐可去世界书餐饮地点）
    const breakfastDetails = [
      '热了点昨晚剩下的粥配个蛋，吃完整个人清醒过来，顺手把碗洗了',
      '给自己留一顿早饭的工夫，慢慢喝了杯热的，出门前把碗筷收拾干净',
      '煮了点简单吃的填填肚子，边吃边理了理今天要办的事，饭后把桌子擦了',
    ]
    const lunchDetails = [
      '把手头的事搁一搁，踏实吃过午饭，吃完顺手把碗洗了再接下午的节奏',
      '趁午间歇口气吃顿热乎的，吃得很满足，顺便让脑子放空一会儿，起身把台面收拾干净',
      '选了顿清淡顺口的午饭，吃完缓十分钟，把用过的碗碟洗净归位再继续',
    ]
    const dinnerDetails = [
      '慢慢吃顿晚饭，吃得舒坦，把白天的紧绷卸下来一点，饭后顺手把碗洗了',
      '认真吃好晚饭，热乎乎的挺踏实，收拾碗筷擦了桌子，晚上就能松快些',
      '热乎乎吃过晚饭，觉得一天总算落定，把厨房收拾干净后按自己的节奏过晚上',
    ]
    const scheduleMealAt = (
      meal: { readonly at: number; readonly duration: number; readonly title: string; readonly detail: string; readonly allowOutside: boolean },
    ): void => {
      const want = ((meal.at % 1440) + 1440) % 1440
      const outside =
        meal.allowOutside &&
        foodPlaces.length > 0 &&
        skeletonRand() < (isWorkday ? 0.28 : 0.48) * bias.noveltyBias
      const pickedFoodPlace = outside ? foodPlaces[Math.floor(skeletonRand() * foodPlaces.length)] : undefined
      const placeId = pickedFoodPlace?.placeId ?? model.homePlaceId
      const placeName = pickedFoodPlace?.name ?? homeName
      const alternatives = [0, ...Array.from({ length: 12 }, (_, i) => [-(i + 1) * 15, (i + 1) * 15]).flat()]
      const at = alternatives.map((delta) => want + delta)
        .find((start) => fits(placeId, start, start + meal.duration))
        ?? (placeId !== model.homePlaceId
          ? alternatives.map((delta) => want + delta).find((start) => fits(model.homePlaceId, start, start + meal.duration))
          : undefined)
      if (at === undefined) return
      const finalPlaceId = fits(placeId, at, at + meal.duration) ? placeId : model.homePlaceId
      const finalPlaceName = finalPlaceId === placeId ? placeName : homeName
      const outsideNote = finalPlaceId !== model.homePlaceId
        ? `出门去${finalPlaceName}吃${meal.title}，换换口味顺便透透气，吃完慢慢走回来`
        : `在${finalPlaceName}${meal.detail}`
      push(
        {
          start: hhmmOf(at),
          end: hhmmOf(at + meal.duration),
          activityKind: 'meal',
          placeId: finalPlaceId,
          // 标题永远是规范餐名；地点由 placeId 与地点胶囊展示，不重复塞进标题
          title: meal.title,
          description: outsideNote,
          effort: 0,
          socialLoad: finalPlaceId !== model.homePlaceId ? 1 : 0,
        },
        {
          source: 'rhythm',
          ref: finalPlaceId !== model.homePlaceId ? finalPlaceId : 'rhythm.energyCurve',
          reason: `按 ${chronotype} 作息在${finalPlaceName}吃${meal.title}`,
        },
      )
    }

    const meals = [
      {
        at: wakeMinutes + 25 + Math.floor(skeletonRand() * 20),
        duration: 35,
        title: '早饭',
        detail: breakfastDetails[index % breakfastDetails.length] ?? breakfastDetails[0]!,
        allowOutside: !isWorkday && !isRainyDay,
      },
      {
        at: 12 * 60 + Math.round(shift * 0.35) + Math.round(dayJitter * 0.7) + (isWorkday ? 0 : 20),
        duration: 45,
        title: '午饭',
        detail: lunchDetails[(index + 1) % lunchDetails.length] ?? lunchDetails[0]!,
        allowOutside: true,
      },
      {
        at: 18 * 60 + Math.round(shift * 0.5) + Math.round(dayJitter * 0.7),
        duration: 45,
        title: '晚饭',
        detail: dinnerDetails[(index + 2) % dinnerDetails.length] ?? dinnerDetails[0]!,
        allowOutside: !isRainyDay,
      },
    ]
    for (const meal of meals) scheduleMealAt(meal)

    // ① 骨架：工作（工作日至少安排核心推进块；若高峰在晚间或白天大段空闲，也合理拆出白班专注段）
    const homeDesk={placeId:model.homePlaceId,name:homeName+'的书桌'}
    const workPlace = !isStudent&&atHomeDesk(occupation??'',workplace?.name)
      ? homeDesk : workplace ?? { placeId: model.homePlaceId, name: homeName }
    // occupation 是人设自述（长句 / 身份设定）时，不能拿它当日程标题
    const bioLikeOccupation = occupation !== undefined && isBioLikeOccupation(occupation)
    if (isWorkday && occupation !== undefined) {
      const peak = model.peakFocusWindows[0] ?? '09:00-11:00'
      const [from] = peak.split('-')
      const preferred = minutesOf(from ?? '09:00') + shift + Math.round(dayJitter * 0.5)
      const starts = [preferred, ...Array.from({ length: 20 }, (_, slot) => preferred + (slot + 1) * 15)]
      const startMin = starts.find((at) => fits(workPlace.placeId, at, at + 150)) ??
        starts.find((at) => fits(workPlace.placeId, at, at + 90)) ??
        starts.find((at) => fits(workPlace.placeId, at, at + 60))
      const primaryDur = startMin === undefined
        ? 0
        : fits(workPlace.placeId, startMin, startMin + 150)
          ? 150
          : fits(workPlace.placeId, startMin, startMin + 90)
            ? 90
            : 60
      if (startMin !== undefined) {
        push(
          {
            start: hhmmOf(startMin),
            end: hhmmOf(startMin + primaryDur),
            activityKind: isStudent ? 'class' : 'work',
            placeId: workPlace.placeId,
            title: isStudent ? '上课' : (bioLikeOccupation ? '处理手头工作' : occupation),
            description: isStudent
              ? `在${workPlace.name}按课程安排上课，把听不明白的地方记下来`
              : `在${workPlace.name}处理${organization === undefined || organization === occupation ? '' : `${organization}的`}本职安排${bioLikeOccupation ? '' : `（${occupation}）`}。${[
                '先理出今天最关键的两件事，选一件能稳妥推进的开始',
                '把手上的工作按轻重排一遍，腾出一段连续时间集中处理',
                '抽空回看进度，把卡住的环节记下来逐项梳理',
                '沿着当前思路继续推进，留出一段时间核对细节',
                '整理本周未完的工作，记下下次回来要接着做的地方',
              ][index % 5]}`,
            effort: 3,
            socialLoad: 1,
          },
          {
            source: 'occupation',
            ref: `identity.occupation:${occupation}`,
            reason: `职业是「${occupation}」，在${workPlace.name}（高峰时段 ${peak}）`,
          },
        )
        // 若主工作块落在傍晚/夜间（>=17:00）或时长不足 120 分钟，在白天再补一段轻量工作/准备块，避免白天全是空白家务
        if (startMin >= 17 * 60 || primaryDur < 120) {
          const dayAnchor = Math.max(wakeMinutes + 75, 9 * 60 + 30 + Math.round(dayJitter * 0.5))
          const dayCandidates = [
            dayAnchor,
            dayAnchor + 30,
            dayAnchor + 60,
            14 * 60 + Math.round(dayJitter * 0.5),
            14 * 60 + 30,
            15 * 60,
          ]
          const secDur = 90
          const secStart = dayCandidates.find((at) => at + secDur <= 17 * 60 + 30 && fits(workPlace.placeId, at, at + secDur))
          if (secStart !== undefined) {
            push(
              {
                start: hhmmOf(secStart),
                end: hhmmOf(secStart + secDur),
                activityKind: isStudent ? 'study' : 'work',
                placeId: workPlace.placeId,
                title: isStudent ? '预习与整理笔记' : (bioLikeOccupation ? '日常工作推进' : `${cleanText(occupation, 14)} · 日常推进`),
                description: isStudent
                  ? `在${workPlace.name}把课前要看的内容过一遍，顺手整理前几天的课堂笔记`
                  : `在${workPlace.name}趁白天思路还清，先清掉一批手头的常规任务和待核对事项`,
                effort: 2,
                socialLoad: 0,
              },
              {
                source: 'occupation',
                ref: `identity.occupation:${occupation}`,
                reason: `工作日白天搭配常规推进时段，与主高峰时段互补`,
              },
            )
          }
        }
      }
    }

    /*
     * ①.1 骨架：多身份（2026-11-09 新增）。
     *
     * 上面那块处理的是旧数据的单个 `identity.occupation`。
     * 这里处理新的 `identities[]` —— 主业、副业、家庭角色各占一段。
     *
     * 两者**同时存在**时不冲突：旧块排一个典型工作日，新块按各自声明
     * 的时段补上。如果身份表里已有"主业"，旧块会被下面的去重跳过。
     */
    for (const shift of identityShiftsOf(readIdentities(character), weekday)) {
      /*
       * 身份块**优先于共餐**。
       *
       * 原来这里用的是"和任何块重叠就跳过"，结果 08:00-14:00 的时段
       * 永远排不上 —— 因为午饭块（12:24-13:04）落在里面。
       * 共餐是骨架先排的，而工作时段是身份的核心约束，后者该赢。
       *
       * 处理：把时段内的共餐块挤掉（睡眠块不动 —— 谁也不能不睡觉）。
       */
      const assigned=shift.placeId!==undefined?model.places.get(shift.placeId):undefined
      const virtual=assigned&&localTerminal.test(assigned.name)&&!physicalVisit.test(shift.title)
      const placeId=virtual?model.homePlaceId:assigned?.placeId??(physicalVisit.test(shift.title)?workplace?.placeId:undefined)??workPlace.placeId
      const overlapsShift = (block: SynthBlock) =>
        dailySpans(block).some(([from, to]) => from < shift.endMin && to > shift.startMin)
      if (!placeOpen(model.places.get(placeId), weekdayIndex, shift.startMin, shift.endMin) ||
          blocks.some((block) => block.activityKind !== 'meal' && overlapsShift(block))) continue
      const displaced = blocks.filter((block) => block.activityKind === 'meal' && overlapsShift(block))
      if (displaced.length > 0) {
        const keep = blocks.filter((block) => !displaced.includes(block))
        blocks.length = 0
        blocks.push(...keep)
        /* 被挤掉的块从溯源里删掉，不然面板上会显示不存在的块 */
        for (const block of displaced) delete provenance[block.blockId]
      }

      push(
        {
          start: hhmmOf(shift.startMin),
          end: hhmmOf(shift.endMin),
          activityKind: /上课|听课|课堂|专业课|课程|课时|lecture|class/iu.test(shift.title) ? 'class' : 'work',
          placeId,
          title: shift.title,
          description: `到${model.places.get(placeId)?.name ?? homeName}处理「${shift.title}」这段固定安排，先留一点时间准备，再做这一时段要做的事`,
          effort: 3,
          socialLoad: 1,
        },
        {
          source: 'occupation',
          ref: shift.slotId,
          reason: `身份「${shift.title}」的固定时段 ${hhmmOf(shift.startMin)}-${hhmmOf(shift.endMin)}`,
        },
      )
      // 把被固定时段挤掉的餐食顺延或提前挪到邻近空档，而不是整顿不吃
      for (const droppedMeal of displaced) {
        const origStart = minutesOf(droppedMeal.start)
        const origDur = Math.max(25, Math.min(45, (minutesOf(droppedMeal.end) || 1440) - origStart))
        const candidates = [
          shift.endMin + 10,
          shift.endMin + 25,
          shift.startMin - origDur - 15,
          shift.startMin - origDur - 30,
          shift.endMin + 45,
        ]
        const movedStart = candidates.find((at) => at >= 6 * 60 && at + origDur <= 22 * 60 + 30 && fits(model.homePlaceId, at, at + origDur))
        if (movedStart !== undefined) {
          push(
            {
              start: hhmmOf(movedStart),
              end: hhmmOf(movedStart + origDur),
              activityKind: 'meal',
              placeId: model.homePlaceId,
              title: droppedMeal.title,
              description: `避开固定时段后在${homeName}补上这顿${droppedMeal.title}`,
              effort: 0,
              socialLoad: 0,
            },
            { source: 'rhythm', ref: 'rhythm.energyCurve', reason: `${droppedMeal.title}与固定时段重叠，顺延至空档` },
          )
        }
      }
    }

    /*
     * ①.5 骨架：身体约束 → 连续时长打断 + 每日累计上限保护（覆盖工作与练习类块）。
     */
    const applyBodyConstraints = (): void => {
      const workKinds = ['work', 'fine-work', 'admin-paperwork', 'scan-and-metadata', 'meeting', 'field-work']
      const practiceKinds = ['practice', 'practice-drill', 'creative', 'fine-work']
      const matchesBlock = (appliesTo: readonly string[], activityKind: string): boolean => {
        if (appliesTo.length === 0) return activityKind === 'work' || activityKind === 'practice' || activityKind === 'creative'
        if (activityKind === 'work') return appliesTo.some((k) => workKinds.includes(k))
        if (activityKind === 'practice' || activityKind === 'creative') return appliesTo.some((k) => practiceKinds.includes(k))
        return appliesTo.includes(activityKind)
      }

      const continuousConstraints = model.bodyConstraints
        .filter((constraint) => constraint.kind === 'continuous-minutes')
        .sort((a, b) => a.value - b.value)

      for (const [blockIndex, block] of [...blocks].entries()) {
        if (block.activityKind !== 'work' && block.activityKind !== 'practice' && block.activityKind !== 'creative') continue
        if (block.blockId.includes('-resume-')) continue
        const constraint = continuousConstraints.find((c) => matchesBlock(c.appliesTo, block.activityKind))
        if (constraint === undefined) continue
        const limitMin = Math.max(15, Math.round(constraint.value))
        const start = minutesOf(block.start)
        const end = minutesOf(block.end) || 1440
        if (end - start <= limitMin) continue
        blocks[blockIndex] = { ...block, end: hhmmOf(start + limitMin) }
        for (let breakAt = start + limitMin; breakAt < end; breakAt += limitMin + 15) {
          const resumeAt = Math.min(end, breakAt + 15)
          const step = breakAt - start
          push(
            {
              start: hhmmOf(breakAt),
              end: hhmmOf(resumeAt),
              activityKind: 'rest',
              placeId: block.placeId,
              title: '停下缓一缓',
              description: `按身体设定留出休息，先把「${cleanText(block.title, 36)}」放一放再继续`,
              effort: 0,
              socialLoad: 0,
            },
            {
              source: 'inferred',
              ref: constraint.constraintId,
              reason: `身体约束「${constraint.description}」，单次连续至多 ${limitMin} 分钟`,
            },
            `${block.blockId}-break-${step}`,
          )
          const origin = provenance[block.blockId]
          if (resumeAt >= end || origin === undefined) continue
          push(
            {
              ...block,
              start: hhmmOf(resumeAt),
              end: hhmmOf(Math.min(end, resumeAt + limitMin)),
              description: `休息后回到「${cleanText(block.title, 54)}」的事项，从刚才暂停的地方接下去`,
            },
            origin,
            `${block.blockId}-resume-${step}`,
          )
        }
      }

      // 每日累计上限（daily-minutes）：超额部分自动截断并保留喘息空间
      const dailyConstraints = model.bodyConstraints
        .filter((constraint) => constraint.kind === 'daily-minutes' && constraint.value > 0)
        .sort((a, b) => a.value - b.value)
      for (const constraint of dailyConstraints) {
        let usedMin = 0
        const limitMin = Math.max(30, Math.round(constraint.value))
        for (let i = 0; i < blocks.length; i += 1) {
          const block = blocks[i]!
          if (!matchesBlock(constraint.appliesTo, block.activityKind)) continue
          const start = minutesOf(block.start)
          const end = minutesOf(block.end) || 1440
          const dur = Math.max(0, end - start)
          if (usedMin + dur <= limitMin) {
            usedMin += dur
            continue
          }
          const remain = Math.max(0, limitMin - usedMin)
          if (remain >= 20) {
            blocks[i] = { ...block, end: hhmmOf(start + remain) }
            usedMin = limitMin
          } else {
            blocks[i] = {
              ...block,
              activityKind: 'rest',
              title: '护眼与放松歇息',
              description: `今天同类负荷已到上限，按「${cleanText(constraint.description, 42)}」转为轻度放松`,
              effort: 0,
              socialLoad: 0,
            }
          }
        }
      }
    }
    applyBodyConstraints()

    /*
     * ①.6 骨架：事业线里程碑 → 工作块不再是干巴巴的职位名。
     *
     * `worldbook.careerTrack.milestones` 里写着"地方志数字化一期，十一月十三号交"，
     * 但工作块的标题一直是「纸质文物保护修复室 助理修复师」——
     * 于是用户看到的是"她今天上班"，而不是"她今天在赶一批有交期的活"。
     *
     * **只在期限临近（21 天内）时具体化**，避免整周都在喊交期。
     * 标题用 `赶「<交付物>」`，**不再套一层 `「」`** —— 第一版直接拼 `${deliverable}`
     * 而 deliverable 自己已经带了引号，结果渲染成 `赶「赶「…」」`。
     */
    if (isWorkday) {
      const nowMs = Date.parse(`${dateIso}T12:00:00.000Z`)
      const upcoming = model.milestones
        .filter((milestone) => {
          const daysLeft = (milestone.dueAtMs - nowMs) / DAY_MS
          return daysLeft >= 0 && daysLeft <= 21
        })
        .sort((a, b) => a.dueAtMs - b.dueAtMs)
      const nearest = upcoming[0]
      if (nearest !== undefined) {
        const daysLeft = Math.max(0, Math.round((nearest.dueAtMs - nowMs) / DAY_MS))
        const dueLabel = new Date(nearest.dueAtMs).toISOString().slice(5, 10)
        // 交付物本身可能已经带「」，先剥掉再统一加一层
        const clean = nearest.deliverable.replace(/^[「『"']+|[」』"']+$/g, '').trim()
        const deliverable = cleanText(clean || nearest.label, 75)
        const title = `推进「${deliverable.slice(0, 18)}${deliverable.length > 18 ? '…' : ''}」`
        for (const [blockIndex, block] of blocks.entries()) {
          if (block.activityKind !== 'work' || !provenance[block.blockId]?.ref.startsWith('identity.occupation:')) continue
          const deadline = daysLeft === 0 ? '到期前' : `离期限还有 ${daysLeft} 天`
          const nextStep = block.blockId.includes('-resume-')
            ? '休息后接着处理前一段留下的问题'
            : '对着交付清单找出还缺的部分，留一段时间逐项核对'
          const place = model.places.get(block.placeId)?.name ?? homeName
          blocks[blockIndex] = { ...block, title, description: `在${place}推进「${deliverable}」，${deadline}，${nextStep}。` }
          provenance[block.blockId] = {
            source: 'occupation',
            ref: nearest.milestoneId,
            reason: `里程碑「${nearest.label}」还有 ${String(daysLeft)} 天（${dueLabel}），风险 ${String(nearest.riskLevel)}`,
          }
        }
      }
    }

    if (workOpenLoop !== undefined) {
      const hint = openLoopHint(workOpenLoop)
      for (const [blockIndex, block] of blocks.entries()) {
        if ((block.activityKind === 'work' || block.activityKind === 'study') && !(block.description ?? '').includes(hint)) {
          const baseDesc = (block.description ?? block.title).replace(/。+$/u, '')
          blocks[blockIndex] = { ...block, description: `${baseDesc}，${hint}。` }
        }
      }
    }

    /*
     * ①.7 骨架：身边的人 → 工作日与周末/居家办公均支持自然碰面与聊天（受 socialFrequency 0–10 调节）。
     */
    const baseSocialProb = (isWorkday ? 0.38 : 0.5) * bias.socialBias
    const socialProb = socialFrequency === 5 ? baseSocialProb : Math.min(1, baseSocialProb * (socialFrequency / 5))
    const allActors = [...model.actors.values()]
    if (socialFrequency > 0 && allActors.length > 0 && random() < socialProb) {
      // 在家办公时不局限于机房的同事。上次刚去过的熟人仍可入选，但适当降权。
      const preferredActors = isWorkday && workplace !== undefined && (!peerRoutes.length || workPlace.placeId === workplace.placeId)
        ? allActors.filter((actor) => actor.placeRefs.includes(workplace.placeId))
        : []
      const poolActors = preferredActors.length > 0 ? preferredActors : allActors
      const peerWeights = poolActors.map((actor) => {
        const recent = lastVisit.get(actor.actorId)
        const desire = meetDesireOf(percentAxisOf(actor))
        return recent !== undefined && index - recent <= 2 ? desire * 0.25 : desire
      })
      const peerTotal = peerWeights.reduce((sum, weight) => sum + weight, 0)
      let peerPick = random() * peerTotal
      let peer = poolActors[0]
      for (let i = 0; i < poolActors.length; i += 1) {
        peerPick -= peerWeights[i] ?? 1
        if (peerPick <= 0) {
          peer = poolActors[i]
          break
        }
      }
      if (peer !== undefined) {
        const sharedPlace = peer.placeRefs
          .map((pid) => model.places.get(pid))
          .find((p): p is Place =>
            p !== undefined &&
            Number.isFinite(p.travelMinFromHome) &&
            p.travelMinFromHome <= 35 &&
            (!isRainyDay || p.indoor),
          )
        const route = peerRoutes.find(item => item.id === peer.actorId)
        const home = { placeId: model.homePlaceId, name: homeName }
        const ordinary = route ? home : sharedPlace ?? (isWorkday && workplace !== undefined ? workplace : foodPlaces[0] ?? home)
        const socialDur = isWorkday ? 40 : 55
        const preferred = (isWorkday ? minutesOf('11:40') : minutesOf('15:00')) + Math.round(shift * 0.5) + Math.round(dayJitter * 0.5)
        const candidates = Array.from({ length: 14 }, (_, i) => preferred + i * 20)
          .concat(Array.from({ length: 8 }, (_, i) => preferred - (i + 1) * 20))
        const ordinarySlot = candidates.find(at =>
          at >= 9 * 60 && at + socialDur <= 21 * 60 && fits(ordinary.placeId, at, at + socialDur))
        if (ordinarySlot !== undefined) {
          // 先按原权重选人和互动内容，再独立决定是否登门。换地点不重抽互动内容。
          const roll = random()
          const eventAt = (name: string, atHome: boolean) => buildAiPeerEvent(peer, name, atHome, () => roll)
          const ordinaryEvent = eventAt(ordinary.name, ordinary.placeId === model.homePlaceId)
          const meeting = route && ordinaryEvent.socialLoad >= 2 && peer.placeRefs.includes(route.placeId) &&
            hashString(`${seed}:${dateIso}:${route.id}`) % 10 < (isWorkday ? 6 : 8)
            ? tripFor(route, candidates, socialDur, 21 * 60) : undefined
          // 已约好登门的学习仍去熟人住处。其余明确翻仓库的学习可以直接去开源社区。
          const visit = meeting ?? (github && route && ordinaryEvent.activityKind === 'study' &&
            isRepositoryStudy(ordinaryEvent.title, ordinaryEvent.description)
            ? tripFor(github, candidates, socialDur, 21 * 60) : undefined)
          const slot = visit?.at ?? ordinarySlot
          const meetPlace = visit ? { placeId: visit.route.placeId, name: visit.route.home } : ordinary
          const peerEvent = visit ? eventAt(meetPlace.name, false) : ordinaryEvent
          push(
            {
              start: hhmmOf(slot),
              end: hhmmOf(slot + socialDur),
              activityKind: peerEvent.activityKind,
              placeId: meetPlace.placeId,
              // 计划态只显示泛化短标题，不提前剧透碰见谁、在哪碰见；发生后再由 description 展示细节
              plannedTitle: route && !visit && peerEvent.activityKind === 'social' ? '和熟人聊聊天' : peerEvent.plannedTitle,
              title: peerEvent.title,
              description: visit ? `${visitIntent(visit.route)}。${peerEvent.description}，结束后沿原路回家` : peerEvent.description,
              effort: peerEvent.effort,
              socialLoad: peerEvent.socialLoad,
            },
            {
              source: 'occupation',
              ref: peer.actorId,
              reason: `${peer.name}（${peer.relation}）${route && !visit ? '远程交流' : '在' + meetPlace.name}，亲近度 ${peer.closeness.toFixed(1)}，张力 ${peer.tension.toFixed(1)}`,
            },
          )
          if (meeting) lastVisit.set(peer.actorId, index)
          if (visit) returnHome(visit.homeAt, `syn-${weekday}-return-home`)
        }
      }
    }

    // ② 填充：兴趣按频率与深度落到周内（工作日最多 2 块，周末最多 3 块，时长与精力随深度变化）
    let practiceToday = 0
    const maxPracticeToday = isWorkday ? 2 : 3
    const orderedInterests = hasDynamicVariation
      ? [...interests].sort((a, b) => {
          const sa = (a.fixedWeekday === weekday ? 10 : 1) * (0.5 + a.heat / 100) * penaltyForTitle(a.name) * (0.6 + dayRand() * 0.8)
          const sb = (b.fixedWeekday === weekday ? 10 : 1) * (0.5 + b.heat / 100) * penaltyForTitle(b.name) * (0.6 + dayRand() * 0.8)
          return sb - sa
        })
      : interests
    for (const interest of orderedInterests) {
      if (practiceToday >= maxPracticeToday) break
      const isFixedDay = interest.fixedWeekday === weekday
      const quota = interest.perWeek >= 7 ? 7 : interest.perWeek
      const heatFactor = 0.5 + (interest.heat / 100)
      const weekendBoost = isWorkday ? 1 : 1.2
      const repeatPenalty = penaltyForTitle(interest.name)
      const hitsToday = isFixedDay || (interest.fixedWeekday === undefined && random() < Math.min(1, (quota / 7) * heatFactor * weekendBoost * repeatPenalty))
      if (!hitsToday) continue
      const depthDur = interest.depth === 'lifelong' || interest.depth === 'serious'
        ? 75 + Math.floor(dayRand() * 20)
        : interest.depth === 'steady'
          ? 55 + Math.floor(dayRand() * 20)
          : 45 + Math.floor(dayRand() * 15)
      const duration = Math.round(depthDur / 5) * 5
      const evening = minutesOf('19:20') + Math.round(shift * 0.6) + Math.round(dayJitter * 0.5) + microShift(dayRand)
      const preferred = isFixedDay || !isWorkday ? Math.max(14 * 60 + 30, evening - 180) : evening
      const task=interest.name+' '+interest.practice
      const namedPlace=interestPlaceNamed(interest,model)
      const desk=writingCode.test(task)&&atHomeDesk(task,namedPlace?.name)
      // 先向后寻找首选时段，再向前找。独立的开源学习不依赖熟人名单或社交频率。
      const candidates = Array.from({ length: 10 }, (_, i) => preferred + i * 30)
        .concat(Array.from({ length: 14 }, (_, i) => preferred - (i + 1) * 30).filter(at => at >= 9 * 60))
      const repository = github && isRepositoryStudy(interest.name, interest.practice)
      const visit = repository ? tripFor(github, candidates, duration, 24 * 60) : undefined
      const place = repository || desk ? homeDesk : [...model.places.values()].find((candidate) =>
        candidate.name.length > 0 && interest.practice.includes(candidate.name),
      ) ?? { placeId: model.homePlaceId, name: homeName }
      const slot = visit?.at ?? candidates.find(at => at >= 8 * 60 && fits(place.placeId, at, at + duration))
      if (slot === undefined) continue

      const practice = cleanText(interest.practice)
      const relatedLoop = loopForInterest(interest.interestId)
      const loopSuffix = relatedLoop === undefined ? '' : `，${openLoopHint(relatedLoop)}`
      const effortLevel = interest.depth === 'casual' || interest.depth === 'curious' ? 1 : 2
      const practiceBlockId = push(
        {
          start: hhmmOf(slot),
          end: hhmmOf(slot + duration),
          activityKind: 'practice',
          placeId: visit?.route.placeId ?? place.placeId,
          title: interest.name,
          description: visit
            ? `${visitIntent(visit.route)}。${practice || interest.name}${loopSuffix}，结束后沿原路回家`
            : practice === ''
              ? `在${place.name}留出专门的时间做「${interest.name}」，先从一个有把握的小步骤做起${loopSuffix}`
              : `在${place.name}给「${interest.name}」留出一段时间。平时的做法是${practice}${loopSuffix}`,
          effort: effortLevel,
          socialLoad: 0,
        },
        {
          source: 'interest',
          ref: interest.interestId,
          reason: `兴趣「${interest.name}」的 practice：${interest.practice.slice(0, 40)}（约 ${interest.perWeek} 次/周，热度 ${Math.round(interest.heat)}）`,
        }
      )
      if (visit) returnHome(visit.homeAt, `${practiceBlockId}-return-home`)
      if (!repository && !desk && namedPlace && namedPlace.placeId !== place.placeId) localPractice.set(practiceBlockId, { interest, place: namedPlace })
      practiceToday += 1
    }
    // 先解析兴趣文本中显式点名的地点（避免拆分后的 resume 块或后续空档填充挤占通勤时间）
    for (const [blockIndex, block] of blocks.entries()) {
      const resolved = localPractice.get(block.blockId)
      if (resolved === undefined) continue
      const { interest, place } = resolved
      if (fits(place.placeId, minutesOf(block.start), minutesOf(block.end), block)) {
        const updated = { ...block, placeId: place.placeId,
          description: `到${place.name}做「${interest.name}」这件惯常的事。${cleanText(interest.practice)}` }
        blocks[blockIndex] = { ...updated, description: describe(updated) }
      } else {
        const title = `整理「${interest.name}」的记录`
        const updated = { ...block, title,
          description: `留在${homeName}翻一翻「${interest.name}」相关的笔记，记下下次想做的事` }
        blocks[blockIndex] = { ...updated, description: describe(updated) }
      }
    }
    localPractice.clear()
    // 兴趣块与地点定好后再跑一次身体约束（让 practice-drill 与 daily-minutes 约束同样生效，拆分出的 resume 块自然继承正确地点）
    applyBodyConstraints()

    // ③ 事件：目标复盘与低能量时段被动休息（effort: 0，真正恢复疲劳与压力）
    if ((weekdayIndex === 2 || weekdayIndex === 6) && goals.length > 0) {
      const goal = goals[(seed + (weekdayIndex === 6 ? 1 : 0)) % goals.length]
      const at = [16 * 60, 17 * 60 + 15, 20 * 60, 20 * 60 + 30].find((slot) => fits(model.homePlaceId, slot, slot + 25))
      if (goal !== undefined && at !== undefined) {
        push({
          start: hhmmOf(at), end: hhmmOf(at + 25), activityKind: 'goal-review', placeId: model.homePlaceId,
          title: '整理近期计划',
          description: '在' + homeName + '回看「' + cleanText(goal.title, 68) + '」。对照「' +
            cleanText(goal.signal, 82) + '」写一条已有证据，留下下一步可以做的小事。',
          effort: 1, socialLoad: 0,
        }, { source: 'inferred', ref: goal.id, reason: '人设长期目标与进展信号' })
      }
    }
    const lowEnergy = model.energyCurve.filter((sample) => sample.energy < 35).map((sample) => sample.hour)
    if (lowEnergy.length > 0 && random() < 0.65) {
      const offset = Math.floor(random() * lowEnergy.length)
      const hour = [...lowEnergy.slice(offset), ...lowEnergy.slice(0, offset)]
        .find((candidate) => candidate >= 7 && fits(model.homePlaceId, candidate * 60, candidate * 60 + 40))
      if (hour !== undefined) push(
        {
          start: hhmmOf(hour * 60),
          end: hhmmOf(hour * 60 + 40),
          activityKind: 'rest',
          placeId: model.homePlaceId,
          title: '坐着歇一会儿',
          description: `在${homeName}留一段安静的时间，泡杯热饮缓一缓，等精力回升再接后面的安排`,
          effort: 0,
          socialLoad: 0,
        },
        {
          source: 'rhythm',
          ref: 'rhythm.energyCurve',
          reason: `精力曲线在 ${hour}:00 低于 35，安排被动休息（不安排需要专注的事）`,
        }
      )
    }

    // ④ 有余量再安排出门散步、轻松小憩、或短时家务（严格限制家务 25–40 分钟、每天最多 1 次，杜绝 2 小时洗碗）
    const spans = blocks.flatMap(dailySpans).sort(([a], [b]) => a - b)
    const dayEnd = 23 * 60 + 30
    const gaps: { start: number; end: number }[] = []
    let cursor = Math.max(7 * 60, wakeMinutes)
    for (const [start, end] of [...spans, [dayEnd, dayEnd] as const]) {
      if (Math.min(start, dayEnd) - cursor >= flex.threshold) gaps.push({ start: cursor, end: Math.min(start, dayEnd) })
      cursor = Math.max(cursor, end)
    }
    const chores = [
      ['收拾餐具与台面', '把用过的杯碗收整齐，给下一顿留出干净的台面'],
      ['整理手边物件', '挑一小处把零碎物件归位，让桌面宽敞一点'],
      ['整理衣物', '把要收起来的衣物分一分，顺手留出明天想穿的那一件'],
      ['清点日用品', '看看日常消耗品还剩多少，把需要补的记进备忘'],
      ['给明天做准备', '把明天顺手要用的东西归拢到一起，收尾慢一点'],
    ] as const
    const relaxPool = [
      ['泡杯热茶小憩', '泡杯热茶靠着歇一会儿，什么也不急着处理'],
      ['听会儿轻音乐放空', '选几首喜欢的曲子循环放着，顺便活动一下肩颈'],
      ['午后小眯一觉', '定个短闹钟闭眼眯一小觉，让下午思路更清亮'],
      ['翻两页闲书', '随手翻几页收藏的文字或杂志，不带任务感地慢看'],
      ['拉伸活动一下', '起身伸展下背和手腕，顺便看看窗外光线变化'],
      ['记录随笔', '趁有空记下几句零散念头和最近想到的事，不强求写长'],
    ] as const
    const rainyCozyPool = [
      ['听着雨声歇一歇', '外面天气不太适合乱跑，干脆留在室内听着动静喝口热的'],
      ['挑部短片放松', '外面阴雨绵绵，挑段轻松的内容看一会儿转换心情'],
    ] as const
    const flexRandom = makeRandom(seed ^ Math.imul(index + 1, 0x9e3779b9))
    const outingPlaces = [...model.places.values()].filter((place) =>
      place.placeId !== model.homePlaceId &&
      Number.isFinite(place.travelMinFromHome) && place.travelMinFromHome <= 35 &&
      !(place.constraints ?? []).some((note) => /预约|限定|仅限|不开|关闭/u.test(note)) &&
      (isRainyDay
        ? place.indoor && (place.category === 'food' || place.category === 'food_shop' || place.category === 'shop' || place.category === 'third')
        : !place.indoor || place.category === 'outdoor' || place.category === 'outdoor_third' || place.category === 'third'),
    )
    const outingChance = (isWorkday ? 0.42 : 0.68) * bias.noveltyBias
    const outing = outingPlaces.length > 0 && flexRandom() < outingChance
      ? hasDynamicVariation
        ? pickWeighted(outingPlaces, (p) => penaltyForTitle(p.name), flexRandom)
        : outingPlaces[Math.floor(flexRandom() * outingPlaces.length)]
      : undefined
    let outingPlanned = false
    let chorePlanned = false
    let flexCount = 0
    const used = new Set<string>()
    for (const gap of gaps) {
      const gapJitter = hasDynamicVariation ? Math.max(0, microShift(flexRandom)) : 0
      for (let at = gap.start + flex.buffer + gapJitter; at + 30 + flex.buffer <= gap.end && flexCount < flex.limit;) {
        const avail = gap.end - flex.buffer - at
        const away = outing !== undefined && !outingPlanned && at >= 10 * 60 && at + 45 <= 20 * 60 && fits(outing.placeId, at, Math.min(at + 60, gap.end - flex.buffer))
        if (away) {
          const outDur = Math.min(60, Math.max(40, avail))
          const end = at + outDur
          if (fits(outing.placeId, at, end)) {
            // 标题不再塞冗长地点名（地点由 placeId 胶囊展示），具体地点留在 description
            const outingTitle = outing.indoor ? '出去坐一会儿' : '出门走走'
            push(
              {
                start: hhmmOf(at), end: hhmmOf(end), activityKind: 'rest', placeId: outing.placeId,
                title: outingTitle,
                description: outing.indoor
                  ? `${isRainyDay ? '趁阴雨天' : '趁有空'}去${outing.name}待一会儿，点点喜欢的顺便换个环境`
                  : `沿着${outing.name}散散步透透气，留够往返时间再接下一件事`,
                effort: 0, socialLoad: outing.indoor ? 1 : 0,
              },
              { source: 'inferred', ref: outing.placeId, reason: `世界观内可到达的地点（${isRainyDay ? '雨天优选室内' : '天气适宜出门'}），开放时段 ${hhmmOf(at)}–${hhmmOf(end)}` },
              `syn-${weekday}-flex-${++flexCount}`,
            )
            outingPlanned = true
            at = end + flex.buffer
            continue
          }
        }

        // 若有富余时段且还没排家务，最多排 1 个短家务（严格 25–40 分钟）
        const doChore = !chorePlanned && flexRandom() < 0.45
        if (doChore) {
          const choreDur = Math.min(35, Math.max(25, Math.min(avail, 35)))
          const end = at + choreDur
          if (fits(model.homePlaceId, at, end)) {
            const pickedChore = hasDynamicVariation
              ? pickWeighted(chores, ([t]) => penaltyForTitle(t), flexRandom)
              : chores[Math.floor(flexRandom() * chores.length)]
            const [cTitle = '整理手边物件', cAction = '把零碎物件顺手归位'] = pickedChore ?? []
            push(
              {
                start: hhmmOf(at), end: hhmmOf(end), activityKind: 'rest', placeId: model.homePlaceId,
                title: cTitle,
                description: `在${homeName}${cAction}`,
                effort: 0, socialLoad: 0,
              },
              { source: 'rhythm', ref: 'rhythm.idle-fill', reason: '在日常空档里花半小时左右处理住处小事' },
              `syn-${weekday}-flex-${++flexCount}`,
            )
            chorePlanned = true
            used.add(cTitle)
            at = end + flex.buffer
            continue
          }
        }

        // 长空白优先穿插轻量兴趣延伸（带 provenance 指向人设兴趣），避免连续发呆
        const extraInterest = avail >= 55 && flexibleInterests.length > 0 && flexRandom() < (isWorkday ? 0.35 : 0.55)
          ? hasDynamicVariation
            ? pickWeighted(flexibleInterests, (it) => penaltyForTitle(it.name), flexRandom)
            : flexibleInterests[Math.floor(flexRandom() * flexibleInterests.length)]
          : undefined
        if (extraInterest !== undefined && !used.has(`extra:${extraInterest.interestId}`)) {
          const extDur = Math.min(55, Math.max(40, Math.min(avail, 55)))
          const end = at + extDur
          if (fits(model.homePlaceId, at, end)) {
            push(
              {
                start: hhmmOf(at), end: hhmmOf(end), activityKind: 'practice', placeId: model.homePlaceId,
                title: `随手折腾「${cleanText(extraInterest.name, 14)}」`,
                description: `趁空档在${homeName}轻松翻看或小试一会儿「${extraInterest.name}」，不给自己上压力`,
                effort: 1, socialLoad: 0,
              },
              { source: 'interest', ref: extraInterest.interestId, reason: `空档期按人设兴趣「${extraInterest.name}」轻松延伸` },
              `syn-${weekday}-flex-${++flexCount}`,
            )
            used.add(`extra:${extraInterest.interestId}`)
            at = end + flex.buffer
            continue
          }
        }

        // 其余空档安排真正能放松的 30–45 分钟小憩（effort: 0）
        const restDur = Math.min(45, Math.max(30, Math.min(avail, flex.duration)))
        const end = at + restDur
        if (!fits(model.homePlaceId, at, end)) {
          at += 15
          continue
        }
        const pool = isRainyDay ? [...rainyCozyPool, ...relaxPool] : [...relaxPool]
        const fresh = pool.filter(([t]) => !used.has(t))
        const list = fresh.length > 0 ? fresh : pool
        const pickedRelax = hasDynamicVariation
          ? pickWeighted(list, ([t]) => penaltyForTitle(t), flexRandom)
          : list[Math.floor(flexRandom() * list.length)]
        const [title = '泡杯热茶小憩', action = '靠着歇一会儿给后面留点余量'] = pickedRelax ?? []
        push(
          {
            start: hhmmOf(at), end: hhmmOf(end), activityKind: 'rest', placeId: model.homePlaceId,
            title,
            description: `在${homeName}${action}`,
            effort: 0, socialLoad: 0,
          },
          { source: 'rhythm', ref: 'rhythm.idle-fill', reason: '在节奏之间留出短暂休整，缓解疲劳与压力' },
          `syn-${weekday}-flex-${++flexCount}`,
        )
        used.add(title)
        at = end + flex.buffer
      }
    }

    // Resolve places mentioned by name after the full day is laid out, preserving the time and ID.
    for (const [blockIndex, block] of blocks.entries()) {
      const resolved = localPractice.get(block.blockId)
      if (resolved === undefined) continue
      const { interest, place } = resolved
      if (fits(place.placeId, minutesOf(block.start), minutesOf(block.end), block)) {
        const updated = { ...block, placeId: place.placeId,
          description: `到${place.name}做「${interest.name}」这件惯常的事。${cleanText(interest.practice)}` }
        blocks[blockIndex] = { ...updated, description: describe(updated) }
      } else {
        const title = `整理「${interest.name}」的记录`
        const updated = { ...block, title,
          description: `留在${homeName}翻一翻「${interest.name}」相关的笔记，记下下次想做的事` }
        blocks[blockIndex] = { ...updated, description: describe(updated) }
      }
    }

    // ⑤.1 铁律：没有出处的块不许存在
    const kept = blocks.filter((block) => {
      const origin = provenance[block.blockId]
      if (origin === undefined || origin.ref.trim().length === 0) {
        dropped.push({ draftTitle: block.title, why: '找不到人设里的出处' })
        return false
      }
      return true
    })

    kept.sort((a, b) => {
      const startOf = (block: SynthBlock) =>
        minutesOf(block.start) - (block.activityKind === 'sleep' && block.end < block.start ? 1440 : 0)
      return startOf(a) - startOf(b)
    })
    if (hasDynamicVariation) {
      const todayStems = kept
        .filter((b) => b.activityKind !== 'sleep' && b.activityKind !== 'meal' && b.activityKind !== 'work' && b.activityKind !== 'class')
        .map((b) => normalizeTitleStem(b.title))
        .filter((s) => s.length >= 2)
      recentHistoryQueue.unshift(todayStems)
      if (recentHistoryQueue.length > 3) recentHistoryQueue.pop()
    }
    days.push({ dateIso, weekday, blocks: kept })
  }

  return { ok: true, value: { days, provenance, dropped } }
}
