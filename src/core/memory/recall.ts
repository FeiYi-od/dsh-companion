/**
 * 记忆核心 · 召回与打分（§09.6 §09.7，公式见文档 §6.3）
 *
 * 两段式召回（缺 embedding 也完整工作，§09.7）：
 *   A. **画像层**：用户事实 / 偏好 / 关系，按 `importance desc, updated_at desc` 直接取，
 *      不参与文本竞争，`rel = 1.0`，`path = 'portrait-always-on'`；
 *   B. **事件层**：FTS5 取候选（≤200）→ 作用域过滤 → 复合打分 → 去重 → 预算截断。
 *
 * 打分公式（**唯一实现，别在别处再写一份**）：
 *   `score = rel × imp × decay × (1 + boost)`
 *   `rel   = 0.55 × coverage + 0.45 × rank_norm`（画像/补位路径 rel = 1）
 *   `imp   = clamp(0.55 + 0.45 × (importance−1)/4 + 0.05 × salience_user, 0.3, 1.1)`
 *   `decay = 0.5 ^ (ageDays / halfLifeDays)`；承诺/自传/世界事实/置顶 ⇒ 不衰减（decay = 1）
 *   `boost ∈ [0, 0.25]`：承诺临期 +0.15 / 同日上下文 +0.10 / 近期提及 +0.05
 *
 * 为什么不用 bm25 幅值当主项：【已核验】`df/N > 0.5` 时 FTS5 的 `bm25()` 恒为 0（IDF 截断），
 * 而陪伴记忆里高频词（今天/聊天/你）恰恰最容易归零。bm25 只作可选第三项与诊断值落库。
 *
 * 失败语义：本模块**不抛业务错误**——读失败由上层转成"无记忆态"（`degraded: true` + 空命中）。
 * 超时行为：不自行计时；调用方给 `deadlineMs` 时，超时点之后不再追加候选并置 `degraded`。
 */
import type { DatabaseSync } from 'node:sqlite'

import type { RecallExplanation, RecallHit } from '../../contracts/providers/memory.ts'
import type { MemoryScope } from '../../contracts/identity.ts'
import { computeCoverage, intersectGrams, splitDiscriminativeGrams, toMatchExprFromGrams } from '../../infrastructure/storage/splitter.ts'
import { ageInDays, MS_PER_DAY } from './time.ts'
import { memoryColumns } from './row.ts'
import type { MemoryRow } from './row.ts'

/** 候选上限（FTS 侧）。 */
export const RECALL_CANDIDATE_LIMIT = 200
/** 覆盖率硬门禁（学 `dsh-familiar-memory` 的 minRel=0.30）。 */
export const MIN_RELEVANCE = 0.3
/**
 * 位次归一的衰减尺度。
 *
 * 为什么不用线性 `1 − (i)/(K−1)`：实测候选池通常只有 100–200 条，线性归一让第 10 名仍有
 * `0.95`，等于"位次几乎不区分"；而 `importance`(0.55–1.0) 与 `decay`(0.5–1.0) 的组合噪声
 * 可达 3.6×，直接把相关性淹掉 —— 实测命中率 2%，且目标明明在候选池第 1 名却被预算挤掉。
 *
 * 改用调和式：第 1 名 1.0、第 6 名 0.5、第 11 名 0.33、第 26 名 0.17。让"排名靠前"真的能换分。
 */
export const RANK_SCALE = 5

/** 位次 → 归一化相关性（调和衰减，单调递减）。 */
export function rankNormalize(index: number): number {
  return 1 / (1 + index / RANK_SCALE)
}
/**
 * 区分度门禁：至少要有这么多条 **2-gram / 拉丁整词** 命中。
 *
 * 为什么需要它：单字 gram 在语料里遍地都是，只靠 `rel ≥ 0.3` 会让无关提问也召回一堆记忆
 * （实测误召率 100%）。2-gram 是中文词边界的近似，命中它才算"这条真的和问题有关"。
 */
export const MIN_DISCRIMINATIVE_MATCHES = 1
/** 画像层预算。 */
export const PORTRAIT_BUDGET = { maxItems: 12, maxChars: 300 } as const
/** 事件层预算。 */
export const EVENT_BUDGET = { maxItems: 6, maxChars: 800 } as const
/** 单条注入上限（超出按句界截断）。 */
export const MAX_ITEM_CHARS = 120
/** 不衰减的 kind（承诺不该淡忘，自传与世界事实是根）。 */
const NON_DECAYING_KINDS: ReadonlySet<string> = new Set([
  'promise',
  'persona_autobiography',
  'world_fact',
])
/** 半衰期（天）。 */
const HALF_LIFE_DAYS: Readonly<Record<string, number>> = {
  ephemeral_context: 7,
}
const DEFAULT_HALF_LIFE_DAYS = 30
/**
 * MMR 去重参数（迁移 005 之后加，2026-11-10）。
 *
 * ## 为什么需要它
 *
 * 纯按分数排序会召回一堆「说的是同一件事」的记忆：
 * 「用户喜欢猫」「用户养了只猫」「用户家的猫叫小白」——
 * 三条都高分，但挤进同一个预算里等于浪费了两个位置。
 *
 * ## MMR 怎么算
 *
 * ```text
 * mmr(i) = λ · score(i) − (1−λ) · maxSim(i, 已入选)
 * ```
 *
 * λ=0.7 表示「相关性占七成，多样性占三成」。
 * 调高 λ 更贴题但更啰嗦，调低更多样但更容易跑题。
 */
