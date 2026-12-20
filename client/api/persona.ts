/**
 * 人设编辑的数据层（§ 目录 07.2 / 交接：把 API 响应变成"人写得进去的东西"）
 *
 * 三条原则：
 *   1. **字段来源只从 `persona/detail` 拿**：前端不猜有哪些字段，只做归一化；
 *   2. **认不出的字段不硬塞**：收进 `extra`（折叠区只读），不做"全字段表单"；
 *   3. 校验是**纯函数**：失焦即时校验与保存前校验用同一份规则，不写两套。
 */

import { call, type AnyTransport } from './transport.ts'
import type { WorldviewBase } from '../design-system/worldview/worldview-schema.ts'
import { routeUrl } from './routes.ts'
import { PLATFORMS,type PlatformId } from './platforms.ts'

export type Depth = 'serious' | 'steady' | 'lifelong'
export type SharingPolicy = 'never' | 'by-topic' | 'active'

export const DEPTH_LABELS: Readonly<Record<Depth, string>> = {
  serious: '认真',
  steady: '稳定',
  lifelong: '终身',
}

export const SHARING_LABELS: Readonly<Record<SharingPolicy, string>> = {
  never: '不主动',
  'by-topic': '按话题',
  active: '积极',
}

export interface InterestDraft {
  readonly interestId: string
  readonly name: string
  readonly depth: Depth
  readonly practice: string
  readonly artifacts: readonly string[]
  readonly sharingPolicy: SharingPolicy
}

export type OccupationStage = 'intern' | 'assistant' | 'regular' | 'senior'

export const STAGE_LABELS: Readonly<Record<OccupationStage, string>> = {
  intern: '实习',
  assistant: '助理',
  regular: '正式',
  senior: '资深',
}

/** 事实的披露策略（后端允许每条事实单独设置）。 */
export type FactDisclosure = 'proactive' | 'on-ask' | 'trusted-only'

export const DISCLOSURE_LABELS: Readonly<Record<FactDisclosure, string>> = {
  proactive: '主动说',
  'on-ask': '被问才说',
  'trusted-only': '只对信任的人说',
}

export interface FactItem {
  /** 后端 id；新增的补 `pf-new-N`。保留它才能让"改一条事实"不变成"删旧增新"。 */
  readonly factId?: string
  readonly text: string
  readonly disclosure: FactDisclosure
}

/** 职业拆四格：只给一个文本框会把 organization/stage/sinceYear 静默丢掉。 */
export interface OccupationDraft {
  readonly title: string
  readonly organization: string
  readonly stage: OccupationStage
  readonly sinceYear: number | undefined
}

export interface IdentityDraft {
  readonly fullName: string
  readonly shortName: string
  readonly age: number | undefined
  readonly birthday: string | undefined
  /**
   * 职业是**对象**（后端 schema：`{title, organization, stage, sinceYear}`）。
   * 只有一个文本框时，改职位会把 organization/stage/sinceYear 静默丢掉——所以拆成四格。
   */
  readonly occupation: OccupationDraft
  readonly education: string
  /** 地点键（对应 worldbook.places 的 id），不是自由文本。 */
  readonly residencePlaceId: string
  readonly selfDescription: string
  /** 事实带披露策略：她主动说 / 被问才说 / 只对信任的人说。 */
  readonly publicFacts: readonly FactItem[]
  readonly privateFacts: readonly FactItem[]
  /**
   * 后端原值（回填用，表单不直接编辑）。
   *
   * 保留原因：`applyPersonaPatch` 对 `identity` 是**逐键合并**——前端发什么就覆盖什么。
   * 早先这里把 occupation / facts 拍平成字符串，于是保存一次稳定层就会把
   * `organization` / `stage` / `sinceYear` / `factId` / `disclosure` 抹掉且仍报成功。
   * 现在四格与 disclosure 都在表单里，原值只用于兜住"表单没覆盖到的子字段"。
   */
  readonly rawOccupation?: unknown
  readonly rawPublicFacts?: readonly unknown[]
  readonly rawPrivateFacts?: readonly unknown[]
}

export interface PlaceOption {
  readonly id: string
  readonly title: string
}

export interface WorldbookEntry {
  readonly entryId: string
  readonly title: string
  readonly kind: string | undefined
  readonly content: string
  readonly updatedAt: string | undefined
}

