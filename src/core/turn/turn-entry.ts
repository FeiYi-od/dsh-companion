/**
 * 让一条入站消息**真的走一遍模型**（P0-C / 目录 04.2、04.3）。
 *
 * 依据：目录 §04.2「不能只凭函数被调用就报告成功」——
 * 宿主 `Agent.followup(message)` 返回 `void`，**它不告诉你成不成功**。
 * 所以本模块把状态分成两级，绝不合并：
 *
 *   `queued: true`   = 消息已交给宿主、driver 会被唤醒（**仅此而已**）
 *   回复真正生成      = 之后订阅 `session/event` 上的 `assistant/message`（见 index 装配）
 *
 * 失败语义：`getAgent` 拿不到 Agent 就**明确失败**（契约码 `NOT_FOUND`，语义=AGENT_NOT_FOUND），
 * 不要"顺手造一个会话"——那会掩盖"映射没建立"这个真问题（04.1 一个人一个会话）。
 *
 * 超时行为：`followup` 是同步入队，本模块不等待模型返回，因此不设超时；
 * 真正的等待发生在宿主 driver 里，观测点是日志与 `assistant/message` 事件。
 */
import type { Result } from '../../contracts/common.ts'
import { fail, ok } from '../memory/result.ts'
import type { PlatformSessionMap } from './platform-session-map.ts'

/**
 * 宿主 Agent 的最小面（只用到 `followup`）。
 *
 * 为什么用结构化类型而不是 import 宿主类型：core 不依赖宿主包（`core` 要能在容器/测试里跑），
 * 而 `followup` 的签名已在 NAS 上核对过：
 * （宿主 agent 包）lib/types/runtime-types.d.ts:192 — followup(message: UserMessage): void
 */
export interface TurnEntryAgent {
  followup(message: TurnEntryMessage): void
}

/**
 * `UserMessage` 的形状（2026-11-09 修正）。
 *
 * ## 之前错在哪
 *
 * 原来传的是：
 * ```ts
 * { role: 'user', content: [...], source: 'qq:123', meta: {...} }
 * ```
 *
 * 而宿主的 `MessageBase`（`dsh-llm` 包的 `message.d.ts:124`）要求：
 * ```
 * id:      MessageId        必填
 * content: ContentBlock[]
 * source:  MessageSource    **对象**，用户消息就是 `{ kind: 'user' }`
 * ```
 *
 * 三处都不对：`id` 缺了、`source` 是字符串、`meta` 是宿主不认的字段。
 *
 * ## 表现是什么
 *
 * `followup()` 是宽类型，**传错也不抛**，所以它照样返回 `queued: true` ——
 * 看上去"入队成功"。但宿主后续写会话日志时读不出 `source.kind`，
 * 于是：
 * ```
 * SessionFormatError: format v4 message requires a producer-owned source kind
 * ```
 * 那条消息被丢弃，模型**从来没被唤醒**，`assistant/message` 永远不来，
 * QQ 那头就是"直接不回了"。
 */
export interface TurnEntryMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  readonly source: { readonly kind: 'user' }
}

/** 入队入参。 */
export interface TurnEntryInput {
  readonly conversation: string
  readonly platform: string
  readonly endpointId: string
  readonly kind: 'private' | 'group'
  readonly senderId: string
  readonly senderName: string
  readonly text: string
  readonly receivedAt: number
  readonly eventId?: string
}

export interface TurnEntryDeps {
  /** `ctx.agents.get(SessionId(id))` 的包装；拿不到返回 `undefined`。 */
  readonly getAgent: (dshSessionId: string) => TurnEntryAgent | undefined
  readonly sessionMap: PlatformSessionMap
  readonly now?: () => number
}

export interface TurnEntry {
  /** 把一条入站消息推进一轮思考。返回"有没有真的推进"。 */
  enter(input: TurnEntryInput): Result<{ readonly dshSessionId: string; readonly queued: boolean }>
}

/**
 * 把正文包成宿主要求的 `UserMessage` 形状。
 *
 * `id` 必须唯一且稳定 —— 同一条入站消息重放要能幂等（宿主按 id 去重）。
 * 用 `qq:<senderId>:<receivedAt>` 而不是随机 UUID：重连重放同一条时
 * 拿到的是同一个 id，不会在会话里出现两条一样的用户消息。
 */
function toUserMessage(input: TurnEntryInput): TurnEntryMessage {
  return {
    id: turnEntryMessageId(input),
    role: 'user',
    content: [{ type: 'text', text: input.text }],
    source: { kind: 'user' },
  }
}

export function turnEntryMessageId(input: Pick<TurnEntryInput, 'senderId' | 'receivedAt' | 'eventId'>): string {
  return `qq:${input.senderId}:${input.eventId ?? String(input.receivedAt)}`
}

export function createTurnEntry(deps: TurnEntryDeps): TurnEntry {
  return {
    enter(input) {
      const ensured = deps.sessionMap.ensure({
        platform: input.platform,
        endpointId: input.endpointId,
        conversation: input.conversation,
        kind: input.kind,
      })
      if (!ensured.ok) return ensured as Result<{ readonly dshSessionId: string; readonly queued: boolean }>
      const { dshSessionId } = ensured.value

      const agent = deps.getAgent(dshSessionId)
      if (agent === undefined) {
        // **明确失败**：映射里有、宿主里没有 → 映射过期或会话未创建。
        // 不要在这里造 Agent：造出来的会话没人负责生命周期，也看不出"映射错了"。
        return fail('NOT_FOUND', '平台会话已映射，但宿主里找不到该会话', {
          retryable: false,
          resource: dshSessionId,
          detail: { conversation: input.conversation },
        })
      }

      try {
        agent.followup(toUserMessage(input))
      } catch (error) {
        return fail('UNAVAILABLE', 'followup 抛错（消息未入队）', {
          retryable: true,
          resource: dshSessionId,
          detail: { reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown' },
        })
      }

      // 到这一步只能说"交给宿主了"：`followup` 返回 void，成不成功要看后续事件。
      return ok({ dshSessionId, queued: true })
    },
  }
}

/**
 * 从 `assistant/message` 事件里抽出纯文本（04.3 回发用）。
 *
 * 失败语义：拿不到文本块就返回 `undefined`，调用方据此**不发送**——
 * 发一条空消息比不发更糟（用户会以为她"啊"了一声就不说话了）。
 */
export function assistantTextOf(message: unknown): string | undefined {
  if (message === null || typeof message !== 'object') return undefined
  const content = (message as { content?: unknown }).content
  if (!Array.isArray(content)) return undefined
  const parts: string[] = []
  for (const block of content) {
    if (block === null || typeof block !== 'object') continue
    /*
     * **只收 `type === 'text'`**（2026-11-09 修正）。
     *
     * 原来的判断是"有 text 字段就收"，于是 `{ type: 'reasoning', text }`
     * 也被拼进去了 —— 那会把她的**思考过程当成回复发到 QQ**。
     * 对使用者来说就是"她怎么突然开始自言自语讲思路"。
     */
    const record = block as { type?: unknown; text?: unknown }
    if (record.type !== 'text') continue
    if (typeof record.text === 'string' && record.text.trim() !== '') parts.push(record.text)
  }
  const joined = parts.join('\n').trim()
  return joined === '' ? undefined : joined
}

export function assistantHasToolCall(message: unknown): boolean {
  if (message === null || typeof message !== 'object') return false
  const content = (message as { content?: unknown }).content
  return Array.isArray(content) && content.some((block: unknown) =>
    block !== null && typeof block === 'object' && (block as { type?: unknown }).type === 'tool-call')
}
