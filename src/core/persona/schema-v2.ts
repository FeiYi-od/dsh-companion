/**
 * 人设基座 v2（2026-11-09 重构）。
 *
 * ## 这个文件解决什么问题
 *
 * `character.json` 已经有 23 个顶层键，但面板只暴露了 6 个 —— 用户能看到的
 * 是一份"看起来能填其实填不了"的表单。同时，用户要的那批**动态字段**
 * （多身份、爱好热度、目标进度、NPC 亲密度）根本不存在。
 *
 * 所以这里做两件事：
 * ```
 * ① 把用户点名要的新字段定义清楚（全部可选，缺省走默认值）
 * ② 提供归一化函数，把"旧数据 + 新字段"揉成同一份形状
 * ```
 *
 * ## 为什么全部可选
 *
 * NAS 上跑着真实的 `character.json`。任何"必填"字段都会让旧数据读不出来。
 * 所以这里的原则是：**缺了就用默认值，永远不抛错**。
 *
 * ## 和 dynamic-state 的边界
 *
 * 这个文件里的数值（`heat` / `skill` / `progress` / `seniority` / `intimacy`）
 * 是**初始值**，由人填。运行期它们会被生成器改写，但改写的结果写到
 * `dynamic-state.json`，**不回写这里**。
 *
 * 理由见 `docs/人设世界观重构-基座与衍生分层-2026-11-09.md`：
 * 混在一起的话，生成器改状态会覆盖人填的内容，反之亦然。
 */

/* ── 一、生理与基础档案 ─────────────────────────────────────────────────── */

/** 昵称：不同关系的人叫她不一样。 */
export interface AliasSlot {
  /** 谁这么叫（关系描述，如「同事」「父亲」「她自己」）。 */
  readonly by: string
  /** 叫我什么。 */
  readonly value: string
}

/** 外貌与体型（面板上是一组标签 + 一段描述）。 */
export interface AppearanceSlot {
  /** 身高（cm）。 */
  readonly heightCm?: number
  /** 体型描述：「偏瘦」「结实」。 */
  readonly build?: string
  /** 外貌标签：「手上有细小的旧疤」「常年扎低马尾」。 */
  readonly tags: readonly string[]
}

/** 生理节律类型。 */
export type Chronotype = 'early' | 'night-owl' | 'regular' | 'fragmented'

/** 健康状态。 */
export interface HealthSlot {
  /** 总体状况：「健康」「换季易感冒」「慢性胃病」。 */
  readonly general: string
  /** 慢性问题的具体说明（一条一句）。 */
  readonly conditions: readonly string[]
}

/** 硬性生理事实的种类。 */
export type PhysicalFactKind = 'allergy' | 'handedness' | 'vision' | 'injury' | 'other'

/** 一条硬性生理事实。 */
export interface PhysicalFact {
  readonly factId: string
  readonly kind: PhysicalFactKind
  /** 人能看懂的一句话：「对酒精过敏」「左撇子」「右眼近视 400 度」。 */
  readonly description: string
}

/* ── 二、性格与心理模型 ─────────────────────────────────────────────────── */

/** MBTI 16 型。 */
export type MbtiType =
  | 'INTJ' | 'INTP' | 'ENTJ' | 'ENTP'
  | 'INFJ' | 'INFP' | 'ENFJ' | 'ENFP'
  | 'ISTJ' | 'ISFJ' | 'ESTJ' | 'ESFJ'
  | 'ISTP' | 'ISFP' | 'ESTP' | 'ESFP'

/**
 * 大五人格（0-100）。
 *
 * **这五项不是给人看的标签，是日程生成器的输入参数**：
 * ```
 * 开放性高 → 去没去过的地点概率高
 * 尽责性高 → 守时、计划被打乱时负面情绪强
 * 外倾性高 → 空闲时倾向找 NPC 而不是独处
 * 宜人性低 → 冲突里更可能坚持己见
 * 神经质高 → 天气/环境对情绪影响放大
 * ```
 */
