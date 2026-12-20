/**
 * 知识库 · 切段与关键词抽取（**纯函数，不碰 IO**）。
 *
 * 这个文件只做一件事：把一份文档切成可检索的段落，并给每段抽出触发词。
 * 不做向量、不做检索、不读文件 —— 那些在 `knowledge-retrieve.ts`。
 *
 * ## 为什么切段值得单独写一个文件
 *
 * 切段质量直接决定检索质量。固定窗口切（每 500 字硬切）会把一句话切两半，
 * 检索出来是半句，模型只能猜。所以这里的切法有四个针对性规则：
 *
 * ```
 * ① 优先按标题切（markdown 的 # / ##，纯文本的「第 N 章」「一、」）
 *    → 段落自带语义边界，检索出来是完整话题
 * ② 段落内按句子边界累积，目标 300-500 字
 *    → 不硬切，宁可一段长一点
 * ③ 过短的段（< 80 字）向前合并
 *    → 单独一句"见下页"没有检索价值
 * ④ 过长的段（> 800 字）在句子边界二次切
 *    → 防止一段吃掉整个预算
 * ```
 *
 * ## 为什么关键词要单独抽
 *
 * 触发判定要回答「这句话值不值得去翻书」。判断依据不能是向量相似度
 * （那要先算 embedding，等于已经检索了），必须是**廉价的关键词命中**。
 * 所以每段在入库时就抽好 `triggers`，判定时只做字符串包含检查。
 */

/** 一段切好的内容。 */
export interface KnowledgeChunk {
  readonly chunkId: string
  readonly docId: string
  /** 标题路径，例如 `['第 3 章', '补纸选配']`。没有标题的文档是空数组。 */
  readonly headingPath: readonly string[]
  readonly text: string
  readonly charCount: number
  /** 检索触发用的关键词（自动抽取）。 */
  readonly triggers: readonly string[]
  /** 在文档里的序号（0 开始）。 */
  readonly ordinal: number
}

export interface ChunkOptions {
  /** 目标段长（字）。 */
  readonly targetChars?: number
  /** 段长下限，低于它的段向前合并。 */
  readonly minChars?: number
  /** 段长上限，超过它在句子边界二次切。 */
  readonly maxChars?: number
}

const DEFAULT_OPTIONS: Required<ChunkOptions> = {
  targetChars: 420,
  /*
   * 合并阈值 **25 字**。
   *
   * 调过两次，每次都因为同一个原因：**中文段落比想象中短得多**。
   * ```
   * 80 字 → 一篇四章节样例只切出 3 块（整篇被合并）
   * 40 字 → 还是 3 块（真实段落 19-38 字，全部低于阈值）
   * 25 字 → 段落各自成块，只有「见下页」这种残句被合并
   * ```
   * 中文 25 字已经是完整一句话了。再往低调会把真正无意义的残句也留下来；
   * 往高调则整篇合并，检索时等于每次返回半篇，预算直接被吃光。
   */
  minChars: 25,
  maxChars: 800,
}

/* ── 标题识别 ───────────────────────────────────────────────────────────── */

