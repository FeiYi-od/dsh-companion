/**
 * 知识库 · 检索（**纯函数，不碰 IO**）。
 *
 * ## 为什么不用「一个向量库搞定」
 *
 * 这个项目要跑在 NAS 上，没有 GPU，也没有保证可用的 embedding Provider。
 * 所以检索做成**三路可独立降级**：
 *
 * ```
 * ① 关键词（BM25 风格，纯本地，永远可用）
 * ② 向量  （可选注入；没有就跳过，不影响其它两路）
 * ③ 标题  （条目名/路径的精确与前缀匹配，权重高）
 *
 * 三路 → RRF 融合 → MMR 去重 → 预算裁剪
 * ```
 *
 * **关键词那一路必须能单独工作**。只有它可用时，检索质量会掉，但不会崩 ——
 * 这是「降级不吞功能」在检索层的具体做法。
 *
 * ## RRF 与 MMR
 *
 * ```
 * RRF（Reciprocal Rank Fusion）：融合多路排名，只看得票名次不看原始分数。
 *   好处：三路的分数尺度完全不同（BM25 十几分、余弦 0-1、标题 0/1），
 *   直接加权平均会被尺度最大的那路主宰。RRF 只看名次，天然可比。
 *   公式：score = Σ 1 / (k + rank)，k 取 60（业界常用值）。
 *
 * MMR（Maximal Marginal Relevance）：抑制近重复段落。
 *   同一份文档里相邻两段常常高度相似，两段都塞进去等于浪费一半预算。
 *   λ 取 0.7：相关性的权重略高于多样性（宁可少要一点多样性，也别把相关的挤掉）。
 * ```
 */

import { computeMemoryRetention, type KnowledgeMemoryDates } from './memory-retention.ts'
import type { KnowledgeChunk } from './knowledge-chunk.ts'
import { type KnowledgeTier, normalizeTier, tierFactor } from './knowledge-tier.ts'
import { referencesDocumentTitle } from './knowledge-trigger.ts'

/** 参与检索的文档（用于把 chunk 映射回标题）。 */
export interface KnowledgeDocMeta extends KnowledgeMemoryDates {
  readonly addedAt?: string
  readonly docId: string
  readonly title: string
  readonly enabled: boolean
  /**
   * 知识等级（2026-11-09）。
   *
   * `undefined` 在 `retrieveKnowledge` 里按 `misc` 处理 —— 老数据没有这个字段，
   * 落到最低权重是安全的：它们至少还能被检索到，只是排在常识和技能之后。
   */
  readonly tier?: KnowledgeTier
  /**
   * 内容分类（2026-12 · A1a）。用于语境加成和手册的记忆权重。
   *
   * 这里用字面量而不是从 `knowledge-store.ts` 引入：核心层不反向依赖宿主层，
   * 而 `KnowledgeDocRecord` 的同名字段正好能结构化赋给这里。
   */
  readonly category?: 'video' | 'article' | 'research' | 'novel' | 'novel_reading' | 'note' | 'manual'
  /**
   * 总结质量（2026-12 · A1a）。`fallback` 的段更不可靠，打分时要打折。
   * `undefined` 视为未知，**不降权**（老数据保持原分数）。
   */
  readonly summaryQuality?: 'high' | 'medium' | 'fallback'
  /** 归档时间（ISO），为缺少学习时间的旧检索元数据提供时间基准。 */
  readonly archivedAt?: string
}

/**
 * 本轮召回的语境（2026-12 · A1a）。
 *
 * 同一份资料，在「她说想起了什么」和「用户直接问」这两种场合该不该往前排是不一样的。
 * 不传时使用当前时间计算记忆强度。
 */
export interface RetrieveContext {
  /** 触发方式：`knowledge-trigger.ts` 里的 `KnowledgeTrigger`。 */
  readonly trigger?: string
  /** 当前时间（毫秒）；缺省 `Date.now()`。 */
  readonly nowMs?: number
}

