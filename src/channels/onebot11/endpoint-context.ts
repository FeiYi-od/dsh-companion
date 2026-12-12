/**
 * 端点上下文：一次解析/一次投递所需的"这是哪条端点、哪个 Bot 账号、哪种传输"。
 *
 * 为什么单独一个文件：`EndpointContext` 被解析层、出站层、安全层共用，但它是**运行时上下文**，
 * 不是契约类型（契约的 `Endpoint` 是静态描述，含 displayName / credentialRef / target 等与运行时
 * 无关的字段）。这里只保留四件解析必需的信息 + 协议 self_id。
 *
 * 来源：`Endpoint`（`src/contracts/endpoints.ts`）+ `BotAccount`（`src/contracts/identity.ts`）组合而来，
 * 由端点装配层构造，不允许各层自己拼。
 */

import type { BotAccountId, EndpointId } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';
import type { Platform } from '../../contracts/identity.ts';

export interface EndpointContext {
  readonly endpointId: EndpointId;
  readonly platform: Platform;
  readonly botAccountId: BotAccountId;
  readonly transportRole: TransportRole;
  /**
   * 协议侧 Bot 账号 ID（QQ 号原值 / 微信 peer id 原值 / B 站 mid）。
   *
   * 用途：核对每条事件的 `self_id`（§04.9）。多账号共用端点或端点被他人接管时，
   * 这一项会把事件挡在流水线外，而不是让别人的消息进我们的记忆。
   */
  readonly platformSelfId: string;
}

/** 从端点 + Bot 账号构造上下文（装配层用；不做校验，校验在注册时做）。 */
export function makeEndpointContext(input: {
  readonly endpointId: string;
  readonly platform: Platform;
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  readonly platformSelfId: string;
}): EndpointContext {
  return {
    endpointId: input.endpointId as EndpointId,
    platform: input.platform,
    botAccountId: input.botAccountId as BotAccountId,
    transportRole: input.transportRole,
    platformSelfId: input.platformSelfId,
  };
}
