/**
 * 端点注册表（`EndpointId → Platform / connectionMode` 反查）。
 *
 * 为什么需要它（lead 指出的缺口）：出站回执（`OutboundReceipt`）上只有 `endpointId`，
 * 而诊断页要按 `platform` 过滤出站记录（`OutboundReceiptFilter.platform`）。没有注册表，
 * 调用方只能"猜"或另建一张映射表——猜错就是把 NapCat 的回执算到 SnowLuma 头上。
 *
 * 另外它承载 `connectionMode`（`direct` = 本插件直连；`bridge` = 由外部桥接负责），
 * 这是 §04.10「单一事件负责人」判定的落点：同一 Bot 账号在同一时刻只能有一个 `direct` 端点。
 *
 * 规则：
 * - 一个 `endpointId` 只能注册一次（重复 → `ALREADY_EXISTS`，不覆盖）；
 * - 一个 `botAccountId` 只能有一个活动端点（第二个 → `ALREADY_EXISTS`）；
 * - 注册表本身**不持有凭据**（凭据只在 `credentialRef` 里引用，见 `endpoints.ts`）。
 */

import type { IsoTime, Result } from '../../contracts/common.ts';
import type { EndpointSelector, TransportRole } from '../../contracts/endpoints.ts';
import type { Platform } from '../../contracts/identity.ts';
import type { NormalizedEndpointConfig } from './endpoint-config.ts';

/** 连接归属：本插件直连，还是由外部桥接负责（§04.10）。 */
export type EndpointConnectionMode = 'direct' | 'bridge';

export interface EndpointRegistration {
  readonly endpointId: string;
  readonly platform: Platform;
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  readonly connectionMode: EndpointConnectionMode;
  /** 可展示目标（`host:port` 或去掉 token 的 URL）。 */
  readonly target: string;
  readonly displayName?: string;
  readonly registeredAt: IsoTime;
}

export interface EndpointRegistry {
  register(registration: Omit<EndpointRegistration, 'registeredAt'> & { readonly registeredAt?: IsoTime }): Result<EndpointRegistration>;
  /** 从归一化配置直接注册（napcat / snowluma 适配器的落点）。 */
  registerNormalized(
    config: NormalizedEndpointConfig,
    connectionMode: EndpointConnectionMode,
    displayName?: string,
  ): Result<EndpointRegistration>;
  get(endpointId: string): EndpointRegistration | undefined;
  /** 反查平台；未注册返回 `undefined`（不猜成默认平台）。 */
  platformOf(endpointId: string): Platform | undefined;
  connectionModeOf(endpointId: string): EndpointConnectionMode | undefined;
  transportRoleOf(endpointId: string): TransportRole | undefined;
  list(selector?: EndpointSelector): readonly EndpointRegistration[];
  unregister(endpointId: string): boolean;
}

export interface EndpointRegistryOptions {
  readonly now?: () => number;
}

function toIso(ms: number): IsoTime {
  return new Date(ms).toISOString();
}

export function createEndpointRegistry(options: EndpointRegistryOptions = {}): EndpointRegistry {
  const now = options.now ?? Date.now;
  const byEndpoint = new Map<string, EndpointRegistration>();
  const byBotAccount = new Map<string, string>();

  const api: EndpointRegistry = {
    register(input) {
      const existing = byEndpoint.get(input.endpointId);
      if (existing !== undefined) {
        return {
          ok: false,
          error: {
            code: 'ALREADY_EXISTS',
            message: `端点 ${input.endpointId} 已注册（不允许覆盖）`,
            retryable: false,
            resource: input.endpointId,
          },
        };
      }
      const boundEndpoint = byBotAccount.get(input.botAccountId);
      if (boundEndpoint !== undefined && boundEndpoint !== input.endpointId) {
        return {
          ok: false,
          error: {
            code: 'ALREADY_EXISTS',
            message: `Bot 账号 ${input.botAccountId} 已绑定端点 ${boundEndpoint}：一个账号只能有一个端点`,
            retryable: false,
            resource: input.botAccountId,
          },
        };
      }
      const registration: EndpointRegistration = {
        endpointId: input.endpointId,
        platform: input.platform,
        botAccountId: input.botAccountId,
        transportRole: input.transportRole,
        connectionMode: input.connectionMode,
        target: input.target,
        displayName: input.displayName,
        registeredAt: input.registeredAt ?? toIso(now()),
      };
      byEndpoint.set(registration.endpointId, registration);
      byBotAccount.set(registration.botAccountId, registration.endpointId);
      return { ok: true, value: registration };
    },

    registerNormalized(config, connectionMode, displayName) {
      return api.register({
        endpointId: config.endpointId,
        platform: config.platform,
        botAccountId: config.botAccountId,
        transportRole: config.transportRole,
        connectionMode,
        target: config.target,
        displayName,
      });
    },

    get(endpointId) {
      return byEndpoint.get(endpointId);
    },

    platformOf(endpointId) {
      return byEndpoint.get(endpointId)?.platform;
    },

    connectionModeOf(endpointId) {
      return byEndpoint.get(endpointId)?.connectionMode;
    },

    transportRoleOf(endpointId) {
      return byEndpoint.get(endpointId)?.transportRole;
    },

    list(selector) {
      const all = [...byEndpoint.values()];
      if (selector === undefined) return all;
      return all.filter((item) => {
        if (selector.platform !== undefined && item.platform !== selector.platform) return false;
        if (selector.transportRole !== undefined && item.transportRole !== selector.transportRole) return false;
        if (selector.endpointId !== undefined && item.endpointId !== selector.endpointId) return false;
        return true;
      });
    },

    unregister(endpointId) {
      const existing = byEndpoint.get(endpointId);
      if (existing === undefined) return false;
      byEndpoint.delete(endpointId);
      if (byBotAccount.get(existing.botAccountId) === endpointId) byBotAccount.delete(existing.botAccountId);
      return true;
    },
  };

  return api;
}
