/**
 * 入站事件解析：OneBot v11 原始事件 → 契约的 `EventEnvelope`。
 *
 * 这是通道层唯一的事件生产入口（§03.2：通道层是唯一事件生产方）。规则：
 *
 * 1. **不猜**：缺字段就拒绝（返回带原因的 `ParseRejection`），不补默认值糊过去；
 * 2. **self_id 必须校验**（§04.9）：与端点声明的 Bot 账号不一致的事件直接丢弃并给出原因；
 * 3. **幂等键必须跨重启稳定**：`dedupeKey` 只由协议字段与 `endpointId` 组成，不用时间戳或随机数
 *    （`message_id` 只在端点内唯一，所以 `endpointId` 必须在键里，见契约 JSDoc）；
 * 4. **身份解析可注入**：QQ 号直接来自协议 `sender.user_id`；B 站昵称、微信号属于身份模块
 *    （task-8），通过 `resolveIdentities` 注入，解析层不自己猜；
 * 5. **原文保留**：`segments` 用三段并存；非消息事件用一条摘要段承载原始字段，业务不得当消息渲染。
 *
 * 失败语义：解析失败不抛异常，返回 `{ ok: false, rejection }`；调用方计数并丢弃。
 */

import type { ContactId, ConversationId, LocalMessageId } from '../../contracts/common.ts';
import type { EndpointContext } from './endpoint-context.ts';
import type {
  EventEnvelope,
  EventSender,
  MessageSegment,
  ReplyRelation,
  SourceRef,
} from '../../contracts/events.ts';
import type { AudienceRole, PlatformIdentityKey, VisibilityConstraint } from '../../contracts/identity.ts';
import { parseMessageSegments } from './segment.ts';
import { asDisplayString, asIdString, asNumber, asRecord, type RawOneBotEvent } from './raw-types.ts';

/** 解析拒绝原因（每一条都对应"缺什么/不一致什么"，便于诊断页聚合）。 */
export type ParseRejectionReason =
  | 'not-object'
  | 'missing-post-type'
  | 'unsupported-post-type'
  | 'missing-self-id'
  | 'self-id-mismatch'
  | 'missing-message-id'
  | 'missing-sender'
  | 'missing-group-id'
  | 'empty-message'
  | 'too-many-segments';

export interface ParseRejection {
  readonly reason: ParseRejectionReason;
  /** 人类可读补充（已脱敏）；用于诊断页，不用于业务分支。 */
  readonly detail: string;
}

export type ParseResult = { readonly ok: true; readonly envelope: EventEnvelope } | { readonly ok: false; readonly rejection: ParseRejection };

/** 身份解析输入（由 task-8 的身份模块提供实现）。 */
export interface IdentityResolveInput {
  readonly platform: EndpointContext['platform'];
  readonly uin?: string;
  readonly displayName?: string;
}

export interface ParseDeps {
  /** 时钟（毫秒）。默认 `Date.now`。 */
  readonly now?: () => number;
  /** 事件 ID 生成器。默认 `evt-<递增>`。 */
  readonly nextEventId?: () => string;
  /** 会话 ID 生成器；同一端点同一会话必须稳定。 */
  readonly makeConversationId?: (ctx: EndpointContext, kind: 'private' | 'group', externalKey: string) => ConversationId;
  /** 身份键解析（QQ 号默认直接由协议给出；其它平台必须注入）。 */
  readonly resolveIdentities?: (input: IdentityResolveInput) => readonly PlatformIdentityKey[];
  /** 身份键 → 本地联系人。未解析到就返回 undefined（不猜）。 */
  readonly resolveContact?: (identities: readonly PlatformIdentityKey[]) => ContactId | undefined;
  /** 受众角色（本底座的授权结论，不是平台角色）。默认 `guest`。 */
  readonly resolveRole?: (input: { readonly identities: readonly PlatformIdentityKey[]; readonly platformRole?: string }) => AudienceRole;
  /** 协议 message_id → 本地消息记录（用于 `replyTo` 弱引用）。 */
  readonly lookupLocalMessage?: (rawReplyId: string) => LocalMessageId | undefined;
  /** 单事件段数上限（与 transport 的 `EventLimits` 对齐，默认 200）。 */
  readonly maxSegments?: number;
}

const DEFAULT_MAX_SEGMENTS = 200;

function toIso(value: number): string {
  return new Date(value).toISOString();
}

