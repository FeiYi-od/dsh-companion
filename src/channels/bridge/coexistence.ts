/**
 * 外部桥共存（§04.10）：单一事件负责人 + 重复回复诊断（C1–C6）。
 *
 * 事实基础（矩阵 §9）：协议端的**每个网络适配器独立推送同一批事件**，所以只要两个消费者连同一个
 * 协议端，两边都会收到同样消息、都会回复 → 用户看到双回复。这不是配置错误，是架构层面的必然，
 * 只能靠"每个 Bot 账号在同一时刻只有一个事件负责人"来约束。
 *
 * 两种模式互斥（写死）：
 * - `native`：本插件直连端点，外部桥接必须静默（qq-bridge 把 `allow.private` / `allow.groups`
 *   留空即"不响应任何会话"）；
 * - `bridge`：外部桥接负责收发，本插件**不订阅消息事件**，只做身份映射与记忆归属。
 *
 * 诊断分两类：
 * - 静态（不需要真实消息）：C1 桥进程存在性、C2 桥白名单是否为空、C3 端点挂了几路消费者、C6 令牌来源；
 * - 运行期（需要一次真实发送）：C4 双回执探针；C5 self_id 校验已由 ingress 承担，这里只登记。
 *
 * 失败语义：模式冲突返回 `ILLEGAL_STATE`（启动失败），不"警告后继续跑"——继续跑就意味着可能双回复。
 */

import type { Result } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';

export type EventOwnerMode = 'native' | 'bridge';

export interface EventOwnershipConfig {
  readonly botAccountId: string;
  readonly mode: EventOwnerMode;
  /** `mode === 'bridge'` 时必填：桥接实例标识。 */
  readonly bridgeId?: string;
}

/**
 * 单一事件负责人校验：同一 Bot 账号出现两种模式 → `ILLEGAL_STATE`。
 * 注意"同一账号两条 direct 端点"已由端点注册表拦住，这里只管模式冲突。
 */
export function assertSingleEventOwner(
  configs: readonly EventOwnershipConfig[],
): Result<readonly EventOwnershipConfig[]> {
  const seen = new Map<string, EventOwnershipConfig>();
  for (const config of configs) {
    const existing = seen.get(config.botAccountId);
    if (existing === undefined) {
      if (config.mode === 'bridge' && (config.bridgeId === undefined || config.bridgeId === '')) {
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENT',
            message: `Bot 账号 ${config.botAccountId} 选择了 bridge 模式但未提供 bridgeId`,
            retryable: false,
            resource: config.botAccountId,
          },
        };
      }
      seen.set(config.botAccountId, config);
      continue;
    }
    if (existing.mode !== config.mode) {
      return {
        ok: false,
        error: {
          code: 'ILLEGAL_STATE',
          message: `Bot 账号 ${config.botAccountId} 同时配置了 native 与 bridge 两种事件负责人：会造成重复回复`,
          retryable: false,
          resource: config.botAccountId,
        },
      };
    }
  }
  return { ok: true, value: configs };
}

export type CoexistenceDiagnosticCode = 'C1' | 'C2' | 'C3' | 'C4' | 'C5' | 'C6';

export interface CoexistenceDiagnostic {
  readonly code: CoexistenceDiagnosticCode;
  readonly level: 'error' | 'warn' | 'info';
  readonly message: string;
  readonly source: 'static' | 'runtime';
}

export interface CoexistenceInput {
  readonly botAccountId: string;
  readonly mode: EventOwnerMode;
  readonly bridgeId?: string;
  /** 已知的桥接控制台地址（qq-bridge 默认 `http://127.0.0.1:3100`）与令牌文件路径。 */
  readonly bridgeConsole?: { readonly baseUrl: string; readonly tokenFilePath?: string };
  /** 桥接白名单是否为空（为空 = 不响应任何会话，这是 `native` 模式需要的状态）。 */
  readonly bridgeAllowlistEmpty?: boolean;
  /** 每个端点"会收事件"的适配器数量（`httpClients` / `wsServers` / `wsClients` 各一路）。 */
  readonly endpointAdapters: readonly {
    readonly endpointId: string;
    readonly transportRole: TransportRole;
    readonly consumers: number;
  }[];
  /** 桥接与本插件是否共用同一来源的令牌（不同来源同时可用说明端点开了多个适配器）。 */
  readonly tokenSourceShared?: boolean;
}