/** v2 基座（后端已归一化，前端直接渲染，不用再判空）。 */
export interface PersonaV2 {
  readonly aliases: readonly { readonly by: string; readonly value: string }[]
  readonly appearance: {
    readonly heightCm?: number
    readonly build?: string
    readonly tags: readonly string[]
  }
  readonly health: { readonly general: string; readonly conditions: readonly string[] }
  readonly chronotype: string
  readonly rhythm: {
    readonly chronotype: string
    readonly sleepNeedHours: number
    readonly stamina: number
    readonly energyCurve: readonly { readonly hour: number; readonly energy: number }[]
  }
  readonly physicalFacts: readonly {
    readonly factId: string
    readonly kind: string
    readonly description: string
  }[]
  readonly mbti: string
  readonly bigFive: {
    readonly openness: number
    readonly conscientiousness: number
    readonly extraversion: number
    readonly agreeableness: number
    readonly neuroticism: number
  }
  readonly expressionParams: {
    readonly verbosity: number
    /** 网感 0-100：决定她听得懂多少网络说法。 */
    readonly internetSavviness: number
    readonly emotionalDisplay: number
    readonly humorStyle: string
    readonly speechPace: string
    readonly diction: string
    readonly emojiUse: string
    readonly initiative: string
  }
  readonly identities: readonly {
    readonly slotId: string
    readonly title: string
    readonly kind: string
    readonly organization: string
    readonly placeId?: string
    readonly status: string
    readonly stage?: string
    readonly sinceYear?: number
    readonly seniority: number
    readonly schedule: {
      readonly days: string
      readonly shift: string
      readonly startTime?: string
      readonly endTime?: string
    }
    readonly transitions: readonly {
      readonly when: string
      readonly at?: string
      readonly threshold?: number
      readonly to: string
      readonly nextTitle?: string
    }[]
  }[]
  readonly interests: readonly {
    readonly interestId: string
    readonly name: string
    readonly category?: string
    readonly heat: number
    readonly skill: number
    readonly practice: string
    readonly cost: { readonly time: string; readonly money: number; readonly space: string }
    readonly decayPerDay: number
    readonly sharingPolicy: string
    readonly artifacts: readonly string[]
  }[]
  readonly resource: {
    readonly monthlyIncome: number
    readonly standing: string
    readonly spendingStyle: readonly string[]
    readonly possessions: readonly {
      readonly id: string
      readonly name: string
      readonly since?: string
      readonly condition: string
    }[]
  }
  readonly goals: readonly {
    readonly goalId: string
    readonly statement: string
    readonly progress: number
    readonly targetDate?: string
    readonly archivedAt?: string
  }[]
}

export interface PersonaDocument {
  /**
   * 稳定层 / 成长层原始对象（后端 `persona/detail` 直接给，做过分层）。
   *
   * v2 面板只用到其中的 `identity` / `backstory` / `expression.catchphrases` ——
   * 其余字段（价值观、矛盾、temperament…）由旧面板和生成器使用，这里只做透传。
   */
  readonly stable: Record<string, unknown>
  readonly growth: Record<string, unknown>
  /** v2 基座（后端已归一化，字段一定有，只需处理空数组）。 */
  readonly v2: PersonaV2
  readonly personaId: string
  readonly revision: number | undefined
  readonly identity: IdentityDraft
  readonly interests: readonly InterestDraft[]
  readonly places: readonly PlaceOption[]
  readonly worldbook: readonly WorldbookEntry[]
  /**
   * 世界观的**完整原对象**（`worldbook.json` 未经裁剪的 14 个顶层字段）。
   *
   * 与 `worldbook` 的区别是刻意的：
   *   · `worldbook` 是「世界书条目列表」这种扁平视图（`{entryId,title,content}`），给简单列表用；
   *   · `worldbookFull` 是原始 JSON，`meta / epoch / places / npcNetwork / careerTrack /
   *     rules / timeline / livingSpace / resourceEnv / environment / socialStructure` 全在。
   *
   * 为什么要两个：老面板只读列表，直接换掉会白屏；新面板（世界观两栏）需要原始结构才能编辑
   * NPC、事业线、规则这些列表型字段。后端 `persona/detail` 同时给 `worldbook` 和 `entries`。
   */
  readonly worldbookFull: Record<string, unknown> | undefined
  readonly worldviewVersion?: string
  /** 认得但没做控件的字段：只读展示，不占版面。 */
  /**
   * 动态状态（结算出来的"此刻的她"）。
   *
   * 和 2 的分工：2 是基座（人填的起点），这里是当前值。
   * 右栏用两段式显示「基座 → 当前」。
   */
  readonly dynamic: {
    readonly settledThrough: string
    readonly interests: Readonly<Record<string, { readonly heat: number; readonly skill: number }>>
    readonly identities: Readonly<Record<string, { readonly seniority: number; readonly status: string; readonly title?: string }>>
    readonly goals: Readonly<Record<string, { readonly progress: number; readonly archivedAt?: string }>>
    /** NPC 关系轴（2026-11-09 加）。值是 0-100；`scale` 记住原数据量纲。 */
    readonly npcs: Readonly<
      Record<
        string,
        { readonly closeness: number; readonly tension: number; readonly trend: string; readonly scale: string }
      >
    >
    /** 最近一次结算到哪一天。 */
    readonly latestDate: string
    /**
     * 最近一天的变化（最多 5 条）。
     *
     * 只给一天而不是整段历史 —— 面板上只能显示几行，
     * 而用户想知道的是「最近发生了什么」。
     */
    readonly latestChanges: readonly { readonly kind: string; readonly because: string }[]
  }
  /** NPC 显示名（npcId → 名字），来自 worldbook 而不是结算状态。 */
  readonly npcNames: Readonly<Record<string, string>>
  readonly extra: readonly { readonly key: string; readonly value: string }[]
}

const asRecord = (value: unknown): Record<string, unknown> => (typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {})
const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const optStr = (value: unknown): string | undefined => (typeof value === 'string' && value.length > 0 ? value : undefined)
const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)) ? Number(value) : undefined)

/** 事实：字符串 → 默认「被问才说」；对象 → 读 text/disclosure。 */
function parseFacts(value: unknown): readonly FactItem[] {
  return asArray(value)
    .map((entry) => {
      if (typeof entry === 'string') return { text: entry, disclosure: 'on-ask' as FactDisclosure }
      const factId = str(asRecord(entry).factId)
      const item = asRecord(entry)
      const disclosure = item.disclosure
      return {
        ...(factId.length > 0 ? { factId } : {}),
        text: str(item.text ?? item.value),
        disclosure: (disclosure === 'proactive' || disclosure === 'on-ask' || disclosure === 'trusted-only' ? disclosure : 'on-ask') as FactDisclosure,
      }
    })
    .filter((item) => item.text.length > 0)
}