export interface BigFive {
  readonly openness: number
  readonly conscientiousness: number
  readonly extraversion: number
  readonly agreeableness: number
  readonly neuroticism: number
}

/** 幽默感类型。 */
export type HumorStyle = 'dry' | 'self-deprecating' | 'serious' | 'playful' | 'absurd'

/** 说话节奏。 */
export type SpeechPace = 'slow' | 'moderate' | 'fast'

/** 用词风格。 */
export type Diction = 'literary' | 'colloquial' | 'mixed'

/** 表情/标点使用频率。 */
export type EmojiUse = 'none' | 'occasional' | 'frequent'

/** 主动程度：谁先开口。 */
export type Initiative = 'waiting' | 'situational' | 'proactive'

/**
 * 表达参数。
 *
 * ## 为什么在「幽默感」之外还有四个
 *
 * 只有幽默感 + 两个数字时，面板右侧是一大片空白，而"她说话是什么感觉"
 * 其实还有几个独立维度说不出来 —— 一个说话慢、用词文雅、不用表情、
 * 从不主动开口的人，和同样"话痨 5 / 外露 5"但节奏快、用口语、爱发表情、
 * 总是先开口的人，读起来完全是两个角色。
 *
 * 这五项**互相正交**，不重叠也不冗余：
 * ```
 * 幽默感  内容层面（她在什么上开玩笑）
 * 说话节奏 时间层面（一句话出来多快）
 * 用词风格 词汇层面（用书面语还是口语）
 * 表情使用 符号层面（文字之外加不加东西）
 * 主动程度 会话层面（谁先发起）
 * ```
 */
export interface ExpressionParams {
  /** 话痨程度：1 = 一句顶三句，10 = 停不下来。 */
  readonly verbosity: number
  /**
   * 网感 / 潮流敏感度 0-100。
   *
   * 决定她**能听懂多少网络说法** —— 不是"爱不爱说"，是"听不听得懂"。
   * 示例角色那种泡在故纸堆里的人是 20-30；网瘾大学生是 80+。
   *
   * 这个值不会让她说话变潮，而是控制**遇到新梗时的反应**：
   * 低网感会认真地问「破防是什么意思」—— 那比装懂有意思得多。
   */
  readonly internetSavviness: number
  /** 情感外露度：1 = 看不出情绪，10 = 全写脸上。 */
  readonly emotionalDisplay: number
  readonly humorStyle: HumorStyle
  readonly speechPace: SpeechPace
  readonly diction: Diction
  readonly emojiUse: EmojiUse
  readonly initiative: Initiative
}

/* ── 三、身份与职业槽 ───────────────────────────────────────────────────── */

export type IdentityKind = 'primary' | 'side' | 'family' | 'temporary'
export type IdentityStatus = 'not-started' | 'active' | 'paused' | 'ended'

/** 时间占用规则：日程生成器靠它决定哪些时段被锁死。 */
export interface IdentityScheduleRule {
  readonly days: 'weekday' | 'weekend' | 'all' | 'custom'
  readonly shift: 'fixed' | 'flexible'
  /** 固定班次才有：`HH:MM`。 */
  readonly startTime?: string
  readonly endTime?: string
}

/** 生命周期触发器：什么时候这个身份该升级 / 结束。 */
export interface IdentityTransition {
  readonly when: 'date-reached' | 'seniority-reached' | 'manual'
  /** `YYYY-MM-DD`（when = date-reached）。 */
  readonly at?: string
  /** 0-100（when = seniority-reached）。 */
  readonly threshold?: number
  readonly to: 'active' | 'paused' | 'ended'
  /** 转变后的新头衔（例如「自由撰稿人」）。 */
  readonly nextTitle?: string
}