export interface RetrieveOptions {
  /** 字符预算上限，默认 1200。 */
  readonly budgetChars?: number
  /** 最多返回几段，默认 6。 */
  readonly topK?: number
  /** RRF 的 k 值，默认 60。 */
  readonly rrfK?: number
  /** MMR 的 λ，默认 0.7。 */
  readonly mmrLambda?: number
  /** 只检索这些文档（缺省=全部启用的）。 */
  readonly docIds?: readonly string[]
}

const DEFAULTS: Required<Omit<RetrieveOptions, 'docIds'>> = {
  budgetChars: 1200,
  topK: 6,
  rrfK: 60,
  mmrLambda: 0.7,
}

/**
 * 最低有效命中的判定：**至少命中一个二元组或更高的词**。
 *
 * 只用单字命中（比如查询里的「纸」刚好在某段出现）不算命中 ——
 * 中文里单字重合太容易，那点信号淹没在噪声里。要求二元组是"至少两个连着的字一样"，
 * 这才说明聊的是同一个东西。
 *
 * 这个判据比"最低分阈值"更可靠：RRF 分数是 `1/(k+rank)` 累加的，
 * 绝对值随候选数量浮动，设固定阈值在不同规模的库上表现完全不同。
 */
function hasStrongHit(query: string, text: string): boolean {
  const queryBigrams = new Set<string>()
  for (const run of query.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    for (let i = 0; i + 1 < run.length; i += 1) queryBigrams.add(run.slice(i, i + 2))
  }
  if (queryBigrams.size === 0) {
    // 查询里没有连续汉字（纯英文/数字）→ 退化成整词包含检查
    const words = query.match(/[A-Za-z][A-Za-z-]{1,}|\d+/g) ?? []
    return words.some((word) => text.toLowerCase().includes(word.toLowerCase()))
  }
  for (const gram of queryBigrams) if (text.includes(gram)) return true
  return false
}

/** 一条命中。 */
export interface KnowledgeHit {
  readonly chunk: KnowledgeChunk
  readonly docTitle: string
  /** 融合后的分数（越大越相关）。 */
  readonly score: number
  /** 各路名次，排障用。 */
  readonly ranks: {
    readonly keyword?: number
    readonly vector?: number
    readonly title?: number
  }
}

export interface RetrieveResult {
  readonly hits: readonly KnowledgeHit[]
  readonly totalChars: number
  readonly truncated: boolean
  /** 命中了但没入选的段（预算满 / MMR 判重）。 */
  readonly skipped: readonly { readonly chunkId: string; readonly why: string }[]
  /** 各路是否真的跑过（排障用）。 */
  readonly routes: { readonly keyword: boolean; readonly vector: boolean; readonly title: boolean }
}

/* ── 分词（中文按字 + 二元组，英文按词） ───────────────────────────────── */

/**
 * 分词时丢弃的**单字**。
 *
 * 中文单字分词有一个致命缺陷：`的`、`是`、`我`、`问`、`题` 这类字在任何中文文本里
 * 都大量出现，一旦参与打分，「完全无关的问题」也能命中三段（实测如此）。
 *
 * 只作用于**单字**，二元组不过滤 ——「问题」「什么」这类二元组自带区分度，
 * 全砍掉反而会把正常的查询词切没。
 */
const SINGLE_CHAR_STOP = new Set([
  '的', '了', '是', '在', '和', '与', '或', '也', '就', '都', '还', '又', '而', '但', '不',
  '这', '那', '有', '无', '我', '你', '他', '她', '它', '们', '个', '些', '么', '呢', '吧',
  '啊', '呀', '哦', '嗯', '把', '被', '让', '给', '对', '从', '到', '为', '以', '所', '之',
  '问', '题', '事', '情', '东', '西', '样', '怎', '什', '哪', '谁', '会', '能', '要', '想',
])

/**
 * 把查询切成检索用的词元。
 *
 * 中文没有空格，所以要自己切：
 * ```
 * 连续汉字 → 单字（去掉停用字）+ 相邻二元组
 *   「补纸选配」→ 补 纸 选 配 / 补纸 纸选 选配
 * 单字保证不漏（"纸"也能命中），二元组保证有区分度（"补纸"比"纸"准）
 * ```
 * **不引分词库**：那要几 MB 词典，而这里只是个粗筛。
 */