const depthOf = (value: unknown): Depth => (value === 'serious' || value === 'steady' || value === 'lifelong' ? value : 'steady')
const sharingOf = (value: unknown): SharingPolicy => (value === 'never' || value === 'by-topic' || value === 'active' ? value : 'by-topic')

/** 认得的稳定层字段（其余进 `extra`）。 */
const IDENTITY_KEYS: Readonly<Record<string, string>> = {
  fullName: '全名',
  shortName: '简称',
  age: '年龄',
  birthday: '生日',
  occupation: '职业',
  education: '教育',
  residencePlaceId: '居住地',
  selfDescription: '自述',
  publicFacts: '公开事实',
  privateFacts: '私密事实',
}

/**
 * 把 `persona/detail` 的响应归一化成编辑模型。
 * 兼容 `identity` 嵌套与顶层平铺两种形状（后端不同版本都出现过）。
 */
export function normalizePersonaDetail(raw: unknown): PersonaDocument {
  const root = asRecord(raw)
  const stable = asRecord(root.stable ?? root.character ?? root)
  const identityRaw = asRecord(stable.identity ?? root.identity ?? stable)

  const identity: IdentityDraft = {
    fullName: str(identityRaw.fullName),
    shortName: str(identityRaw.shortName),
    age: num(identityRaw.age),
    birthday: optStr(identityRaw.birthday),
    // `identity.occupation` 在人设 schema 里是**对象**（`{title, organization, stage, sinceYear}`），
    // 早先直接 `str()` 会得到空串 → 页面上"职业"永远空白（NAS 截图实测）。
    // 兼容两种形状：字符串原样用，对象取 `title`。
    occupation: (() => {
      const raw = identityRaw.occupation
      if (typeof raw === 'string') return { title: raw, organization: '', stage: 'regular' as OccupationStage, sinceYear: undefined }
      const item = asRecord(raw)
      const stage = item.stage
      return {
        title: str(item.title) || str(item.name),
        organization: str(item.organization),
        stage: (stage === 'intern' || stage === 'assistant' || stage === 'regular' || stage === 'senior' ? stage : 'regular') as OccupationStage,
        sinceYear: num(item.sinceYear),
      }
    })(),
    education: str(identityRaw.education),
    residencePlaceId: str(identityRaw.residencePlaceId),
    selfDescription: str(identityRaw.selfDescription),
    // 事实是**对象数组** `[{factId, text, disclosure}]`，不是字符串数组 —— 直接 String() 会得到 "[object Object]"。
    publicFacts: parseFacts(identityRaw.publicFacts),
    privateFacts: parseFacts(identityRaw.privateFacts),
    // 原值留一份，保存时回填（见 `IdentityDraft.rawOccupation` 的说明）。
    rawOccupation: identityRaw.occupation,
    rawPublicFacts: asArray(identityRaw.publicFacts),
    rawPrivateFacts: asArray(identityRaw.privateFacts),
  }

  const extra: { key: string; value: string }[] = []
  for (const [key, value] of Object.entries(identityRaw)) {
    if (key in IDENTITY_KEYS || key === 'occupation' || key === 'publicFacts' || key === 'privateFacts') continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      extra.push({ key, value: String(value) })
    }
  }

  const growthRaw = asRecord(root.growth ?? stable.growth)
  const interests = asArray(growthRaw.interests ?? growthRaw.items ?? root.interests).map((entry, index) => {
    const item = asRecord(entry)
    return {
      interestId: str(item.interestId ?? item.key ?? `interest-${index + 1}`),
      name: str(item.name ?? item.title),
      depth: depthOf(item.depth),
      practice: str(item.practice ?? item.how),
      artifacts: asArray(item.artifacts).map((value) => String(value)),
      sharingPolicy: sharingOf(item.sharingPolicy ?? item.sharing),
    }
  })

  // ── 世界书：**两种形状都要认**（2026-11-07 修复）───────────────────────────
  //
  // 后端 `persona/detail` 返回的 `worldbook` 是**数组**：
  //   [{ id: 'home-example', title: '示例居所', body: '一室一厅的老工房…' }, …]
  // 而这里原来只认 `{ places: [...], entries: [...] }` 的对象形状 ——
  // `asRecord(数组)` 会得到一个没有 `places` 键的空对象，于是：
  //   · 地点下拉空 → 「居住地」显示「（未设置）」+「世界书里还没有地点」
  //   · 世界书列表空
  // 但 `identity.residencePlaceId` 明明是 `'home-example'`，正确值就在数据里。
  //
  // 现在：数组 → 同时当作地点与条目（同一份数据两用，`id`/`title`/`body` 三个字段足够）；
  // 对象 → 保持原逻辑（`{places, entries}` 是更细分的形状，将来可能回到那个结构）。
  const worldbookNode = root.worldbook ?? stable.worldbook
  const isWorldbookList = Array.isArray(worldbookNode)
  const worldbookRaw = isWorldbookList ? {} : asRecord(worldbookNode)
  const worldbookSource = isWorldbookList ? asArray(worldbookNode) : asArray(worldbookRaw.entries)

  const places = (isWorldbookList ? worldbookSource : asArray(worldbookRaw.places)).map((entry) => {
    const place = asRecord(entry)
    const id = str(place.placeId ?? place.id ?? place.key)
    return { id, title: str(place.title ?? place.name) || id }
  }).filter((place) => place.id.length > 0)

  const worldbook = worldbookSource.map((entry, index) => {
    const item = asRecord(entry)
    return {
      entryId: str(item.entryId ?? item.id ?? `entry-${index + 1}`),
      title: str(item.title) || `条目 ${index + 1}`,
      kind: optStr(item.kind ?? item.category ?? item.type),
      content: str(item.content ?? item.body),
      updatedAt: optStr(item.updatedAt ?? item.updated_at),
    }
  })

  return {
    personaId: str(root.personaId ?? stable.personaId ?? 'unknown'),
    // `revision` 是对象 `{number, updatedAt, updatedBy, note}`，不是数字。
    revision: num(asRecord(root.revision).number) ?? num(root.revision) ?? num(asRecord(stable.revision).number) ?? num(stable.revision),
    identity,
    interests,
    places,
    worldbook,
    /*
     * 完整原对象：只有当后端给的是**对象**（不是数组）时才有意义。
     * 数组形状说明这是老后端，那时没有完整结构可给 → `undefined`，编辑器自行降级。
     */
    worldbookFull: isWorldbookList ? undefined : worldbookRaw,
    worldviewVersion: optStr(root.worldviewVersion),
    /*
     * v2 基座：后端已经过一遍 normalize*，形状可信 —— 但**老后端不返回这个键**，
     * 所以这里要给一份空壳，否则新面板在旧后端上会崩在 `document.v2.bigFive`。
     *
     * 空壳的数值选"中间值"（大五人格 50、热度 60）而不是 0：
     * 0 会让滑杆全贴在左端，看起来像"她没有任何倾向"，那是误导。
     */
    v2: v2Of(asRecord(root.v2)),
    /*
     * 动态状态：老后端不返回这个键，给空壳让前端退回"只显示基座值"。
     * 不猜任何数值 —— 没有记录就是没有记录。
     */
    dynamic: (() => {
      const dyn = asRecord(root.dynamic)
      const numMap = (value: unknown, fields: readonly string[]): Record<string, Record<string, number>> => {
        const out: Record<string, Record<string, number>> = {}
        const record = asRecord(value)
        for (const [id, entry] of Object.entries(record)) {
          const item = asRecord(entry)
          const numbers: Record<string, number> = {}
          for (const field of fields) {
            if (typeof item[field] === 'number' && Number.isFinite(item[field])) numbers[field] = item[field] as number
          }
          out[id] = numbers
        }
        return out
      }
      const interests: Record<string, { heat: number; skill: number }> = {}
      for (const [id, values] of Object.entries(numMap(dyn['interests'], ['heat', 'skill']))) {
        interests[id] = { heat: values['heat'] ?? 0, skill: values['skill'] ?? 0 }
      }
      const identities: Record<string, { seniority: number; status: string; title?: string }> = {}
      for (const [id, entry] of Object.entries(asRecord(dyn['identities']))) {
        const item = asRecord(entry)
        identities[id] = {
          seniority: typeof item['seniority'] === 'number' ? item['seniority'] : 0,
          status: typeof item['status'] === 'string' ? item['status'] : 'active',
          ...(typeof item['title'] === 'string' ? { title: item['title'] } : {}),
        }
      }
      const goals: Record<string, { progress: number; archivedAt?: string }> = {}
      for (const [id, entry] of Object.entries(asRecord(dyn['goals']))) {
        const item = asRecord(entry)
        goals[id] = {
          progress: typeof item['progress'] === 'number' ? item['progress'] : 0,
          ...(typeof item['archivedAt'] === 'string' ? { archivedAt: item['archivedAt'] } : {}),
        }
      }
      const npcs: Record<string, { closeness: number; tension: number; trend: string; scale: string }> = {}
      for (const [id, entry] of Object.entries(asRecord(dyn['npcs']))) {
        const item = asRecord(entry)
        npcs[id] = {
          closeness: typeof item['closeness'] === 'number' ? item['closeness'] : 0,
          tension: typeof item['tension'] === 'number' ? item['tension'] : 0,
          trend: typeof item['trend'] === 'string' ? item['trend'] : 'stable',
          /* 认错量纲会把 0-100 的数据写成 0-5，所以只认这两个值 */
          scale: item['scale'] === 'percent' ? 'percent' : 'stored-5',
        }
      }

      const latestChanges = Array.isArray(dyn['latestChanges'])
        ? (dyn['latestChanges'] as unknown[]).flatMap((raw) => {
            const item = asRecord(raw)
            const because = typeof item['because'] === 'string' ? item['because'] : ''
            if (because.length === 0) return []
            return [{ kind: typeof item['kind'] === 'string' ? item['kind'] : '', because }]
          })
        : []

      return {
        settledThrough: typeof dyn['settledThrough'] === 'string' ? dyn['settledThrough'] : '',
        interests,
        identities,
        goals,
        npcs,
        latestDate: typeof dyn['latestDate'] === 'string' ? dyn['latestDate'] : '',
        latestChanges,
      }
    })(),
    npcNames: (() => {
      const out: Record<string, string> = {}
      for (const [id, name] of Object.entries(asRecord(root.npcNames))) {
        if (typeof name === 'string' && name.length > 0) out[id] = name
      }
      return out
    })(),
    stable: asRecord(root.stable),
    growth: asRecord(root.growth),
    extra,
  }
}