function secondsToIso(value: unknown, fallbackMs: number): { iso: string; fromPlatform: boolean } {
  const seconds = asNumber(value);
  if (seconds === undefined || seconds <= 0) return { iso: toIso(fallbackMs), fromPlatform: false };
  const ms = Math.round(seconds * 1000);
  if (!Number.isFinite(ms) || ms <= 0) return { iso: toIso(fallbackMs), fromPlatform: false };
  return { iso: toIso(ms), fromPlatform: true };
}

/** 构造系统发送者（用于 meta 事件：没有真实发送者，但不能因此伪造一个用户）。 */
function systemSender(): EventSender {
  return { identities: [], role: 'guest', displayName: '(endpoint)' };
}

function buildSender(
  deps: ParseDeps,
  input: { readonly uin?: string; readonly displayName?: string; readonly platformRole?: string; readonly platform: EndpointContext['platform'] },
): EventSender {
  const identities =
    deps.resolveIdentities !== undefined
      ? deps.resolveIdentities({ platform: input.platform, uin: input.uin, displayName: input.displayName })
      : input.uin !== undefined
        ? ([{ kind: 'qq', uin: input.uin }] as const)
        : [];
  const contactId = deps.resolveContact?.(identities);
  const role: AudienceRole = deps.resolveRole?.({ identities, platformRole: input.platformRole }) ?? 'guest';
  return {
    displayName: input.displayName,
    identities,
    contactId,
    role,
    platformRole: input.platformRole,
  };
}

function makeSource(input: {
  readonly trust: SourceRef['trust'];
  readonly author?: string;
  readonly at: string;
  readonly locator: string;
}): SourceRef {
  return { trust: input.trust, kind: 'channel', author: input.author, at: input.at, locator: input.locator };
}

/**
 * 摘要段：给 notice / request / meta 用。
 *
 * 为什么用段承载：契约的 `EventEnvelope.segments` 是必填，而这些事件不是消息。把原始字段
 * 结构化留在 `raw` 里，既满足"原文必须保留"（§06.3 取证），也明确告诉业务"这不是可渲染消息"。
 */
function eventSummarySegment(postType: string, raw: RawOneBotEvent): MessageSegment {
  return {
    type: `event:${postType}`,
    raw: raw as unknown as Readonly<Record<string, unknown>>,
    normalized: { kind: 'unknown' },
  };
}

