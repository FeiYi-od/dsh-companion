/**
 * 入站门禁（§04.9 端点安全、§06.1 威胁入口、§05.10 配对与访问控制）。
 *
 * 定位：解析之后的**最后一道确定性检查**。它不解析协议、不读网络，只对 `EventEnvelope`
 * 做"该不该进流水线"的判定，并把拒绝原因结构化（诊断页按原因聚合，不做自由文本匹配）。
 *
 * 检查顺序（短路，命中即拒）：
 * 1. 端点白名单：没登记的端点一律拒（防止配置漂移后被别人接上）；
 * 2. 鉴权：`WS-OUT` / `HTTP-REPORT` 是"对端连我们"，必须已通过 token 校验；
 * 3. self_id：事件声明的 Bot 账号必须与端点绑定的一致（多账号共用端点/端点被接管）；
 * 4. 尺寸与段数：纵深防御（transport 已按帧做过一次，这里按信封再做一次）；
 * 5. 发送者身份：`identities` 为空且角色不是 `guest` 视为配置错误（不许"没识别出人却给了权限"）；
 * 6. 角色白名单：可选，用于"只响应主人/白名单"这类部署。
 *
 * 失败语义：拒绝不抛异常，返回 `{ allow: false, reason }` 并计数；允许也留痕（计数）。
 */

import type { EventEnvelope } from '../../contracts/events.ts';
import type { AudienceRole } from '../../contracts/identity.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';

export type IngressRejectReason =
  | 'unknown-endpoint'
  | 'not-authenticated'
  | 'self-id-mismatch'
  | 'too-large'
  | 'too-many-segments'
  | 'sender-unresolved-with-role'
  | 'role-not-allowed';

export type IngressDecision =
  | { readonly allow: true }
  | { readonly allow: false; readonly reason: IngressRejectReason; readonly detail: string };

export interface IngressEndpointPolicy {
  readonly endpointId: string;
  readonly transportRole: TransportRole;
  /** 该端点绑定的协议 Bot 账号（`self_id` 期望值）。 */
  readonly platformSelfId: string;
  /** 该端点是否已完成鉴权（`WS-OUT`/`HTTP-REPORT` 由握手时置位；`WS-IN`/`HTTP-API` 由 token 探测置位）。 */
  readonly authenticated: boolean;
}

export interface IngressPolicy {
  readonly endpoints: readonly IngressEndpointPolicy[];
  readonly maxBytes: number;
  readonly maxSegments: number;
  /** 只响应这些角色；省略表示不限制（但 `guest` 仍受白名单逻辑约束在上层）。 */
  readonly allowedRoles?: readonly AudienceRole[];
  /** 端点角色是否必须已验证鉴权（默认 true）。 */
  readonly requireAuthenticated?: boolean;
}

export interface IngressStats {
  readonly allowed: number;
  readonly rejected: number;
  readonly byReason: Readonly<Record<string, number>>;
}

export interface IngressGuard {
  check(envelope: EventEnvelope): IngressDecision;
  stats(): IngressStats;
  /** 端点鉴权状态变化（`WS-OUT` 握手成功/断开时调用）。 */
  markAuthenticated(endpointId: string, authenticated: boolean): void;
}

export function createIngressGuard(policy: IngressPolicy): IngressGuard {
  const byEndpoint = new Map(policy.endpoints.map((item) => [item.endpointId, { ...item }]));
  const requireAuthenticated = policy.requireAuthenticated ?? true;
  let allowed = 0;
  let rejected = 0;
  const byReason = new Map<string, number>();

  const deny = (reason: IngressRejectReason, detail: string): IngressDecision => {
    rejected += 1;
    byReason.set(reason, (byReason.get(reason) ?? 0) + 1);
    return { allow: false, reason, detail };
  };

  return {
    check(envelope) {
      const endpoint = byEndpoint.get(envelope.endpointId);
      if (endpoint === undefined) {
        return deny('unknown-endpoint', `端点 ${envelope.endpointId} 未登记`);
      }
      if (envelope.transportRole !== endpoint.transportRole) {
        // 同一 endpointId 不可能有两种传输角色；不一致说明装配层把上下文拼错了
        return deny('unknown-endpoint', `事件声明的传输角色 ${envelope.transportRole} 与端点登记不一致`);
      }
      if (requireAuthenticated && !endpoint.authenticated) {
        return deny('not-authenticated', `端点 ${envelope.endpointId} 尚未通过鉴权`);
      }
      if (envelope.platformSelfId !== endpoint.platformSelfId) {
        return deny(
          'self-id-mismatch',
          `事件 self_id=${envelope.platformSelfId} 与端点绑定 ${endpoint.platformSelfId} 不一致`,
        );
      }
      if (envelope.rawSizeBytes > policy.maxBytes) {
        return deny('too-large', `事件 ${envelope.rawSizeBytes} 字节超过上限 ${policy.maxBytes}`);
      }
      if (envelope.segments.length > policy.maxSegments) {
        return deny('too-many-segments', `段数 ${envelope.segments.length} 超过上限 ${policy.maxSegments}`);
      }
      if (envelope.sender.identities.length === 0 && envelope.sender.role !== 'guest') {
        return deny(
          'sender-unresolved-with-role',
          `发送者身份未解析却被授予角色 ${envelope.sender.role}（识别人与授予权限是两个步骤）`,
        );
      }
      if (policy.allowedRoles !== undefined && !policy.allowedRoles.includes(envelope.sender.role)) {
        return deny('role-not-allowed', `角色 ${envelope.sender.role} 不在允许列表内`);
      }
      allowed += 1;
      return { allow: true };
    },

    stats() {
      return { allowed, rejected, byReason: Object.fromEntries(byReason) };
    },

    markAuthenticated(endpointId, authenticated) {
      const endpoint = byEndpoint.get(endpointId);
      if (endpoint === undefined) return;
      byEndpoint.set(endpointId, { ...endpoint, authenticated });
    },
  };
}