/** 一张身份卡片。 */
export interface IdentitySlot {
  readonly slotId: string
  readonly title: string
  readonly kind: IdentityKind
  readonly organization: string
  /** 绑定地点（对应 worldbook.places 的 id）。 */
  readonly placeId?: string
  readonly status: IdentityStatus
  /** 「见习期」「正式期」。 */
  readonly stage?: string
  readonly sinceYear?: number
  /** 资历 / 熟练度 0-100（初始值，运行期由生成器累加）。 */
  readonly seniority: number
  readonly schedule: IdentityScheduleRule
  readonly transitions: readonly IdentityTransition[]
}

/* ── 四、爱好与技能 ─────────────────────────────────────────────────────── */

export type InterestCostTime = 'fragment' | 'half-day' | 'full-day'
export type InterestCostSpace = 'indoor' | 'outdoor'
export type SharingPolicy = 'never' | 'by-topic' | 'active'

/** 投入成本。 */
export interface InterestCost {
  readonly time: InterestCostTime
  /** 单次大概花多少钱。 */
  readonly money: number
  readonly space: InterestCostSpace
}

/** 一张爱好卡片。 */
export interface InterestSlot {
  readonly interestId: string
  readonly name: string
  /** 「手艺」「消遣」「收集」。 */
  readonly category?: string
  /** 热度 0-100：生成器按"最近有没有做"增减。 */
  readonly heat: number
  /** 熟练度 0-100：按相关日程完成次数累加。段位由它派生，不单独存。 */
  readonly skill: number
  /** 具体怎么玩（一句）。 */
  readonly practice: string
  readonly cost: InterestCost
  /** 每天不碰就掉多少热度。0 = 不会降温（真正长期的热爱）。 */
  readonly decayPerDay: number
  readonly sharingPolicy: SharingPolicy
  readonly artifacts: readonly string[]
}

/* ── 五、经济与资源 ─────────────────────────────────────────────────────── */

/** 存款水准（可由收入/支出派生，也可手填覆盖）。 */
export type FinancialStanding = 'tight' | 'balanced' | 'comfortable'

/** 持有物状态。 */
export type PossessionCondition = 'good' | 'worn' | 'broken'

/** 一件持有物。 */
export interface PossessionSlot {
  readonly id: string
  readonly name: string
  /** 什么时候得到（`YYYY-MM` 或描述）。 */
  readonly since?: string
  readonly condition: PossessionCondition
}

/** 经济状态。 */
export interface ResourceBaseline {
  readonly monthlyIncome: number
  readonly standing: FinancialStanding
  /** 消费观标签：「餐饮节俭」「买工具舍得」。 */
  readonly spendingStyle: readonly string[]
  readonly possessions: readonly PossessionSlot[]
}

/* ── 六、履历与目标 ─────────────────────────────────────────────────────── */

/** 一条过往印记（在 `backstory` 基础上加影响标签）。 */
export interface BackstoryImpact {
  /** 「职业阴影」「谨慎度+20%」。 */
  readonly tag: string
  /** 影响强度 -100 ~ 100（负 = 压制，正 = 强化）。 */
  readonly weight: number
}

/** 一个长线目标（带进度）。 */
export interface LongTermGoalSlot {
  readonly goalId: string
  readonly statement: string
  /** 0-100。到 100 就归档并立新目标。 */
  readonly progress: number
  readonly targetDate?: string
  /** 归档时间：非空表示这个目标已经完成 / 放弃。 */
  readonly archivedAt?: string
}

/* ── 七、世界观扩展 ─────────────────────────────────────────────────────── */

/** 气候带（决定按季节生成阴晴雨雪的概率）。 */
export type ClimateBand = 'subtropical-monsoon' | 'temperate' | 'continental' | 'tropical' | 'arid'

/** NPC 联络频率。 */
export type ContactFrequency = 'daily' | 'regular' | 'rare'

/** NPC 关系状态。 */
export type RelationState = 'normal' | 'cold' | 'estranged' | 'gone'

/* ── 归一化 ─────────────────────────────────────────────────────────────── */

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined

/** 夹到 [min, max]。 */
export const clamp = (value: number, min: number, max: number): number =>
  Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : min

