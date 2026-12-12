/**
 * 自学习工具（2026-11-09）。
 *
 * ## 用户的设计
 *
 * 原话：「设计成 Bot 读到人设知道自己是一个程序员，所以会调用搜索工具
 * 了解程序员怎么做应该怎么做应该会什么之类的，然后自己慢慢补全相关知识」。
 *
 * 这是一个完整的自主闭环：
 * ```
 * ① 她从系统提示里读到「我是古籍修复师」
 * ② 意识到「我对修复的了解不够」           ← 人设给了缺口
 * ③ 用宿主提供的 web_search 去找            ← 宿主的工具，不是我们的
 * ④ 把找到的东西提炼成一条知识              ← 我们的工具
 * ⑤ 存进红色（skill），慢慢补全
 * ```
 * 第 ③ 步不需要我们做 —— DSH 已经有搜索工具。我们只需要提供第 ④ 步：
 * **一个让她往知识库里写的工具**。
 *
 * ## 三条硬约束
 *
 * ```
 * 只能写 skill / misc     不能写 world —— 世界观是基座，由人填
 * 不能删任何东西          删是人的权力，不是她的
 * 必须能追溯到来源        每条记下来源 URL，避免她"学到"凭空捏造的东西
 * ```
 *
 * 第 3 条是防幻觉的关键：模型自己总结的知识很容易夹带私货。
 * 强制要求 `source`（一个具体的 URL 或书名）能让"她学了什么"可审计，
 * 也让用户在书架详情里点开就知道这条是哪来的。
 *
 * ## 为什么要去重
 *
 * 同一个问题她可能反复学。没有去重的话，聊一个月能攒出几十条
 * 「Python 的列表是可变的」。所以写入前先用标题做一次粗查 ——
 * 有高度相似的就不写，返回"已经会了"。
 */

import { createHash } from 'node:crypto'

/** 她能写的等级。`world` 被刻意排除。 */
export const LEARNABLE_TIERS = ['skill', 'misc'] as const
export type LearnableTier = (typeof LEARNABLE_TIERS)[number]

/** 一条想学的知识。 */
export interface LearnRequest {
  /** 标题。会做去重比对。 */
  readonly title: string
  /** 正文。一段话讲清一件事。 */
  readonly body: string
  /** 触发词。用户提到这些词时这条会被检索出来。 */
  readonly triggers: readonly string[]
  /** 等级。只能是 `skill`（职业技能）或 `misc`（闲杂）。 */
  readonly tier: LearnableTier
  /**
   * 来源。
   *
   * **必填** —— 一个具体的 URL、书名、或「据她自己推演」。
   * 这一栏是防幻觉的把手：模型总结的东西很容易夹带私货，
   * 强迫它写出处能让用户在书架里一眼看出这条可不可信。
   */
  readonly source: string
}

/** 学习结果。 */
export type LearnOutcome =
  | { readonly ok: true; readonly docId: string; readonly deduped: false }
  /** 已经会了（标题高度相似），没重复写。 */
  | { readonly ok: true; readonly docId?: string; readonly deduped: true; readonly reason: string }
  | { readonly ok: false; readonly reason: string }

/** 一条已有知识的摘要（去重用）。 */
export interface ExistingKnowledge {
  readonly docId: string
  readonly title: string
  readonly tier?: 'world' | 'skill' | 'misc'
}

/**
 * 校验一条学习请求。
 *
 * 返回 `undefined` 表示通过；返回字符串是拒绝原因（直接回给模型，
 * 它会自己改正 —— 模型对「为什么不行」比对人更敏感）。
 */
export function validateLearnRequest(input: unknown): string | undefined {
  if (typeof input !== 'object' || input === null) return '参数必须是对象'
  const record = input as Record<string, unknown>

  const title = record['title']
  if (typeof title !== 'string' || title.trim().length === 0) return 'title 不能为空'
  if (title.length > 80) return 'title 太长（上限 80 字）'

  const body = record['body']
  if (typeof body !== 'string' || body.trim().length < 10) return 'body 太短（至少 10 字，要讲清一件事）'
  if (body.length > 800) return 'body 太长（上限 800 字，一条只讲一件事）'

  const triggers = record['triggers']
  if (!Array.isArray(triggers)) return 'triggers 必须是数组'
  const words = triggers.filter((t): t is string => typeof t === 'string' && t.trim().length >= 2)
  if (words.length === 0) return 'triggers 至少要有一个不少于 2 字的词'
  if (words.length > 12) return 'triggers 最多 12 个'

  const tier = record['tier']
  if (tier !== 'skill' && tier !== 'misc') {
    /*
     * 这是最重要的一条拒绝理由 —— 要说清楚为什么。
     * 模型看到「世界观只能由人填」会自己换一个等级重试，
     * 而看到「不许写 world」只会反复试同一个值。
     */
    return 'tier 只能是 skill（技能）或 misc（闲杂）。世界观常识（world）由人设定，你不能改。'
  }

  const source = record['source']
  if (typeof source !== 'string' || source.trim().length === 0) {
    return 'source 不能为空 —— 写下这条是从哪来的（URL、书名），或者写「自行推演」'
  }
  if (source.length > 300) return 'source 太长'

  return undefined
}