export function tokenize(text: string): readonly string[] {
  const tokens: string[] = []
  for (const run of text.match(/[\u4e00-\u9fa5]+/g) ?? []) {
    for (let i = 0; i < run.length; i += 1) {
      const single = run[i] ?? ''
      // 单字过停用表；二元组一律保留
      if (!SINGLE_CHAR_STOP.has(single)) tokens.push(single)
      if (i + 1 < run.length) tokens.push(run.slice(i, i + 2))
    }
  }
  for (const word of text.match(/[A-Za-z][A-Za-z-]{1,}/g) ?? []) tokens.push(word.toLowerCase())
  for (const num of text.match(/\d+/g) ?? []) tokens.push(num)
  return tokens
}

/* ── 三路召回 ───────────────────────────────────────────────────────────── */

/**
 * 关键词路：BM25 的简化版（去掉了文档长度归一化的部分）。
 *
 * 只算 IDF 加权命中：
 * ```
 * score = Σ_t idf(t) * tf(t)
 *   idf(t) = log(1 + N / df(t))     —— 越少见的词权重越高
 *   tf(t)  = 该段里 t 出现的次数
 * ```
 *
 * **不做长度归一化**是有意的：知识库里的段长已经被切段控制在 25-800 字，
 * 长度差异不大，而归一化会把长段的绝对命中数压没，反而不利于"资料多的段"。
 */
function keywordRank(query: string, chunks: readonly KnowledgeChunk[]): readonly { chunk: KnowledgeChunk; score: number }[] {
  // 每个查询词只保留命中的 [段序号, 词频] 对，不为全库每段常驻一张完整词频表。
  const postings = new Map<string, number[]>()
  for (const token of tokenize(query)) {
    if (!postings.has(token)) postings.set(token, [])
  }
  if (postings.size === 0) return []

  chunks.forEach((chunk, index) => {
    for (const token of tokenize(chunk.text)) {
      const pairs = postings.get(token)
      if (pairs === undefined) continue
      const end = pairs.length
      if (end > 0 && pairs[end - 2] === index) pairs[end - 1] = pairs[end - 1]! + 1
      else pairs.push(index, 1)
    }
  })

  // 仍用全部候选计算文档频率，按原查询词顺序累加，确保浮点分数及同分排序不变。
  const scores = new Float64Array(chunks.length)
  for (const pairs of postings.values()) {
    const df = pairs.length / 2
    if (df === 0) continue
    const idf = Math.log(1 + chunks.length / df)
    for (let i = 0; i < pairs.length; i += 2) {
      const index = pairs[i]!
      scores[index] = scores[index]! + idf * pairs[i + 1]!
    }
  }
  const scored: { chunk: KnowledgeChunk; score: number }[] = []
  chunks.forEach((chunk, index) => {
    const score = scores[index]!
    if (score > 0) scored.push({ chunk, score })
  })

  return scored.sort((a, b) => b.score - a.score)
}

/**
 * 标题路：查询命中段落标题路径或文档标题时给高分。
 *
 * 这一路解决的是「问的是章节名」的情况 —— 比如问「补纸怎么选」，
 * 而正好有一节的标题就叫「补纸选配」。关键词路可能因为正文用词不同而排不到前面，
 * 标题路能直接把它顶上来。
 */
function titleRank(
  query: string,
  chunks: readonly KnowledgeChunk[],
  docTitles: ReadonlyMap<string, string>,
): readonly { chunk: KnowledgeChunk; score: number }[] {
  const q = query.trim()
  if (q.length === 0) return []
  const qTokens = new Set(tokenize(q))
  const scored: { chunk: KnowledgeChunk; score: number }[] = []
  for (const chunk of chunks) {
    const docTitle = docTitles.get(chunk.docId) ?? ''
    const path = [...chunk.headingPath, docTitle].join(' ')
    if (path.length === 0) continue
    let score = 0
    if (referencesDocumentTitle(q, docTitle)) score += 3
    // 完整包含查询：最强信号
    if (q.length >= 2 && path.includes(q)) score += 2
    // 查询里包含标题片段
    for (const part of chunk.headingPath) {
      if (part.length >= 2 && q.includes(part)) score += 1.5
    }
    // 标题与查询共享二元组
    let shared = 0
    for (const token of tokenize(path)) if (qTokens.has(token)) shared += 1
    if (shared > 0) score += Math.min(1, shared / 6)
    if (score > 0) scored.push({ chunk, score })
  }
  return scored.sort((a, b) => b.score - a.score)
}