/** 0-100 的百分比归一化：认不出的给 fallback。 */
const percentOf = (value: unknown, fallback: number): number => {
  const parsed = num(value)
  return parsed === undefined ? fallback : clamp(parsed, 0, 100)
}

const CHRONOTYPES: readonly Chronotype[] = ['early', 'night-owl', 'regular', 'fragmented']
const MBTI_TYPES: readonly MbtiType[] = [
  'INTJ', 'INTP', 'ENTJ', 'ENTP', 'INFJ', 'INFP', 'ENFJ', 'ENFP',
  'ISTJ', 'ISFJ', 'ESTJ', 'ESFJ', 'ISTP', 'ISFP', 'ESTP', 'ESFP',
]
const HUMOR_STYLES: readonly HumorStyle[] = ['dry', 'self-deprecating', 'serious', 'playful', 'absurd']
const SPEECH_PACES: readonly SpeechPace[] = ['slow', 'moderate', 'fast']
const DICTIONS: readonly Diction[] = ['literary', 'colloquial', 'mixed']
const EMOJI_USES: readonly EmojiUse[] = ['none', 'occasional', 'frequent']
const INITIATIVES: readonly Initiative[] = ['waiting', 'situational', 'proactive']
const IDENTITY_KINDS: readonly IdentityKind[] = ['primary', 'side', 'family', 'temporary']
const IDENTITY_STATUS: readonly IdentityStatus[] = ['not-started', 'active', 'paused', 'ended']
const COST_TIME: readonly InterestCostTime[] = ['fragment', 'half-day', 'full-day']
const COST_SPACE: readonly InterestCostSpace[] = ['indoor', 'outdoor']
const SHARING: readonly SharingPolicy[] = ['never', 'by-topic', 'active']
const STANDING: readonly FinancialStanding[] = ['tight', 'balanced', 'comfortable']
const CONDITIONS: readonly PossessionCondition[] = ['good', 'worn', 'broken']
const CLIMATE_BANDS: readonly ClimateBand[] = ['subtropical-monsoon', 'temperate', 'continental', 'tropical', 'arid']
const FREQUENCIES: readonly ContactFrequency[] = ['daily', 'regular', 'rare']
const RELATION_STATES: readonly RelationState[] = ['normal', 'cold', 'estranged', 'gone']

/** 枚举归一化：认不出就用 fallback（不抛错，旧数据里可能有别的写法）。 */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const raw = str(value)
  return (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback
}

/** 归一化别名列表。 */
export function normalizeAliases(value: unknown): readonly AliasSlot[] {
  return asArray(value)
    .map((item) => {
      const record = asRecord(item)
      // 也接受纯字符串（用户可能就写了一行「父亲叫我阿迟」）
      if (typeof item === 'string') {
        const line = item.trim()
        return line.length === 0 ? undefined : { by: '', value: line }
      }
      const alias = str(record['value'])
      return alias.length === 0 ? undefined : { by: str(record['by']), value: alias }
    })
    .filter((item): item is AliasSlot => item !== undefined)
}

export function normalizeAppearance(value: unknown): AppearanceSlot {
  const record = asRecord(value)
  const heightCm = num(record['heightCm'])
  return {
    ...(heightCm === undefined ? {} : { heightCm: clamp(heightCm, 50, 250) }),
    ...(str(record['build']).length === 0 ? {} : { build: str(record['build']) }),
    tags: asArray(record['tags']).map((item) => str(item)).filter((item) => item.length > 0),
  }
}

export function normalizeHealth(value: unknown): HealthSlot {
  const record = asRecord(value)
  return {
    general: str(record['general']),
    conditions: asArray(record['conditions']).map((item) => str(item)).filter((item) => item.length > 0),
  }
}

