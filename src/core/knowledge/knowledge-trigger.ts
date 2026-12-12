/**
 * 知识库 · 触发判定（**纯函数，不碰 IO**）。
 *
 * 这个文件只回答一个问题：**这一轮要不要去查知识库。**
 *
 * ## 为什么这是最容易被做坏的一环
 *
 * 每轮都检索的代价是三重：
 * ```
 * ① 延迟      embedding + 向量搜索，每轮多几十到几百毫秒
 * ② 污染      无关段落挤占上下文，她会张口就是"根据资料显示"
 * ③ 人格漂移  长期被资料话语覆盖，说话越来越像文档
 * ```
 * 但反过来，漏检索的代价只有一次："她答不上来"。
 * **所以判据要偏保守 —— 宁可漏，不可滥。**
 *
 * ## 五种触发 + 五种不触发
 *
 * ```
 * 触发   explicit-reference   明确指代（"那个文件""书里""第几章"）
 *        trigger-word         命中段落关键词（廉价，只做字符串包含）
 *        recall               回忆式提问（"你之前说过""你提过的那本"）
 *        persona-gap          人设里声明"不懂"的话题被问到
 *        manual               手动触发（面板上的"检索测试"）
 *
 * 不触发 casual               纯寒暄（晚安/在吗/早）
 *        emotion              纯情绪（累了/抱抱/难受）
 *        current-state        当前状态（在干嘛/吃了吗）—— 这查的是生活状态，不是知识库
 *        too-short            太短且没有指代词
 *        same-topic           上一轮刚查过且话题没变（沿用缓存）
 * ```
 */

export type KnowledgeTrigger =
  | 'explicit-reference'
  | 'trigger-word'
  | 'recall'
  | 'persona-gap'
  | 'manual'

export type KnowledgeSkipReason =
  | 'casual'
  | 'emotion'
  | 'current-state'
  | 'too-short'
  | 'same-topic'
  | 'no-signal'
  | 'disabled'

export interface TriggerInput {
  /** 用户这一轮说的话。 */
  readonly message: string
  /** 知识库所有段的触发词（扁平的词表即可，判定只做包含检查）。 */
  readonly vocabulary: readonly string[]
  /** 启用文档的标题，供明确点名检索。 */
  readonly documentTitles?: readonly string[]
  /** 人设里声明「不懂」的话题（`knowledgeBoundary.unknown`）。 */
  readonly personaGaps?: readonly string[]
  /** 上一轮检索用的查询（用于「话题没变」判定）。 */
  readonly lastQuery?: string
  /** 上一轮检索到现在过了多久（毫秒）。 */
  readonly lastQueryAgeMs?: number
  /** 缓存有效期，默认 5 分钟。 */
  readonly cacheTtlMs?: number
  /** 全局开关（面板上的「启用知识库」）。 */
  readonly enabled?: boolean
}

export type TriggerVerdict =
  | {
      readonly kind: 'retrieve'
      readonly trigger: KnowledgeTrigger
      /** 给检索用的查询串（可能和原消息不同，见 `recall` 的处理）。 */
      readonly query: string
      readonly because: string
    }
  | {
      readonly kind: 'skip'
      readonly reason: KnowledgeSkipReason
      readonly because: string
    }

/** 明确指代：出现这些词就一定要查。 */
const EXPLICIT_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /(那个|这份|那份|这个)(文档|文件|资料|书|材料|手册)/, label: '指代某份资料' },
  { pattern: /(文档|文件|资料|书|手册|材料)(里|中|上)(?:怎么|如何)?(说|写|提|讲)/, label: '问资料里写了什么' },
  { pattern: /第\s*[一二三四五六七八九十百\d]+\s*[章节页卷部回]/, label: '指到具体章节' },
  { pattern: /(查一下|查查|翻一下|翻翻|找一下|找找)(资料|文档|书)/, label: '要求去查' },
  { pattern: /(书|文档|资料)(上|里)(有没有|写了没)/, label: '问有没有写' },
]