/** 静态诊断：只读配置与事实，不发请求、不发消息。 */
export function diagnoseCoexistence(input: CoexistenceInput): readonly CoexistenceDiagnostic[] {
  const diagnostics: CoexistenceDiagnostic[] = [];

  if (input.bridgeConsole !== undefined) {
    diagnostics.push({
      code: 'C1',
      level: input.mode === 'native' ? 'warn' : 'info',
      source: 'static',
      message:
        input.mode === 'native'
          ? `检测到桥接控制台 ${input.bridgeConsole.baseUrl}：本插件为 native 模式，请确认桥接已静默（白名单为空或未运行）`
          : `桥接控制台 ${input.bridgeConsole.baseUrl}：本插件为 bridge 模式，事件由桥接负责`,
    });
  }

  if (input.mode === 'native' && input.bridgeAllowlistEmpty === false) {
    diagnostics.push({
      code: 'C2',
      level: 'error',
      source: 'static',
      message: '本插件为 native 模式，但桥接白名单非空：两个消费者都会回复，必然重复',
    });
  }

  for (const adapter of input.endpointAdapters) {
    if (adapter.consumers > 1) {
      diagnostics.push({
        code: 'C3',
        level: input.mode === 'native' ? 'warn' : 'info',
        source: 'static',
        message: `端点 ${adapter.endpointId}（${adapter.transportRole}）挂了 ${adapter.consumers} 路会收事件的适配器：多消费者会各自收到同一批事件`,
      });
    }
  }

  if (input.tokenSourceShared === false) {
    diagnostics.push({
      code: 'C6',
      level: 'info',
      source: 'static',
      message: '本插件与桥接使用不同来源的令牌：说明端点同时开了多个适配器，请复核是否只有一路负责收发',
    });
  }

  if (input.mode === 'bridge') {
    diagnostics.push({
      code: 'C5',
      level: 'info',
      source: 'static',
      message: 'bridge 模式下 self_id 校验仍须由桥接侧执行；本插件不再订阅消息事件，无法代替它校验',
    });
  }

  return diagnostics;
}

/**
 * C1 运行期：探测桥接控制台是否存活。
 *
 * 只做一次 GET（拿到任何 HTTP 响应即视为存活），不读令牌、不调用桥接接口。
 */
export async function probeBridgeConsole(
  target: { readonly baseUrl: string; readonly timeoutMs?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<'alive' | 'unreachable' | 'timeout'> {
  const timeoutMs = target.timeoutMs ?? 2000;
  try {
    const response = await fetchImpl(target.baseUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok || response.status > 0 ? 'alive' : 'unreachable';
  } catch (error) {
    const name = (error as { name?: string }).name;
    return name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'unreachable';
  }
}

export interface DoubleReplyProbeOptions {
  /** 发一条自检消息（由调用方提供实现，通常是发到自己的备用会话或指定自检群）。 */
  readonly send: () => Promise<void>;
  /** 在一个观察窗内统计该会话收到的回复条数（1 = 只有一个回复方）。 */
  readonly countReplies: (windowMs: number) => Promise<number>;
  readonly windowMs?: number;
}

/**
 * 从端点注册表生成 C3 需要的"每端点消费者数"输入。
 *
 * 消费者数由装配层统计（协议端每个网络适配器各算一路），这里只做形状转换 ——
 * 目的是让 `diagnoseCoexistence()` 不必知道注册表长什么样。
 */
export function adaptersFromRegistry(
  registry: { readonly list: () => readonly { readonly endpointId: string; readonly transportRole: TransportRole }[] },
  consumersByEndpoint: Readonly<Record<string, number>>,
): readonly { readonly endpointId: string; readonly transportRole: TransportRole; readonly consumers: number }[] {
  return registry.list().map((endpoint) => ({
    endpointId: endpoint.endpointId,
    transportRole: endpoint.transportRole,
    consumers: consumersByEndpoint[endpoint.endpointId] ?? 1,
  }));
}
/**
 * C4 运行期探针：发一条自检消息，然后在观察窗内数回复。
 *
 * **不默认自跑**：它会产生一次真实发送。诊断页手动触发。
 * 判定：>1 条 → 存在第二个回复方（`duplicate-reply-suspected`）。
 */
export async function runDoubleReplyProbe(
  options: DoubleReplyProbeOptions,
): Promise<{ readonly replies: number; readonly verdict: 'single' | 'duplicate-reply-suspected' }> {
  const windowMs = options.windowMs ?? 5000;
  await options.send();
  const replies = await options.countReplies(windowMs);
  return { replies, verdict: replies > 1 ? 'duplicate-reply-suspected' : 'single' };
}