/** v2 基座的兜底空壳（老后端 / 字段缺失时用）。 */
function v2Of(raw: Record<string, unknown>): PersonaV2 {
  const record = (value: unknown): Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
  const text = (value: unknown): string => (typeof value === 'string' ? value : '')
  const number = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback

  const appearance = record(raw['appearance'])
  const health = record(raw['health'])
  const rhythm = record(raw['rhythm'])
  const bigFive = record(raw['bigFive'])
  const expressionParams = record(raw['expressionParams'])
  const resource = record(raw['resource'])

  return {
    aliases: list(raw['aliases']).map((item) => {
      const alias = record(item)
      return { by: text(alias['by']), value: text(alias['value']) }
    }),
    appearance: {
      ...(typeof appearance['heightCm'] === 'number' ? { heightCm: appearance['heightCm'] } : {}),
      ...(typeof appearance['build'] === 'string' ? { build: appearance['build'] } : {}),
      tags: list(appearance['tags']).map((item) => text(item)).filter((item) => item.length > 0),
    },
    health: {
      general: text(health['general']),
      conditions: list(health['conditions']).map((item) => text(item)).filter((item) => item.length > 0),
    },
    chronotype: text(raw['chronotype']) || 'regular',
    rhythm: {
      chronotype: text(rhythm['chronotype']) || 'regular',
      sleepNeedHours: number(rhythm['sleepNeedHours'], 7.5),
      stamina: number(rhythm['stamina'], 70),
      energyCurve: list(rhythm['energyCurve']).map((item) => {
        const point = record(item)
        return { hour: number(point['hour'], 0), energy: number(point['energy'], 50) }
      }),
    },
    physicalFacts: list(raw['physicalFacts']).map((item, index) => {
      const fact = record(item)
      return {
        factId: text(fact['factId']) || `pf-${String(index)}`,
        kind: text(fact['kind']) || 'other',
        description: text(fact['description']),
      }
    }),
    mbti: text(raw['mbti']),
    bigFive: {
      openness: number(bigFive['openness'], 50),
      conscientiousness: number(bigFive['conscientiousness'], 50),
      extraversion: number(bigFive['extraversion'], 50),
      agreeableness: number(bigFive['agreeableness'], 50),
      neuroticism: number(bigFive['neuroticism'], 50),
    },
    expressionParams: {
      verbosity: number(expressionParams['verbosity'], 5),
      internetSavviness: number(expressionParams['internetSavviness'], 50),
      emotionalDisplay: number(expressionParams['emotionalDisplay'], 5),
      humorStyle: text(expressionParams['humorStyle']) || 'dry',
      speechPace: text(expressionParams['speechPace']) || 'moderate',
      diction: text(expressionParams['diction']) || 'colloquial',
      emojiUse: text(expressionParams['emojiUse']) || 'occasional',
      initiative: text(expressionParams['initiative']) || 'situational',
    },
    identities: list(raw['identities']).map((item, index) => {
      const slot = record(item)
      const schedule = record(slot['schedule'])
      return {
        slotId: text(slot['slotId']) || `id-${String(index)}`,
        title: text(slot['title']),
        kind: text(slot['kind']) || 'primary',
        organization: text(slot['organization']),
        ...(typeof slot['placeId'] === 'string' ? { placeId: slot['placeId'] } : {}),
        status: text(slot['status']) || 'active',
        ...(typeof slot['stage'] === 'string' ? { stage: slot['stage'] } : {}),
        ...(typeof slot['sinceYear'] === 'number' ? { sinceYear: slot['sinceYear'] } : {}),
        seniority: number(slot['seniority'], 0),
        schedule: {
          days: text(schedule['days']) || 'weekday',
          shift: text(schedule['shift']) || 'fixed',
          ...(typeof schedule['startTime'] === 'string' ? { startTime: schedule['startTime'] } : {}),
          ...(typeof schedule['endTime'] === 'string' ? { endTime: schedule['endTime'] } : {}),
        },
        transitions: list(slot['transitions']).map((raw2) => {
          const transition = record(raw2)
          return {
            when: text(transition['when']) || 'manual',
            ...(typeof transition['at'] === 'string' ? { at: transition['at'] } : {}),
            ...(typeof transition['threshold'] === 'number' ? { threshold: transition['threshold'] } : {}),
            to: text(transition['to']) || 'ended',
            ...(typeof transition['nextTitle'] === 'string' ? { nextTitle: transition['nextTitle'] } : {}),
          }
        }),
      }
    }),
    interests: list(raw['interests']).map((item, index) => {
      const slot = record(item)
      const cost = record(slot['cost'])
      return {
        interestId: text(slot['interestId']) || `interest-${String(index)}`,
        name: text(slot['name']),
        ...(typeof slot['category'] === 'string' ? { category: slot['category'] } : {}),
        heat: number(slot['heat'], 60),
        skill: number(slot['skill'], 30),
        practice: text(slot['practice']),
        cost: {
          time: text(cost['time']) || 'fragment',
          money: number(cost['money'], 0),
          space: text(cost['space']) || 'indoor',
        },
        decayPerDay: number(slot['decayPerDay'], 0.5),
        sharingPolicy: text(slot['sharingPolicy']) || 'by-topic',
        artifacts: list(slot['artifacts']).map((raw2) => text(raw2)).filter((raw2) => raw2.length > 0),
      }
    }),
    resource: {
      monthlyIncome: number(resource['monthlyIncome'], 0),
      standing: text(resource['standing']) || 'balanced',
      spendingStyle: list(resource['spendingStyle']).map((item) => text(item)).filter((item) => item.length > 0),
      possessions: list(resource['possessions']).map((item, index) => {
        const slot = record(item)
        return {
          id: text(slot['id']) || `pos-${String(index)}`,
          name: text(slot['name']),
          ...(typeof slot['since'] === 'string' ? { since: slot['since'] } : {}),
          condition: text(slot['condition']) || 'good',
        }
      }),
    },
    goals: list(raw['goals']).map((item, index) => {
      const slot = record(item)
      return {
        goalId: text(slot['goalId']) || `goal-${String(index)}`,
        statement: text(slot['statement']),
        progress: number(slot['progress'], 0),
        ...(typeof slot['targetDate'] === 'string' ? { targetDate: slot['targetDate'] } : {}),
        ...(typeof slot['archivedAt'] === 'string' ? { archivedAt: slot['archivedAt'] } : {}),
      }
    }),
  }
}