/** markdown 标题：`# 一级` … `###### 六级`。 */
const MD_HEADING = /^(#{1,6})\s+(.+?)\s*#*$/

/**
 * 中文常见章节标题。
 *
 * 覆盖三类，都是中文文档里高频出现的：
 * ```
 * 第一章 / 第 3 节 / 第四节     —— 编号章节。**`第` 和数字之间允许空格**
 *                                  （「第 3 节」这种排版很常见，不留空格就认不出）
 * 一、二、三、                  —— 中文序号
 * 附录 / 后记 / 序 / 前言        —— 无编号的固定段
 * ```
 */
const CN_HEADING =
  /^(?:第\s*[一二三四五六七八九十百零〇\d]+\s*[章节篇卷部回]|[一二三四五六七八九十]+[、.．]|附录|后记|序[言章]?|前言|尾声|楔子)\s*.{0,40}$/

/** 一行是不是标题。 */
export function isHeading(line: string): boolean {
  const text = line.trim()
  if (text.length === 0 || text.length > 60) return false
  return MD_HEADING.test(text) || CN_HEADING.test(text)
}

/** 取标题文本（去掉 markdown 的 `#`）。 */
function headingText(line: string): string {
  const match = MD_HEADING.exec(line.trim())
  return match === null ? line.trim() : (match[2] ?? line.trim())
}

/* ── 句子切分 ───────────────────────────────────────────────────────────── */

/**
 * 按句末标点切句。
 *
 * **不切的情况**（切了就是半句）：
 * ```
 * 引号内（「…。」是一个整体）
 * 括号内（（…。）同理）
 * 单个省略号（"……" 之后常常还有半句）
 * ```
 *
 * ## 实现要点（踩过的坑）
 *
 * 第一版逐字符扫、遇引号增减深度，结果 `她说「我不去。你先走。」然后挂了电话。`
 * **一句都没切** —— 因为深度计数在字符流上很容易漏掉某种引号变体
 * （`「」『』` 与 `""` 与 `""` 混用时），一旦漏掉，深度就永远回不了 0，
 * 后面的句子全被当成"还在引号里"。
 *
 * 现在改成**先标记受保护区间、再在区间外切**：
 * ```
 * ① 用正则找出所有成对的引号/括号区间（配对失败的开引号忽略）
 * ② 只在区间外看句末标点
 * ③ 区间内的标点原样保留
 * ```
 * 配对失败时宁可少保护（多切一刀），也不要让整段失去切分点。
 */
export function splitSentences(text: string): readonly string[] {
  /** 受保护区间 [start, end)；end 是开区间。 */
  const protectedRanges: [number, number][] = []
  const pairs: readonly [string, string][] = [
    ['「', '」'],
    ['『', '』'],
    ['（', '）'],
    ['(', ')'],
    ['"', '"'], // 全角弯引号（前后同形，靠交替配对）
    ['“', '”'],
  ]
  for (const [open, close] of pairs) {
    if (open === close) {
      // 同形引号：成对交替
      const positions: number[] = []
      for (let i = 0; i < text.length; i += 1) if (text[i] === open) positions.push(i)
      for (let i = 0; i + 1 < positions.length; i += 2) {
        protectedRanges.push([positions[i] ?? 0, (positions[i + 1] ?? 0) + 1])
      }
      continue
    }
    // 异形引号：找最近的配对
    let searchFrom = 0
    for (;;) {
      const start = text.indexOf(open, searchFrom)
      if (start < 0) break
      const end = text.indexOf(close, start + 1)
      if (end < 0) break // 开引号没有配对 → 忽略这一对，宁可少保护
      protectedRanges.push([start, end + 1])
      searchFrom = end + 1
    }
  }

  const inProtected = (index: number): boolean =>
    protectedRanges.some(([start, end]) => index >= start && index < end)

  const out: string[] = []
  let buffer = ''
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] ?? ''
    buffer += ch
    if (inProtected(i)) continue
    const isEnd =
      ch === '。' || ch === '！' || ch === '？' || ch === '!' || ch === '?' || ch === '；' || ch === ';'
    const isEllipsis = ch === '…' && text[i + 1] === '…'
    if (isEnd || isEllipsis) {
      // 省略号要连吃第二个 `…`，否则会留下一个孤立的 `…` 开头下一句
      if (isEllipsis) {
        buffer += text[i + 1] ?? ''
        i += 1
      }
      const trimmed = buffer.trim()
      if (trimmed.length > 0) out.push(trimmed)
      buffer = ''
    }
  }
  const tail = buffer.trim()
  if (tail.length > 0) out.push(tail)
  return out
}

/* ── 关键词抽取 ─────────────────────────────────────────────────────────── */

/**
 * 停用词：这些词做触发词毫无区分度。
 *
 * 只列高频虚词和通用动词，**不列领域词**（"修复""纸张"这种要保留，
 * 它们正是区分话题的关键）。
 */
