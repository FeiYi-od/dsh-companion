/**
 * 媒体发送装配：**`MediaStore.put` 的调用方**。
 *
 * 为什么必须有这一层（lead 的架构要求："零件齐了要有人装"）：
 * 落盘（`store.put`）与段构造（`buildMediaSegment`）是原子能力，但**没人把它们接进发送链路**，
 * 就等于"能力存在、永不触发"。本文件是唯一的装配点：
 *
 *   MediaStore.put（落盘，拿资源键）
 *     → buildMediaSegment（按端点能力选 base64 / 文件路径）
 *       → call('send_group_msg' | 'send_private_msg')（真正发出去）
 *         → EndpointActionOutcome（ok / ok-but-empty / failed / uncertain）
 *
 * 调用方：`src/core/media/image-share.ts`（生图分享）与后续的 `companion_share` 工具。
 * 预览：`preview()` 给"如果现在要发，会发什么"（不含完整 base64），用于 NAS 上人工核对。
 */

import type { Result } from '../../contracts/common.ts';
import type { MessageSegment } from '../../contracts/events.ts';
import type { MediaAsset } from '../../contracts/providers/media.ts';
import type { EndpointActionOutcome } from './transport/transport.ts';
import { buildMediaSegment, DEFAULT_MEDIA_CAPS, type EndpointMediaCapabilities } from './outbound-media.ts';
import type { MediaStore } from '../../infrastructure/media/store.ts';

export interface MediaSendTarget {
  readonly kind: 'group' | 'private';
  readonly groupId?: string | number;
  readonly userId?: string | number;
}

export interface MediaSenderDeps {
  readonly store: MediaStore;
  /** 传输层调用（通常是 `createHttpActionClient().call` 或 WS 上的 action 调用）。 */
  readonly call: (action: string, params: Record<string, unknown>) => Promise<EndpointActionOutcome>;
  readonly caps?: EndpointMediaCapabilities;
}

export interface MediaSendPlan {
  readonly action: string;
  readonly segment: MessageSegment;
  readonly params: Readonly<Record<string, unknown>>;
}

export interface MediaSendResult extends MediaSendPlan {
  readonly outcome: EndpointActionOutcome;
}

export interface MediaSender {
  /** 只构造不发送（预检 / 预览共用）。 */
  build(target: MediaSendTarget, asset: MediaAsset): Result<MediaSendPlan>;
  /** "如果现在要发，会发什么"：base64 截断，避免刷屏。 */
  preview(target: MediaSendTarget, asset: MediaAsset): Result<{ readonly action: string; readonly payloadJson: string }>;
  /** 真正发送：段构造失败 → 直接返回失败，**不发半截**。 */
  send(target: MediaSendTarget, asset: MediaAsset): Promise<Result<MediaSendResult>>;
}

function targetToAction(target: MediaSendTarget): Result<{ action: string; key: string; id: string | number }> {
  if (target.kind === 'group') {
    if (target.groupId === undefined) {
      return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '群发目标缺少 groupId', retryable: false } };
    }
    return { ok: true, value: { action: 'send_group_msg', key: 'group_id', id: target.groupId } };
  }
  if (target.userId === undefined) {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '私聊目标缺少 userId', retryable: false } };
  }
  return { ok: true, value: { action: 'send_private_msg', key: 'user_id', id: target.userId } };
}

export function createMediaSender(deps: MediaSenderDeps): MediaSender {
  const caps = deps.caps ?? DEFAULT_MEDIA_CAPS;

  const build = (target: MediaSendTarget, asset: MediaAsset): Result<MediaSendPlan> => {
    const actionInfo = targetToAction(target);
    if (!actionInfo.ok) return actionInfo;
    const segment = buildMediaSegment({
      asset,
      read: (key) => deps.store.read(key),
      pathOf: (key) => deps.store.pathOf(key),
      caps,
    });
    if (!segment.ok) return segment;
    return {
      ok: true,
      value: {
        action: actionInfo.value.action,
        segment: segment.value,
        params: {
          [actionInfo.value.key]: actionInfo.value.id,
          message: [segment.value.raw],
        },
      },
    };
  };

  return {
    build,

    preview(target, asset) {
      const plan = build(target, asset);
      if (!plan.ok) return plan;
      const raw = plan.value.segment.raw as { type?: unknown; data?: { file?: unknown } };
      const file = typeof raw.data?.file === 'string' ? raw.data.file : '';
      const shown =
        file.startsWith('base64://')
          ? `base64://${file.slice('base64://'.length, 'base64://'.length + 32)}…（共 ${asset.bytes} 字节，已截断显示）`
          : file;
      return {
        ok: true,
        value: {
          action: plan.value.action,
          payloadJson: JSON.stringify(
            {
              action: plan.value.action,
              params: { ...plan.value.params, message: [{ type: raw.type, data: { file: shown } }] },
            },
            null,
            2,
          ),
        },
      };
    },

    async send(target, asset) {
      const plan = build(target, asset);
      if (!plan.ok) return plan;
      const outcome = await deps.call(plan.value.action, plan.value.params as Record<string, unknown>);
      return { ok: true, value: { ...plan.value, outcome } };
    },
  };
}
