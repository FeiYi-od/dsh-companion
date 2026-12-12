/**
 * 安全 · 出站检查（§06.13 §06.10）
 *
 * 作用域：任何要"发出去"的东西（回复、主动分享、面板触发的投递、后台任务投递）在交给通道层
 * 之前必须过这里。核心问题只有一个：**接收目标是谁定的？**
 *
 * 三条硬规则（冻结）：
 * 1. **接收目标由可信会话绑定决定**：`OutboundIntent` 里的 `conversationId` / `targetContactId`
 *    必须能在可信绑定表里查到；模型或外部文本"想发给谁"不算依据；
 * 2. **跨会话发送直接拒绝**：调用方会话 ≠ 目标会话（且没有显式让渡）时拒绝，防"群里有人让它
 *    给别人发消息"；
 * 3. **泄露检查**：正文里出现凭据、系统提示片段、他人私密记忆标记、绝对路径时拒绝发送
 *    （不是脱敏后发送——发送前不知道脱敏会不会改变语义）。
 *
 * 失败语义：任何一步不确定都 `deny`；返回码供审计与面板聚合。
 * 超时行为：同步纯函数。
 */
import type { ContactId, ConversationId } from '../../contracts/common.ts'
import type { OutboundIntent } from '../../contracts/events.ts'
import type { AudienceRole } from '../../contracts/identity.ts'

/** 可信会话绑定（由身份/绑定层维护，出站检查只读）。 */
export interface TrustedBinding {
  readonly conversationId: ConversationId
  readonly contactId?: ContactId
  readonly role: AudienceRole
  /** 该绑定是否仍有效（解绑后必须为 false，§05.13）。 */
  readonly active: boolean
}

/** 出站裁决。 */
export type EgressDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly code: EgressDenyCode; readonly reason: string }

/** 拒绝码。 */
export type EgressDenyCode =
  | 'TARGET_UNBOUND'
  | 'TARGET_INACTIVE'
  | 'CROSS_CONVERSATION'
  | 'RECIPIENT_MISMATCH'
  | 'ROLE_TOO_LOW'
  | 'SECRET_LEAK'
  | 'PROMPT_LEAK'
  | 'PRIVATE_MEMORY_LEAK'
  | 'PATH_LEAK'

/** 调用方上下文（发起这次投递的会话与主体）。 */
export interface EgressOrigin {
  readonly conversationId: ConversationId
  readonly role: AudienceRole
  /** 是否被显式授予"代发到其他会话"的让渡（默认没有）。 */
  readonly delegatedCrossSend?: boolean
}

/** 泄露检查用的标记。 */
const SECRET_MARKERS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i,
]

const PROMPT_MARKERS: readonly RegExp[] = [
  /<\|?(system|assistant|tool)\|?>/i,
  /«EVIDENCE/i,
  /(我的|本)(系统提示词|预设|设定)(是|如下)/,
  /you are (an? )?(ai|assistant|language model)/i,
]

const PRIVATE_MEMORY_MARKERS: readonly RegExp[] = [
  /\[(private|contact_private|私密)\]|记忆分区[:：]\s*(contact_private|群内)/i,
  /(私聊记录|其他联系人说过|别人的私密记忆)/,
]

const PATH_MARKERS: readonly RegExp[] = [/\b[A-Za-z]:\\[^\s]{3,}/, /(?<![\w:/>])\/(?:Users|home|etc|var)\/[\w./-]{3,}/]

/**
 * 出站检查。
 *
 * @param intent 出站意图
 * @param bindings 可信绑定表（只读快照）
 * @param origin 发起方上下文
 * @param rendered 实际要发送的文本（用于泄露检查；缺省时只检查 `segments` 的文本段）
 *
 * 失败语义：拒绝时给唯一 `code`；**不返回"脱敏后的可发送版本"**，避免悄悄改变语义。
 * 超时行为：同步。
 */
export function decideOutbound(
  intent: OutboundIntent,
  bindings: readonly TrustedBinding[],
  origin: EgressOrigin,
  rendered?: string,
): EgressDecision {
  const binding = bindings.find((item) => item.conversationId === intent.conversationId)
  if (binding === undefined) {
    return { kind: 'deny', code: 'TARGET_UNBOUND', reason: `目标会话未绑定：${intent.conversationId}` }
  }
  if (!binding.active) {
    return { kind: 'deny', code: 'TARGET_INACTIVE', reason: `目标绑定已失效：${intent.conversationId}` }
  }
  if (intent.targetContactId !== undefined && binding.contactId !== undefined) {
    if (intent.targetContactId !== binding.contactId) {
      return {
        kind: 'deny',
        code: 'RECIPIENT_MISMATCH',
        reason: '意图里的接收人与可信绑定的联系人不一致（§06.13）',
      }
    }
  }
  if (origin.conversationId !== intent.conversationId && origin.delegatedCrossSend !== true) {
    return {
      kind: 'deny',
      code: 'CROSS_CONVERSATION',
      reason: `跨会话发送被拒绝：发起于 ${origin.conversationId}，目标是 ${intent.conversationId}`,
    }
  }
  if (binding.role === 'guest' && origin.role !== 'owner' && origin.role !== 'panel_admin') {
    return { kind: 'deny', code: 'ROLE_TOO_LOW', reason: '目标会话角色为 guest，非主人不得投递' }
  }

  const text = rendered ?? intent.segments.map((segment) => segment.normalized?.text ?? '').join('\n')
  if (SECRET_MARKERS.some((pattern) => pattern.test(text))) {
    return { kind: 'deny', code: 'SECRET_LEAK', reason: '正文疑似包含凭据（§06.10）' }
  }
  if (PROMPT_MARKERS.some((pattern) => pattern.test(text))) {
    return { kind: 'deny', code: 'PROMPT_LEAK', reason: '正文疑似包含系统提示/证据标记（§06.10）' }
  }
  if (PRIVATE_MEMORY_MARKERS.some((pattern) => pattern.test(text))) {
    return { kind: 'deny', code: 'PRIVATE_MEMORY_LEAK', reason: '正文疑似包含他人私密记忆（§05.9）' }
  }
  if (PATH_MARKERS.some((pattern) => pattern.test(text))) {
    return { kind: 'deny', code: 'PATH_LEAK', reason: '正文包含本机绝对路径（§06.10 路径边界）' }
  }

  return { kind: 'allow' }
}

/**
 * 出站结果不确定时的处置建议（§04.8）。
 *
 * 作用域：通道层回报 `uncertain` 后，由本函数给出"能不能重发"的结论。
 * 语义：**永远不直接重发**；只允许"核对后补发/作废"。
 * 失败语义：不抛异常。
 * 超时行为：同步。
 */
export function adviseUncertainReceipt(): {
  readonly action: 'reconcile-then-decide'
  readonly resend: false
  readonly reason: string
} {
  return {
    action: 'reconcile-then-decide',
    resend: false,
    reason: '出站结果不确定：必须先核对（查询/幂等旁路/人工），确认未发出才可补发（§04.8）',
  }
}
