import { createHash } from 'node:crypto'
/**
 * 宿主适配 · 主人平台访问（可注入，纯后端）：status / list / send。
 *
 * 真实协议（本文件唯一的目标来源）：
 * - QQ：目录目标 `platform` 必须是 `qq-snowluma` 或 `qq-napcat`（两者都能发群也能发好友），
 *   `conversationId` 必须是 `<endpoint>:group:<群号>` / `<endpoint>:private:<QQ号>`，且尾段尾号与 `id` 一致；
 *   **绝不按 group/private 猜 adapter**。好友才带 `targetContactId`。
 * - B 站：`conversationId` 精确为 `bilibili:dm:<UID>`，`id` 就是数字 UID；`kind` 固定 `private`。
 *   target 按 UID 或精确昵称（label）唯一匹配；同名多个 UID → `TARGET_AMBIGUOUS`。
 *   不存在 `nick:` / `private` 形式的 B 站会话。
 * - `list`：用 query 查/筛，保留下滑分页，不输出 `conversationId`；`send` 把 target 当 list 的 hint。
 *
 * 门与回执：
 * - 每次发送都重新拉目录；目录与授权前后用 `decideOutbound` 做一次主人授权（目标无绑定也仅此一次裁决）。
 * - 正文使用文本段，QQ 群允许个人提及；只有 `ok` 算成功，状态不确定时先核对。
 * - 只对「同一 requestKey + 同实际目标 + 同正文」做内存回执与共享 in-flight；
 *   同一内容的不同已验证请求照常再发。不等待计时器、不做跨请求全局去重。
 * - 所有失败统一 `{ ok: false, code }`，不暴露异常对象、正文或凭据。
 */
import type { ContactId, ConversationId } from '../../contracts/common.ts'
import type { OutboundIntent } from '../../contracts/events.ts'
import { buildReplySegments } from '../../core/turn/reply-split.ts'
import type { EndpointActionOutcome } from '../../channels/onebot11/transport/transport.ts'
import { decideOutbound } from '../../security/egress/outbound.ts'
import type { EgressDenyCode } from '../../security/egress/outbound.ts'

export interface OwnerPlatformRequest {
  readonly action: 'status' | 'list' | 'send'
  readonly platform?: 'qq' | 'bilibili'
  readonly kind?: 'group' | 'private'
  readonly target?: string
  readonly text?: string
  readonly query?: string
  readonly limit?: number
  readonly cursor?: number
}

export interface OwnerPlatformInvocation {
  readonly requestKey: string
  readonly callerSessionId: string
  /** 宿主对"当前回合仍是已验证主人"的结论；每次重核，只认严格 `true`。 */
  authorized(): boolean
}

export interface OwnerPlatformTarget {
  readonly id: string
  readonly label: string
  readonly conversationId: string
  readonly platform: 'qq-snowluma' | 'qq-napcat' | 'bilibili'
}

type OwnerPlatform = 'qq' | 'bilibili'
type OwnerPlatformKind = 'group' | 'private'

/** 可信实时目录（装配方提供）。hint：send 为 target，list 为 query；`undefined` 表示不可用。 */
export type OwnerPlatformList = (
  platform: OwnerPlatform,
  kind: OwnerPlatformKind,
  signal: AbortSignal | undefined,
  hint?: string,
) => Promise<readonly OwnerPlatformTarget[] | undefined>

export interface OwnerPlatformAccessOptions {
  readonly status: () => Promise<{ readonly qq: boolean; readonly bilibili: boolean }>
  readonly list: OwnerPlatformList
  readonly send: (intent: OutboundIntent) => Promise<EndpointActionOutcome>
  readonly now?: () => number
}

export type OwnerPlatformCode =
  | 'OK'
  | 'SENT'
  | 'REPLAYED'
  | 'VERIFY_BEFORE_RESEND'
  | 'UNAVAILABLE'
  | 'INVALID_ARGUMENT'
  | 'FORBIDDEN'
  | 'TARGET_INVALID'
  | 'TARGET_NOT_FOUND'
  | 'TARGET_AMBIGUOUS'
  | 'TEXT_INVALID'
  | 'EGRESS_DENIED'
  | 'SEND_FAILED'
  | 'ABORTED'

export interface OwnerPlatformListItem {
  readonly id: string
  readonly label: string
  readonly platform: OwnerPlatformTarget['platform']
  readonly kind: OwnerPlatformKind
}

export interface OwnerPlatformStatus {
  readonly ok: true
  readonly code: 'OK'
  readonly qq: boolean
  readonly bilibili: boolean
}

export interface OwnerPlatformPage {
  readonly ok: true
  readonly code: 'OK'
  readonly platform: OwnerPlatform
  readonly kind: OwnerPlatformKind
  readonly targets: readonly OwnerPlatformListItem[]
  /** 下一页游标；无更多时缺省。不暴露会话键。 */
  readonly nextCursor?: number
}