/* ── 融合与去重 ─────────────────────────────────────────────────────────── */

/** RRF 融合：只看得票名次。 */
function fuse(
  routes: readonly { name: 'keyword' | 'vector' | 'title'; ranked: readonly { chunk: KnowledgeChunk }[] }[],
  rrfK: number,
): readonly KnowledgeHit[] {
  const table = new Map<string, { chunk: KnowledgeChunk; score: number; ranks: Record<string, number> }>()
  for (const route of routes) {
    route.ranked.forEach((item, index) => {
      const entry = table.get(item.chunk.chunkId) ?? { chunk: item.chunk, score: 0, ranks: {} }
      entry.score += 1 / (rrfK + index + 1)
      entry.ranks[route.name] = index + 1
      table.set(item.chunk.chunkId, entry)
    })
  }
  return [...table.values()]
    .sort((a, b) => b.score - a.score)
    .map((entry) => ({
      chunk: entry.chunk,
      docTitle: '',
      score: entry.score,
      ranks: {
        ...(entry.ranks['keyword'] === undefined ? {} : { keyword: entry.ranks['keyword'] }),
        ...(entry.ranks['vector'] === undefined ? {} : { vector: entry.ranks['vector'] }),
        ...(entry.ranks['title'] === undefined ? {} : { title: entry.ranks['title'] }),
      },
    }))
}

/**
 * 粗粒度相似度（用于 MMR 判重）。
 *
 * 用**字符二元组 Jaccard** 而不是向量余弦：向量可能没有，
 * 而字符二元组对中文近重复非常敏感（同一段话改几个字仍然高度重合）。
 */