const STOP_WORDS = new Set([
  '的', '了', '是', '在', '和', '与', '或', '也', '就', '都', '还', '又', '而', '但', '不',
  '这', '那', '一个', '什么', '怎么', '可以', '已经', '因为', '所以', '如果', '虽然',
  '我们', '你们', '他们', '自己', '这个', '那个', '这样', '那样', '有些', '没有', '就是',
  '要', '会', '能', '把', '被', '让', '给', '对', '从', '到', '为', '以', '所', '之', '得',
  'the', 'a', 'an', 'is', 'are', 'was', 'were', 'of', 'to', 'in', 'on', 'and', 'or', 'but',
])

/**
 * 抽关键词。
 *
 * ## 为什么不用纯滑窗（踩过的坑）
 *
 * 第一版对长片段做 2/3 字滑窗、按出现次数排序。实测结果：
 * ```
 * 输入：补纸的帘纹要与原纸一致，宁可稍薄不可过厚
 * 输出：["不住","补纸的","纸的帘","的帘纹","帘纹要","纹要与","要与原","与原纸",…]
 * ```
 * **全是跨词碎片，「补纸」这个词本身反而没抽到。**
 * 原因：3 字碎片各出现 1 次，和 2 字真词的频次相同，排序时被长度规则顶到前面，
 * 再被 `slice(0, limit)` 截掉。
 *
 * ## 现在的策略：先用停用字切分，再在切出的片段上取词
 *
 * ```
 * 「补纸的帘纹要与原纸一致」
 *   → 按「的」「要」「与」切成：补纸 / 帘纹 / 原纸一致
 *   → 每段 2-6 字直接当词：补纸、帘纹、原纸、一致
 * ```
 * 停用字本身就是天然的词边界 —— 中文里"的/了/是/要/与"几乎不会出现在词内部。
 *
 * 长片段（> 6 字，说明切分没切干净）才退化成 2 字滑窗，且**只取 2 字**（真词多为二字）。
 */
export function extractTriggers(text: string, limit = 12): readonly string[] {
  const counts = new Map<string, number>()

  const bump = (word: string): void => {
    const key = word.trim()
    if (key.length < 2 || STOP_WORDS.has(key)) return
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  /** 被数字量词占掉的字符区间，切分时要跳过。 */
  const reserved: [number, number][] = []
  const QUANT =
    /(?:\d+|[一二三四五六七八九十百千零〇]+)\s*(?:分钟|小时|个月|厘米|毫米|公里|公斤|克|米|分|秒|时|天|年|岁|月|日|册|页|卷|部|章|条|个|位|种|本|张|块|篇|回|遍|斤|升)/g
  for (const match of text.matchAll(QUANT)) {
    bump(match[0].replace(/\s/g, ''))
    const start = match.index ?? 0
    reserved.push([start, start + match[0].length])
  }

  const inReserved = (index: number): boolean =>
    reserved.some(([start, end]) => index >= start && index < end)

  /* ① 核心：用停用字把连续汉字切成"段"，每段就是一个候选词。 */
  for (const run of text.match(/[\u4e00-\u9fa5]{2,}/g) ?? []) {
    const runStart = text.indexOf(run)
    let buffer = ''
    const flushRun = (): void => {
      const piece = buffer
      buffer = ''
      if (piece.length < 2) return
      if (piece.length <= 6) {
        bump(piece)
        return
      }
      // 太长说明切分没切干净 —— 退化成 2 字滑窗（真词多为二字）
      for (let i = 0; i + 2 <= piece.length; i += 1) bump(piece.slice(i, i + 2))
    }
    for (let i = 0; i < run.length; i += 1) {
      const ch = run[i] ?? ''
      if (STOP_WORDS.has(ch) || inReserved(runStart + i)) {
        flushRun()
        continue
      }
      buffer += ch
    }
    flushRun()
  }

  /* ② 英文单词 */
  for (const word of text.match(/[A-Za-z][A-Za-z-]{2,}/g) ?? []) {
    const key = word.toLowerCase()
    if (!STOP_WORDS.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1)
  }

  /* ③ 排序：次数优先，同次数**短的优先**（"补纸"比"补纸选配"更可能是真词） */
  return [...counts.entries()]
    .sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1]
      return a[0].length - b[0].length
    })
    .slice(0, limit)
    .map(([word]) => word)
}