export interface OwnerPlatformSent {
  readonly ok: true
  readonly code: 'SENT' | 'REPLAYED'
  readonly state: 'acked'
  readonly intentKey: string
  readonly targetId: string
  readonly replayed: boolean
}

export interface OwnerPlatformVerify {
  readonly ok: false
  readonly code: 'VERIFY_BEFORE_RESEND'
  readonly state: 'uncertain'
  readonly intentKey: string
  readonly targetId: string
  readonly replayed: boolean
  readonly reason: 'uncertain' | 'ok-but-empty' | 'aborted'
}

export interface OwnerPlatformRejected {
  readonly ok: false
  readonly code: Exclude<OwnerPlatformCode, 'OK' | 'SENT' | 'REPLAYED' | 'VERIFY_BEFORE_RESEND'>
}

export type OwnerPlatformResult = OwnerPlatformStatus | OwnerPlatformPage | OwnerPlatformSent | OwnerPlatformVerify | OwnerPlatformRejected

/* ── 校验 ─────────────────────────────────────────────────────────────── */

const LIST_LIMIT_DEFAULT = 10
const LIST_LIMIT_MAX = 20
const TEXT_MAX_CHARS = 2000
const ID_MAX_CHARS = 64
const QQ_NUMBER = /^\d{5,12}$/u
const BILI_UID = /^\d{1,20}$/u
const ENDPOINT_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u

const reject = (code: OwnerPlatformRejected['code']): OwnerPlatformRejected => ({ ok: false, code })
const isAborted = (signal: AbortSignal | undefined): boolean => signal !== undefined && signal.aborted

/** 只认纯文本：CQ 码 / 段标记直接拒绝，不做解析；返回去首尾空白后的正文。 */
function plainText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (/\[CQ:[^\]]*\]/iu.test(value)) return undefined
  const text = value.trim()
  return text.length === 0 || text.length > TEXT_MAX_CHARS ? undefined : text
}

/** 匹配词：QQ 号 / UID / 精确昵称；空串与超长一律不是有效查询词。 */
function term(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length === 0 || text.length > ID_MAX_CHARS ? undefined : text
}

interface VerifiedTarget {
  readonly target: OwnerPlatformTarget
  /** 实际目标稳定键（含端点与会话键），用于回执/in-flight，保证"同实际目标"。 */
  readonly key: string
}

/** 目录项是否符合本次平台/种类：平台族一致，会话键与 ID 按真实协议严格自洽。 */
function verify(item: OwnerPlatformTarget, platform: OwnerPlatform, kind: OwnerPlatformKind): VerifiedTarget | undefined {
  const { id, label, conversationId } = item
  if (typeof id !== 'string' || typeof label !== 'string' || typeof conversationId !== 'string') return undefined
  const labelText = label.trim()
  if (labelText.length === 0 || labelText.length > 128) return undefined
  if (platform === 'qq') {
    if (item.platform !== 'qq-snowluma' && item.platform !== 'qq-napcat') return undefined
    const suffix = `:${kind}:${id}`
    if (!QQ_NUMBER.test(id) || !conversationId.endsWith(suffix)) return undefined
    if (!ENDPOINT_ID.test(conversationId.slice(0, -suffix.length))) return undefined
  } else {
    if (item.platform !== 'bilibili' || kind !== 'private') return undefined
    if (!BILI_UID.test(id) || conversationId !== `bilibili:dm:${id}`) return undefined
  }
  const target: OwnerPlatformTarget = { id, label: labelText, conversationId, platform: item.platform }
  return { target, key: `${item.platform}|${kind}|${conversationId}` }
}

/** 命中：ID（QQ 号 / B 站 UID）或精确 label；`fuzzy` 只给 list 的 query 做子串筛选。 */
function matches(item: VerifiedTarget, hint: string, fuzzy: boolean): boolean {
  if (item.target.id === hint || item.target.label === hint) return true
  return fuzzy && item.target.label.includes(hint)
}

function replayOf(result: OwnerPlatformSent | OwnerPlatformVerify): OwnerPlatformSent | OwnerPlatformVerify {
  return result.ok ? { ...result, code: 'REPLAYED', replayed: true } : { ...result, replayed: true }
}

function denyCode(code: EgressDenyCode): 'TARGET_INVALID' | 'EGRESS_DENIED' {
  return code === 'TARGET_UNBOUND' || code === 'TARGET_INACTIVE' || code === 'RECIPIENT_MISMATCH' ? 'TARGET_INVALID' : 'EGRESS_DENIED'
}

/* ── 工厂 ─────────────────────────────────────────────────────────────── */