/** 短标题只在整句查询时匹配，避免通用词意外缩小检索范围。 */
export function referencesDocumentTitle(query: string, title: string): boolean {
  const text = query.normalize('NFKC').trim().toLowerCase()
  const name = title.normalize('NFKC').trim().toLowerCase()
  return name.length >= 2 && (text === name || (name.length >= 4 && text.includes(name)))
}

/**
 * 短句里的裸指代：只要提到「书里」「资料中」这类词就算。
 *
 * **为什么单独一条**：`书里呢` 只有三个字，上面那些模式全都要求后面跟
 * 「说/写/提/讲」，匹配不上。而"提到资料名 + 极短"在对话里几乎只可能是追问资料内容。
 *
 * **为什么限长度 ≤ 10**：不加限制的话「我在书里夹了张纸条」也会命中。
 * 句子一长，"书里"就更可能是在描述场景而不是在指代资料。
 */
const SHORT_REFERENCE = /(文档|文件|资料|书|手册|材料)(里|中|上)/
const SHORT_REFERENCE_MAX = 10

/** 回忆式提问。 */
const RECALL_PATTERNS: readonly { readonly pattern: RegExp; readonly label: string }[] = [
  { pattern: /(你|妳)(之前|上次|以前|刚才)(说|提|讲)过/, label: '问她之前说过什么' },
  { pattern: /(我|俺)(之前|上次|以前)(说|提|讲)过/, label: '问用户之前说过什么' },
  { pattern: /(还记得|记不记得|忘了没)/, label: '问她记不记得' },
]

/** 纯寒暄：这些一律不查。 */
const CASUAL_PATTERNS: readonly RegExp[] = [
  /^(在吗|在么|在不在|在吗？|在\?)[。.!?！？]*$/,
  /^(晚安|早安|午安|早|早啊|晚上好|中午好|下午好)[。.!?！？~～]*$/,
  /^(哈+|嘿+|hi|hello|嗨)[。.!?！？~～]*$/i,
  /^(拜拜|再见|睡了|去睡了|我睡了)[。.!?！？~～]*$/,
  /^(好|嗯|哦|噢|ok|好的|行|收到)[。.!?！？~～]*$/i,
]

/** 纯情绪：不查。 */
const EMOTION_PATTERNS: readonly RegExp[] = [
  /(累了|好累|困了|难受|想哭|不开心|烦|郁闷|emo|崩溃|难受死)/,
  /(抱抱|抱一下|摸摸|亲亲|贴贴|安慰)/,
  /^(呜呜+|啊啊+|唉+|哎+)[。.!?！？~～]*$/,
]

/** 当前状态：这查的是生活状态，不是知识库。 */
const CURRENT_STATE_PATTERNS: readonly RegExp[] = [
  /(在干嘛|在做什么|在干什么|干嘛呢|干什么呢|忙什么)/,
  /(吃了吗|吃饭了没|吃过了吗|饿不饿)/,
  /(睡了吗|睡了没|醒了吗|起床了吗)/,
  /(今天|现在)(怎么样|如何|过得)/,
]

/**
 * 判定这一轮要不要查知识库。
 *
 * **优先级是刻意的**：不触发的判据全部排在触发之前。
 * 理由：误触发一次（多查一次）表现为"她答得有点像查资料"，
 * 而误跳过（该查没查）表现为"她说不知道"。前者伤害小但会让**每一轮**都怪，
 * 后者只在这一轮遗憾。所以先排除噪声，再找信号。
 */
