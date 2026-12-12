/**
 * NapCat 端点配置适配（`config/onebot11_<QQ号>.json` 的 `network` 段）。
 *
 * 字段对照（矩阵 §2 的实测记录，来源 S2）：
 * - 四类适配器：`httpServers`（HTTP-API）/ `httpClients`（HTTP-REPORT）/ `websocketServers`
 *   （WS-IN，官方文档称之为"正向 WS"）/ `websocketClients`（WS-OUT，官方称"反向 WS"）；
 * - 开关叫 `enable`（不是 SnowLuma 的 `enabled`）；
 * - 消息格式叫 `messagePostFormat`；
 * - 鉴权叫 `token`；WS 适配器有 `heartInterval`（示例 30000）与 `reconnectInterval`（示例 5000）；
 * - `enableCors` / `enableWebsocket` / `enableForcePushEvent`：**官方注明"暂时没有作用"**
 *   → 只能进 info 诊断，绝不能当能力用。
 *
 * 安全：本函数**不接受也不返还 token 明文**。调用方只告诉它"token 是否已配置"（`tokenPresent`）
 * 与凭据引用名（`tokenRef`），凭据本体留在宿主凭据存储里（§04.9、§13.5）。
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

export interface NapCatEndpointInput {
  readonly endpointId: string;
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  /** `onebot11_<uin>.json` 的 `network` 对象（原样传入）。 */
  readonly network: unknown;
  /** 要选用的适配器名（`name` 字段，同类型内唯一）。 */
  readonly adapterName: string;
  /** 凭据引用名（不是 token 本身）。 */
  readonly tokenRef?: string;
  /** 该适配器是否配置了非空 token。 */
  readonly tokenPresent: boolean;
}

export interface NapCatEndpointConfig {
  readonly config: NormalizedEndpointConfig;
  readonly diagnostics: readonly ConfigDiagnostic[];
}

interface AdapterList {
  readonly key: string;
  readonly urlBased: boolean;
}

const ADAPTER_MAP: Readonly<Record<TransportRole, AdapterList>> = {
  'HTTP-API': { key: 'httpServers', urlBased: false },
  'HTTP-REPORT': { key: 'httpClients', urlBased: true },
  'WS-IN': { key: 'websocketServers', urlBased: false },
  'WS-OUT': { key: 'websocketClients', urlBased: true },
};

export function normalizeNapCatEndpoint(input: NapCatEndpointInput): Result<NapCatEndpointConfig> {
  const network = asRecord(input.network);
  if (network === undefined) return invalidArgument('NapCat 配置缺少 network 段', input.endpointId);

  const adapter = ADAPTER_MAP[input.transportRole];
  const list = network[adapter.key];
  if (!Array.isArray(list)) {
    return invalidArgument(`NapCat 配置缺少 ${adapter.key} 适配器组`, input.endpointId);
  }

  const found = list
    .map((item) => asRecord(item))
    .find((item) => item !== undefined && asDisplayString(item.name) === input.adapterName);
  if (found === undefined) {
    return invalidArgument(`未找到名为 ${input.adapterName} 的 ${adapter.key} 适配器`, input.endpointId);
  }

  const enabled = asBoolean(found.enable) ?? false;
  if (!enabled) {
    return invalidArgument(`适配器 ${input.adapterName} 处于禁用状态（enable=false）`, input.endpointId);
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
    target = `${rawHost}:${port}`;
    if (isWildcardHost(rawHost)) {
      diagnostics.push({
        level: 'warn',
        code: 'wildcard-listen',
        message: '适配器监听通配地址：确认只对本机或可信网段开放',
      });
    }
  }

  const messageFormat = asDisplayString(found.messagePostFormat) === 'string' ? 'string' : 'array';
  const reportSelfMessage = asBoolean(found.reportSelfMessage) ?? false;
  const authMode = input.tokenPresent ? (input.transportRole === 'HTTP-API' ? 'bearer' : 'query') : 'none';

  diagnostics.push(
    ...diagnoseCommon({
      authMode,
      tokenPresent: input.tokenPresent,
      host,
      messageFormat,
      reportSelfMessage,
    }),
  );

  // 官方注明"暂时没有作用"的字段：只提示，不进能力
  for (const field of ['enableCors', 'enableWebsocket', 'enableForcePushEvent'] as const) {
    if (field in found) {
      diagnostics.push({
        level: 'info',
        code: `ignored-field:${field}`,
        message: `NapCat 官方注明 ${field} "暂时没有作用"，本项目不依赖该字段`,
      });
    }
  }

  if (hasBlockingDiagnostic(diagnostics)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'NapCat 端点配置存在阻断级问题（见诊断）',
        retryable: false,
        resource: input.endpointId,
      },
    };
  }

  const config: NormalizedEndpointConfig = {
    platform: 'qq-napcat',
    endpointId: input.endpointId,
    botAccountId: input.botAccountId,
    transportRole: input.transportRole,
    target,
    auth: { mode: authMode, tokenRef: input.tokenRef },
    messageFormat,
    reportSelfMessage,
    heartbeatMs: asNumber(found.heartInterval),
    reconnectMs: asNumber(found.reconnectInterval),
    timeoutMs: undefined,
  };

  return { ok: true, value: { config, diagnostics } };
}
