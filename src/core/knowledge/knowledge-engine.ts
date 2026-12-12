/**
 * 知识引擎（Knowledge Engine）—— 三层注入架构的**装配描述**。
 *
 * ## 三层是什么
 *
 * 用户要的那套架构，落成代码是三个独立的东西，各自解决一层：
 * ```
 * ① 认知边界（era-firewall.ts）  管"什么不能说、怎么说" —— 拼进人设
 * ② 题材词汇（genre-lexicon.ts） 管"该用什么词" —— 拼进人设
 * ③ 常识包（本文件）             管"具体知识" —— 走知识库检索
 * ```
 * 前两层是**每轮都进 prompt 的短提示**（几百字），第三层是**按需检索的长内容**。
 *
 * ## 为什么常识包必须走检索而不是全塞 prompt
 *
 * 五套题材包 + 若干专业词库，全塞进去几万字。后果不是"贵"这么简单：
 * ```
 * ① 注意力分散 —— 模型在 5 万字里找"该说什么"，反而抓不住当前对话
 * ② 互相污染 —— 修真常识和博物馆工作流同时在场，她会混着用
 * ③ 无法更新 —— 流行梗是按周变的，写进 system prompt 就等于写死
 * ```
 * 所以常识包是**知识库文档**，用现有的 chunk → retrieve → trigger 管道按需取。
 *
 * ## 数据从哪来
 *
 * 按之前定的「基座 / 衍生」分层：
 * ```
 * world_lore_packs      → worldbook.json（世界属性，换世界观就换包）
 * persona_domain_packs  → character.json（人的职业与爱好）
 * era_firewall          → character.json（网感是她个人的参数）
 * expression_flavor     → character.json（说话风格也是她个人的）
 * ```
 * 读取时合并成一个 `KnowledgeEngine`，写入时各回各处 ——
 * 这样改世界观不会碰人设的网感值。
 */

import { ANACHRONISM_HANDLINGS, type AnachronismHandling, type ExpressionFlavor } from './era-firewall.ts'
import { normalizeGenre, type Genre } from './genre.ts'

/** 内置题材常识包的 id。 */
export type LorePackId =
  | 'pack_modern_slang'
  | 'pack_ancient_allusions'
  | 'pack_xianxia_system'
  | 'pack_western_magic'
  | 'pack_scifi_tech'
  | 'pack_jiangnan_culture'
  | 'pack_modern_daily'

export const LORE_PACKS: readonly LorePackId[] = [
  'pack_modern_slang',
  'pack_ancient_allusions',
  'pack_xianxia_system',
  'pack_western_magic',
  'pack_scifi_tech',
  'pack_jiangnan_culture',
  'pack_modern_daily',
]

/** 题材 → 默认挂载的常识包。 */
export const GENRE_DEFAULT_PACKS: Readonly<Record<Genre, readonly LorePackId[]>> = {
  modern: ['pack_modern_daily', 'pack_modern_slang'],
  ancient: ['pack_ancient_allusions'],
  xianxia: ['pack_xianxia_system', 'pack_ancient_allusions'],
  'western-fantasy': ['pack_western_magic'],
  cyber: ['pack_scifi_tech'],
}

export interface KnowledgeEngine {
  readonly genre: Genre
  /** 世界层常识包（跟世界观走）。 */
  readonly worldLorePacks: readonly LorePackId[]
  /** 人设层专业包（跟职业爱好走）。 */
  readonly personaDomainPacks: readonly string[]
  readonly eraFirewall: {
    readonly allowModernSlang: boolean
    /** 0-100。 */
    readonly internetSavviness: number
    readonly anachronismHandling: AnachronismHandling
  }
  readonly expressionFlavor: ExpressionFlavor
}

const clampPercent = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(100, Math.max(0, value))
}

const clampRate = (value: unknown, fallback: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(1, Math.max(0, value))
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')
const list = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

/**
 * 归一化。缺字段一律给默认值 —— **不抛错**。
 *
 * 默认值的取法有讲究：网感默认 **50**（中间），不是 0。
 * 默认 0 会让每个新建角色都是"完全不懂网络"，那是错的画像；
 * 50 表示"普通人水平"，用户想调再调。
 */
export function normalizeKnowledgeEngine(raw: unknown, genreHint?: Genre): KnowledgeEngine {
  const record = asRecord(raw)
  const genre = genreHint ?? normalizeGenre(record['genre'])
  const firewall = asRecord(record['eraFirewall'])
  const flavor = asRecord(record['expressionFlavor'])

  const rawPacks = list(record['worldLorePacks'])
    .map((item) => str(item))
    .filter((item): item is LorePackId => (LORE_PACKS as readonly string[]).includes(item))

  return {
    genre,
    worldLorePacks: rawPacks.length > 0 ? rawPacks : GENRE_DEFAULT_PACKS[genre],
    personaDomainPacks: list(record['personaDomainPacks'])
      .map((item) => str(item))
      .filter((item) => item.length > 0),
    eraFirewall: {
      allowModernSlang: firewall['allowModernSlang'] !== false,
      internetSavviness: clampPercent(firewall['internetSavviness'], 50),
      anachronismHandling: (ANACHRONISM_HANDLINGS as readonly string[]).includes(str(firewall['anachronismHandling']))
        ? (str(firewall['anachronismHandling']) as AnachronismHandling)
        : 'natural-ignorance',
    },
    expressionFlavor: {
      idiomAllusionRate: clampRate(flavor['idiomAllusionRate'], 0.2),
      memeUsageRate: clampRate(flavor['memeUsageRate'], 0.05),
      jargonDensity:
        flavor['jargonDensity'] === 'low' || flavor['jargonDensity'] === 'high'
          ? flavor['jargonDensity']
          : 'medium',
    },
  }
}

/**
 * 要挂到知识库里的包（世界包 + 专业包）。
 *
 * 去重是因为同一个包可能既在世界层又被人设手动勾选 ——
 * 挂两遍会让它的 chunk 在检索里被算两次分。
 */
export function packsToMount(engine: KnowledgeEngine): readonly string[] {
  return [...new Set([...engine.worldLorePacks, ...engine.personaDomainPacks])]
}

/**
 * 换题材时要**自动卸载**的包。
 *
 * 这比"挂新的"更容易被忘：从现代切到古风，如果 `pack_modern_slang` 还挂着，
 * 她会一边说「当值点卯」一边蹦出「绝绝子」—— 比不切换更糟。
 */
export function packsToUnmount(engine: KnowledgeEngine, previouslyMounted: readonly string[]): readonly string[] {
  const keep = new Set(packsToMount(engine))
  return previouslyMounted.filter((id) => !keep.has(id))
}