export function createEventParser(deps: ParseDeps = {}) {
  const now = deps.now ?? Date.now;
  let seq = 0;
  const nextEventId = deps.nextEventId ?? (() => `evt-${++seq}`);
  const maxSegments = deps.maxSegments ?? DEFAULT_MAX_SEGMENTS;
  const makeConversationId =
    deps.makeConversationId ??
    ((ctx: EndpointContext, kind: 'private' | 'group', externalKey: string) =>
      `${ctx.endpointId}:${kind}:${externalKey}` as ConversationId);

  const reject = (reason: ParseRejectionReason, detail: string): ParseResult => ({
    ok: false,
    rejection: { reason, detail },
  });

  function parse(raw: unknown, ctx: EndpointContext): ParseResult {
    const event = asRecord(raw);
    if (event === undefined) return reject('not-object', '事件不是对象');
    const typed = event as RawOneBotEvent;

    const postType = asDisplayString(typed.post_type);
    if (postType === undefined || postType === '') return reject('missing-post-type', '缺少 post_type');
    if (!['message', 'message_sent', 'notice', 'request', 'meta_event'].includes(postType)) {
      return reject('unsupported-post-type', `未支持的 post_type=${postType}`);
    }

    const selfId = asIdString(typed.self_id);
    if (selfId === undefined) return reject('missing-self-id', '缺少 self_id');
    if (selfId !== ctx.platformSelfId) {
      return reject('self-id-mismatch', `事件 self_id=${selfId} 与端点 Bot 账号不一致`);
    }

    const receivedMs = now();
    const receivedAt = toIso(receivedMs);
    const occurred = secondsToIso(typed.time, receivedMs);
    const rawSizeBytes = Buffer.byteLength(JSON.stringify(event), 'utf8');

    const base = {
      platform: ctx.platform,
      endpointId: ctx.endpointId,
      transportRole: ctx.transportRole,
      botAccountId: ctx.botAccountId,
      platformSelfId: selfId,
      receivedAt,
      occurredAt: occurred.iso,
      timeFromPlatform: occurred.fromPlatform,
      rawSizeBytes,
    } as const;

    /* ── message / message_sent ───────────────────────────────────────────── */
    if (postType === 'message' || postType === 'message_sent') {
      const messageType = asDisplayString(typed.message_type);
      const isGroup = messageType === 'group';
      if (!isGroup && messageType !== 'private') {
        return reject('unsupported-post-type', `未支持的 message_type=${messageType ?? '(缺失)'}`);
      }

      const messageId = asIdString(typed.message_id);
      if (messageId === undefined) return reject('missing-message-id', '缺少 message_id');

      const groupIdRaw = asIdString(typed.group_id);
      const targetId = asIdString(typed.target_id);
      // `message_sent`（自身消息）没有 group_id，端点给的是 `target_id`（群号或好友 QQ 号）
      const groupId = groupIdRaw ?? (postType === 'message_sent' ? targetId : undefined);
      const userId = asIdString(typed.user_id);
      if (isGroup && groupId === undefined) return reject('missing-group-id', '群消息缺少 group_id');

      const senderRecord = asRecord(typed.sender);
      const displayName = isGroup
        ? asDisplayString(senderRecord?.card) ?? asDisplayString(senderRecord?.nickname)
        : asDisplayString(senderRecord?.nickname);

      // 私聊会话键是对端账号；群聊会话键是群号（群号与成员 QQ 号分开，§05 表格）。
      // 自身消息的 `user_id` 是 Bot 自己，所以私聊键要用 `target_id`。
      const externalKey = isGroup
        ? (groupId as string)
        : postType === 'message_sent'
          ? (targetId ?? userId)
          : userId;
      if (externalKey === undefined) return reject('missing-sender', '缺少 user_id（私聊会话键）');

      const segments = parseMessageSegments(typed.message, typed.raw_message);
      if (segments.length === 0) return reject('empty-message', 'message 与 raw_message 都为空');
      if (segments.length > maxSegments) {
        return reject('too-many-segments', `段数 ${segments.length} 超过上限 ${maxSegments}`);
      }

      const sender = buildSender(deps, {
        platform: ctx.platform,
        uin: userId,
        displayName,
        platformRole: isGroup ? asDisplayString(senderRecord?.role) : undefined,
      });

      const replySegment = segments.find((segment) => segment.type === 'reply');
      let reply: ReplyRelation | undefined;
      if (replySegment !== undefined) {
        const rawReplyId = asIdString(asRecord(replySegment.raw.data)?.id);
        if (rawReplyId !== undefined) {
          const localId = deps.lookupLocalMessage?.(rawReplyId);
          reply =
            localId === undefined
              ? deps.lookupLocalMessage === undefined
                ? { rawReplyId }
                : { rawReplyId, broken: true }
              : { rawReplyId, replyTo: localId };
        }
      }

      const conversationId = makeConversationId(ctx, isGroup ? 'group' : 'private', externalKey);
      const visibility: VisibilityConstraint = isGroup
        ? { scope: 'group_public', ownerConversationId: conversationId }
        : sender.contactId === undefined
          ? { scope: 'contact_private' }
          : { scope: 'contact_private', ownerContactId: sender.contactId };

      const envelope: EventEnvelope = {
        ...base,
        eventId: nextEventId(),
        dedupeKey: `${ctx.endpointId}|${postType}|${selfId}|${messageId}`,
        conversationId,
        conversationKind: isGroup ? 'group' : 'private',
        groupNumber: isGroup ? groupId : undefined,
        sender,
        rawMessageId: messageId,
        kind: isGroup ? `message:${postType}:group` : `message:${postType}:private`,
        segments,
        reply,
        source: makeSource({
          trust: 'user-request',
          author: displayName,
          at: occurred.iso,
          locator: `endpoint:${ctx.endpointId}/message:${messageId}`,
        }),
        visibility,
      };
      return { ok: true, envelope };
    }

    /* ── notice ───────────────────────────────────────────────────────────── */
    if (postType === 'notice') {
      const noticeType = asDisplayString(typed.notice_type) ?? 'unknown';
      const subType = asDisplayString(typed.sub_type);
      const groupId = asIdString(typed.group_id);
      const userId = asIdString(typed.user_id);
      const operatorId = asIdString(typed.operator_id);
      const messageId = asIdString(typed.message_id);
      const targetId = asIdString(typed.target_id);

      const isGroup = groupId !== undefined;
      const externalKey = isGroup ? (groupId as string) : userId;
      if (externalKey === undefined) return reject('missing-sender', '通知事件缺少 user_id 与 group_id');

      const sender = buildSender(deps, {
        platform: ctx.platform,
        uin: userId,
        displayName: undefined,
        platformRole: undefined,
      });
      const conversationId = makeConversationId(ctx, isGroup ? 'group' : 'private', externalKey);

      const envelope: EventEnvelope = {
        ...base,
        eventId: nextEventId(),
        // 通知事件没有统一序号；用"类型 + 目标 + 时间"拼稳定键，避免重复投递触发两次处理。
        dedupeKey: `${ctx.endpointId}|notice|${selfId}|${noticeType}|${subType ?? ''}|${messageId ?? groupId ?? ''}|${operatorId ?? userId ?? ''}|${String(typed.time ?? '')}`,
        conversationId,
        conversationKind: isGroup ? 'group' : 'private',
        groupNumber: groupId,
        sender,
        rawMessageId: messageId,
        kind: subType === undefined ? `notice:${noticeType}` : `notice:${noticeType}:${subType}`,
        segments: [eventSummarySegment('notice', typed)],
        source: makeSource({
          trust: 'user-request',
          at: occurred.iso,
          locator: `endpoint:${ctx.endpointId}/notice:${noticeType}${subType === undefined ? '' : `/${subType}`}${targetId === undefined ? '' : `#target=${targetId}`}`,
        }),
        visibility: isGroup
          ? { scope: 'group_public', ownerConversationId: conversationId }
          : sender.contactId === undefined
            ? { scope: 'contact_private' }
            : { scope: 'contact_private', ownerContactId: sender.contactId },
      };
      return { ok: true, envelope };
    }

    /* ── request ──────────────────────────────────────────────────────────── */
    if (postType === 'request') {
      const requestType = asDisplayString(typed.request_type) ?? 'unknown';
      const flag = asIdString(typed.flag);
      if (flag === undefined) return reject('missing-message-id', '请求事件缺少 flag（无法幂等）');
      const groupId = asIdString(typed.group_id);
      const userId = asIdString(typed.user_id);
      const isGroup = groupId !== undefined;
      const externalKey = isGroup ? (groupId as string) : userId;
      if (externalKey === undefined) return reject('missing-sender', '请求事件缺少 user_id 与 group_id');

      const sender = buildSender(deps, { platform: ctx.platform, uin: userId });
      const conversationId = makeConversationId(ctx, isGroup ? 'group' : 'private', externalKey);

      const envelope: EventEnvelope = {
        ...base,
        eventId: nextEventId(),
        dedupeKey: `${ctx.endpointId}|request|${selfId}|${requestType}|${flag}`,
        conversationId,
        conversationKind: isGroup ? 'group' : 'private',
        groupNumber: groupId,
        sender,
        kind: `request:${requestType}`,
        segments: [eventSummarySegment('request', typed)],
        source: makeSource({
          trust: 'user-request',
          at: occurred.iso,
          locator: `endpoint:${ctx.endpointId}/request:${requestType}`,
        }),
        visibility: isGroup
          ? { scope: 'group_public', ownerConversationId: conversationId }
          : sender.contactId === undefined
            ? { scope: 'contact_private' }
            : { scope: 'contact_private', ownerContactId: sender.contactId },
      };
      return { ok: true, envelope };
    }

    /* ── meta_event ───────────────────────────────────────────────────────── */
    const metaType = asDisplayString(typed.meta_event_type) ?? 'unknown';
    const interval = asNumber(typed.interval);
    const envelope: EventEnvelope = {
      ...base,
      eventId: nextEventId(),
      dedupeKey: `${ctx.endpointId}|meta|${selfId}|${metaType}|${interval === undefined ? '' : String(interval)}|${String(typed.time ?? '')}`,
      conversationId: `${ctx.endpointId}:meta:${metaType}` as ConversationId,
      conversationKind: 'private',
      sender: systemSender(),
      kind: `meta-event:${metaType}`,
      segments: [eventSummarySegment('meta_event', typed)],
      // 端点自身状态不是用户请求；按最不信任处理（§06.2），业务不得据此建立身份或记忆。
      source: makeSource({
        trust: 'external-evidence',
        at: occurred.iso,
        locator: `endpoint:${ctx.endpointId}/meta:${metaType}`,
      }),
      visibility: { scope: 'platform_interaction' },
    };
    return { ok: true, envelope };
  }

  return { parse };
}

/** 解析器类型（供上层依赖注入，不暴露内部实现）。 */
export type EventParser = ReturnType<typeof createEventParser>;

/** 便于测试断言：某种事件的 kind 前缀。 */
export function isHeartbeat(envelope: EventEnvelope): boolean {
  return envelope.kind === 'meta-event:heartbeat';
}

/** 便于测试断言：事件是否用于回环抑制（自身消息）。 */
export function isSelfMessage(envelope: EventEnvelope): boolean {
  return envelope.kind.startsWith('message:message_sent');
}