// ───────────────────────────── 校验（纯函数） ─────────────────────────────

export interface FieldError {
  readonly field: string
  readonly message: string
}

/** 必填字段（界面用 `*` 标注，与这里同一份来源）。 */
export const REQUIRED_FIELDS: readonly { readonly field: keyof IdentityDraft; readonly label: string }[] = [
  { field: 'fullName', label: '全名' },
  { field: 'occupation', label: '职业' },
  { field: 'selfDescription', label: '一句话自述' },
]

export interface ValidationResult {
  readonly errors: readonly FieldError[]
  readonly valid: boolean
  readonly summary: string
}

/**
 * 校验身份层 + 兴趣层。
 * `touched` 只影响"失焦即时校验"的展示，**不影响** `valid`（保存前必须全量校验）。
 */
export function validatePersona(identity: IdentityDraft, interests: readonly InterestDraft[], places: readonly PlaceOption[]): ValidationResult {
  const errors: FieldError[] = []

  if (identity.fullName.trim().length === 0) errors.push({ field: 'identity.fullName', message: '不能为空' })
  // 旧数据可能是字符串（历史版本），统一取 title
  const occupationTitle = identity.occupation.title
  if (occupationTitle.trim().length === 0) errors.push({ field: 'identity.occupation.title', message: '职位不能为空' })
  const occupationSince = typeof identity.occupation === 'string' ? undefined : identity.occupation.sinceYear
  if (occupationSince !== undefined && (occupationSince < 1900 || occupationSince > 2100)) {
    errors.push({ field: 'identity.occupation.sinceYear', message: '起始年应在 1900–2100 之间' })
  }
  if (identity.selfDescription.trim().length === 0) errors.push({ field: 'identity.selfDescription', message: '不能为空' })

  if (identity.age !== undefined && (!Number.isInteger(identity.age) || identity.age < 0 || identity.age > 200)) {
    errors.push({ field: 'identity.age', message: '年龄需为 0–200 的整数' })
  }
  // **生日允许 `MM-DD`**（2026-11-07）：部分角色配置仅记录月日（如 `"01-01"`），没有出生年份。
  // 硬要 `YYYY-MM-DD` 只有两条路：编一个 2000 年（往配置里注入一条未设定年份），
  // 或者永远显示空白（让用户以为数据丢了）。所以两种格式都收。
  if (identity.birthday !== undefined && identity.birthday.length > 0 && !/^(\d{2}-\d{2}|\d{4}-\d{2}-\d{2})$/.test(identity.birthday)) {
    errors.push({ field: 'identity.birthday', message: '生日写成 11-19 或 1998-11-19' })
  }
  if (identity.residencePlaceId.length > 0 && !places.some((place) => place.id === identity.residencePlaceId)) {
    errors.push({ field: 'identity.residencePlaceId', message: '这个地点不在世界书里' })
  }

  const seen = new Set<string>()
  interests.forEach((interest, index) => {
    const name = interest.name.trim()
    if (name.length === 0) errors.push({ field: `interest.${index}.name`, message: '兴趣名称不能为空' })
    else if (seen.has(name)) errors.push({ field: `interest.${index}.name`, message: '同名兴趣已存在' })
    else seen.add(name)
    if (interest.practice.trim().length === 0) errors.push({ field: `interest.${index}.practice`, message: '写一句怎么做（例如"每周三个晚上练补纸"）' })
  })

  const count = errors.length
  return {
    errors,
    valid: count === 0,
    summary: count === 0 ? '' : `还有 ${count} 处需要修正`,
  }
}

