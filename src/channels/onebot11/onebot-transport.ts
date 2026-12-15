/**
 * OneBot 出站传输装配：**`transport.ts` 在生产里的唯一创建点**。
 *
 * 背景（lead 的架构结论）：`transport/transport.ts` 有完整实现（HTTP action / WS 客户端 /
 * 结果四分类 / action 台账），但 `src/index.ts` 的装配从来没创建过它 —— 于是
 * `init.sendOutbound === undefined`，`outbound-transport` 永久 `unavailable`。
 * 这不是 bug，是"零件齐了没人装"。
 *
 * 本文件是那个"装配件"：
 *   companion.env（connect-qq.mjs 写）
 *     → readCompanionEnvFile / resolveInlineToken
 *       → createOneBotTransport（本文件）
 *         → init.sendOutbound → outbox → 出站队列跑起来
 *
 * 设计取舍：
 * 1. **发送走 `HTTP-API`**（`createHttpActionClient`）：HTTP 是"一问一答"，没有共享连接状态，
 *    在 NAS 同机部署下最稳；WS 留给后续的事件流（收消息）与"在线"判定。
 * 2. **`conversationId` 决定 action**：本项目的会话键形如 `ep-xxx:group:10000101` /
 *    `ep-xxx:private:10020002`（`event-parser.ts` 生成）。解析不出就**明确失败**，
 *    不去猜"大概是发给谁"。
 * 3. **不在这里做重试**：结果四分类（ok / ok-but-empty / failed / uncertain）原样交给 outbox，
 *    由它按 §04.8 决定"能重发"还是"未决等核对"。
 */

import type { EndpointActionOutcome } from './transport/transport.ts';
import { createHttpActionClient, createToken } from './transport/transport.ts';
import { toRawSegments } from './segment.ts';
import { deriveHttpFromWs } from './companion-env.ts';
import { asRecord } from './raw-types.ts';
import type { OutboundIntent } from '../../contracts/events.ts';
import { qqAvatarUrl } from '../../host/dsh/avatar-store.ts';

export interface OnlineQqProfile {
  readonly account: string;
  readonly accountId: string;
  readonly nickname?: string;
  readonly avatarUrl: string;
}

