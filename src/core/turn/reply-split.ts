/**
 * 把模型的回复拆成「几条独立消息」（2026-11-12）。
 *
 * ## 为什么需要这一步
 *
 * 用户原话：「两段话中间不要用空行而是分两次发送」。
 *
 * 人设里写着 `expression.messageShape = { chunksPerTurn: 2, splitBehavior: 'split-by-thought' }`，
 * 模型照着产出的是**一条消息里带一个空行**：
 *
 * ```text
 * 主人累了呀，那就别撑着了 🐋 本鱼刚在池子里翻肚皮
 *
 * 晚饭还没到，肚子先叫了一声，愁人。
 * ```
 *
 * 在聊天软件里直接发出去会变成「一条消息中间带空行」，而拆成两条发送的观感完全不同：
 * 两个气泡、两条时间戳、中间还有「正在输入」的停顿。
 *
 * `split-by-thought` 的本来意思就是**按想法拆开发送**，不是"用空行排版"。
 *
 * ## 切分顺序
 *
 * ```text
 * ① 空行     优先（模型被要求分段时用的就是这个）
 * ② 单换行   没有空行但有多行时用
 * ③ 单条超长 按句末标点再切（QQ 一条几百字会被折叠）
 * ```
 *
 * 失败语义：空输入返回空数组（调用方据此不发）；**任何情况下都不丢正文**
 * —— 段数超上限时把多余的内容并进最后一条，而不是丢掉。
 */

/** 一条消息的字数上限（QQ 单条超过这个长度容易折叠/被截断）。 */
export const DEFAULT_MAX_CHARS_PER_MESSAGE = 220

/** 一次回复最多拆成几条（再多就是刷屏了）。 */
export const DEFAULT_MAX_MESSAGES = 4

export interface SplitReplyOptions {
  readonly maxMessages?: number
  readonly maxCharsPerMessage?: number
}

/**
 * 按句末标点把一段长文切到 `maxChars` 以内。
 *
 * 最后一条会吃下所有剩余内容 —— 宁可它长一点，也不静默截断。
 */
function splitBySentences(text: string, maxChars: number): readonly string[] {
  if (text.length <= maxChars) return [text]
  const sentences = text.split(/(?<=[。！？!?…\n])/u).filter((part) => part.trim().length > 0)
  if (sentences.length <= 1) {
    /* 一整块没有句末标点：按字数硬切（中文无断词问题） */
    const chunks: string[] = []
    for (let index = 0; index < text.length; index += maxChars) chunks.push(text.slice(index, index + maxChars))
    return chunks
  }
  const chunks: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if (current.length + sentence.length <= maxChars) {
      current += sentence
      continue
    }
    if (current.trim().length > 0) chunks.push(current.trim())
    current = sentence
  }
  if (current.trim().length > 0) chunks.push(current.trim())
  return chunks
}

/**
 * 拆成几条要发出去的消息。
 *
 * @returns 每一条都已经 trim；空数组表示这条回复不该发（原文就是空的）
 */
