/**
 * 长文本分片分析（2026-11-09）。
 *
 * ## 为什么必须分片
 *
 * 用户说「几百万字的长文本，截断成几十万字几十万字这样分析」。
 * 但**几十万字一块装不进任何模型**：中文约 1 字 1 token，主流模型
 * 128K 上下文 ≈ 10 万字，扣掉 prompt 和输出只剩 6-8 万字。
 *
 * 所以实际切片是 **6 万字符**（约 3-4 万汉字）—— 留足余量给
 * prompt（提取指令本身约 800 字）和输出（JSON 可能几百字）。
 *
 * ## 为什么要重叠
 *
 * 直接按 6 万字硬切会把句子、场景、甚至一个人物的出场切在中间：
 * ```
 * 片 1: …示例角色走进铺子，看见
 * 片 2: 师傅正蹲在地上补一页宋版…
 * ```
 * 片 1 提到示例角色但没说他看到什么；片 2 有师傅但不知道谁在看。
 * 两片都提不出完整信息。
 *
 * 所以每片尾部多带 1500 字符进下一片开头 —— 让边界处的句子在两片里
 * 都完整出现。重叠会让同一段被分析两次，但**合并阶段会去重**，
 * 而"漏掉一个人物"是补不回来的。
 *
 * ## 为什么按段落切而不是按字符数硬切
 *
 * 硬切会把一个词切开（"补" / "纸"）。按段落（`\n`）切，找不到段落
 * 才回退到句号，最后才硬切。
 */

/** 一片的大小（字符）。 */
export const CHUNK_CHARS = 60_000

/** 相邻片之间的重叠（字符）。 */
export const OVERLAP_CHARS = 1_500

/** 一次分析最多切多少片 —— 防止用户扔进一本 500 万字的书把 API 打爆。 */
export const MAX_CHUNKS = 80

/** 一个待分析的片段。 */
export interface NovelChunk {
  /** 第几片（从 1 开始，给人看）。 */
  readonly index: number
  /** 正文。 */
  readonly text: string
  /** 该片在原文里的起始偏移（用于回溯定位）。 */
  readonly start: number
}

/**
 * 找一个合适的切点。
 *
 * 优先段落（`\n\n`）→ 次选换行（`\n`）→ 再次句号 → 最后硬切。
 * 都从 `target` 往前找，找得到就用，找不到才硬切。
 */
function findCutPoint(text: string, from: number, target: number): number {
  if (target >= text.length) return text.length
  /* 往回找的范围：太小会切在句子中间，太大会让片长偏离目标 */
  const window = Math.min(2_000, target - from)
  if (window <= 0) return target

  const floor = target - window
  const slice = text.slice(floor, target)

  /* 段落分隔：最干净的切点 */
  const para = slice.lastIndexOf('\n\n')
  if (para >= 0) return floor + para + 2

  /* 单换行 */
  const line = slice.lastIndexOf('\n')
  if (line >= 0) return floor + line + 1

  /* 句末标点：中文和英文都要认 */
  const sentence = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('！'),
    slice.lastIndexOf('？'),
    slice.lastIndexOf('. '),
    slice.lastIndexOf('! '),
    slice.lastIndexOf('? '),
  )
  if (sentence >= 0) return floor + sentence + 1

  return target
}

/**
 * 把长文本切成片。
 *
 * 返回的片**首尾有重叠** —— 合并阶段要去重。
 */
export function splitNovel(text: string, chunkChars = CHUNK_CHARS, overlap = OVERLAP_CHARS): readonly NovelChunk[] {
  if (typeof text !== 'string' || text.length === 0) return []

  const chunks: NovelChunk[] = []
  let cursor = 0

  while (cursor < text.length && chunks.length < MAX_CHUNKS) {
    const target = Math.min(cursor + chunkChars, text.length)
    const cut = findCutPoint(text, cursor, target)
    const body = text.slice(cursor, cut)

    if (body.trim().length > 0) {
      chunks.push({ index: chunks.length + 1, text: body, start: cursor })
    }

    if (cut >= text.length) break
    /*
     * 下一片从 cut - overlap 开始。
     *
     * 若 overlap >= 本片长度会原地打转 —— 加个保险：
     * 至少往前推进 1 个字符。
     */
    cursor = Math.max(cursor + 1, cut - overlap)
  }

  return chunks
}

/**
 * 分片统计（给面板显示"这本多长、要切几片、跑多久"）。
 *
 * 预计时长按每片 25 秒估 —— 那是 6 万字过一次模型的典型耗时。
 * 只用来让用户心里有数，不是承诺。
 */
export function estimateWork(text: string): {
  readonly chars: number
  readonly chunks: number
  readonly truncated: boolean
  readonly estimateMs: number
} {
  const chunks = splitNovel(text)
  const covered = chunks.reduce((sum, chunk) => sum + chunk.text.length, 0)
  /*
   * 被截断的判定：切出来的片数撞上 MAX_CHUNKS 上限，
   * 或者最后一片没到文本末尾。
   */
  const last = chunks[chunks.length - 1]
  const truncated = chunks.length >= MAX_CHUNKS || (last !== undefined && last.start + last.text.length < text.length)
  return {
    chars: text.length,
    chunks: chunks.length,
    truncated,
    estimateMs: chunks.length * 25_000,
    ...(covered === 0 ? {} : {}),
  }
}