export interface OneBotTransportOptions {
  /** `ws://127.0.0.1:3001`（同机部署固定用回环，避免 NAS 的 hairpin 问题）。 */
  readonly wsUrl: string;
  /** HTTP API 基址；省略时按 `ws://h:3001 → http://h:3000` 推导。 */
  readonly httpUrl?: string;
  /** 端点 token（来自 `inline:` 或凭据存储；**不打印**）。 */
  readonly token?: string;
  readonly botUin?: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

export interface OneBotTransport {
  /** 出站意图 → OneBot action。结果四分类原样返回。 */
  send(intent: OutboundIntent): Promise<EndpointActionOutcome>;
  /** 确认已登录账号，并优先读取该 QQ 的实时资料。 */
  probe(): Promise<
    | ({ readonly ok: true; readonly detail: string } & OnlineQqProfile)
    | { readonly ok: false; readonly detail: string }
  >;
  /**
   * 通用 action 调用（2026-11-09）。
   *
   * 为什么需要它：`send()` 只会发消息，但「改自己的昵称/群名片/头像」这些
   * 也是 OneBot 标准 action（`set_qq_profile` / `set_group_card` / `set_qq_avatar`）。
   * 没有这个口子，agent 就只能改配置再重启，做不到「自己改」。
   *
   * **不做任何参数校验** —— 校验在上层（`companion_profile` 工具）做，
   * 那里才知道"只能改自己"这条边界。这里只负责把 action 发出去并如实返回四分类。
   */
  callAction(action: string, params?: Record<string, unknown>): Promise<EndpointActionOutcome>;
  /** 请求 QQ 原生私聊文字输入提示。 */
  showPrivateTyping(conversationId: string): Promise<void>;
  /** 装配信息（不含 token；token 只报长度）。 */
  describe(): {
    readonly wsUrl: string;
    readonly httpUrl: string;
    readonly botUin: string | null;
    readonly tokenLength: number;
  };
}

/** 从会话键解析出 action 与目标 id；解析不出返回 `undefined`（不猜）。 */
export function conversationToAction(
  conversationId: string,
): { readonly action: string; readonly key: string; readonly id: string } | undefined {
  const match = /:(group|private):(.+)$/.exec(conversationId);
  if (match === null) return undefined;
  const [, kind, rawId] = match;
  if (kind === undefined || rawId === undefined || rawId === '') return undefined;
  const id = rawId;
  if (!/^\d{4,20}$/.test(id)) return undefined;
  return kind === 'group'
    ? { action: 'send_group_msg', key: 'group_id', id }
    : { action: 'send_private_msg', key: 'user_id', id };
}

export function createOneBotTransport(options: OneBotTransportOptions): OneBotTransport {
  const wsUrl = options.wsUrl;
  const httpUrl = options.httpUrl ?? deriveHttpFromWs(wsUrl);
  const token = createToken(options.token ?? '');
  const botUin = options.botUin ?? null;
  let accountMismatch = false;
  const clientOptions = {
    baseUrl: httpUrl,
    token,
    authMode: token.length > 0 ? 'bearer' as const : 'none' as const,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  };
  const client = createHttpActionClient(clientOptions);
  const quickClient = createHttpActionClient({ ...clientOptions, timeoutMs: Math.min(1200, options.timeoutMs ?? 1200) });

  return {
    async send(intent) {
      const target = conversationToAction(intent.conversationId);
      if (target === undefined || accountMismatch) {
        return {
          action: 'send_group_msg',
          kind: 'failed',
          httpStatus: 0,
          retcode: null,
          status: null,
          elapsedMs: 0,
          echo: null,
          dataPresent: false,
          failure: {
            code: 'invalid-action',
            message: accountMismatch
              ? 'OneBot 登录账号与配置的 Bot QQ 号不一致'
              : '会话键无法解析成发送目标（期望形如 ep-x:group:10000101）',
          },
        };
      }
      const message = toRawSegments(intent.segments);
      const memberNames = new Map<string, string>();
      if (target.action === 'send_group_msg') {
        const mentioned = new Set(message.flatMap((segment) => {
          const qq = asRecord(segment.data)?.qq;
          return segment.type === 'at' && typeof qq === 'string' && /^\d{5,12}$/u.test(qq) ? [qq] : [];
        }));
        await Promise.all([...mentioned].slice(0, 6).map(async (qq) => {
          const result = await quickClient.call('get_group_member_info', { group_id: target.id, user_id: qq });
          const member = result.kind === 'ok' ? asRecord(result.data) : undefined;
          if (member === undefined || String(member.user_id) !== qq ||
            (member.group_id !== undefined && String(member.group_id) !== target.id)) return;
          for (const value of [member.card, member.nickname]) {
            const name = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 80) : '';
            if (!name) continue;
            memberNames.set(qq, name);
            break;
          }
        }));
      }
      return client.call(target.action, {
        [target.key]: target.id,
        message: message.map((segment) => {
          const data = segment.type === 'at' ? asRecord(segment.data) : undefined;
          const name = typeof data?.qq === 'string' ? memberNames.get(data.qq) : undefined;
          return name === undefined ? segment : { ...segment, data: { ...data, name } };
        }),
      });
    },

    async probe() {
      const outcome = await client.call('get_login_info', {});
      if (outcome.kind === 'ok') {
        const login = asRecord(outcome.data);
        const userId = qqProfileId(login?.user_id);
        if (!/^\d{4,20}$/.test(userId)) return { ok: false, detail: 'OneBot 没有返回有效的登录 QQ 号' };
        accountMismatch = botUin !== null && userId !== botUin;
        if (accountMismatch) return { ok: false, detail: 'OneBot 登录账号与配置的 Bot QQ 号不一致' };
        // get_login_info can retain the nickname from login time after an edit.
        const live = await quickClient.call('get_stranger_info', { user_id: userId, no_cache: true });
        const profile = live.kind === 'ok' ? asRecord(live.data) : undefined;
        const currentName = qqProfileId(profile?.user_id) === userId ? qqProfileName(profile?.nickname) : undefined;
        const nickname = currentName ?? qqProfileName(login?.nickname);
        return {
          ok: true, detail: 'OneBot 登录信息有效',
          account: nickname ?? userId, accountId: userId, avatarUrl: qqAvatarUrl(userId),
          ...(nickname === undefined ? {} : { nickname }),
        };
      }
      if (outcome.kind === 'ok-but-empty') {
        return { ok: false, detail: 'get_login_info 返回 ok 但 data 为空（占位接口特征）' };
      }
      if (outcome.kind === 'uncertain') {
        return { ok: false, detail: `结果不确定：${outcome.uncertainReason ?? 'unknown'}` };
      }
      return { ok: false, detail: `${outcome.failure?.code ?? 'failed'}：${outcome.failure?.message ?? ''}` };
    },

    describe() {
      return { wsUrl, httpUrl, botUin, tokenLength: token.length };
    },

    async showPrivateTyping(conversationId) {
      const target = conversationToAction(conversationId);
      if (target === undefined || target.action !== 'send_private_msg' || accountMismatch) return;
      await quickClient.call('set_input_status', { user_id: target.id, event_type: 1 });
    },

    /**
     * 通用 action 调用。
     *
     * 只做一件事：把 action 名和参数原样发给端点，四分类结果原样返回。
     * **不在这里判"能不能改自己"** —— 那是上层工具的职责，
     * 因为只有它知道当前 bot 是谁、要改的是哪个群。
     */
    async callAction(action, params) {
      return (action === 'get_msg' ? quickClient : client).call(action, params ?? {});
    },
  };
}

function qqProfileId(value: unknown): string {
  if (typeof value === 'string') return value;
  return typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : '';
}

function qqProfileName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const nickname = value.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 80);
  return nickname === '' ? undefined : nickname;
}