export function normalizePhysicalFacts(value: unknown): readonly PhysicalFact[] {
  const KINDS: readonly PhysicalFactKind[] = ['allergy', 'handedness', 'vision', 'injury', 'other']
  return asArray(value)
    .map((item, index) => {
      const record = asRecord(item)
      const description = str(record['description'])
      if (description.length === 0) return undefined
      return {
        factId: str(record['factId']).length > 0 ? str(record['factId']) : `pf-${String(index)}`,
        kind: oneOf(record['kind'], KINDS, 'other'),
        description,
      }
    })
    .filter((item): item is PhysicalFact => item !== undefined)
}

export function normalizeBigFive(value: unknown): BigFive {
  const record = asRecord(value)
  // 缺省 50 = 中间值：不会把她的行为往任何一端推
  return {
    openness: percentOf(record['openness'], 50),
    conscientiousness: percentOf(record['conscientiousness'], 50),
    extraversion: percentOf(record['extraversion'], 50),
    agreeableness: percentOf(record['agreeableness'], 50),
    neuroticism: percentOf(record['neuroticism'], 50),
  }
}

export function normalizeExpressionParams(value: unknown): ExpressionParams {
  const record = asRecord(value)
  return {
    verbosity: clamp(num(record['verbosity']) ?? 5, 1, 10),
    /* 默认 50 = 普通人的水平。默认 0 会让她像与世隔绝，那是错的画像 */
    internetSavviness: percentOf(record['internetSavviness'], 50),
    emotionalDisplay: clamp(num(record['emotionalDisplay']) ?? 5, 1, 10),
    humorStyle: oneOf(record['humorStyle'], HUMOR_STYLES, 'dry'),
    speechPace: oneOf(record['speechPace'], SPEECH_PACES, 'moderate'),
    diction: oneOf(record['diction'], DICTIONS, 'colloquial'),
    emojiUse: oneOf(record['emojiUse'], EMOJI_USES, 'occasional'),
    initiative: oneOf(record['initiative'], INITIATIVES, 'situational'),
  }
}

/** 归一化 MBTI；空串表示"没设定"。 */
export function normalizeMbti(value: unknown): MbtiType | undefined {
  const raw = str(value).toUpperCase()
  return (MBTI_TYPES as readonly string[]).includes(raw) ? (raw as MbtiType) : undefined
}

export function normalizeChronotype(value: unknown): Chronotype {
  return oneOf(value, CHRONOTYPES, 'regular')
}

/** 归一化身份卡片列表。 */
export function normalizeIdentities(value: unknown): readonly IdentitySlot[] {
  return asArray(value)
    .map((item, index): IdentitySlot | undefined => {
      const record = asRecord(item)
      const title = str(record['title'])
      if (title.length === 0) return undefined
      const scheduleRecord = asRecord(record['schedule'])
      return {
        slotId: str(record['slotId']).length > 0 ? str(record['slotId']) : `id-${String(index)}`,
        title,
        kind: oneOf(record['kind'], IDENTITY_KINDS, 'primary'),
        organization: str(record['organization']),
        ...(str(record['placeId']).length === 0 ? {} : { placeId: str(record['placeId']) }),
        status: oneOf(record['status'], IDENTITY_STATUS, 'active'),
        ...(str(record['stage']).length === 0 ? {} : { stage: str(record['stage']) }),
        ...(num(record['sinceYear']) === undefined ? {} : { sinceYear: num(record['sinceYear']) }),
        seniority: percentOf(record['seniority'], 0),
        schedule: {
          days: oneOf(scheduleRecord['days'], ['weekday', 'weekend', 'all', 'custom'] as const, 'weekday'),
          shift: oneOf(scheduleRecord['shift'], ['fixed', 'flexible'] as const, 'fixed'),
          ...(str(scheduleRecord['startTime']).length === 0 ? {} : { startTime: str(scheduleRecord['startTime']) }),
          ...(str(scheduleRecord['endTime']).length === 0 ? {} : { endTime: str(scheduleRecord['endTime']) }),
        },
        transitions: asArray(record['transitions'])
          .map((raw) => {
            const transition = asRecord(raw)
            const when = oneOf(transition['when'], ['date-reached', 'seniority-reached', 'manual'] as const, 'manual')
            return {
              when,
              ...(str(transition['at']).length === 0 ? {} : { at: str(transition['at']) }),
              ...(num(transition['threshold']) === undefined
                ? {}
                : { threshold: percentOf(transition['threshold'], 100) }),
              to: oneOf(transition['to'], ['active', 'paused', 'ended'] as const, 'ended'),
              ...(str(transition['nextTitle']).length === 0 ? {} : { nextTitle: str(transition['nextTitle']) }),
            }
          }),
      }
    })
    .filter((item): item is IdentitySlot => item !== undefined)
}

