/**
 * 端点配置归一化（NapCat / SnowLuma 共用形状 + 配置诊断）。
 *
 * 背景：两端的配置**字段名不同、默认值不同、能力语义不同**（见
 * `docs/channel-capability-matrix.md` §2 的对照表），所以不能共用一份 schema，只能共用
 * "归一化后的形状"和"诊断规则"。
 *
 * 三条硬规则（矩阵 §8 / §04.9）：
 * 1. 配置里**不出现凭据明文**：token 只以 `tokenRef`（宿主凭据存储的条目名）出现；
 * 2. 默认不安全的配置要**能被诊断出来**：空 token、监听 `0.0.0.0`、消息格式不是 `array`；
 * 3. 官方自己注明"暂时没有作用"的字段（NapCat 的 `enableCors` / `enableWebsocket` /
 *    `enableForcePushEvent`）**不得被当成能力**，只能进警告。
 *
 * 失败语义：配置不合法返回 `Result` 失败（`INVALID_ARGUMENT`），不抛异常、不返回半成品。
 */

import type { Result } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';
import type { Platform } from '../../contracts/identity.ts';

/** 归一化后的端点配置（与 `Endpoint` 对齐，但不含 displayName 等展示字段）。 */
export interface NormalizedEndpointConfig {
  readonly platform: Platform;
  readonly endpointId: string;
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  /** 可展示的连接目标：`host:port` 或去掉 query 的 URL。**不含** token。 */
  readonly target: string;
  /** 鉴权方式与凭据引用名（不是凭据本身）。 */
  readonly auth: {
    readonly mode: 'bearer' | 'query' | 'none';
    readonly tokenRef?: string;
  };
  /** 必须固定为 `array`：`string` 模式下 CQ 码会把引用/@/图片降级成不可靠文本。 */
  readonly messageFormat: 'array' | 'string';
  /** 是否上报自身消息（回环抑制要看它）。 */
  readonly reportSelfMessage: boolean;
  /** SnowLuma 的分流角色；NapCat 无此字段。 */
  readonly role?: 'Api' | 'Event' | 'Universal';
  /** 端点心跳字段（NapCat `heartInterval`）；未验证时为 undefined。 */
  readonly heartbeatMs?: number;
  /** 重连间隔（NapCat `reconnectInterval` / SnowLuma `reconnectIntervalMs`）。 */
  readonly reconnectMs?: number;
  /** 上报/请求超时（SnowLuma `timeoutMs`）。 */
  readonly timeoutMs?: number;
}

/** 配置诊断等级：`error` 阻断启动，`warn` 允许但必须显示，`info` 只是提示。 */
export type ConfigDiagnosticLevel = 'error' | 'warn' | 'info';

export interface ConfigDiagnostic {
  readonly level: ConfigDiagnosticLevel;
  readonly code: string;
  /** 已脱敏的诊断说明。 */
  readonly message: string;
}

export function invalidArgument(message: string, resource?: string): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, retryable: false, resource } };
}

/** 监听地址是否对外（`0.0.0.0` / `::`）。 */
export function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '[::]' || host === '';
}

/**
 * 通用诊断：两条端都必须过的检查。
 *
 * 说明：空 token 与 `0.0.0.0` 是 2025-09-05 OneBot 安全事件的两个主因（矩阵来源 S4），
 * 因此空 token 判 `warn`（本地回环场景可接受）、通配监听 + 空 token 同时出现判 `error`。
 */
export function diagnoseCommon(input: {
  readonly authMode: 'bearer' | 'query' | 'none';
  readonly tokenPresent: boolean;
  readonly host: string;
  readonly messageFormat: 'array' | 'string';
  readonly reportSelfMessage: boolean;
}): readonly ConfigDiagnostic[] {
  const diagnostics: ConfigDiagnostic[] = [];
  const wildcard = isWildcardHost(input.host);

  if (!input.tokenPresent) {
    diagnostics.push({
      level: wildcard ? 'error' : 'warn',
      code: 'no-token',
      message: wildcard
        ? '监听地址为通配地址且未配置 token：公网可达时任何人都能接管该端点'
        : '未配置 token：仅建议在本机回环场景使用',
    });
  }
  if (wildcard) {
    diagnostics.push({
      level: 'warn',
      code: 'wildcard-listen',
      message: '监听地址为 0.0.0.0/::：请确认防火墙只放通本机或可信网段',
    });
  }
  if (input.messageFormat !== 'array') {
    diagnostics.push({
      level: 'warn',
      code: 'message-format-not-array',
      message: '消息格式不是 array：CQ 码会破坏引用/@/图片语义，本项目不支持 string 模式解析',
    });
  }
  if (input.reportSelfMessage) {
    diagnostics.push({
      level: 'info',
      code: 'self-message-enabled',
      message: '已开启自身消息上报：仅用于回环抑制测试，常开会让每个出站消息都回流一次',
    });
  }
  return diagnostics;
}

/** 从 URL 里去掉 token 相关 query，得到可展示的 target。 */
export function sanitizeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    parsed.searchParams.delete('access_token');
    parsed.searchParams.delete('token');
    return parsed.toString();
  } catch {
    // 不是合法 URL 就原样返回（调用方已校验过格式）
    return url;
  }
}

/** 是否有阻断级诊断。 */
export function hasBlockingDiagnostic(diagnostics: readonly ConfigDiagnostic[]): boolean {
  return diagnostics.some((item) => item.level === 'error');
}