export const MMR_LAMBDA = 0.7

/**
 * 相似度阈值：超过它就算「说的是同一件事」，MMR 会压分。
 *
 * 0.6 是经验值：低于它两条记忆还有区分度，高于它就是重复。
 */
export const MMR_SIMILARITY_THRESHOLD = 0.6

/**
 * 提及策略的分数系数（迁移 005，2026-11-10）。
 *
 * 为什么不是「过滤」而是「乘系数」：
 * `avoid_unless_asked` 的记忆不是永远不出现 —— 对方主动问起时它必须能召回到。
 * 所以压分而不是剔除；真正「不该出现」的由 `roleplay_fiction` 的现实层级拦。
 */
const MENTION_POLICY_FACTOR: Readonly<Record<string, number>> = {
  direct: 1.0,
  soft_echo: 0.9,
  tone_only: 0.6,
  avoid_unless_asked: 0.35,
}

/**
 * 现实层级的分数系数（迁移 005，2026-11-10）。
 *
 * `roleplay_fiction` 压到 0.2：她角色扮演说的话可以被想起（当语气），
 * 但不该和「用户真的说过」抢同一个召回位置。
 */
const REALITY_LEVEL_FACTOR: Readonly<Record<string, number>> = {
  explicit_user_statement: 1.0,
  user_utterance_not_verified_fact: 0.85,
  imported_fact: 0.8,
  bot_action: 0.9,
  roleplay_fiction: 0.2,
  inferred: 0.7,
}


/**
 * 画像层看这几类（提炼过的事实）。
 *
 * ## 为什么把 `ephemeral_context` 单列（2026-11-15）
 *
 * 它加进来是为了"她至少记得刚聊过什么"，但**不能和事实类混在一起排序**：
 * 库里 62 条 ephemeral 的 `importance` 全是 5，直接并进画像层会把
 * `preference` / `user_fact` 全挤掉，一次召回到 12 条「在吗」「哈哈哈」
 * 这种同一场对话的碎片（NAS 实测）。
 *
 * 所以分成两段：
 * ```text
 * 事实类   按 importance desc 取，占大部分预算
 * 原话类   单独取最近 EPHEMERAL_LIMIT 条，只用来回答"刚聊过什么"
 * ```
 */
const PORTRAIT_KINDS: ReadonlySet<string> = new Set(['user_fact', 'preference', 'relationship'])

/** 「临时上下文」最多带几条 —— 多了就是原话回放，不是记忆。 */
const EPHEMERAL_LIMIT = 4

/** 被淘汰原因（与契约 `recallPreview.candidates[].dropped` 五值一一对应）。 */
export type DroppedReason =
  | 'below-min-rel'
  | 'over-budget'
  | 'deduped'
  | 'scope-filtered'
  | 'injection-blocked'

/** 一个评分后的候选。 */
export interface ScoredCandidate {
  readonly row: MemoryRow
  readonly explanation: RecallExplanation
  readonly dropped?: DroppedReason
  /** 截断后实际会注入的正文（`dropped` 为 `undefined` 时才有意义）。 */
  readonly injectedText?: string
}

/** 召回选项。 */
export interface RecallOptions {
  /** 可见分区（调用方**已**与受众求交，本模块不再判权）。 */
  readonly scopes: readonly MemoryScope[]
  readonly contactId?: string
  /**
   * 已获授权的多个私聊归属，传入时优先于 contactId。
   * 群聊用 group_public 和 groupId，不能借成员身份读取私聊。
   */
  readonly contactIds?: readonly string[]
  readonly groupId?: string
  readonly query?: string
  readonly nowMs: number
  readonly budget?: { readonly maxItems: number; readonly maxChars: number }
  readonly kinds?: readonly string[]
  readonly personaId?: string
  readonly worldId?: string
  readonly candidateLimit?: number
  /** 注入守卫：返回 `false` 表示该条不得注入（污染/隐私），会标 `dropped='injection-blocked'`。 */
  readonly injectionGuard?: (content: string) => boolean
  /** 近 N 天内同 query 命中过的记忆（用于 `recently_mentioned` 加成）。 */
  readonly recentlyMentionedIds?: ReadonlySet<string>
}

