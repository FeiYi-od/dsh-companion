/**
 * SnowLuma 端点配置适配（`config/onebot_<uin>.json` 的 `networks` 段）。
 *
 * 字段对照（矩阵 §2，来源 S6）：
 * - 四类适配器：`httpServers`（HTTP-API）/ `httpClients`（HTTP-REPORT，旧名 `httpPostEndpoints`）/
 *   `wsServers`（WS-IN）/ `wsClients`（WS-OUT）；
 * - 开关叫 `enabled`（NapCat 是 `enable`）；消息格式叫 `messageFormat`（NapCat 是 `messagePostFormat`）；
 * - 鉴权叫 `accessToken`，**明确支持** `Authorization: Bearer` 或 `?access_token=`；
 * - `wsServers` / `wsClients` 有 `role`：`Api` / `Event` / `Universal`（大写驼峰，默认 Universal）；
 * - `wsClients.reconnectIntervalMs`（最小 1000）、`httpClients.timeoutMs`（默认 5000）；
 * - 配置里**没有心跳间隔字段** → `heartbeatMs` 留空，由我方应用层心跳补（矩阵 §6）。
 *
 * 安全：同 NapCat —— 只接 `tokenPresent` + `tokenRef`，不接明文。
 */

import type { Result } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';
import {
  diagnoseCommon,
  hasBlockingDiagnostic,
  invalidArgument,
  isWildcardHost,
  sanitizeUrl,
  type ConfigDiagnostic,
  type NormalizedEndpointConfig,
} from '../onebot11/endpoint-config.ts';
import { asBoolean, asDisplayString, asNumber, asRecord } from '../onebot11/raw-types.ts';

export interface SnowLumaEndpointInput {
  readonly endpointId: string;
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  /** `onebot_<uin>.json` 的 `networks` 对象（原样传入）。 */
  readonly networks: unknown;
  readonly adapterName: string;
  readonly tokenRef?: string;
  readonly tokenPresent: boolean;
}

export interface SnowLumaEndpointConfig {
  readonly config: NormalizedEndpointConfig;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

const ADAPTER_MAP: Readonly<Record<TransportRole, { readonly key: string; readonly urlBased: boolean }>> = {
  'HTTP-API': { key: 'httpServers', urlBased: false },
  'HTTP-REPORT': { key: 'httpClients', urlBased: true },
  'WS-IN': { key: 'wsServers', urlBased: false },
  'WS-OUT': { key: 'wsClients', urlBased: true },
};

function normalizeRole(value: unknown): 'Api' | 'Event' | 'Universal' | undefined {
  const raw = asDisplayString(value);
  if (raw === undefined) return undefined;
  const lowered = raw.toLowerCase();
  if (lowered === 'api') return 'Api';
  if (lowered === 'event') return 'Event';
  if (lowered === 'universal') return 'Universal';
  return undefined;
}

export function normalizeSnowLumaEndpoint(input: SnowLumaEndpointInput): Result<SnowLumaEndpointConfig> {
  const networks = asRecord(input.networks);
  if (networks === undefined) return invalidArgument('SnowLuma 配置缺少 networks 段', input.endpointId);

  const adapter = ADAPTER_MAP[input.transportRole];
  let list = networks[adapter.key];
  // 旧格式迁移（矩阵 §2.2：顶层 httpPostEndpoints 会迁移成 httpClients），这里只提示不改写
  const legacyKey = adapter.key === 'httpClients' ? 'httpPostEndpoints' : undefined;
  if (!Array.isArray(list) && legacyKey !== undefined && Array.isArray(networks[legacyKey])) {
    list = networks[legacyKey];
  }
  if (!Array.isArray(list)) {
    return invalidArgument(`SnowLuma 配置缺少 ${adapter.key} 适配器组`, input.endpointId);
  }

  const found = list
    .map((item) => asRecord(item))
    .find((item) => item !== undefined && asDisplayString(item.name) === input.adapterName);
  if (found === undefined) {
    return invalidArgument(`未找到名为 ${input.adapterName} 的 ${adapter.key} 适配器`, input.endpointId);
  }

  // SnowLuma 的默认值是 enabled=true；显式 false 才禁用
  const enabled = asBoolean(found.enabled) ?? true;
  if (!enabled) {
    return invalidArgument(`适配器 ${input.adapterName} 处于禁用状态（enabled=false）`, input.endpointId);
  }

  const diagnostics: ConfigDiagnostic[] = [];
  let host = '';
  let target = '';

  if (adapter.urlBased) {
    const url = asDisplayString(found.url);
    if (url === undefined) return invalidArgument(`适配器 ${input.adapterName} 缺少 url`, input.endpointId);
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      target = sanitizeUrl(url);
    } catch {
      return invalidArgument(`适配器 ${input.adapterName} 的 url 不是合法地址`, input.endpointId);
    }
  } else {
    const rawHost = asDisplayString(found.host) ?? '0.0.0.0';
    const port = asNumber(found.port);
    if (port === undefined) return invalidArgument(`适配器 ${input.adapterName} 缺少 port`, input.endpointId);
    host = rawHost;
    target = `${rawHost}:${port}${asDisplayString(found.path) ?? ''}`;
    if (isWildcardHost(rawHost)) {
      diagnostics.push({
        level: 'warn',
        code: 'wildcard-listen',
        message: '适配器监听通配地址：确认只对本机或可信网段开放',
      });
    }
  }

  const messageFormat = asDisplayString(found.messageFormat) === 'string' ? 'string' : 'array';
  const reportSelfMessage = asBoolean(found.reportSelfMessage) ?? false;
  const authMode = input.tokenPresent ? 'bearer' : 'none';

  diagnostics.push(
    ...diagnoseCommon({
      authMode,
      tokenPresent: input.tokenPresent,
      host,
      messageFormat,
      reportSelfMessage,
    }),
  );

  const role = normalizeRole(found.role);
  if (input.transportRole === 'WS-IN' && role !== undefined && role !== 'Universal') {
    diagnostics.push({
      level: 'info',
      code: 'ws-in-role-split',
      message: `适配器 role=${role}：只收事件或只发动作，本项目默认按 Universal 处理，请确认与配置一致`,
    });
  }

  if (hasBlockingDiagnostic(diagnostics)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'SnowLuma 端点配置存在阻断级问题（见诊断）',
        retryable: false,
        resource: input.endpointId,
      },
    };
  }

  const config: NormalizedEndpointConfig = {
    platform: 'qq-snowluma',
    endpointId: input.endpointId,
    botAccountId: input.botAccountId,
    transportRole: input.transportRole,
    target,
    auth: { mode: authMode, tokenRef: input.tokenRef },
    messageFormat,
    reportSelfMessage,
    role,
    heartbeatMs: undefined, // 配置清单里没有心跳字段（矩阵 §2.2）
    reconnectMs: asNumber(found.reconnectIntervalMs),
    timeoutMs: asNumber(found.timeoutMs),
  };

  return { ok: true, value: { config, diagnostics } };
}