/** 归一化爱好卡片列表。 */
export function normalizeInterestSlots(value: unknown): readonly InterestSlot[] {
  return asArray(value)
    .map((item, index): InterestSlot | undefined => {
      const record = asRecord(item)
      const name = str(record['name'])
      if (name.length === 0) return undefined
      const costRecord = asRecord(record['cost'])
      return {
        interestId: str(record['interestId']).length > 0 ? str(record['interestId']) : `interest-${String(index)}`,
        name,
        ...(str(record['category']).length === 0 ? {} : { category: str(record['category']) }),
        heat: percentOf(record['heat'], 60),
        skill: percentOf(record['skill'], 30),
        practice: str(record['practice']),
        cost: {
          time: oneOf(costRecord['time'], COST_TIME, 'fragment'),
          money: Math.max(0, num(costRecord['money']) ?? 0),
          space: oneOf(costRecord['space'], COST_SPACE, 'indoor'),
        },
        decayPerDay: clamp(num(record['decayPerDay']) ?? 0.5, 0, 20),
        sharingPolicy: oneOf(record['sharingPolicy'], SHARING, 'by-topic'),
        artifacts: asArray(record['artifacts']).map((raw) => str(raw)).filter((raw) => raw.length > 0),
      }
    })
    .filter((item): item is InterestSlot => item !== undefined)
}

export function normalizeResourceBaseline(value: unknown): ResourceBaseline {
  const record = asRecord(value)
  return {
    monthlyIncome: Math.max(0, num(record['monthlyIncome']) ?? 0),
    standing: oneOf(record['standing'], STANDING, 'balanced'),
    spendingStyle: asArray(record['spendingStyle']).map((item) => str(item)).filter((item) => item.length > 0),
    possessions: asArray(record['possessions'])
      .map((item, index) => {
        const itemRecord = asRecord(item)
        const name = str(itemRecord['name'])
        if (name.length === 0) return undefined
        return {
          id: str(itemRecord['id']).length > 0 ? str(itemRecord['id']) : `pos-${String(index)}`,
          name,
          ...(str(itemRecord['since']).length === 0 ? {} : { since: str(itemRecord['since']) }),
          condition: oneOf(itemRecord['condition'], CONDITIONS, 'good'),
        }
      })
      .filter((item): item is PossessionSlot => item !== undefined),
  }
}

export function normalizeLongTermGoals(value: unknown): readonly LongTermGoalSlot[] {
  return asArray(value)
    .map((item, index) => {
      // 旧数据可能就是纯字符串
      if (typeof item === 'string') {
        const statement = item.trim()
        return statement.length === 0 ? undefined : { goalId: `goal-${String(index)}`, statement, progress: 0 }
      }
      const record = asRecord(item)
      const statement = str(record['statement'])
      if (statement.length === 0) return undefined
      return {
        goalId: str(record['goalId']).length > 0 ? str(record['goalId']) : `goal-${String(index)}`,
        statement,
        progress: percentOf(record['progress'], 0),
        ...(str(record['targetDate']).length === 0 ? {} : { targetDate: str(record['targetDate']) }),
        ...(str(record['archivedAt']).length === 0 ? {} : { archivedAt: str(record['archivedAt']) }),
      }
    })
    .filter((item): item is LongTermGoalSlot => item !== undefined)
}

/** 一天里的一次采样（体能曲线）。 */
export interface EnergyPoint {
  readonly hour: number
  readonly energy: number
}