/** 取某字段的错误信息（供失焦即时提示）。 */
export const errorFor = (result: ValidationResult, field: string): string | undefined =>
  result.errors.find((error) => error.field === field)?.message

// ───────────────────────────── 保存负载 ─────────────────────────────

/**
 * 构造保存负载（**扁平 PersonaPatch**，不是分层信封）。
 *
 * 实测要点（dev-contracts 反馈）：
 *   - 路由只透传白名单键：displayName / identity / interests / habits / preferences /
 *     longTermGoals / growthArc / expression / worldbook / note …；
 *     `layer` / `personaId` / `revision` **会被静默忽略** —— 所以这里不再发它们；
 *   - **整体替换**：`identity` 要传完整对象，`interests` 要传完整数组（不是 diff）；
 *   - `revision` 由后端 `applyPersonaPatch` 自己递增，前端不发；
 *   - `note` 会进版本历史，用户能看见"这次改了什么"。
 */
/**
 * 职业出参：四格都是表单里的真实输入，所以**直接复原成对象**。
 * 原值里可能有表单没覆盖的子字段（未来加的），用展开兜住。
 */
const mergeOccupation = (occupation: OccupationDraft, raw: unknown): Record<string, unknown> => ({
  ...asRecord(raw),
  title: occupation.title,
  organization: occupation.organization,
  stage: occupation.stage,
  sinceYear: occupation.sinceYear,
})