/** 标题归一化（去重比对用）：去空格、标点、大小写。 */
export function normalizeTitle(title: string): string {
  return title
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .slice(0, 60)
}

/**
 * 判断两条标题是否"说的是同一件事"。
 *
 * 用**字符二元组重合度**而不是编辑距离：
 * ```
 * 「Python 的列表是可变的」
 * 「Python 列表可变性」
 * ```
 * 编辑距离会认为差很远（删了 5 个字），但二元组重合度很高。
 * 中文没有空格分词，二元组是最稳的粗判方式。
 */
export function titleSimilar(a: string, b: string): number {
  const na = normalizeTitle(a)
  const nb = normalizeTitle(b)
  if (na.length === 0 || nb.length === 0) return 0
  if (na === nb) return 1
  if (na.length < 2 || nb.length < 2) return na === nb ? 1 : 0

  const gramsOf = (text: string): Map<string, number> => {
    const out = new Map<string, number>()
    for (let i = 0; i + 2 <= text.length; i += 1) {
      const gram = text.slice(i, i + 2)
      out.set(gram, (out.get(gram) ?? 0) + 1)
    }
    return out
  }

  const ga = gramsOf(na)
  const gb = gramsOf(nb)
  let shared = 0
  let total = 0
  for (const [gram, count] of ga) {
    total += count
    const other = gb.get(gram)
    if (other !== undefined) shared += Math.min(count, other)
  }
  for (const count of gb.values()) total += count
  /* total 现在是两边之和，重合度按 Dice 系数算 */
  return total === 0 ? 0 : (2 * shared) / total
}

/** 判定"已经会了"的阈值。 */
export const DEDUPE_THRESHOLD = 0.72

/**
 * 检查是否已经会了这条知识。
 *
 * 只在 `misc` 里查重 —— 技能知识（`skill`）允许"同一个主题的多条细节"，
 * 比如「补纸要选薄一点的」和「补纸的颜色要浅一号」都该存在；
 * 而闲杂知识（`misc`）本来就是一本书一部番一条，重复了没有意义。
 */
export function findDuplicate(
  request: LearnRequest,
  existing: readonly ExistingKnowledge[],
): { readonly docId: string; readonly title: string; readonly similarity: number } | undefined {
  if (request.tier !== 'misc') return undefined
  let best: { docId: string; title: string; similarity: number } | undefined
  for (const doc of existing) {
    if (doc.tier !== 'misc') continue
    const similarity = titleSimilar(request.title, doc.title)
    if (similarity >= DEDUPE_THRESHOLD && (best === undefined || similarity > best.similarity)) {
      best = { docId: doc.docId, title: doc.title, similarity }
    }
  }
  return best
}

/** 从标题生成稳定的 docId —— 同一条知识重复学不会产生两份。 */
export function docIdOf(request: LearnRequest): string {
  const hash = createHash('sha1').update(normalizeTitle(request.title)).digest('hex').slice(0, 10)
  return `learn-${hash}`
}

/**
 * 把一条知识渲染成知识库文档的正文。
 *
 * 标题用 `## ` 起头 —— `chunkDocument` 认得它，会把这一条切成独立段，
 * 而不是和相邻内容粘在一起。
 */
export function renderLearnBody(request: LearnRequest): string {
  return `## ${request.title}\n\n${request.body}\n\n（来源：${request.source}）`
}

/** 缺口的表达（给系统提示用）。 */
export interface KnowledgeGap {
  /** 缺的领域，如「编程」。 */
  readonly domain: string
  /** 一句能直接塞进 prompt 的提示。 */
  readonly hint: string
}

/**
 * 按职业判断知识缺口。
 *
 * 用户的原话：「Bot 读到人设知道自己是一个程序员，所以会调用搜索工具
 * 了解程序员怎么做」。这段就是让她"意识到自己缺什么"的地方 ——
 * 不是硬编码一份"程序员该会什么"的清单（那样等于又做了一遍职业知识包），
 * 而是给一句**引导她自己去找**的话。
 *
 * 返回 `undefined` 表示没有明显缺口，不要打扰她。
 */
export function gapOf(occupation: string, knownDomains: readonly string[]): KnowledgeGap | undefined {
  const title = occupation.trim()
  if (title.length === 0) return undefined

  /*
   * 已经有这个方向的知识就不提 —— 免得她反复"意识到"同一个缺口。
   * 用「职业名里的任意两字片段出现在已知领域里」判断，
   * 和 `planPacks` 的 `termsOf` 是同一套思路。
   */
  for (let size = 4; size >= 2; size -= 2) {
    for (let i = 0; i + size <= title.length; i += 1) {
      const fragment = title.slice(i, i + size)
      if (knownDomains.some((domain) => domain.includes(fragment))) return undefined
    }
  }

  return {
    domain: title,
    hint:
      `你现在的职业是「${title}」，但知识库里还没有这方面的东西。` +
      `如果你想聊得更像个真的${title}，可以用搜索工具查一下这行当的基本常识，` +
      `然后用 knowledge_learn 把要点记下来（等级选 skill）。不用一次学完，慢慢补。`,
  }
}