/* ── 主函数：切段 ───────────────────────────────────────────────────────── */

export interface ChunkInput {
  readonly docId: string
  readonly text: string
  readonly options?: ChunkOptions
}

/**
 * 把一份文档切成段落。
 *
 * 返回的每段都带 `headingPath`（它属于哪一章哪一节的路径），
 * 这样注入时可以写「《示例操作手册》· 第 3 章 · 材料选用」——
 * 用户看到来源就知道该不该信。
 */
export function chunkDocument(input: ChunkInput): readonly KnowledgeChunk[] {
  const opts = { ...DEFAULT_OPTIONS, ...input.options }
  const lines = input.text.split(/\r?\n/)
  const chunks: KnowledgeChunk[] = []
  /** 当前标题栈（按层级）。 */
  let stack: { level: number; text: string }[] = []

  /** 待累积的正文行。 */
  let body: string[] = []
  let ordinal = 0

  /**
   * 已切好但还没定稿的段（**跨 flush 保留**，用于合并过短的段）。
   *
   * 第一版把合并做在 `flush()` 内部，于是空行一断就各管各的：
   * `『这是一段够长的正文…』` 和 `『短。』` 之间有空行 → 两次 flush → 合并看不到前一段。
   * 现在把待定稿段提到外层，合并跨 flush 生效。
   */
  const pending: { text: string; headingPath: readonly string[] }[] = []

  /** 收尾：把 pending 里剩下的全部定稿。 */
  const drain = (): void => {
    for (const item of pending) {
      const text = item.text.trim()
      if (text.length === 0) continue
      chunks.push({
        chunkId: `${input.docId}-c${String(ordinal + 1)}`,
        docId: input.docId,
        headingPath: item.headingPath,
        text,
        charCount: text.length,
        triggers: extractTriggers(text),
        ordinal,
      })
      ordinal += 1
    }
    pending.length = 0
  }

  const flush = (): void => {
    if (body.length === 0) return
    const raw = body.join('\n').trim()
    body = []
    if (raw.length === 0) return

    const headingPath = stack.map((item) => item.text)

    // 按句子累积成 target 大小的段，超 max 就在句边界断开
    const sentences = splitSentences(raw)
    let buffer = ''
    const pieces: string[] = []
    for (const sentence of sentences) {
      if (buffer.length + sentence.length > opts.maxChars && buffer.length > 0) {
        pieces.push(buffer)
        buffer = ''
      }
      buffer += sentence
      if (buffer.length >= opts.targetChars) {
        pieces.push(buffer)
        buffer = ''
      }
    }
    if (buffer.trim().length > 0) pieces.push(buffer)

    for (const piece of pieces) {
      const text = piece.trim()
      if (text.length === 0) continue
      const last = pending[pending.length - 1]
      /*
       * 过短的段向前合并。
       *
       * **但只合并同一个 headingPath 的**：跨章节合并会把上一章的尾巴并到下一章，
       * 检索出来的来源就写错了。
       */
      const sameSection =
        last !== undefined && last.headingPath.join('\u0000') === headingPath.join('\u0000')
      if (sameSection && last !== undefined && text.length < opts.minChars) {
        last.text = `${last.text}${text}`
        continue
      }
      pending.push({ text, headingPath })
    }
  }

  for (const line of lines) {
    if (isHeading(line)) {
      flush()
      const match = MD_HEADING.exec(line.trim())
      const level = match === null ? 1 : (match[1] ?? '#').length
      const text = headingText(line)
      // 出栈：弹掉层级 >= 当前的
      stack = stack.filter((item) => item.level < level)
      stack.push({ level, text })
      continue
    }
    const trimmed = line.trim()
    if (trimmed.length === 0) {
      // 空行：段落边界。flush 会把当前正文落成段（pending 里，可被后续短段合并）
      flush()
      continue
    }
    body.push(trimmed)
  }
  flush()
  drain()

  return chunks
}