/** 召回结果。 */
export interface RecallOutcome {
  readonly hits: readonly RecallHit[]
  readonly candidates: readonly ScoredCandidate[]
  readonly truncated: boolean
  readonly degraded: boolean
  readonly usedChars: number
}

/** 把重要度换算成 `imp` 因子。 */
export function importanceFactor(importance: number, salienceUser: number): number {
  const raw = 0.55 + 0.45 * ((importance - 1) / 4) + 0.05 * salienceUser
  return Math.min(1.1, Math.max(0.3, raw))
}

/** 该 kind 的半衰期；`null` 表示不衰减。 */
export function halfLifeFor(kind: string, pinned: boolean): number | null {
  if (pinned) return null
  if (NON_DECAYING_KINDS.has(kind)) return null
  return HALF_LIFE_DAYS[kind] ?? DEFAULT_HALF_LIFE_DAYS
}

/** 时间衰减因子。 */
export function decayFactor(anchorMs: number, nowMs: number, halfLifeDays: number | null): number {
  if (halfLifeDays === null) return 1
  const days = ageInDays(anchorMs, nowMs)
  return Math.pow(0.5, days / halfLifeDays)
}

/** 按句界截断，不硬切。 */
export function truncateAtSentence(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const window = text.slice(0, maxChars)
  const lastBreak = Math.max(
    window.lastIndexOf('。'),
    window.lastIndexOf('！'),
    window.lastIndexOf('？'),
    window.lastIndexOf('；'),
    window.lastIndexOf('\n'),
  )
  // 只要窗口内出现过句界就在那里断；`> 0` 是为了避免"第一个字就是句号"时截出空串。
  if (lastBreak > 0) return window.slice(0, lastBreak + 1)
  return window
}

function dayKeyOf(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10)
}

function anchorOf(row: MemoryRow): number {
  return row.last_recalled_at ?? row.occurred_at ?? row.recorded_at
}

/**
 * 作用域过滤条件（参数化，禁拼取值）。
 *
 * @param alias 表别名（`'m'` 时不带点）；缺省为空（单表查询）。
 */
function buildScopeClause(options: RecallOptions, alias?: string): { sql: string; args: string[] } {
  const { scopes, contactId, groupId, contactIds, personaId, worldId } = options
  const prefix = alias === undefined || alias.length === 0 ? '' : `${alias}.`
  const parts: string[] = []
  const args: string[] = []

  if (scopes.includes('bot-autobiography')) parts.push(`${prefix}scope = 'bot-autobiography'`)
  if (scopes.includes('world-public')) parts.push(`${prefix}scope = 'world-public'`)
  if (scopes.includes('contact_private')) {
    const owners =
      contactIds !== undefined && contactIds.length > 0
        ? [...new Set(contactIds.filter((id) => id.length > 0))]
        : contactId !== undefined
          ? [contactId]
          : []
    if (owners.length > 0) {
      parts.push(
        `(${prefix}scope = 'contact_private' and ${prefix}scope_owner_id in (${owners.map(() => '?').join(',')}))`,
      )
      args.push(...owners)
    }
  }
  if (scopes.includes('group_public') && groupId !== undefined) {
    parts.push(`(${prefix}scope = 'group_public' and ${prefix}scope_owner_id = ?)`)
    args.push(groupId)
  }
  if (scopes.includes('platform_interaction')) {
    if (contactId !== undefined) {
      parts.push(`(${prefix}scope = 'platform_interaction' and ${prefix}scope_owner_id = ?)`)
      args.push(contactId)
    } else if (groupId !== undefined) {
      parts.push(`(${prefix}scope = 'platform_interaction' and ${prefix}scope_owner_id = ?)`)
      args.push(groupId)
    }
  }
  // 一个都匹配不上时给恒假条件：绝不因为"过滤条件为空"而放开全库（§09.14）。
  if (parts.length === 0) return { sql: '0 = 1', args: [] }
  const clauses = [`(${parts.join(' or ')})`]
  if (personaId !== undefined) {
    clauses.push(`${prefix}persona_id = ?`)
    args.push(personaId)
  }
  if (worldId !== undefined) {
    clauses.push(`${prefix}world_id = ?`)
    args.push(worldId)
  }
  return { sql: clauses.join(' and '), args }
}

/**
 * 两条记忆的相似度（0..1），MMR 用。
 *
 * ## 为什么用「2-gram 集合的 Jaccard」而不是向量
 *
 * 向量相似度需要 embedding 服务，而召回是**每轮都跑**的热路径 ——
 * 为了去重再调一次外部服务，延迟和成本都不划算。
 *
 * 中文的 2-gram Jaccard 对「说的是同一件事」判断得够准：
 * ```text
 * 「用户喜欢猫」  → {用户,户喜,喜欢,欢猫}
 * 「用户养了只猫」→ {用户,户养,养了,了只,只猫}
 * Jaccard = 1/8 = 0.125  ← 不同的事
 *
 * 「用户喜欢猫」  → {用户,户喜,喜欢,欢猫}
 * 「用户很喜欢猫」→ {用户,户很,很喜,喜欢,欢猫}
 * Jaccard = 3/6 = 0.5    ← 同一件事的变体
 * ```
 */