export function splitReplyIntoMessages(text: string, options?: SplitReplyOptions): readonly string[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []

  const maxMessages = Math.max(1, Math.floor(options?.maxMessages ?? DEFAULT_MAX_MESSAGES))
  const maxChars = Math.max(24, Math.floor(options?.maxCharsPerMessage ?? DEFAULT_MAX_CHARS_PER_MESSAGE))

  /* ① 空行 */
  let parts = trimmed
    .split(/\n\s*\n/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)

  /* ② 没有空行但有多行 */
  if (parts.length <= 1) {
    const lines = trimmed
      .split(/\n/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
    if (lines.length > 1) parts = lines
  }

  if (parts.length === 0) return [trimmed]

  /*
   * ③ 段数超上限：多出来的全并进最后一条。
   *
   * 不丢内容是有意的 —— 静默截断会让用户以为她话说了一半，
   * 而「最后一条长一点」只是个观感问题。
   */
  if (parts.length > maxMessages) {
    parts = [...parts.slice(0, maxMessages - 1), parts.slice(maxMessages - 1).join('\n')]
  }

  /* ④ 单条超长再按句子切 */
  const out: string[] = []
  for (const part of parts) out.push(...splitBySentences(part, maxChars))

  return out
}

/**
 * 两条消息之间该停多久（毫秒）。
 *
 * 真人连发两条不是零间隔：打完一条、按发送、再打第二条。
 * 用**上一条的字数**估打字时间，夹在 700–3500ms 之间 ——
 * 太短像机器人刷屏，太长像卡了。
 */
export function pauseBetweenMessages(previous: string): number {
  const chars = [...previous].length
  return Math.min(3_500, Math.max(700, chars * 90))
}

/* ── 出站段：把正文里的 @QQ号 变成真的 @ ───────────────────────────────── */

/** 一条出站文本段。 */
export interface OutboundTextSegment {
  readonly type: 'text'
  readonly raw: { readonly type: 'text'; readonly data: { readonly text: string } }
  readonly normalized: { readonly kind: 'text'; readonly text: string }
}

/** 一条出站 @ 段（OneBot v11：`{type:'at', data:{qq}}`；`qq='all'` 是 @全体成员）。 */
export interface OutboundAtSegment {
  readonly type: 'at'
  readonly raw: { readonly type: 'at'; readonly data: { readonly qq: string } }
}

export type OutboundSegment = OutboundTextSegment | OutboundAtSegment

const textSegment = (text: string): OutboundTextSegment => ({
  type: 'text',
  raw: { type: 'text', data: { text } },
  normalized: { kind: 'text', text },
})

const atSegment = (qq: string): OutboundAtSegment => ({
  type: 'at',
  raw: { type: 'at', data: { qq } },
})

/**
 * QQ 号的形状：5–12 位纯数字。
 *
 * 只认这么多位是有意的 —— 太短会把「@2024」这类当成人，
 * 太长会把手机号当成 QQ 号。
 */
const MENTION_PATTERN = /(?<![A-Za-z0-9_.+-])[@＠](all|\d{5,12})(?![A-Za-z0-9_]|\.[A-Za-z0-9])/gu

/**
 * 把一条回复正文编译成出站段数组（2026-11-12）。
 *
 * ## 为什么需要
 *
 * 出站原来只有 `text` 段，**她根本没法 @ 人**。第一版是"自动 @ 最后说话的人"，
 * 用户实测后的反馈是：「只会艾特主人，但是和主人聊天不需要艾特」——
 * 自动 @ 是错的：@ 谁应该由她说的内容决定，不该由"上一条是谁发的"决定。
 *
 * ## 现在的规则
 *
 * 正文里写 `@100000001` → 变成真的 `at` 段，`@` 那串数字从文本里消失（客户端会渲染成蓝色名字）。
 * `@all` → `at` 段 `qq='all'`。指定 `allowMentionAll: false` 时保留原文。
 *
 * 模型怎么知道可以这么写：入站清洗（`cleanInboundText`）会把别人的 @ 保留成
 * `@100000001` 这种形式喂给它看，人设段里也写明了这个约定。
 *
 * @param options.allowMention 私聊传 `false` —— 只有两个人，@ 是噪音
 */
export function buildReplySegments(text: string, options?: {
  readonly allowMention?: boolean
  readonly allowMentionAll?: boolean
}): readonly OutboundSegment[] {
  const allow = options?.allowMention ?? true
  if (!allow) return [textSegment(text)]

  const segments: OutboundSegment[] = []
  let cursor = 0
  MENTION_PATTERN.lastIndex = 0
  for (let match = MENTION_PATTERN.exec(text); match !== null; match = MENTION_PATTERN.exec(text)) {
    const target = match[1] ?? ''
    if (target === 'all' && options?.allowMentionAll === false) continue
    const before = text.slice(cursor, match.index)
    if (before.length > 0) segments.push(textSegment(before))
    segments.push(atSegment(target))
    cursor = match.index + match[0].length
  }
  const rest = text.slice(cursor)
  if (rest.length > 0) segments.push(textSegment(rest))

  /* 一个 @ 都没匹配到（或整条就是纯 @）：至少保证有正文段，不能发空消息 */
  if (segments.length === 0) return [textSegment(text)]
  return segments
}