/** 作息与体能。 */
export interface RhythmSlot {
  readonly chronotype: Chronotype
  readonly sleepNeedHours: number
  /** 体能总上限 1-100：连续活动多久必须休息。 */
  readonly stamina: number
  /** 一天里的体能曲线（比单个数字信息量大得多，保留）。 */
  readonly energyCurve: readonly EnergyPoint[]
}

export function normalizeRhythm(value: unknown): RhythmSlot {
  const record = asRecord(value)
  const curve = asArray(record['energyCurve'])
    .map((item) => {
      const point = asRecord(item)
      const hour = num(point['hour'])
      const energy = num(point['energy'])
      return hour === undefined || energy === undefined
        ? undefined
        : { hour: clamp(Math.round(hour), 0, 23), energy: clamp(energy, 0, 100) }
    })
    .filter((item): item is EnergyPoint => item !== undefined)

  return {
    chronotype: normalizeChronotype(record['chronotype']),
    sleepNeedHours: clamp(num(record['sleepNeedHours']) ?? 7.5, 3, 12),
    stamina: percentOf(record['stamina'], 70),
    /*
     * 曲线为空时给一条平的默认线，而不是空数组 ——
     * 生成器按小时查能量，拿到空数组会以为"所有时段都能干精细活"。
     */
    energyCurve:
      curve.length > 0
        ? curve
        : [
            { hour: 7, energy: 60 },
            { hour: 10, energy: 85 },
            { hour: 14, energy: 70 },
            { hour: 18, energy: 55 },
            { hour: 22, energy: 30 },
            { hour: 2, energy: 10 },
          ],
  }
}

/* ── 世界观扩展的归一化 ─────────────────────────────────────────────────── */

/** NPC 的三个可变字段（其余字段由 worldbook 自己的读取逻辑处理）。 */
export interface NpcDynamicFields {
  readonly intimacy: number
  readonly contactFrequency: ContactFrequency
  readonly relationState: RelationState
}

/**
 * 从 npcNetwork 的一个条目里取动态字段。
 *
 * **单独抽出来**是因为 NPC 的其它字段（npcId / name / relation / notes）
 * 属于世界观，而这三个是"会变的状态"—— 面板上要分开显示，
 * 生成器也只改这三个。
 */
export function normalizeNpcDynamic(value: unknown): NpcDynamicFields {
  const record = asRecord(value)
  return {
    intimacy: percentOf(record['intimacy'], 50),
    contactFrequency: oneOf(record['contactFrequency'], FREQUENCIES, 'regular'),
    relationState: oneOf(record['relationState'], RELATION_STATES, 'normal'),
  }
}

/** 年历模型（节假日开关 + 本地年度大事）。 */
export interface CalendarModel {
  /** 是否同步现实节假日。 */
  readonly followRealHolidays: boolean
  /** 本地特有的年度大事（合成示例：「每年十月年度音乐节」）。 */
  readonly localEvents: readonly { readonly name: string; readonly monthDay: string; readonly note?: string }[]
}

export function normalizeCalendar(value: unknown): CalendarModel {
  const record = asRecord(value)
  return {
    followRealHolidays: record['followRealHolidays'] === true,
    localEvents: asArray(record['localEvents'])
      .map((item) => {
        const event = asRecord(item)
        const name = str(event['name'])
        const monthDay = str(event['monthDay'])
        if (name.length === 0 || monthDay.length === 0) return undefined
        return {
          name,
          monthDay,
          ...(str(event['note']).length === 0 ? {} : { note: str(event['note']) }),
        }
      })
      .filter((item): item is { name: string; monthDay: string; note?: string } => item !== undefined),
  }
}

/** 天气模型（气候带 + 每季降水概率）。 */
export interface WeatherModel {
  readonly climateBand: ClimateBand
  /**
   * 每季降水概率 0-1。
   *
   * 不填就按气候带的默认值走（见 `defaultRainChance`）——
   * 让用户去填 12 个月的概率是不现实的，但给了他覆盖的能力。
   */
  readonly seasonRainChance: Readonly<Record<string, number>>
}