/**
 * 事实出参：`factId` 保留原值（表单里带着），没有的补 `pf-new-N`；
 * `disclosure` 用表单里的选择（主动说 / 被问才说 / 只对信任的人说）。
 *
 * 这里不再按 text 配对——disclosure 是可编辑的，配对会把用户的修改丢掉。
 */
const serializeFacts = (facts: readonly FactItem[], prefix: string): readonly Record<string, unknown>[] =>
  facts.map((item, index) => ({
    factId: item.factId ?? `${prefix}-new-${index + 1}`,
    text: item.text,
    disclosure: item.disclosure,
  }))

export function buildSavePayload(
  document: PersonaDocument,
  layer: 'stable' | 'growth' | 'worldbook',
  next: { readonly identity?: IdentityDraft; readonly interests?: readonly InterestDraft[]; readonly worldbook?: readonly WorldbookEntry[] },
  note?: string,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (note !== undefined && note.trim().length > 0) patch.note = note.trim()

  if (layer === 'stable' && next.identity !== undefined) {
    // displayName 与 identity.fullName 保持一致（后端校验会看这个）
    patch.displayName = next.identity.fullName
    patch.identity = {
      fullName: next.identity.fullName,
      shortName: next.identity.shortName,
      age: next.identity.age,
      // 生日：支持 `MM-DD`（无年份）或 `YYYY-MM-DD`，原样发回，不补假年份。
      birthday: next.identity.birthday,
      occupation: mergeOccupation(next.identity.occupation, next.identity.rawOccupation),
      education: next.identity.education,
      residencePlaceId: next.identity.residencePlaceId,
      selfDescription: next.identity.selfDescription,
      publicFacts: serializeFacts(next.identity.publicFacts, 'pf'),
      privateFacts: serializeFacts(next.identity.privateFacts, 'sf'),
    }
    return patch
  }

  if (layer === 'growth' && next.interests !== undefined) {
    patch.interests = next.interests.map((interest) => ({
      interestId: interest.interestId,
      name: interest.name,
      depth: interest.depth,
      practice: interest.practice,
      artifacts: [...interest.artifacts],
      sharingPolicy: interest.sharingPolicy,
    }))
    return patch
  }

  if (layer === 'worldbook' && next.worldbook !== undefined) {
    const before = new Map(document.worldbook.map((entry) => [entry.entryId, entry]))
    const after = new Map(next.worldbook.map((entry) => [entry.entryId, entry]))
    const ops: Record<string, unknown>[] = []
    for (const entry of next.worldbook) {
      ops.push({ id: entry.entryId, title: entry.title, body: entry.content, op: 'upsert' })
    }
    // 被删掉的条目要显式发 delete（整体替换语义下，不发就不会删）
    for (const entryId of before.keys()) {
      if (!after.has(entryId)) ops.push({ id: entryId, op: 'delete' })
    }
    patch.worldbook = ops
    return patch
  }

  return patch
}

/** 日程预览的形状（后端 `POST /life/preview-schedule`，纯读、不落盘）。 */
export interface SchedulePreview {
  readonly days: readonly {
    readonly date: string
    readonly weekday?: string
    readonly blocks: readonly { readonly blockId: string; readonly start: string; readonly end: string; readonly title: string; readonly activityKind?: string; readonly placeId?: string }[]
  }[]
  readonly provenance: Readonly<Record<string, { readonly source?: string; readonly ref?: string; readonly reason?: string }>>
  /** 后端明确标注"这是预览，不是她的真实日程"。 */
  readonly preview: true
}

/** 归一化预览响应：字段缺失不炸，坏数据返回 undefined（界面显示"待接通"）。 */
export function normalizePreview(raw: unknown): SchedulePreview | undefined {
  const record = asRecord(raw)
  const daysRaw = asArray(record.days)
  if (daysRaw.length === 0) return undefined
  const days = daysRaw.map((day) => {
    const item = asRecord(day)
    return {
      date: str(item.date),
      weekday: optStr(item.weekday),
      blocks: asArray(item.blocks).map((block) => {
        const b = asRecord(block)
        return {
          blockId: str(b.blockId),
          start: str(b.start),
          end: str(b.end),
          title: str(b.title),
          activityKind: optStr(b.activityKind),
          placeId: optStr(b.placeId),
        }
      }),
    }
  })
  const provenanceRaw = asRecord(record.provenance)
  const provenance: Record<string, { source?: string; ref?: string; reason?: string }> = {}
  for (const [key, value] of Object.entries(provenanceRaw)) {
    const item = asRecord(value)
    provenance[key] = { source: optStr(item.source), ref: optStr(item.ref), reason: optStr(item.reason) }
  }
  return { days, provenance, preview: true }
}

// ───────────────────────────── 取数 ─────────────────────────────

export interface PersonaAvatarState {
  readonly url?: string
  readonly updatedAt?: string
}

export interface PersonaPlatformProfile {
  readonly platform: PlatformId
  readonly nickname?: string
  readonly avatarUrl?: string
  readonly status: string
}

