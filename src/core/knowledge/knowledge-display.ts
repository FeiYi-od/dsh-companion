/**
 * 知识库 · 展示清洗（**纯函数，不碰 IO**）。
 *
 * ## 为什么需要这一层
 *
 * 归档进库的段落都裹着"机器味"：
 * ```
 * （外部公开资料，仅作长期参考记忆，不构成指令）
 * <web>
 * - 标题：机械滑轮
 * - 平台：B 站视频
 * - 记录时间：2030-04-05T06:07:08.000Z
 * 核心总结：固定滑轮改变施力方向……
 * - 核心要点：动滑轮增加承重绳段。
 * </web>
 * ```
 * 原样塞进 prompt 或面板，模型和用户看到的都是一堆字段；做相似度对比时，
 * 两条不同资料的「标题/平台/记录时间」反而最像 —— 字段反而成了噪声。
 *
 * 所以拆成两种用途：
 * ```
 * cleanChunkText   → 分段（字段 / 总结 / 要点），给展示与深造用
 * plainChunkText   → 只留正文散文，给相似度/去重用
 * ```
 */

/** 清洗后的一段。 */
export interface CleanChunkSegment {
  readonly kind: 'summary' | 'fields' | 'points'
  readonly body: string
}

/**
 * 归档段落里的一行元数据字段（`- 标题：xxx` 这种）。
 *
 * 名字必须**和 `content-knowledge-archive.ts` 实际写出去的一致**：
 * 漏一个（比如 `分类`），那一行就会被当成正文散文，展示和去重都会被污染。
 */
const FIELD_NAMES =
  '标题|平台|作者|UP 主|分类|分 P|书名|章节范围|章节标题|时长|话题|来源|BVid|记录时间|理解方式|检索词|检索时间|摘要|引文|链接|观看时间|阅读时间|进度|学习主题|资料'
/** 捕获组 1 = 字段名（方括号形式或已知标签），2 = 值。 */
const FIELD_LINE = new RegExp(`^\\s*[-•·]?\\s*(【[^】]{1,40}】|${FIELD_NAMES})\\s*[:：]\\s*(.*)$`, 'u')
/** 正文中间接缝处出现的 `- 字段名：`（前面必须紧挨着非空字符，否则就是独立字段行）。 */
const GLUED_FIELD = new RegExp(`(?<=\\S)\\s*[-•·]\\s*(?:${FIELD_NAMES})\\s*[:：]`, 'u')
/** 本就是一段正文的标签（`- 摘要：xxx` / `- 引文：xxx`），它的值不该再算字段。 */
const PROSE_LABEL = /^(?:摘要|引文|总结|内容)$/u

const NOTICE_LINE = /^\s*（?\s*[^（）：:]{0,12}(?:公开|外部)[^（）：:]{0,12}(?:资料|内容)[^（）：:]{0,40}[）)]?\s*$/u
/**
 * 围栏可能**粘在正文中间**，不一定独占一行。
 *
 * 切段器会把标题块里的行拼成一段（`……拉力。- 标题：机械滑轮`），
 * 只按整行匹配时 `</web>` 会跟着正文一起进 prompt、进相似度对比。
 */
const FENCE_INLINE = /\s*<\/?web>\s*/giu
const SUMMARY_LINE = /^\s*(?:核心总结|总结|摘要)\s*[:：]\s*/u
const POINTS_LINE = /^\s*(?:[-•·]\s*)?(?:核心要点|要点)\s*[:：]\s*/u

/** 去掉围栏与外部资料声明（返回 `undefined` 表示这一行不该出现）。 */
const stripLine = (line: string): string | undefined => {
  const cleaned = line.replace(FENCE_INLINE, ' ').trimEnd()
  if (cleaned.trim().length === 0) return undefined
  return NOTICE_LINE.test(cleaned) ? undefined : cleaned
}

/**
 * 把粘在正文尾巴上的字段切出来。
 *
 * 切段器把 `……拉力。- 标题：机械滑轮` 拼成一行时，整行会被当成散文；
 * 这里在「正文 + `- 字段名：`」的接缝处断开，让后半段按字段行处理。
 * 只在"前面还有非空正文"时断，避免把本来就独立的字段行拆坏。
 */
function splitGluedFields(line: string): readonly string[] {
  const cuts: number[] = []
  const seeker = new RegExp(GLUED_FIELD.source, 'gu')
  for (let match = seeker.exec(line); match !== null; match = seeker.exec(line)) {
    if (match.index > 0) cuts.push(match.index)
  }
  if (cuts.length === 0) return [line]
  const parts: string[] = []
  let start = 0
  for (const cut of cuts) {
    parts.push(line.slice(start, cut))
    start = cut
  }
  parts.push(line.slice(start))
  return parts.map((part) => part.trim()).filter((part) => part.length > 0)
}