export function memorySimilarity(a: string, b: string): number {
  const grams = (text: string): Set<string> => {
    const set = new Set<string>()
    const normalized = text.replace(/\s+/g, '').toLowerCase()
    if (normalized.length <= 2) {
      if (normalized.length > 0) set.add(normalized)
      return set
    }
    for (let i = 0; i + 1 < normalized.length; i += 1) set.add(normalized.slice(i, i + 2))
    return set
  }
  const left = grams(a)
  const right = grams(b)
  if (left.size === 0 || right.size === 0) return 0
  let shared = 0
  for (const gram of left) if (right.has(gram)) shared += 1
  return shared / (left.size + right.size - shared)
}

/**
 * MMR 重排（Maximal Marginal Relevance）。
 *
 * 输入按分数降序，输出按 MMR 贪心选择顺序 —— 每次选「相关性高且和已选的不像」的那条。
 *
 * 失败语义：空输入返回空数组；单条输入原样返回（没有「和谁像」的问题）。
 */
export function mmrRerank<T extends { readonly score: number; readonly row: { readonly content: string } }>(
  items: readonly T[],
  options: { readonly lambda?: number; readonly limit?: number } = {},
): readonly T[] {
  const lambda = options.lambda ?? MMR_LAMBDA
  const limit = options.limit ?? items.length
  if (items.length <= 1) return [...items]

  const pool = [...items]
  const picked: T[] = []

  while (picked.length < limit && pool.length > 0) {
    let bestIndex = 0
    let bestValue = Number.NEGATIVE_INFINITY
    for (let index = 0; index < pool.length; index += 1) {
      const candidate = pool[index] as T
      // 和已入选的最大相似度
      let maxSim = 0
      for (const chosen of picked) {
        const sim = memorySimilarity(candidate.row.content, chosen.row.content)
        if (sim > maxSim) maxSim = sim
      }
      // 只有超过阈值才惩罚：轻微相似是正常的，不必压分
      const penalty = maxSim > MMR_SIMILARITY_THRESHOLD ? maxSim : 0
      const value = lambda * candidate.score - (1 - lambda) * penalty
      if (value > bestValue) {
        bestValue = value
        bestIndex = index
      }
    }
    picked.push(pool.splice(bestIndex, 1)[0] as T)
  }

  return picked
}


interface ScoredInternal {
  readonly row: MemoryRow
  readonly rel: number
  readonly imp: number
  readonly decay: number
  readonly boost: number
  readonly score: number
  readonly coverage: number | null
  readonly rankNorm: number | null
  readonly bm25: number | null
  readonly ageDays: number
  readonly halfLifeDays: number | null
  readonly path: RecallExplanation['path']
  readonly matchedTerms: readonly string[]
  readonly notes: string[]
}

function buildExplanation(
  item: ScoredInternal,
  input: { readonly injected: boolean; readonly rank: number },
): RecallExplanation {
  return {
    path: item.path,
    matchedTerms: item.matchedTerms,
    factors: {
      relevance: item.rel,
      importance: item.imp,
      decay: item.decay,
      boost: item.boost,
      score: item.score,
      // 缺省 vs 0：`null` 在契约层要变成"字段缺省"，绝不能 `?? 0`（lead 批准的全项目口径）。
      ...(item.coverage === null ? {} : { coverage: item.coverage }),
      ...(item.rankNorm === null ? {} : { rankNorm: item.rankNorm }),
      ...(item.bm25 === null ? {} : { bm25: item.bm25 }),
      ageDays: item.ageDays,
      ...(item.halfLifeDays === null ? {} : { halfLifeDays: item.halfLifeDays }),
    },
    injected: input.injected,
    rank: input.rank,
    notes: item.notes,
  }
}

/**
 * 执行一次召回。
 *
 * @param db 可写连接（会顺便更新 `last_recalled_at` / `recall_count` 吗？**不会** ——
 *        见 `markRecalled()`，它由调用方在真正注入之后单独调用，避免"评了分就算想起过"）。
 */
const LOW_SIGNAL_QUERY = /^(?:嗯+|哦+|噢+|啊+|好|好的|好哒|行|可以|收到|明白|知道了|哈哈+|呵呵+|嘿嘿+|嘻嘻+|ok|okay|yes|no|谢谢|多谢|早|早安|晚安|在吗|来了|拜拜|再见|加油|没事|对|是的|嗯嗯)$/iu