export interface ProfileAutomation {
  readonly portraits:number
  readonly names:string[]
  readonly enabled:boolean
  readonly signature:boolean
  readonly avatar:boolean
  readonly paused:boolean
  readonly last:string
  readonly at:number
  readonly next:number
  readonly busy:boolean
}
export interface PersonaAvatarProfile extends PersonaAvatarState {
  readonly automation?:ProfileAutomation
  readonly platforms: readonly PersonaPlatformProfile[]
}

export const personaAvatarImageUrl = (version?: string): string => routeUrl('personaAvatarImage', { v: version })

function avatarStateOf(value: unknown): PersonaAvatarState {
  const record = asRecord(value)
  const url = optStr(record.url)
  const updatedAt = optStr(record.updatedAt)
  return { ...(url === undefined ? {} : { url }), ...(updatedAt === undefined ? {} : { updatedAt }) }
}

function platformAvatarUrl(value: unknown): string | undefined {
  const address = optStr(value)
  if (address === undefined) return undefined
  if (/^\/dsh-companion\/[A-Za-z0-9/_-]+(?:\?[^\s#]*)?$/u.test(address)) return address
  try {
    const url = new URL(address)
    const domains = ['qq.com', 'qlogo.cn', 'qpic.cn', 'bilibili.com', 'hdslb.com', 'biliimg.com',
      'zhimg.com','heybox.cn','xiaoheihe.cn','bdstatic.com','douyinpic.com','byteimg.com','douyincdn.com']
    if (url.protocol === 'https:' && url.username === '' && url.password === '' && url.port === '' &&
      domains.some((domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`))) return url.href
  } catch { /* 无法识别的来源使用默认头像。 */ }
  return undefined
}

function avatarProfileOf(value: unknown): PersonaAvatarProfile {
  return {
    ...avatarStateOf(value),
    automation:asRecord(value).automation as ProfileAutomation|undefined,
    platforms: asArray(asRecord(value).platforms).flatMap((entry): readonly PersonaPlatformProfile[] => {
      const { platform:rawId, nickname: rawNickname, avatarUrl: rawAvatar, status } = asRecord(entry)
      const platform=PLATFORMS.find(item=>item.id===rawId)?.id
      if (!platform) return []
      const nickname = optStr(rawNickname)
      const avatarUrl = (platform==='wechat'||platform==='douyin')&&typeof rawAvatar==='string'&&rawAvatar.length<=131100&&
        /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/.test(rawAvatar)?rawAvatar:platformAvatarUrl(rawAvatar)
      return [{
        platform, status: status==='已同步'&&!avatarUrl?'已连接 · 暂无头像':optStr(status) ?? '资料暂不可用',
        ...(nickname === undefined ? {} : { nickname }),
        ...(avatarUrl === undefined ? {} : { avatarUrl }),
      }]
    }),
  }
}

export interface PersonaApi {
  readonly detail: () => Promise<PersonaDocument>
  readonly save: (payload: Record<string, unknown>) => Promise<{ readonly revision?: number; readonly worldviewVersion?: string }>
  readonly revisions: () => Promise<readonly { readonly revision?: number; readonly savedAt?: string; readonly actor?: string }[]>
  readonly rollback: (revision: number) => Promise<unknown>
  readonly updateProfilePolicy?:(body:Record<string,unknown>)=>Promise<{ok:boolean;reason?:string;preview?:string;settings?:ProfileAutomation}>
  readonly readAvatar?: () => Promise<PersonaAvatarProfile>
  readonly saveAvatar?: (dataUrl: string) => Promise<PersonaAvatarState>
  readonly removeAvatar?: () => Promise<void>
  /** 日程预览：后端未提供时返回 `undefined`（界面标"待接通"，不假装算过）。 */
  readonly previewSchedule: (patch?: unknown) => Promise<SchedulePreview | undefined>
}

/** 页面不回传世界书原文。成功须拿到服务端读回复验后的版本。 */
export async function saveWorldviewDraft(api: PersonaApi, worldview: WorldviewBase, worldviewVersion: string): Promise<string> {
  const saved = await api.save({ worldview, worldviewVersion })
  if (!saved?.worldviewVersion) throw new Error('未收到世界观保存回执，请刷新后核对')
  return saved.worldviewVersion
}

export function createPersonaApi(transport: AnyTransport): PersonaApi {
  return {
    detail: async () => normalizePersonaDetail(await call(transport, 'personaDetail')),
    save: (payload) => call(transport, 'personaSave', payload),
    revisions: async () => {
      const raw = await call(transport, 'personaRevisions')
      const record = asRecord(raw)
      return asArray(record.revisions ?? raw).map((entry) => {
        const item = asRecord(entry)
        return { revision: num(item.revision), savedAt: optStr(item.savedAt ?? item.updatedAt), actor: optStr(item.actor) }
      })
    },
    rollback: (revision) => call(transport, 'personaRollback', { revision }),
    updateProfilePolicy: async body=>call(transport,'profileAutomation',body),
    readAvatar: async () => avatarProfileOf(await call(transport, 'personaAvatar')),
    saveAvatar: async (dataUrl) => avatarStateOf(await call(transport, 'personaAvatarSave', { dataUrl })),
    removeAvatar: async () => { await call(transport, 'personaAvatarRemove', {}) },
    previewSchedule: async (patch) => {
      try {
        // 后端字段名是 `patch`（不是我早先猜的 characterPatch）
        return normalizePreview(await call(transport, 'lifePreviewSchedule', { patch }))
      } catch {
        // 端点未装配/调用失败：返回 undefined，界面显示"待接通"而不是空白
        return undefined
      }
    },
  }
}