export function judgeKnowledgeTrigger(input: TriggerInput): TriggerVerdict {
  if (input.enabled === false) {
    return { kind: 'skip', reason: 'disabled', because: '知识库已关闭' }
  }

  const raw = input.message.trim()
  const compact = raw.replace(/\s+/g, '')
  if (compact.length === 0) {
    return { kind: 'skip', reason: 'no-signal', because: '空消息' }
  }

  // ── 先排除噪声 ──────────────────────────────────────────────────────────

  if (CASUAL_PATTERNS.some((pattern) => pattern.test(compact))) {
    return { kind: 'skip', reason: 'casual', because: `纯寒暄（「${compact.slice(0, 12)}」），不值得翻书` }
  }

  if (EMOTION_PATTERNS.some((pattern) => pattern.test(compact))) {
    return { kind: 'skip', reason: 'emotion', because: '纯情绪表达，翻书解决不了' }
  }

  if (CURRENT_STATE_PATTERNS.some((pattern) => pattern.test(compact))) {
    return {
      kind: 'skip',
      reason: 'current-state',
      because: '问的是当下状态 —— 这该查生活账本，不是知识库',
    }
  }

  // 明确指代凌驾于"太短"之上（"书里呢？"只有四个字，但必须查）
  const explicit = EXPLICIT_PATTERNS.find((item) => item.pattern.test(raw))
  const shortReference =
    compact.length <= SHORT_REFERENCE_MAX && SHORT_REFERENCE.test(compact)
      ? { pattern: SHORT_REFERENCE, label: '短句里提到资料' }
      : undefined
  const namedTitle = input.documentTitles?.some((title) => referencesDocumentTitle(raw, title)) === true
  if (compact.length < 4 && explicit === undefined && shortReference === undefined && !namedTitle) {
    return { kind: 'skip', reason: 'too-short', because: `太短（${String(compact.length)} 字）且没有指代词` }
  }

  // ── 找信号（按强度排） ──────────────────────────────────────────────────

  const reference = explicit ?? shortReference
  if (reference !== undefined || namedTitle) {
    return {
      kind: 'retrieve',
      trigger: 'explicit-reference',
      query: raw,
      because: `明确指代：${reference?.label ?? '点名已启用的资料'}`,
    }
  }

  const recall = RECALL_PATTERNS.find((item) => item.pattern.test(raw))
  if (recall !== undefined) {
    return {
      kind: 'retrieve',
      trigger: 'recall',
      query: raw,
      because: `回忆式提问：${recall.label}`,
    }
  }

  // 话题没变 + 缓存还新 → 沿用上一轮结果，不重复检索
  const ttl = input.cacheTtlMs ?? 5 * 60 * 1000
  if (
    input.lastQuery !== undefined &&
    input.lastQueryAgeMs !== undefined &&
    input.lastQueryAgeMs < ttl
  ) {
    const similarity = bigramOverlap(input.lastQuery, raw)
    if (similarity >= 0.5) {
      return {
        kind: 'skip',
        reason: 'same-topic',
        because: `和上一轮（${String(Math.round(input.lastQueryAgeMs / 1000))} 秒前）是同一话题（重合 ${String(Math.round(similarity * 100))}%），沿用上次结果`,
      }
    }
  }

  // 命中段落关键词（廉价：只做字符串包含）
  const hits = input.vocabulary.filter((word) => word.length >= 2 && raw.includes(word))
  if (hits.length > 0) {
    return {
      kind: 'retrieve',
      trigger: 'trigger-word',
      query: raw,
      because: `命中资料关键词：${hits.slice(0, 4).join('、')}`,
    }
  }

  /**
   * 人设声明「不懂」的话题被问到。
   *
   * ── 2026-11-08 修复：整串匹配永远不命中 ──────────────────────────────────
   *
   * 原来写的是 `raw.includes(topic)`，而 `topic` 是人设里的**领域名**：
   *   「编程与软件设置」「当代游戏与电竞」「金融与投资」…
   *
   * 用户不会原样说"编程与软件设置"，他会说"这个 bug 怎么改"、"帮我看看代码"。
   * 于是 `includes` 恒为 false —— 这条触发策略**等于没接**，
   * 而它本该是"她诚实承认不懂"的入口。
   *
   * 修法：把领域名切成**核心词**再匹配。
   *   · 先按连接词拆（`与` `和` `、` `/`）；
   *   · 每段 ≥2 字才保留（"编程""软件设置""游戏""电竞"…）；
   *   · 命中任一核心词就算命中该领域。
   *
   * 为什么不用分词库：这里只需要"够用"，不追求语言学精度。
   * 拆出来的词宁可粗糙，也不要因为引一个大依赖让核心层变重
   * （`src/core/` 是平台无关层，不引外部 NLP 库）。
   */
  const gaps = input.personaGaps ?? []
  /**
   * 把领域名切成"用户真会说出口"的词。
   *
   * 领域名是**书面语**，用户说的是**口语**：
   *   「当代游戏与电竞」→ 用户说"游戏"
   *   「流行音乐与榜单」→ 用户说"音乐"
   *
   * 所以拆三层：
   *   ① 按连接词拆（与/和/、//）→ 得到"当代游戏""流行音乐"这类带修饰的短语；
   *   ② 每个短语再取**尾部 2-4 字**作为核心名词（中文复合词的中心语在后）；
   *   ③ 长领域名（≥6 字且无连接词）额外切出中间片段
   *      （「网络流行语的具体含义」→「流行语」）。
   *
   * 为什么不用分词库：`src/core/` 是平台无关层，不引外部 NLP 依赖。
   * 这里要的是"够用"，不追求语言学精度 —— 多一个粗糙的词，
   * 代价只是偶尔多查一次资料；少一个该命中的词，代价是"她装懂"。
   * 两害相权，宁可多拆。
   */
  const coreWordsOf = (topic: string): string[] => {
    const segments = topic
      .split(/[与和、/／,，·]+/u)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2)
    const words = new Set<string>()
    for (const segment of segments) {
      words.add(segment)
      // 长复合词取尾部（中心语在后）：「当代游戏」→「游戏」、「流行音乐」→「音乐」
      if (segment.length >= 4) words.add(segment.slice(-2))
      if (segment.length >= 6) words.add(segment.slice(-4))
      // 无连接词的长领域名：取中间片段（「网络流行语的具体含义」→「流行语」）
      if (segments.length === 1 && segment.length >= 6) {
        words.add(segment.slice(-5, -3))
        words.add(segment.slice(-4, -2))
      }
    }
    return [...words].filter((word) => word.length >= 2)
  }
  const gapHits = gaps.filter((topic) => {
    if (topic.length < 2) return false
    // 整串命中（用户真的说了完整领域名）
    if (raw.includes(topic)) return true
    // 核心词命中（更常见的情况）
    return coreWordsOf(topic).some((word) => raw.includes(word))
  })
  if (gapHits.length > 0) {
    return {
      kind: 'retrieve',
      trigger: 'persona-gap',
      query: raw,
      because: `问到了人设里标明「她不懂」的话题：${gapHits.slice(0, 3).join('、')}`,
    }
  }

  return {
    kind: 'skip',
    reason: 'no-signal',
    because: '没有指代、没命中关键词、也不在人设的知识缺口里',
  }
}

/** 字符二元组重合率（用于「话题没变」判定）。 */
function bigramOverlap(a: string, b: string): number {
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
  return shared / Math.min(setA.size, setB.size)
}

/**
 * 从段落里汇总出一张扁平词表（供 `trigger-word` 用）。
 *
 * **只取已经抽好的 `triggers`**，不重新扫正文 —— 判定要廉价。
 * 上限 400 个词：再多的话字符串包含检查会开始有可感延迟，
 * 而 400 个来自真实资料的关键词已经足够覆盖常见话题。
 */
export function buildVocabulary(
  chunks: readonly { readonly triggers: readonly string[] }[],
  limit = 400,
): readonly string[] {
  const counts = new Map<string, number>()
  for (const chunk of chunks) {
    for (const word of chunk.triggers) {
      if (word.length < 2) continue
      counts.set(word, (counts.get(word) ?? 0) + 1)
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([word]) => word)
}
