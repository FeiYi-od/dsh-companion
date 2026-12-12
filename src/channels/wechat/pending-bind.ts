/**
 * 微信「待绑定闭环」（§05.5 / §05.13）。
 *
 * 前提（矩阵 §10.1 的结论）：三个候选桥接（gtaifu / pan17 / NattoCB）都只给 openid 风格会话 ID，
 * **拿不到真实微信号**。所以微信这条腿做完整的目标不是"自动化识别"，而是：
 *
 * 未绑定（unbound） → 待核验（pending-review） → 已绑定（bound），并且每一步都可追溯、可撤销。
 *
 * 四条硬规则（代码即约束）：
 * 1. **提交不等于生效**：`submit()` 只把候选写进"待核验"，状态 `pending-review` 期间 `wechatId` 仍是 `null`。
 *    必须有人（管理端）再 `confirm()` 一次才算绑定 —— 防手误、防被别人的号顶替。
 * 2. **谁能写**：只有 `admin-panel` / `trusted-profile` 两个来源；`wxid_*`、openid（含 `@`/`:`）、
 *    手机号、昵称、消息正文自称一律拒绝（复用 `assertWritableWechatId`）。
 * 3. **绑定必须联动联系人**：绑定后把微信识别键挂到指定联系人，联系人 `revision` 递增（`bindRevision` 口径）；
 *    解绑时摘掉该键并再次递增，**不删除联系人历史**。
 * 4. **一个微信号只能属于一个联系人**：`attachIdentity()` 会拒绝已归属他人的键（防止把两个人串成一条）。
 *
 * 不做的部分（lead 划定，能力表里标 `faulted` 就够）：语音气泡、群聊承诺、免扫码主动发消息、
 * 以及微信桥接协议本身（iLink 等）——本文件只提供状态机与管理面，**不实现协议**。
 */

import type { IsoTime, Result, Revision } from '../../contracts/common.ts';
import type { CapabilityStatus } from '../../contracts/capabilities.ts';
import type { Contact, WechatIdentityKey } from '../../contracts/identity.ts';
import type { ContactStore } from '../../core/identity/contacts.ts';
import {
  assertWritableWechatId,
  bindWechatIdentity,
  createPendingWechatKey,
  type WechatBindSource,
} from '../../core/identity/platforms.ts';
import { WECHAT_CAPABILITIES } from './capabilities.ts';

export type PendingBindState = 'unbound' | 'pending-review' | 'bound';

/** 一次候选提交的记录（拒绝也要留痕：事后能回答"当初为什么没绑上"）。 */
export interface PendingBindSubmission {
  /** 提交的候选值（只对管理端可见；不写日志、不进记忆）。 */
  readonly candidate: string;
  readonly source: WechatBindSource;
  readonly submittedBy: string;
  readonly accepted: boolean;
  /** 被拒原因（已脱敏）。 */
  readonly reason?: string;
  readonly at: IsoTime;
}

export interface WechatPendingBind {
  readonly pendingBindId: string;
  readonly botIdentityId: string;
  /** 协议内部 ID 分层（只作路由，永不作身份）。 */
  readonly protocol: { readonly accountId?: string; readonly peerId?: string };
  readonly state: PendingBindState;
  /** 真实微信号：**只有 `bound` 状态才非空**。 */
  readonly wechatId: string | null;
  /** 绑定的联系人（`bound` 后才有）。 */
  readonly contactId?: string;
  /** 状态机修订号：每次状态/键变化递增，供面板判断新旧。 */
  readonly revision: Revision;
  readonly createdAt: IsoTime;
  readonly updatedAt: IsoTime;
  readonly confirmedBy?: string;
  readonly boundAt?: IsoTime;
  readonly unboundAt?: IsoTime;
  /** 解绑原因（诊断用；`submissions` 只记候选提交，不混入解绑动作）。 */
  readonly unbindReason?: string;
  readonly submissions: readonly PendingBindSubmission[];
}

export interface OpenPendingBindInput {
  readonly botIdentityId: string;
  /** 省略时本地生成 `wxbind-<递增>`。 */
  readonly pendingBindId?: string;
  readonly accountId?: string;
  readonly peerId?: string;
}