function similarity(a: string, b: string): number {
  const grams = (text: string): Set<string> => {
    const set = new Set<string>()
    for (let i = 0; i + 1 < text.length; i += 1) set.add(text.slice(i, i + 2))
    return set
  }
  const setA = grams(a)
  const setB = grams(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let shared = 0
  for (const gram of setA) if (setB.has(gram)) shared += 1
  return shared / (setA.size + setB.size - shared)
}

/** MMR 选段：相关性高且彼此不像。 */
function mmr(
  candidates: readonly KnowledgeHit[],
  lambda: number,
  topK: number,
): { picked: KnowledgeHit[]; rejected: { chunkId: string; why: string }[] } {
  const picked: KnowledgeHit[] = []
  const rejected: { chunkId: string; why: string }[] = []
  const pool = [...candidates]
  const maxScore = pool[0]?.score ?? 1

  while (picked.length < topK && pool.length > 0) {
    let bestIndex = 0
    let bestValue = -Infinity
    pool.forEach((candidate, index) => {
      // 相关性用归一化分数，避免和相似度（0-1）尺度不一致
      const relevance = maxScore === 0 ? 0 : candidate.score / maxScore
      const maxSim = picked.reduce(
        (acc, chosen) => Math.max(acc, similarity(candidate.chunk.text, chosen.chunk.text)),
        0,
      )
      const value = lambda * relevance - (1 - lambda) * maxSim
      if (value > bestValue) {
        bestValue = value
        bestIndex = index
      }
    })
    const winner = pool.splice(bestIndex, 1)[0]
    if (winner === undefined) break
    // 与已选段太像的，直接记进 rejected（面板可解释"为什么少了一段"）
    const tooSimilar = picked.find((chosen) => similarity(winner.chunk.text, chosen.chunk.text) > 0.8)
    if (tooSimilar !== undefined) {
      rejected.push({
        chunkId: winner.chunk.chunkId,
        why: `与 ${tooSimilar.chunk.chunkId} 高度重复（字符重合 > 80%）`,
      })
      continue
    }
    picked.push(winner)
  }
  for (const rest of pool) {
    rejected.push({ chunkId: rest.chunk.chunkId, why: '超出 topK 名额' })
  }
  return { picked, rejected }
}

/* ── 分数修正（2026-12 · A1a） ──────────────────────────────────────────── */

/** 总结质量折扣：降级总结的内容常常只是元数据，不该和完整字幕平起平坐。 */
const QUALITY_FACTOR: Readonly<Record<'high' | 'medium' | 'fallback', number>> = {  high: 1,
  medium: 0.85,
  fallback: 0.6,
}

function memoryFactor(doc: KnowledgeDocMeta, tier: KnowledgeTier, nowMs?: number): number {
  if (tier === 'world' || tier === 'skill' || doc.category === 'manual') return 1
  const { retention } = computeMemoryRetention({
    ...doc, createdAt: doc.createdAt ?? doc.addedAt ?? doc.archivedAt ?? '',
  }, nowMs)
  return 0.7 + 0.3 * retention
}

/**
 * 语境加成。
 *
 * ```
 * 「她想起了什么」  → 经历类内容更该浮上来（她主动回忆时想起看过的视频，很自然）
 * 「她缺什么本事」  → 人物知识更该浮上来（被问到不会的东西时才想起来学过什么）
 * ```
 * 其余情况 1.0：不传 context 时分数逐位不变。
 */
function contextBoost(doc: KnowledgeDocMeta, tier: KnowledgeTier, trigger: string | undefined): number {
  if (trigger === undefined) return 1
  if (trigger === 'recall') return isExperience(doc.category) ? 1.15 : 1
  if (trigger === 'persona-gap') return tier === 'skill' ? 1.15 : 1
  return 1
}

const EXPERIENCE_CATEGORIES = ['video', 'article', 'research', 'novel', 'note'] as const

function isExperience(category: KnowledgeDocMeta['category']): boolean {
  return category !== undefined && (EXPERIENCE_CATEGORIES as readonly string[]).includes(category)
}

/**
 * 按知识等级加权（2026-11-09），并在 v2 字段存在时叠加质量/新鲜度/语境修正。
 *
 * 用户的原话：「一个现代的程序员可能突然忘记 C 语言怎么写（红色），
 * 或者忘记自己阅读过的一本书或者番剧的内容（绿色），但一定记得
 * 现代社会的常识（黑色）」。
 *
 * 这里用**乘法**而不是排序：排序会让 world 永远霸占预算，
 * skill 和 misc 一条都挤不进去（和 `PORTRAIT_BUDGET` 死锁同一个毛病）。
 * 乘法保证「同等相关时 world 在前」，但高相关的 misc 仍能压过低相关的 world。
 *
 * 权重来自 `knowledge-tier.ts`：world 1.0 / skill 0.72 / misc 0.45。
 *
 */
function boostByTierAndQuality(hits: KnowledgeHit[], input: RetrieveInput): KnowledgeHit[] {
  const tierOfDoc = new Map<string, KnowledgeTier>()
  const metaOfDoc = new Map<string, KnowledgeDocMeta>()
  for (const doc of input.docs) {
    tierOfDoc.set(doc.docId, normalizeTier(doc.tier))
    metaOfDoc.set(doc.docId, doc)
  }
  const trigger = input.context?.trigger
  const nowMs = input.context?.nowMs ?? Date.now()
  const phrase = input.query.trim().toLowerCase()
  const boosted = hits.map((hit) => {
    const docId = hit.chunk.docId
    const tier = tierOfDoc.get(docId) ?? 'misc'
    const meta = metaOfDoc.get(docId)
    let factor = tierFactor(tier)
    if (meta !== undefined) {
      const quality = meta.summaryQuality === undefined ? 1 : QUALITY_FACTOR[meta.summaryQuality]
      factor *= quality * memoryFactor(meta, tier, nowMs) * contextBoost(meta, tier, trigger)
    }
    // RRF compresses keyword score differences. Preserve a literal match against the maximum retention penalty.
    if (phrase.length >= 2 && hit.chunk.text.toLowerCase().includes(phrase)) factor *= 1.35
    return { ...hit, score: hit.score * factor }
  })
  boosted.sort((a, b) => b.score - a.score)
  return boosted
}

/* ── 主入口 ─────────────────────────────────────────────────────────────── */

export interface RetrieveInput {
  readonly query: string
  readonly chunks: readonly KnowledgeChunk[]
  readonly docs: readonly KnowledgeDocMeta[]
  readonly options?: RetrieveOptions
  /**
   * 可选的向量召回结果（外部算好传进来）。
   *
   * 不进这里做 embedding 是刻意的：这个函数要保持**同步纯函数**，
   * 好测、好在任何地方复用。embedding 是异步 IO，放在调用的那一侧。
   */
  readonly vectorScores?: ReadonlyMap<string, number>
  /** 本轮语境（2026-12 · A1a）。缺省时分数与加这个参数之前完全一致。 */
  readonly context?: RetrieveContext
}

export function retrieveKnowledge(input: RetrieveInput): RetrieveResult {
  const opts = { ...DEFAULTS, ...input.options }

  // 只保留启用文档的段
  const requested = input.options?.docIds === undefined ? undefined : new Set(input.options.docIds)
  const eligibleDocs = input.docs.filter((doc) => doc.enabled && (requested === undefined || requested.has(doc.docId)))
  const namedDocs = eligibleDocs.filter((doc) => referencesDocumentTitle(input.query, doc.title))
  const enabledDocIds = new Set((namedDocs.length > 0 ? namedDocs : eligibleDocs).map((doc) => doc.docId))
  const docTitles = new Map(input.docs.map((doc) => [doc.docId, doc.title]))
  const pool = input.chunks.filter((chunk) => enabledDocIds.has(chunk.docId))

  if (pool.length === 0) {
    return {
      hits: [],
      totalChars: 0,
      truncated: false,
      skipped: [],
      routes: { keyword: false, vector: false, title: false },
    }
  }

  // ① 关键词路（永远可用）
  const keyword = keywordRank(input.query, pool).filter((item) =>
    hasStrongHit(input.query, item.chunk.text),
  )

  // ② 标题路（永远可用）
  const title = titleRank(input.query, pool, docTitles)

  // ③ 向量路（外部给了才算跑过）
  const vector: { chunk: KnowledgeChunk }[] = []
  if (input.vectorScores !== undefined) {
    for (const chunk of pool) {
      const score = input.vectorScores.get(chunk.chunkId)
      if (score !== undefined && score > 0) vector.push({ chunk })
    }
    vector.sort(
      (a, b) => (input.vectorScores?.get(b.chunk.chunkId) ?? 0) - (input.vectorScores?.get(a.chunk.chunkId) ?? 0),
    )
  }

  const fused = boostByTierAndQuality(fuse(
    [
      { name: 'keyword', ranked: keyword },
      { name: 'vector', ranked: vector },
      { name: 'title', ranked: title },
    ],
    opts.rrfK,
  ).map((hit) => ({ ...hit, docTitle: docTitles.get(hit.chunk.docId) ?? hit.chunk.docId })), input)

  if (fused.length === 0) {
    return {
      hits: [],
      totalChars: 0,
      truncated: false,
      skipped: [],
      routes: { keyword: keyword.length > 0, vector: vector.length > 0, title: title.length > 0 },
    }
  }

  const { picked, rejected } = mmr(fused, opts.mmrLambda, opts.topK)

  // 预算裁剪：按分数从高到低塞，装不下就停
  const hits: KnowledgeHit[] = []
  const skipped: { chunkId: string; why: string }[] = [...rejected]
  let totalChars = 0
  let truncated = false
  for (const hit of picked) {
    if (totalChars + hit.chunk.charCount > opts.budgetChars) {
      skipped.push({
        chunkId: hit.chunk.chunkId,
        why: `预算不足（已用 ${String(totalChars)} / ${String(opts.budgetChars)} 字）`,
      })
      truncated = true
      continue
    }
    hits.push(hit)
    totalChars += hit.chunk.charCount
  }

  return {
    hits,
    totalChars,
    truncated,
    skipped,
    routes: { keyword: keyword.length > 0, vector: vector.length > 0, title: title.length > 0 },
  }
}