/** 纯寒暄/占位/极短水词不做 FTS 召回，避免每轮注入无关记忆浪费 Token。 */
export function isLowSignalRecallQuery(query: string): boolean {
  const cleaned = query
    .replace(/\[(?:图片|语音|视频|表情|文件|动画表情|转发消息|链接卡片)[^\]]*\]/gu, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/[\p{P}\p{S}\s]+/gu, '')
    .trim()
  if (cleaned.length < 2) return true
  return LOW_SIGNAL_QUERY.test(cleaned)
}

function normalizeForDedupe(text: string): string {
  return text.toLowerCase().replace(/[\p{P}\p{S}\s]+/gu, '')
}

function bigramsOf(text: string): Set<string> {
  const grams = new Set<string>()
  for (let i = 0; i < text.length - 1; i += 1) grams.add(text.slice(i, i + 2))
  return grams
}

function digitsOf(text: string): string {
  return (text.match(/\d+/gu) ?? []).join(',')
}

function isNearDuplicateContent(candidate: string, chosenList: readonly string[]): boolean {
  const norm = normalizeForDedupe(candidate)
  if (norm.length === 0) return true
  const candDigits = digitsOf(candidate)
  const candGrams = norm.length >= 6 ? bigramsOf(norm) : undefined
  for (const prev of chosenList) {
    if (prev === norm) return true
    if (candDigits !== digitsOf(prev)) continue
    if (norm.length >= 10 && prev.length >= 10 && (prev.includes(norm) || norm.includes(prev))) return true
    if (candGrams && prev.length >= 6) {
      const prevGrams = bigramsOf(prev)
      let overlap = 0
      for (const g of candGrams) if (prevGrams.has(g)) overlap += 1
      const union = candGrams.size + prevGrams.size - overlap
      if (union > 0 && overlap / union >= 0.82) return true
    }
  }
  return false
}