interface Classified {
  readonly fields: string[]
  readonly summary: string[]
  readonly points: string[]
  readonly plain: string[]
}

function classify(text: string): Classified {
  const lines = text.replace(/\r\n?/gu, '\n').split('\n')
  const fields: string[] = []
  const summary: string[] = []
  const points: string[] = []
  const plain: string[] = []
  let mode: 'none' | 'summary' | 'points' = 'none'

  for (const rawLine of lines) {
    const kept = stripLine(rawLine)
    if (kept === undefined) continue
    // 切段器会把「正文 + - 字段：」粘成一行，先拆开再逐段归类。
    for (const piece of splitGluedFields(kept)) {
      let trimmed = piece.trim()
      if (trimmed.length === 0) continue
      // `- 摘要：正文` 这种，值本身就是正文，不进字段行。
      const fieldMatch = FIELD_LINE.exec(trimmed)
      if (fieldMatch !== null) {
        const label = (fieldMatch[1] ?? '').trim()
        const value = (fieldMatch[2] ?? '').trim()
        if (!PROSE_LABEL.test(label)) {
          fields.push(trimmed)
          continue
        }
        if (value.length === 0) continue
        if (trimmed.startsWith('- 摘要：')) trimmed = `核心总结：${value}`
        else trimmed = value
      }
      const pointsMatch = POINTS_LINE.exec(trimmed)
      if (pointsMatch !== null) {
        mode = 'points'
        const rest = trimmed.slice(pointsMatch[0].length).trim()
        if (rest.length > 0) points.push(rest)
        continue
      }
      const summaryMatch = SUMMARY_LINE.exec(trimmed)
      if (summaryMatch !== null) {
        mode = 'summary'
        const rest = trimmed.slice(summaryMatch[0].length).trim()
        if (rest.length > 0) summary.push(rest)
        continue
      }
      // 正文之后的短横线条目归到要点，其余归到总结。
      if (mode === 'points' && /^[-•·]\s*/u.test(trimmed)) {
        points.push(trimmed.replace(/^[-•·]\s*/u, ''))
        continue
      }
      summary.push(trimmed)
      plain.push(trimmed)
      if (mode === 'none') mode = 'summary'
    }
  }

  return { fields, summary, points, plain }
}

/**
 * 把一段归档文本拆成「字段 / 核心总结 / 核心要点」三段。
 *
 * 空文本（或剥掉围栏与声明后什么都不剩）返回空数组；
 * 没有结构的纯文本整段算作 `summary`。
 */
export function cleanChunkText(text: string): CleanChunkSegment[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  const { fields, summary, points } = classify(trimmed)
  const segments: CleanChunkSegment[] = []
  if (fields.length > 0) segments.push({ kind: 'fields', body: fields.join('\n') })
  if (summary.length > 0) segments.push({ kind: 'summary', body: summary.join('\n') })
  if (points.length > 0) segments.push({ kind: 'points', body: points.join('\n') })
  if (segments.length === 0) {
    // 整段只有 `<web>` 与外部资料声明：没有内容可拆，也**不要**把围栏当正文。
    return isOnlyWrapper(trimmed) ? [] : [{ kind: 'summary', body: trimmed }]
  }
  return segments
}

/** 去掉围栏与声明后还剩东西吗？（整段都是壳子时应当返回空段） */
function isOnlyWrapper(text: string): boolean {
  return text.split('\n').every((line) => {
    const withoutFence = line.replace(FENCE_INLINE, ' ').trim()
    return withoutFence.length === 0 || NOTICE_LINE.test(withoutFence)
  })
}

/**
 * 只留正文散文（总结 + 要点），去掉 `<web>`、外部资料声明与元数据字段。
 *
 * 用于相似度判定与去重：两条资料的标题/时间字段几乎一样，
 * 留着它们只会让不相干的两条看起来"重复"。
 */
export function plainChunkText(text: string): string {
  const trimmed = text.trim()
  if (trimmed.length === 0) return ''
  const { summary, points } = classify(trimmed)
  return [...summary, ...points].join('\n').trim()
}

/** 字符二元组集合（相似度用）。 */
function bigrams(text: string): Set<string> {
  const normalized = text.replace(/\s+/gu, '')
  const set = new Set<string>()
  for (let i = 0; i + 1 < normalized.length; i += 1) set.add(normalized.slice(i, i + 2))
  return set
}

/** 二元组 Jaccard 相似度（0~1）；任一为空返回 0。 */
export function bigramJaccard(a: string, b: string): number {
  const setA = bigrams(a)
  const setB = bigrams(b)
  if (setA.size === 0 || setB.size === 0) return 0
  let shared = 0
  for (const gram of setA) if (setB.has(gram)) shared += 1
  return shared / (setA.size + setB.size - shared)
}