/** 各气候带的季节降水概率默认值（spring/summer/autumn/winter）。 */
export function defaultRainChance(band: ClimateBand): Readonly<Record<string, number>> {
  switch (band) {
    case 'subtropical-monsoon':
      // 江南：梅雨 + 台风季，夏秋雨多
      return { spring: 0.35, summer: 0.45, autumn: 0.25, winter: 0.15 }
    case 'tropical':
      return { spring: 0.3, summer: 0.6, autumn: 0.45, winter: 0.2 }
    case 'temperate':
      return { spring: 0.25, summer: 0.3, autumn: 0.2, winter: 0.15 }
    case 'continental':
      return { spring: 0.15, summer: 0.3, autumn: 0.15, winter: 0.1 }
    case 'arid':
      return { spring: 0.08, summer: 0.1, autumn: 0.08, winter: 0.05 }
    default:
      return { spring: 0.25, summer: 0.3, autumn: 0.2, winter: 0.15 }
  }
}

export function normalizeWeather(value: unknown): WeatherModel {
  const record = asRecord(value)
  const band = oneOf(record['climateBand'], CLIMATE_BANDS, 'temperate')
  const rawChances = asRecord(record['seasonRainChance'])
  const seasonRainChance: Record<string, number> = {}
  for (const [season, chance] of Object.entries(rawChances)) {
    const parsed = num(chance)
    if (parsed !== undefined) seasonRainChance[season] = clamp(parsed, 0, 1)
  }
  return {
    climateBand: band,
    seasonRainChance: Object.keys(seasonRainChance).length > 0 ? seasonRainChance : defaultRainChance(band),
  }
}

/* ── 派生计算 ───────────────────────────────────────────────────────────── */

/**
 * 由生日算年龄。
 *
 * `birthday` 支持 `MM-DD`（年度循环）与 `YYYY-MM-DD`（记得出生年）。
 * 只有 `MM-DD` 时**算不出真实年龄** —— 那种情况返回 undefined，
 * 让调用方退化到人填的 `age` 字段，**不猜**。
 */
export function ageFromBirthday(birthday: string, nowMs: number): number | undefined {
  const full = /^(\d{4})-(\d{2})-(\d{2})$/.exec(birthday.trim())
  if (full === null) return undefined
  const year = Number(full[1])
  const month = Number(full[2])
  const day = Number(full[3])
  const now = new Date(nowMs)
  let age = now.getUTCFullYear() - year
  const hadBirthday =
    now.getUTCMonth() + 1 > month || (now.getUTCMonth() + 1 === month && now.getUTCDate() >= day)
  if (!hadBirthday) age -= 1
  return age >= 0 && age < 150 ? age : undefined
}

/** 熟练度段位。 */
export type SkillTier = 'novice' | 'beginner' | 'proficient' | 'expert'

/**
 * 由 0-100 的熟练度派生段位。
 *
 * **段位不单独存**：存了就要维护两处一致（改了 skill 忘了改 tier），
 * 而且用户看到「熟练度 75% / 段位 精通」会觉得对不上。派生是唯一真相。
 */
export function skillTierOf(skill: number): SkillTier {
  if (skill >= 85) return 'expert'
  if (skill >= 60) return 'proficient'
  if (skill >= 25) return 'beginner'
  return 'novice'
}

/**
 * 由收入与消费水平派生存款水准。
 *
 * 只在人没手填 `standing` 时用 —— 手填优先，因为"宽裕"是主观感受，
 * 月入一万也可能觉得自己拮据。
 */
export function standingFromIncome(monthlyIncome: number): FinancialStanding {
  if (monthlyIncome <= 0) return 'tight'
  if (monthlyIncome < 4000) return 'tight'
  if (monthlyIncome < 12000) return 'balanced'
  return 'comfortable'
}