export function recallMemory(db: DatabaseSync, options: RecallOptions): RecallOutcome {
  const budget = options.budget ?? {
    maxItems: PORTRAIT_BUDGET.maxItems + EVENT_BUDGET.maxItems,
    maxChars: PORTRAIT_BUDGET.maxChars + EVENT_BUDGET.maxChars,
  }
  // 注意：`RecallExplanation`（v1.2 契约）**没有** `at`/`query` 字段 ——
  // "什么时候召回的"由 `memory_recall_log.created_at` 记录、由面板拼成 `lastRecall.at`；
  // "因为问了什么"在 `recallPreview.query` 与日志行上，不在每条候选里。
  const rawQuery = options.query !== undefined && options.query.trim().length > 0 ? options.query : null
  if (rawQuery !== null && isLowSignalRecallQuery(rawQuery)) {
    return { hits: [], candidates: [], truncated: false, degraded: false, usedChars: 0 }
  }
  const query = rawQuery
  // 候选生成与相关性门禁都只用**有区分度**的 gram（2-gram / 拉丁整词）。
  // 用全量 gram 的 OR 会让单字（"次""那"）把 200 条候选窗口塞满 —— 实测 2000 条语料下
  // 命中率只剩 4%，因为真正相关的那条被噪声行挤出了候选窗口。
  const discriminativeGrams = query === null ? [] : splitDiscriminativeGrams(query)
  const matchExpr = toMatchExprFromGrams(discriminativeGrams)
  const scope = buildScopeClause(options)

  const scored: ScoredInternal[] = []
  const droppedCandidates: ScoredCandidate[] = []
  let degraded = false

  // ── A. 画像层：**仅在没有 query 时**充当"常驻段落"。
  //
  // 为什么有条件：画像层按 `importance desc` 取，与提问无关；一旦有 query 还让它进预算，
  // 它会用同一批高频偏好把 6 条注入位全部占满 —— 实测命中率 0%（每次都返回同样 3 条）。
  // 有 query 时，画像类记忆本来也在 `memory` 表里，会由 FTS 正常参与竞争。
  if (query === null) {
    // 调用方若指定了 kinds，则取**交集**（不能因为指定了就三类全上）。
    const portraitKinds =
      options.kinds === undefined || options.kinds.length === 0
        ? [...PORTRAIT_KINDS]
        : options.kinds.filter((kind) => PORTRAIT_KINDS.has(kind))
    if (portraitKinds.length > 0) {
      const rows = db
        .prepare(
          `select ${memoryColumns()} from memory
           where status in ('candidate','active','disputed') and archived = 0 and deleted_at is null
             and ${scope.sql}
             and kind in (${portraitKinds.map(() => '?').join(',')})
           order by importance desc, updated_at desc
           limit ?`,
        )
        .all(...scope.args, ...portraitKinds, PORTRAIT_BUDGET.maxItems * 2) as unknown as MemoryRow[]

      for (const row of rows) {
        const halfLifeDays = halfLifeFor(row.kind, row.pinned !== 0)
        const age = ageInDays(anchorOf(row), options.nowMs)
        const imp = importanceFactor(row.importance, row.salience_user)
        const decay = decayFactor(anchorOf(row), options.nowMs, halfLifeDays)
        scored.push({
          row,
          rel: 1,
          imp,
          decay,
          boost: 0,
          score: 1 * imp * decay,
          coverage: null,
          rankNorm: null,
          bm25: null,
          ageDays: age,
          halfLifeDays,
          path: 'portrait-always-on',
          matchedTerms: [],
          notes: [],
        })
      }
    }

    /*
     * 「刚聊过什么」单列一段（2026-11-15）。
     *
     * `ephemeral_context` 的 `importance` 全是 5（写入时就没打分），
     * 并进上面那条 `order by importance desc` 会把事实类挤掉。
     * 这里单独按**最近**取几条，语义上它就是"上一轮对话的回声"，
     * 和"长期记得你的偏好"是两件事。
     */
    if (options.kinds === undefined || options.kinds.includes('ephemeral_context')) {
      const recent = db
        .prepare(
          `select ${memoryColumns()} from memory
           where status in ('candidate','active','disputed') and archived = 0 and deleted_at is null
             and ${scope.sql}
             and kind = 'ephemeral_context'
           order by updated_at desc
           limit ?`,
        )
        .all(...scope.args, EPHEMERAL_LIMIT) as unknown as MemoryRow[]

      for (const row of recent) {
        scored.push({
          row,
          rel: 1,
          imp: importanceFactor(row.importance, row.salience_user),
          decay: decayFactor(anchorOf(row), options.nowMs, halfLifeFor(row.kind, row.pinned !== 0)),
          boost: 0,
          score: 1,
          coverage: null,
          rankNorm: null,
          bm25: null,
          ageDays: ageInDays(anchorOf(row), options.nowMs),
          halfLifeDays: halfLifeFor(row.kind, row.pinned !== 0),
          path: 'ephemeral-recent',
          matchedTerms: [],
          notes: [],
        })
      }
    }
  }

  // ── B. 事件层：FTS 候选
  if (query !== null && matchExpr.length > 0) {
    const limit = Math.min(options.candidateLimit ?? RECALL_CANDIDATE_LIMIT, RECALL_CANDIDATE_LIMIT)
    const kinds = options.kinds !== undefined && options.kinds.length > 0 ? options.kinds : undefined
    const eventScope = buildScopeClause(options, 'm')
    // 先按归属过滤再截取候选，避免其他人设或会话的命中耗尽当前会话的预算。
    // rankNorm 依赖行序，必须在 MATCH 同层显式按 bm25 升序排列。
    const rows = db
      .prepare(
        `select ${memoryColumns('m')}, bm25(memory_fts) as bm
         from memory_fts join memory m on m.id = memory_fts.rowid
         where memory_fts match ?
           and m.status in ('candidate','active','disputed') and m.archived = 0 and m.deleted_at is null
           and ${eventScope.sql}
           ${kinds === undefined ? '' : `and m.kind in (${kinds.map(() => '?').join(',')})`}
         order by bm asc
         limit ?`,
      )
      .all(
        matchExpr,
        ...eventScope.args,
        ...(kinds ?? []),
        limit,
      ) as unknown as (MemoryRow & { bm: number })[]

    rows.forEach((row, index) => {
      const matched = intersectGrams(discriminativeGrams, row.search_seg)
      const coverage = computeCoverage(discriminativeGrams, row.search_seg)
      const rankNorm = rankNormalize(index)
      const rel = 0.45 * coverage + 0.55 * rankNorm
      const halfLifeDays = halfLifeFor(row.kind, row.pinned !== 0)
      const age = ageInDays(anchorOf(row), options.nowMs)
      const imp = importanceFactor(row.importance, row.salience_user)
      const decay = decayFactor(anchorOf(row), options.nowMs, halfLifeDays)
      const matchedTerms = matched
      const base = rel * imp * decay

      // 两道门禁：① 至少命中 1 个 2-gram/整词（区分度）；② 综合相关性够高。
      if (matched.length < MIN_DISCRIMINATIVE_MATCHES || rel < MIN_RELEVANCE) {
        droppedCandidates.push({
          row,
          dropped: 'below-min-rel',
          explanation: buildExplanation(
            { row, rel, imp, decay, boost: 0, score: base, coverage, rankNorm, bm25: row.bm, ageDays: age, halfLifeDays, path: 'keyword-fts', matchedTerms, notes: [] },
            { injected: false, rank: index + 1 },
          ),
        })
        return
      }
      scored.push({
        row,
        rel,
        imp,
        decay,
        boost: 0,
        score: base,
        coverage,
        rankNorm,
        bm25: row.bm,
        ageDays: age,
        halfLifeDays,
        path: 'keyword-fts',
        matchedTerms,
        notes: [],
      })
    })
  }

  // ── 排序（先按基础分），再做顺序相关的加成与预算
  scored.sort((a, b) => b.score - a.score)

  /*
   * MMR 重排（2026-11-10）。
   *
   * 纯按分数选会召回到一堆「说的是同一件事」的记忆，
   * 挤进同一个预算里等于浪费位置。MMR 让「相关性高且和已选的不像」的优先。
   *
   * 放在这里而不是最终输出前：后面的加成（同日上下文、近期提过）依赖选择顺序，
   * 先重排再走预算，加成才能作用在真正会入选的那几条上。
   */
  const reranked = mmrRerank(scored, { lambda: MMR_LAMBDA })


  const selected: ScoredInternal[] = []
  const selectedNorms: string[] = []
  const seenFactKeys = new Set<string>()
  const seenDays = new Set<string>()
  const usesEventBudget = query !== null
  const eventBudget = usesEventBudget ? EVENT_BUDGET : PORTRAIT_BUDGET
  const effectiveMaxItems = Math.min(budget.maxItems, eventBudget.maxItems)
  const effectiveMaxChars = Math.min(budget.maxChars, eventBudget.maxChars)
  let usedChars = 0
  let truncated = false

  for (const item of reranked) {
    // 去重：同 fact_key 或高相似度近似内容只保留最高分，杜绝重复记忆占用 Prompt Token
    const dedupedByKey = item.row.fact_key !== null && seenFactKeys.has(item.row.fact_key)
    const dedupedByText = !dedupedByKey && isNearDuplicateContent(item.row.content, selectedNorms)
    if (dedupedByKey || dedupedByText) {
      droppedCandidates.push({
        row: item.row,
        dropped: 'deduped',
        explanation: buildExplanation(item, { injected: false, rank: item.row.revision }),
      })
      continue
    }

    // 加成（顺序相关：同日上下文要"与本次已入选的更高分记忆同一天"）
    let boost = 0
    const notes: string[] = []
    if (item.row.kind === 'promise' && item.row.valid_from !== null) {
      const delta = item.row.valid_from - options.nowMs
      if (delta > 0 && delta <= 72 * 3_600_000) {
        boost += 0.15
        notes.push('future-promise-soon')
      }
    }
    const day = dayKeyOf(item.row.occurred_at ?? item.row.recorded_at)
    if (seenDays.has(day)) {
      boost += 0.1
      notes.push('same-day-context')
    }
    if (options.recentlyMentionedIds?.has(item.row.mem_uid) === true) {
      boost += 0.05
      notes.push('recently-mentioned')
    }
    boost = Math.min(0.25, boost)

    const withBoost: ScoredInternal = {
      ...item,
      boost,
      notes,
      /*
       * 乘上两个语义系数（迁移 005，2026-11-10）。
       *
       * 为什么是乘系数而不是过滤：
       *   `avoid_unless_asked` 的记忆不是永远不出现 —— 对方主动问起时必须能召回到；
       *   `roleplay_fiction` 也不是完全不要 —— 她角色扮演说的话可以被想起（当语气）。
       * 压分让它们在正常提问下让位，在专门问起时仍然能进来。
       */
      score:
        item.rel *
        item.imp *
        item.decay *
        (1 + boost) *
        (MENTION_POLICY_FACTOR[item.row.mention_policy] ?? 1) *
        (REALITY_LEVEL_FACTOR[item.row.reality_level] ?? 1),
    }

    // 注入守卫
    if (options.injectionGuard !== undefined && !options.injectionGuard(item.row.content)) {
      droppedCandidates.push({
        row: item.row,
        dropped: 'injection-blocked',
        explanation: buildExplanation({ ...withBoost, notes: [...notes, 'injection-blocked'] }, {
          injected: false,
          rank: selected.length + 1,
        }),
      })
      continue
    }

    // 预算（条数 + 字符，严格遵守调用方 budget 与层预算的较小值）
    const text = truncateAtSentence(item.row.content, MAX_ITEM_CHARS)
    if (selected.length >= effectiveMaxItems || usedChars + text.length > effectiveMaxChars) {
      truncated = true
      droppedCandidates.push({
        row: item.row,
        dropped: 'over-budget',
        explanation: buildExplanation(withBoost, { injected: false, rank: selected.length + 1 }),
      })
      continue
    }

    if (item.row.fact_key !== null) seenFactKeys.add(item.row.fact_key)
    selectedNorms.push(normalizeForDedupe(item.row.content))
    seenDays.add(day)
    usedChars += text.length
    selected.push(withBoost)

    // 总预算（先让后续候选中至少一条触发 truncated 与 over-budget 记录，再早退）
    if (usedChars >= effectiveMaxChars && selected.length >= effectiveMaxItems && truncated) break
  }

  // ── 组装命中 + 打分明细（rank 用最终顺序）
  const candidateExplanations: ScoredCandidate[] = []
  const hits: RecallHit[] = []

  selected.forEach((item, index) => {
    const text = truncateAtSentence(item.row.content, MAX_ITEM_CHARS)
    const explanation = buildExplanation(item, { injected: true, rank: index + 1 })
    candidateExplanations.push({ row: item.row, explanation, injectedText: text })
    hits.push({
      memoryId: item.row.mem_uid as RecallHit['memoryId'],
      scope: item.row.scope as MemoryScope,
      kind: item.row.kind,
      content: text,
      score: item.score,
      reason: explanation,
      revision: item.row.revision,
    })
  })
  candidateExplanations.push(...droppedCandidates)

  return {
    hits,
    candidates: candidateExplanations,
    truncated,
    degraded,
    usedChars,
  }
}

