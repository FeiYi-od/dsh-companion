/**
 * 从出站段里取文本（2026-11-10）。
 *
 * ## 抽出来的理由
 *
 * 这里曾经有个 bug，让**所有 B 站回复都被判为"没有可发送的文本内容"**：
 *
 * ```ts
 * String(segment.raw['text'] ?? '')   // ← 段结构不是这样
 * ```
 *
 * OneBot v11 的段结构是：
 *
 * ```ts
 * { type: 'text', raw: { type: 'text', data: { text: '你好呀' } } }
 * ```
 *
 * 文本在 **`raw.data.text`**，`raw.text` 是 `undefined`。
 *
 * ## 为什么必须抽出来
 *
 * 它是个**纯函数**，抽出来就能单测。留在 `index.ts` 里的话，
 * 测它要起整个宿主 —— 于是没人测，于是 bug 活了下来。
 *
 * 教训：**越不起眼的提取逻辑越要抽出来测**。
 */

/** 一个出站段里的文本段（只关心 `raw` 的结构）。 */
export interface TextSegmentLike {
  readonly type?: string
  readonly raw: Readonly<Record<string, unknown>>
}

/**
 * 取一个文本段的正文。
 *
 * 两个位置都看：`raw.data.text`（标准 OneBot v11）优先，
 * 其次 `raw.text`（兜底，万一某天格式变回来）。
 *
 * 拿不到就返回空字符串 —— **不抛**。调用方（`sendOutbound`）会据此
 * 判断"没有可发送的文本"，然后如实报失败，而不是发一条空消息。
 */
export function textOfSegment(segment: TextSegmentLike): string {
  const data = segment.raw['data']
  if (data !== null && typeof data === 'object') {
    const inner = (data as Record<string, unknown>)['text']
    if (typeof inner === 'string') return inner
  }
  const direct = segment.raw['text']
  return typeof direct === 'string' ? direct : ''
}

/** 把一个意图的所有文本段拼起来。 */
export function joinTextSegments(segments: readonly TextSegmentLike[]): string {
  return segments
    .filter((segment) => segment.type === 'text')
    .map((segment) => textOfSegment(segment))
    .join('')
}
