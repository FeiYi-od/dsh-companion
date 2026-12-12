/**
 * B 站出站（2026-11-10）。
 *
 * ## 这里要解决的两件事
 *
 * **一、把 `sendOutbound` 的通用意图翻成 B 站的动作**
 *
 * 上游（`index.ts` 的回发逻辑）只知道"我要发一段文字到这个会话"。
 * 会话键长这样：
 *
 * ```
 * bilibili:dm:10001        → 私信给合成示例 uid 10001
 * bilibili:live:<room-id>  → 弹幕到房间 <room-id>
 * ```
 *
 * 这里按前缀分流，**不猜** —— 认不出的会话键直接失败并说清楚。
 *
 * **二、长回复拆条（学 astrbot_plugin_bilibili_ai_bot）**
 *
 * 她一句话可能几百字。B 站私信一次发几百字：
 *
 * ```
 * 技术上发得出去，但看起来很怪 —— 没人一次说完这么长的
 * 而且更容易被内容过滤
 * ```
 *
 * 所以按句子切开、分条发、条间停 1~4 秒。**这是"像人"的一部分，
 * 不是可选的润色。**
 *
 * ## 写失败不重试
 *
 * `-509` / 412 已经由 `bilibili-api` 记为退避。这里**不重试** ——
 * 重试是风控的加速器。失败就如实返回，让上层记日志。
 */

import type { BilibiliApi, BilibiliWriteResult } from './bilibili-api.ts'

/** 单条私信最多多少字（B 站私信上限约 500，留余量给表情和换行）。 */
export const DM_CHUNK_MAX_CHARS = 400

/** 分条之间停多久（毫秒，区间内随机）。 */
export const DM_CHUNK_GAP_MS = { min: 1000, max: 4000 } as const

/** 一次回复最多拆几条。 */
export const DM_MAX_CHUNKS = 3

export interface BilibiliOutboundDeps {
  readonly api: BilibiliApi
  readonly log?: (level: 'info' | 'warn' | 'error', message: string) => void
  readonly sleep?: (ms: number) => Promise<void>
  readonly random?: () => number
}

export type BilibiliConversationKind = 'dm' | 'live' | 'unknown'

/** 解析会话键。 */
export function parseConversation(conversation: string): {
  readonly kind: BilibiliConversationKind
  readonly target: string
} {
  const parts = conversation.split(':')
  if (parts.length >= 3 && parts[0] === 'bilibili') {
    const kind = parts[1]
    const target = parts.slice(2).join(':')
    if (kind === 'dm' || kind === 'live') return { kind, target }
  }
  return { kind: 'unknown', target: conversation }
}

/**
 * 按句子把长文切块。
 *
 * 优先在句末标点后切；一句本身就超长时按字数硬切（**不切在英文单词中间**
 * 是本函数刻意不做的 —— B 站私信以中文为主，硬切中文没有断词问题）。
 */
export function chunkText(text: string, maxChars = DM_CHUNK_MAX_CHARS, maxChunks = DM_MAX_CHUNKS): readonly string[] {
  const trimmed = text.trim()
  if (trimmed.length === 0) return []
  if (trimmed.length <= maxChars) return [trimmed]

  /* 先按句末标点切成句子，保留标点 */
  const sentences = trimmed.split(/(?<=[。！？!?…\n])/u).filter((part) => part.trim().length > 0)

  const chunks: string[] = []
  let current = ''
  for (const sentence of sentences) {
    if (current.length + sentence.length <= maxChars) {
      current += sentence
      continue
    }
    if (current.length > 0) {
      chunks.push(current)
      current = ''
      if (chunks.length >= maxChunks - 1) break
    }
    /* 单句就超长：硬切 */
    if (sentence.length > maxChars) {
      chunks.push(sentence.slice(0, maxChars))
      current = sentence.slice(maxChars)
    } else {
      current = sentence
    }
    if (chunks.length >= maxChunks - 1) break
  }
  if (current.trim().length > 0 && chunks.length < maxChunks) chunks.push(current)

  /*
   * 切不完就把剩下的全塞进最后一条 —— **宁可最后一条长，也不要丢内容**。
   * 静默截断是这类功能最容易犯的错：用户看不到后半句，还以为她只说了一半。
   */
  const total = chunks.join('').length
  if (total < trimmed.length && chunks.length > 0) {
    const consumed = chunks.slice(0, -1).join('')
    chunks[chunks.length - 1] = trimmed.slice(consumed.length)
  }

  return chunks.filter((chunk) => chunk.trim().length > 0)
}

export interface BilibiliOutbound {
  /** 发一段文字到指定会话。 */
  send(input: { readonly conversation: string; readonly text: string }): Promise<
    | { readonly ok: true; readonly chunks: number }
    | { readonly ok: false; readonly reason: string }
  >
}

export function createBilibiliOutbound(deps: BilibiliOutboundDeps): BilibiliOutbound {
  const log = deps.log ?? ((): void => {})
  const random = deps.random ?? Math.random
  const sleep =
    deps.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms)
      }))

  return {
    async send(input) {
      const parsed = parseConversation(input.conversation)
      if (parsed.kind === 'unknown') {
        return {
          ok: false,
          reason: `认不出这个会话：${input.conversation}（应为 bilibili:dm:<uid> 或 bilibili:live:<roomId>）`,
        }
      }

      const text = input.text.trim()
      if (text.length === 0) return { ok: false, reason: '没有内容可发' }

      if (parsed.kind === 'live') {
        /*
         * 弹幕**不拆条** —— 弹幕本来就该短，拆成三条是三倍刷屏。
         * 超长就截断并记日志（弹幕本身有长度上限，发出去也会被拒）。
         */
        const danmaku = text.length > 100 ? `${text.slice(0, 100)}…` : text
        const result = await deps.api.sendDanmaku({ roomId: parsed.target, text: danmaku })
        if (!result.ok) return { ok: false, reason: result.reason }
        return { ok: true, chunks: 1 }
      }

      /* 私信：按句子拆条，条间停 1~4 秒 */
      const chunks = chunkText(text)
      if (chunks.length === 0) return { ok: false, reason: '切分后没有内容' }

      let sent = 0
      for (const [index, chunk] of chunks.entries()) {
        const result: BilibiliWriteResult = await deps.api.sendDm({ uid: parsed.target, text: chunk })
        if (!result.ok) {
          /*
           * 第一条就失败 → 整体失败；中途失败 → **如实报"发了几条"**，
           * 因为用户需要知道对面看到了什么，而不是一个笼统的"失败"。
           */
          if (sent === 0) return { ok: false, reason: result.reason }
          log('warn', `[companion:bilibili] 私信拆条中途失败（已发 ${String(sent)}/${String(chunks.length)}）：${result.reason}`)
          return { ok: false, reason: `已发 ${String(sent)} 条后失败：${result.reason}` }
        }
        sent += 1
        if (index < chunks.length - 1) {
          const gap = DM_CHUNK_GAP_MS.min + Math.floor(random() * (DM_CHUNK_GAP_MS.max - DM_CHUNK_GAP_MS.min))
          await sleep(gap)
        }
      }
      return { ok: true, chunks: sent }
    },
  }
}