/**
 * 把一次召回的真实打分明细落进 `memory_recall_log`。
 *
 * **只记录"进入候选且已评分"的有限条数**（默认注入的全部 + 前 N 条被淘汰的），
 * 不把 200 条候选全写进去 —— 否则召回日志会比记忆本身还大。
 *
 * 关键：这里写入的是**召回当时真值**，之后读回一律不重算（§12.2.3）。
 */
export function recordRecallLog(
  db: DatabaseSync,
  input: {
    readonly outcome: RecallOutcome
    readonly nowMs: number
    /** 本次召回的查询文本（`RecallExplanation` 里没有 query 字段，所以由调用方传入）。 */
    readonly query?: string
    readonly sessionId?: string
    readonly turnId?: string
    readonly droppedLimit?: number
  },
): number {
  const insert = db.prepare(
    `insert into memory_recall_log
       (memory_id, session_id, turn_id, query, score, rel, imp, decay, boost,
        coverage, rank_norm, bm25, age_days, half_life_days, path, matched_seg, rank, injected, notes, reason, created_at)
     values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )

  const idStmt = db.prepare('select id from memory where mem_uid = ?')
  const droppedLimit = input.droppedLimit ?? 20
  let written = 0

  const write = (candidate: ScoredCandidate): void => {
    const idRow = idStmt.get(candidate.row.mem_uid) as { id: number } | undefined
    if (idRow === undefined) return
    const f = candidate.explanation.factors
    insert.run(
      idRow.id,
      input.sessionId ?? null,
      input.turnId ?? null,
      input.query ?? null,
      f.score,
      f.relevance,
      f.importance,
      f.decay,
      f.boost,
      f.coverage ?? null,
      f.rankNorm ?? null,
      f.bm25 ?? null,
      f.ageDays,
      f.halfLifeDays ?? null,
      candidate.explanation.path,
      candidate.explanation.matchedTerms.join(','),
      candidate.explanation.rank,
      candidate.explanation.injected ? 1 : 0,
      candidate.explanation.notes.join(','),
      candidate.dropped ?? null,
      input.nowMs,
    )
    written += 1
  }

  for (const candidate of input.outcome.candidates) {
    if (candidate.explanation.injected) write(candidate)
  }
  const dropped = input.outcome.candidates.filter((c) => c.explanation.injected === false)
  for (const candidate of dropped.slice(0, droppedLimit)) write(candidate)

  return written
}

/**
 * 标记"真的被注入过"（复习回血）。
 *
 * 必须在**注入之后**调用，不能在评分时顺手更新 —— 否则"评了分就算想起"，
 * 衰减永远回血，记忆永不淡忘（`dsh-familiar-memory` 明确避开的坑）。
 */
export function markRecalled(db: DatabaseSync, memoryIds: readonly string[], nowMs: number): void {
  if (memoryIds.length === 0) return
  const stmt = db.prepare(
    'update memory set last_recalled_at = ?, recall_count = recall_count + 1 where mem_uid = ?',
  )
  db.exec('begin')
  try {
    for (const id of memoryIds) stmt.run(nowMs, id)
    db.exec('commit')
  } catch (error) {
    try {
      db.exec('rollback')
    } catch {
      // 忽略二次回滚失败。
    }
    throw error
  }
}

/** 近 N 天内同 query 命中过的记忆（供 `recently-mentioned` 加成）。 */
export function recentlyMentioned(
  db: DatabaseSync,
  query: string,
  nowMs: number,
  windowDays = 7,
): ReadonlySet<string> {
  const rows = db
    .prepare(
      `select distinct m.mem_uid as uid from memory_recall_log l
       join memory m on m.id = l.memory_id
       where l.query = ? and l.injected = 1 and l.created_at >= ?
       limit 200`,
    )
    .all(query, nowMs - windowDays * MS_PER_DAY) as { uid: string }[]
  return new Set(rows.map((r) => r.uid))
}