export interface SubmitWechatIdInput {
  readonly wechatId: string;
  readonly source: WechatBindSource;
  readonly submittedBy: string;
}

export interface ConfirmBindInput {
  /** 确认人（管理端操作者）。必填：跨平台/跨人绑定不允许自动完成。 */
  readonly confirmedBy: string;
  /** 绑定到哪个本地联系人；省略表示只记录绑定状态，暂不挂联系人。 */
  readonly contactId?: string;
}

export interface WechatPendingBindStore {
  open(input: OpenPendingBindInput): WechatPendingBind;
  get(pendingBindId: string): WechatPendingBind | undefined;
  list(): readonly WechatPendingBind[];
  /** 提交候选 → 进待核验（`wechatId` 仍为 null）。 */
  submit(pendingBindId: string, input: SubmitWechatIdInput): Result<WechatPendingBind>;
  /** 人工确认 → 已绑定；若给了 `contactId`，同时把识别键挂到该联系人。 */
  confirm(pendingBindId: string, input: ConfirmBindInput): Promise<Result<{ readonly bind: WechatPendingBind; readonly contact?: Contact }>>;
  /** 解绑 → 回未绑定；摘掉联系人上的微信识别键（联系人历史不动）。 */
  unbind(pendingBindId: string, reason?: string): Promise<Result<WechatPendingBind>>;
  /** 当前应使用的识别键（unbound/pending-review → 待绑定键；bound → 含微信号的键）。 */
  keyOf(bind: WechatPendingBind): WechatIdentityKey;
}

export interface WechatAdapter {
  readonly capabilities: readonly CapabilityStatus[];
  /** 协议层是否可用：微信桥接协议不实现，恒为 false（能力表里对应项为 `faulted`）。 */
  readonly transportReady: false;
  readonly pendingBinds: WechatPendingBindStore;
}

export interface WechatAdapterOptions {
  readonly contacts?: ContactStore;
  readonly now?: () => number;
  readonly nextId?: () => string;
}

function toIso(ms: number): IsoTime {
  return new Date(ms).toISOString();
}

