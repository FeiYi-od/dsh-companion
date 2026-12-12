/**
 * 回复合成（本地规则，**不调 LLM**）
 *
 * 目标不是"聪明"，是**看起来在生活**：她说的每句话都由她此刻的状态决定
 * （几点、在哪、累不累、刚才听你说过什么），而不是随机挑一句。
 *
 * 四条规则（顺序即优先级）：
 *   1. 深夜 + 精力低 → 承认自己不在状态（"我在，但不一定秒回"）
 *   2. 正在某个活动里 → 说手上在做什么（读 `body.placeName` / `activityTitle`）
 *   3. 记忆里有相关的一句 → 把它接上（"你之前说过……"）——**只引用真实记忆，不编**
 *   4. 都没有 → 兜底「我在」
 *
 * 为什么不调模型：这一步是同步的、每条消息都要走的；让它先稳，
 * 后面再把措辞交给模型改写（内核仍是这四条）。
 */

/** 一条可用于接话的记忆。 */
export interface ReplyMemoryHint {
  readonly content: string
  /** 相似度/相关度 0–1；调用方给（本地召回或关键词命中）。 */
  readonly score?: number
}

/** 合成输入（全部来自真实状态，不许调用方瞎填）。 */
export interface ComposeReplyInput {
  /** 对方说的话（原文，用来做关键词命中）。 */
  readonly message: string
  /** 世界本地小时 0–23（**用世界时钟，不是真实时间**）。 */
  readonly localHour: number
  readonly body: {
    readonly energy: number
    /** 她在哪（人话），例如「修复室」。 */
    readonly placeName?: string
    /** 手上有活时的活动名。 */
    readonly activityTitle?: string
    readonly activityState?: string
  }
  /** 召回结果（可为空；空就说明确实没想起什么）。 */
  readonly memories?: readonly ReplyMemoryHint[]
}

/** 合成结果。 */
export interface ComposedReply {
  readonly text: string
  /** 用了哪条规则（日志/面板/测试都要能看出"为什么这么说"）。 */
  readonly intent: 'late-night' | 'busy' | 'memory' | 'fallback'
}

/** 从一段记忆里抽出可以接话的短句（去句末标点；超过 24 字截断，避免复述整句）。 */
function tidy(content: string): string {
  const stripped = content.trim().replace(/[。！？!?.]+$/u, '')
  const chars = [...stripped]
  return chars.length <= 24 ? stripped : `${chars.slice(0, 24).join('')}…`
}

/**
 * 不参与匹配的通用词。
 *
 * 为什么需要：改成"任意子串命中"之后，`用户说`/`他`/`的` 这类词会疯狂误命中——
 * 记忆几乎都以"用户说"开头，等于把规则退回"永远命中"。
 */
const STOPWORDS: ReadonlySet<string> = new Set([
  '用户', '他说', '她说', '我说', '听说', '喜欢', '不要', '可以', '需要',
  '这个', '那个', '什么', '怎么', '因为', '所以', '但是', '还是', '就是',
  '一下', '一点', '一样', '时候', '现在', '今天', '昨天', '明天', '自己',
  '我们', '你们', '他们', '她们', '感觉', '觉得', '知道', '记得',
])

/** 单字也一律不参与（"的""了""他"会命中一切）。 */
const MIN_GRAM = 2
const MAX_GRAM = 4

/**
 * 记忆与这句话是否相关。
 *
 * **不是比开头**：早期实现只拿 `memoryText` 的前 N 个字去比，于是
 * 记忆「用户说他喜欢无糖乌龙茶」在对方说「乌龙茶」时**不命中**，说「用户」时反而命中——
 * 真实对话里没人会复述记忆的开头，所以看起来像"她明明记着却装不记得"。
 *
 * 现在改成：把记忆切成 2–4 字的连续子串，任一出现在对方的话里就算相关；
 * 但**通用词（停用词）不参与**，且整条记忆全是停用词时算不命中（宁可不说，不许编）。
 */
/** 命中片段两侧各留几个字，做成"引用一小截"而不是整句复述。 */
const EXCERPT_PAD = 4

/**
 * 从记忆里摘一小段来引用。
 *
 * 为什么不整句念：真实聊天里没人会把对方说过的话复述一遍（那是念稿）。
 * 这里取"与这句话真正对上的那几个字 + 两侧各 4 字"，最多 20 字。
 */
export function excerpt(memoryText: string, message: string): string {
  const text = memoryText.trim().replace(/[。！？!?.]+$/u, '')
  const chars = [...text]
  const haystack = message.trim()
  for (let size = MAX_GRAM; size >= MIN_GRAM; size -= 1) {
    for (let start = 0; start + size <= chars.length; start += 1) {
      const gram = chars.slice(start, start + size).join('')
      if (STOPWORDS.has(gram) || !haystack.includes(gram)) continue
      const from = Math.max(0, start - EXCERPT_PAD)
      const to = Math.min(chars.length, start + size + EXCERPT_PAD)
      const piece = chars.slice(from, to).join('')
      return `${from > 0 ? '…' : ''}${piece}${to < chars.length ? '…' : ''}`
    }
  }
  return chars.length <= 20 ? text : `${chars.slice(0, 20).join('')}…`
}

export function mentions(message: string, memoryText: string): boolean {
  const text = tidy(memoryText)
  const haystack = message.trim()
  if (text.length < MIN_GRAM || haystack.length === 0) return false
  const chars = [...text]
  for (let size = MAX_GRAM; size >= MIN_GRAM; size -= 1) {
    for (let start = 0; start + size <= chars.length; start += 1) {
      const gram = chars.slice(start, start + size).join('')
      if (STOPWORDS.has(gram)) continue
      if (!haystack.includes(gram)) continue
      return true
    }
  }
  return false
}

/**
 * 合成一句回复。
 *
 * 顺序固定：深夜 → 忙碌 → 记忆 → 兜底。**前面的规则命中就不再往后看**，
 * 否则会出现"这么晚还不睡……你之前说过喜欢无糖乌龙茶"这种两句拼一起的机器人味。
 */
export function composeReply(input: ComposeReplyInput): ComposedReply {
  const { localHour, body } = input

  // ① 深夜 + 精力低
  const isLateNight = localHour >= 23 || localHour < 6
  if (isLateNight && body.energy < 45) {
    return { text: '这么晚还不睡…我在，但不一定秒回。', intent: 'late-night' }
  }

  // ② 手上有活
  const busy = body.activityState === 'in-progress' || body.activityState === 'paused'
  if (busy && body.activityTitle !== undefined) {
    const place = body.placeName ?? '这边'
    return { text: `我在${place}，手上有活：${body.activityTitle}。等这做完再聊。`, intent: 'busy' }
  }

  // ③ 记忆接话：**只接真实存在的记忆**，且必须与这句话有关
  const hints = input.memories ?? []
  const hit = hints
    .filter((hint) => hint.content.trim().length > 0)
    .map((hint) => ({
      hint,
      // 词面命中，或调用方给的召回分足够高（说明本地召回已经判定相关）
      related: mentions(input.message, hint.content) || (hint.score ?? 0) >= 0.75,
    }))
    .sort((a, b) => (b.hint.score ?? 0) - (a.hint.score ?? 0))[0]
  if (hit !== undefined && hit.related) {
    const quoted = excerpt(hit.hint.content, input.message)
    return { text: `你说过${quoted}${quoted.endsWith('…') ? '' : '。'}今天又这样？`, intent: 'memory' }
  }

  // ④ 兜底：不硬找话题
  return { text: '我在。', intent: 'fallback' }
}