export function createOwnerPlatformAccess(options: OwnerPlatformAccessOptions) {
  const now = options.now ?? Date.now
  const receipts = new Map<string, OwnerPlatformSent | OwnerPlatformVerify>()
  const inFlight = new Map<string, Promise<OwnerPlatformSent | OwnerPlatformVerify | OwnerPlatformRejected>>()

  const stillOwner = (invocation: OwnerPlatformInvocation): boolean => {
    if (typeof invocation.requestKey !== 'string' || invocation.requestKey.length === 0) return false
    if (typeof invocation.callerSessionId !== 'string' || invocation.callerSessionId.length === 0) return false
    try {
      return invocation.authorized() === true
    } catch {
      return false
    }
  }

  async function runStatus(invocation: OwnerPlatformInvocation): Promise<OwnerPlatformStatus | OwnerPlatformRejected> {
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    let value: unknown
    try {
      value = await options.status()
    } catch {
      return reject('UNAVAILABLE')
    }
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    const probe = (value ?? {}) as { readonly qq?: unknown; readonly bilibili?: unknown }
    const { qq, bilibili } = probe
    return typeof qq === 'boolean' && typeof bilibili === 'boolean' ? { ok: true, code: 'OK', qq, bilibili } : reject('UNAVAILABLE')
  }

  async function runList(
    request: OwnerPlatformRequest,
    invocation: OwnerPlatformInvocation,
    signal: AbortSignal | undefined,
  ): Promise<OwnerPlatformPage | OwnerPlatformRejected> {
    const { platform } = request
    if (platform !== 'qq' && platform !== 'bilibili') return reject('INVALID_ARGUMENT')
    const kind = request.kind ?? 'private'
    if ((kind !== 'group' && kind !== 'private') || (platform === 'bilibili' && kind !== 'private')) return reject('INVALID_ARGUMENT')
    const query = request.query === undefined ? undefined : term(request.query)
    if (request.query !== undefined && query === undefined) return reject('INVALID_ARGUMENT')
    const limit = request.limit ?? LIST_LIMIT_DEFAULT
    if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1) return reject('INVALID_ARGUMENT')
    const cursor = request.cursor ?? 0
    if (!Number.isInteger(cursor) || cursor < 0) return reject('INVALID_ARGUMENT')
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    if (isAborted(signal)) return reject('ABORTED')

    let listed: readonly OwnerPlatformTarget[] | undefined
    try {
      listed = await options.list(platform, kind, signal, query)
    } catch {
      return reject('UNAVAILABLE')
    }
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    if (isAborted(signal)) return reject('ABORTED')
    if (!Array.isArray(listed)) return reject('UNAVAILABLE')

    const seen = new Set<string>()
    const items: OwnerPlatformListItem[] = []
    for (const candidate of listed) {
      const verified = verify(candidate, platform, kind)
      if (verified === undefined || seen.has(verified.key)) continue
      if (query !== undefined && !matches(verified, query, true)) continue
      seen.add(verified.key)
      items.push({ id: verified.target.id, label: verified.target.label, platform: verified.target.platform, kind })
    }
    items.sort((left, right) => left.id.localeCompare(right.id, 'en', { numeric: true }))
    const page = items.slice(cursor, Math.min(items.length, cursor + Math.min(limit, LIST_LIMIT_MAX)))
    const end = cursor + page.length
    return { ok: true, code: 'OK', platform, kind, targets: page, ...(end < items.length ? { nextCursor: end } : {}) }
  }

  async function runSend(
    request: OwnerPlatformRequest,
    invocation: OwnerPlatformInvocation,
    signal: AbortSignal | undefined,
  ): Promise<OwnerPlatformSent | OwnerPlatformVerify | OwnerPlatformRejected> {
    const { platform } = request
    if (platform !== 'qq' && platform !== 'bilibili') return reject('INVALID_ARGUMENT')
    const kind = request.kind ?? 'private'
    if ((kind !== 'group' && kind !== 'private') || (platform === 'bilibili' && kind !== 'private')) return reject('INVALID_ARGUMENT')
    const target = term(request.target)
    if (target === undefined) return reject('TARGET_INVALID')
    if (platform === 'qq' && !QQ_NUMBER.test(target)) return reject('TARGET_INVALID')
    const text = plainText(request.text)
    if (text === undefined) return reject('TEXT_INVALID')
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    if (isAborted(signal)) return reject('ABORTED')

    // 本次真实目录：target 作为 hint；命中必须唯一。
    let listed: readonly OwnerPlatformTarget[] | undefined
    try {
      listed = await options.list(platform, kind, signal, target)
    } catch {
      return reject('UNAVAILABLE')
    }
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    if (isAborted(signal)) return reject('ABORTED')
    if (!Array.isArray(listed)) return reject('UNAVAILABLE')
    const hits = new Map<string, VerifiedTarget>()
    for (const candidate of listed) {
      const verified = verify(candidate, platform, kind)
      if (verified !== undefined && matches(verified, target, false)) hits.set(verified.key, verified)
    }
    if (hits.size === 0) return reject('TARGET_NOT_FOUND')
    if (hits.size > 1) return reject('TARGET_AMBIGUOUS')
    const hit = [...hits.values()][0]
    if (hit === undefined) return reject('TARGET_NOT_FOUND')
    if (isAborted(signal)) return reject('ABORTED')

    const key = createHash('sha256').update(JSON.stringify([invocation.callerSessionId, invocation.requestKey, hit.key, text])).digest('hex')
    const receipt = receipts.get(key)
    if (receipt !== undefined) return replayOf(receipt)
    const running = inFlight.get(key)
    if (running !== undefined) {
      const shared = await running
      if (!stillOwner(invocation)) return reject('FORBIDDEN')
      if (isAborted(signal)) return reject('ABORTED')
      return shared.ok || shared.code === 'VERIFY_BEFORE_RESEND' ? replayOf(shared) : shared
    }

    const attempt = deliver(invocation, hit, kind, text, signal, `owner-platform:${key}`)
    inFlight.set(key, attempt)
    try {
      const result = await attempt
      if (result.ok || result.code === 'VERIFY_BEFORE_RESEND') {
        receipts.set(key, result)
        const oldest = receipts.keys().next().value
        if (receipts.size > 512 && oldest !== undefined) receipts.delete(oldest)
      }
      return result
    } finally {
      inFlight.delete(key)
    }
  }

  /** 单次发送：主人授权 → 出站裁决 → 写前重核 → 外部写。 */
  async function deliver(
    invocation: OwnerPlatformInvocation,
    hit: VerifiedTarget,
    kind: OwnerPlatformKind,
    text: string,
    signal: AbortSignal | undefined,
    intentKey: string,
  ): Promise<OwnerPlatformSent | OwnerPlatformVerify | OwnerPlatformRejected> {
    const { target } = hit
    const conversationId = target.conversationId as ConversationId
    const caller = invocation.callerSessionId as ConversationId
    // 只有 QQ 好友（private）带 targetContactId；群与 B 站私信都没有联系人号。
    const contact = target.platform === 'bilibili' || kind === 'group' ? undefined : (target.id as ContactId)
    const intent: OutboundIntent = {
      intentKey,
      platform: target.platform,
      conversationId,
      ...(contact === undefined ? {} : { targetContactId: contact }),
      segments: buildReplySegments(text, { allowMention: target.platform !== 'bilibili' && kind === 'group', allowMentionAll: false }),
      producedBy: 'owner-platform',
      createdAt: new Date(now()).toISOString(),
    }
    // 单次主人授权：调用方是已验证主人会话，目标必须是本次目录给出的真实会话；仅此意图让渡跨会话。
    const decision = decideOutbound(
      intent,
      [
        { conversationId: caller, role: 'owner', active: true },
        { conversationId, ...(contact === undefined ? {} : { contactId: contact }), role: 'member', active: true },
      ],
      { conversationId: caller, role: 'owner', delegatedCrossSend: true },
      text,
    )
    if (decision.kind === 'deny') return reject(denyCode(decision.code))
    if (!stillOwner(invocation)) return reject('FORBIDDEN')
    if (isAborted(signal)) return reject('ABORTED')

    let outcome: unknown
    try {
      outcome = await options.send(intent)
    } catch {
      outcome = undefined
    }
    if (isAborted(signal)) {
      return { ok: false, code: 'VERIFY_BEFORE_RESEND', state: 'uncertain', intentKey, targetId: target.id, replayed: false, reason: 'aborted' }
    }
    const kindOf = ((outcome ?? {}) as { kind?: unknown }).kind
    if (kindOf === 'ok') return { ok: true, code: 'SENT', state: 'acked', intentKey, targetId: target.id, replayed: false }
    if (kindOf === 'failed' && target.platform !== 'bilibili') return reject('SEND_FAILED')
    return {
      ok: false,
      code: 'VERIFY_BEFORE_RESEND',
      state: 'uncertain',
      intentKey,
      targetId: target.id,
      replayed: false,
      reason: kindOf === 'ok-but-empty' ? 'ok-but-empty' : 'uncertain',
    }
  }

  return async function ownerPlatformAccess(
    request: OwnerPlatformRequest,
    invocation: OwnerPlatformInvocation,
    signal?: AbortSignal,
  ): Promise<OwnerPlatformResult> {
    try {
      if (request === null || typeof request !== 'object') return reject('INVALID_ARGUMENT')
      if (request.action === 'status') return await runStatus(invocation)
      if (request.action === 'list') return await runList(request, invocation, signal)
      if (request.action === 'send') return await runSend(request, invocation, signal)
      return reject('INVALID_ARGUMENT')
    } catch {
      return reject('UNAVAILABLE')
    }
  }
}