export function createWechatPendingBindStore(options: WechatAdapterOptions = {}): WechatPendingBindStore {
  const now = options.now ?? Date.now;
  let seq = 0;
  const nextId = options.nextId ?? (() => `wxbind-${++seq}`);
  const binds = new Map<string, WechatPendingBind>();

  const store = (bind: WechatPendingBind): WechatPendingBind => {
    binds.set(bind.pendingBindId, bind);
    return bind;
  };

  const illegal = (message: string, resource?: string): Result<never> => ({
    ok: false,
    error: { code: 'ILLEGAL_STATE', message, retryable: false, resource },
  });

  const api: WechatPendingBindStore = {
    open(input) {
      const at = toIso(now());
      return store({
        pendingBindId: input.pendingBindId ?? nextId(),
        botIdentityId: input.botIdentityId,
        protocol: { accountId: input.accountId, peerId: input.peerId },
        state: 'unbound',
        wechatId: null,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        submissions: [],
      });
    },

    get(pendingBindId) {
      return binds.get(pendingBindId);
    },

    list() {
      return [...binds.values()];
    },

    submit(pendingBindId, input) {
      const bind = binds.get(pendingBindId);
      if (bind === undefined) {
        return { ok: false, error: { code: 'NOT_FOUND', message: `待绑定记录不存在：${pendingBindId}`, retryable: false, resource: pendingBindId } };
      }
      if (bind.state === 'bound') return illegal('已绑定状态不能再次提交候选；请先解绑', pendingBindId);

      const checked = assertWritableWechatId(input.wechatId, input.source);
      const at = toIso(now());
      const submission: PendingBindSubmission = {
        candidate: input.wechatId,
        source: input.source,
        submittedBy: input.submittedBy,
        accepted: checked.ok,
        reason: checked.ok ? undefined : checked.error.message,
        at,
      };
      const next: WechatPendingBind = {
        ...bind,
        // 关键：提交通过也只进"待核验"，wechatId 仍为 null（提交 ≠ 生效）
        state: checked.ok ? 'pending-review' : bind.state,
        wechatId: bind.wechatId,
        submissions: [...bind.submissions, submission],
        revision: bind.revision + 1,
        updatedAt: at,
      };
      store(next);
      return { ok: true, value: next };
    },

    async confirm(pendingBindId, input) {
      const bind = binds.get(pendingBindId);
      if (bind === undefined) {
        return { ok: false, error: { code: 'NOT_FOUND', message: `待绑定记录不存在：${pendingBindId}`, retryable: false, resource: pendingBindId } };
      }
      if (bind.state !== 'pending-review') {
        return illegal('只有"待核验"状态才能确认绑定（先提交候选，再确认）', pendingBindId);
      }
      if (input.confirmedBy.trim() === '') {
        return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '绑定必须由管理端显式确认（confirmedBy 不能为空）', retryable: false, resource: pendingBindId } };
      }
      const candidate = [...bind.submissions].reverse().find((item) => item.accepted);
      if (candidate === undefined) {
        return illegal('没有通过校验的候选值，无法确认', pendingBindId);
      }
      const pendingKey = api.keyOf(bind);
      const boundKey = bindWechatIdentity(pendingKey, candidate.candidate, candidate.source);
      if (!boundKey.ok) return boundKey;

      const at = toIso(now());
      let contact: Contact | undefined;
      if (input.contactId !== undefined) {
        if (options.contacts === undefined) {
          return { ok: false, error: { code: 'UNAVAILABLE', message: '未提供联系人存储，无法挂载识别键', retryable: false, resource: input.contactId } };
        }
        const attached = options.contacts.attachIdentity(input.contactId, boundKey.value);
        if (!attached.ok) return attached;
        contact = attached.value;
      }

      const next: WechatPendingBind = {
        ...bind,
        state: 'bound',
        wechatId: boundKey.value.wechatId,
        contactId: input.contactId ?? bind.contactId,
        confirmedBy: input.confirmedBy,
        boundAt: at,
        updatedAt: at,
        revision: bind.revision + 1,
      };
      store(next);
      return { ok: true, value: { bind: next, contact } };
    },

    async unbind(pendingBindId, reason) {
      const bind = binds.get(pendingBindId);
      if (bind === undefined) {
        return { ok: false, error: { code: 'NOT_FOUND', message: `待绑定记录不存在：${pendingBindId}`, retryable: false, resource: pendingBindId } };
      }
      if (bind.state !== 'bound') return illegal('只有已绑定的记录才能解绑', pendingBindId);

      const oldKey = api.keyOf(bind);
      if (bind.contactId !== undefined && options.contacts !== undefined) {
        const detached = options.contacts.detachIdentity(bind.contactId, oldKey);
        // 联系人侧不存在该键不算致命（可能已被拆分/回收），但要留痕
        if (!detached.ok && detached.error.code !== 'NOT_FOUND') return detached;
      }

      const at = toIso(now());
      const next: WechatPendingBind = {
        ...bind,
        state: 'unbound',
        wechatId: null,
        contactId: undefined,
        confirmedBy: undefined,
        unboundAt: at,
        unbindReason: reason,
        updatedAt: at,
        revision: bind.revision + 1,
      };
      store(next);
      return { ok: true, value: next };
    },

    keyOf(bind) {
      if (bind.state === 'bound' && bind.wechatId !== null) {
        return { kind: 'wechat', wechatId: bind.wechatId, pendingBindId: bind.pendingBindId, protocol: bind.protocol };
      }
      return createPendingWechatKey({
        pendingBindId: bind.pendingBindId,
        accountId: bind.protocol.accountId,
        peerId: bind.protocol.peerId,
      });
    },
  };

  return api;
}

/** 组装微信适配器：能力位 + 待绑定闭环；**协议层不实现**（`transportReady` 恒 false）。 */
export function createWechatAdapter(options: WechatAdapterOptions = {}): WechatAdapter {
  return {
    capabilities: WECHAT_CAPABILITIES,
    transportReady: false,
    pendingBinds: createWechatPendingBindStore(options),
  };
}
