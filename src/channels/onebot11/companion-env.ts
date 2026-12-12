/**
 * `companion.env` 读取方：**`connect-qq.mjs` 写出的配置的消费者**。
 *
 * 为什么单独一个文件（lead 的架构要求："写完配置后谁读它并重建端点"）：
 * `connect-qq.mjs` 若只写文件、没人解析，等于配置变成了"看起来存在的文件"。
 * 这里是唯一的读取入口，装配启动时用它构造端点上下文与注册表登记。
 *
 * 与 `endpoint-registry.ts` 的分工：
 * - 本文件只负责"把 env 文本变成结构化配置"（解析 + 校验 + 不猜）；
 * - 注册表负责"一个账号一个端点"的约束与反查；
 * - 二者组合：`toEndpointRegistration()` 直接喂给 `registry.register()`。
 *
 * 安全：**token 不在 env 里出现**（默认只写 `TOKEN_REF` 引用名）。
 * 若用户用了 `--write-token`，本文件也只会把它读成"存在 inline 引用"，不会打印值。
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { Result } from '../../contracts/common.ts';
import type { TransportRole } from '../../contracts/endpoints.ts';

export interface CompanionEnvConfig {
  readonly endpointId: string;
  readonly platform?: 'qq-napcat' | 'qq-snowluma';
  readonly ws: string;
  readonly http?: string;
  readonly botUin: string;
  readonly botNick: string;
  readonly connectionMode: 'direct' | 'bridge';
  /** 凭据引用名（`credential:XXX` 或 `inline:…`）。**永远不是裸 token**。 */
  readonly tokenRef: string;
  readonly generatedAt?: string;
}

/** 解析 env 文本；缺关键键就失败（不猜默认值）。 */
export function parseCompanionEnv(text: string): Result<CompanionEnvConfig> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const index = trimmed.indexOf('=');
    if (index <= 0) continue;
    map.set(trimmed.slice(0, index).trim(), trimmed.slice(index + 1).trim());
  }

  const endpointId = map.get('DSH_COMPANION_ENDPOINT_ID');
  const ws = map.get('DSH_COMPANION_ENDPOINT_URL');
  const botUin = map.get('DSH_COMPANION_BOT_UIN');
  const missing = [
    ['DSH_COMPANION_ENDPOINT_ID', endpointId],
    ['DSH_COMPANION_ENDPOINT_URL', ws],
    ['DSH_COMPANION_BOT_UIN', botUin],
  ]
    .filter(([, value]) => value === undefined || value === '')
    .map(([key]) => key);

  if (missing.length > 0) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `companion.env 缺少必需键：${missing.join(', ')}`,
        retryable: false,
        resource: 'companion.env',
      },
    };
  }
  if (!/^wss?:\/\//i.test(String(ws))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `DSH_COMPANION_ENDPOINT_URL 不是 ws:// 或 wss://（收到 ${String(ws)}）`,
        retryable: false,
        resource: 'companion.env',
      },
    };
  }

  const mode = map.get('DSH_COMPANION_CONNECTION_MODE');
  const configuredPlatform = map.get('DSH_COMPANION_ONEBOT_PLATFORM');
  if (configuredPlatform && configuredPlatform !== 'napcat' && configuredPlatform !== 'snowluma') {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: 'DSH_COMPANION_ONEBOT_PLATFORM 必须是 napcat 或 snowluma',
        retryable: false,
        resource: 'companion.env',
      },
    };
  }
  return {
    ok: true,
    value: {
      endpointId: String(endpointId),
      platform: configuredPlatform === 'napcat' || (!configuredPlatform && /(?:^|[-_])napcat(?:$|[-_])/i.test(String(endpointId)))
        ? 'qq-napcat'
        : 'qq-snowluma',
      ws: String(ws),
      http: map.get('DSH_COMPANION_HTTP_URL'),
      botUin: String(botUin),
      botNick: map.get('DSH_COMPANION_BOT_NICK') ?? '',
      connectionMode: mode === 'bridge' ? 'bridge' : 'direct',
      tokenRef: map.get('DSH_COMPANION_TOKEN_REF') ?? 'credential:QQ_ENDPOINT_TOKEN',
      generatedAt: map.get('DSH_COMPANION_GENERATED_AT'),
    },
  };
}

export function readCompanionEnvFile(path: string): Result<CompanionEnvConfig> {
  if (!existsSync(path)) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: `找不到 ${path}（先跑 scripts/connect-qq.mjs）`, retryable: false, resource: path },
    };
  }
  try {
    return parseCompanionEnv(readFileSync(path, 'utf8'));
  } catch (error) {
    return {
      ok: false,
      error: { code: 'UNAVAILABLE', message: `读取失败：${String((error as Error)?.message ?? error)}`, retryable: false, resource: path },
    };
  }
}

/** 转成端点注册表的登记项（`endpoint-registry` 的 `register()` 入参）。 */
export function toEndpointRegistration(config: CompanionEnvConfig): {
  readonly endpointId: string;
  readonly platform: 'qq-napcat' | 'qq-snowluma';
  readonly botAccountId: string;
  readonly transportRole: TransportRole;
  readonly connectionMode: 'direct' | 'bridge';
  readonly target: string;
} {
  let target = config.ws;
  try {
    const url = new URL(config.ws);
    target = `${url.hostname}:${url.port || '3001'}`;
  } catch {
    /* 保持原样 */
  }
  return {
    endpointId: config.endpointId,
    platform: config.platform ?? 'qq-snowluma',
    botAccountId: `acc-qq-${config.botUin}`,
    transportRole: 'WS-IN',
    connectionMode: config.connectionMode,
    target,
  };
}

/** `ws://h:3001` → `http://h:3000`；同端口部署（如 8080）保持同端口；`wss` → `https`。 */
export function deriveHttpFromWs(wsUrl: string): string {
  try {
    const url = new URL(wsUrl);
    const port = url.port === '' ? '' : url.port === '3001' ? '3000' : url.port;
    const scheme = url.protocol === 'wss:' ? 'https:' : 'http:';
    return `${scheme}//${url.hostname}${port === '' ? '' : `:${port}`}`;
  } catch {
    return '';
  }
}

export interface ResolveTokenOptions {
  /** `credentials.json` 路径（`credential:<名>` 引用时用）。 */
  readonly credentialsPath?: string;
}

/**
 * 解析 `tokenRef` → 真实 token（只在内存里用，永不打印）。
 *
 * 两种引用：
 * - `inline:<token>`：token 就在 env 里（NAS 单机自托管最省事，lead 选这条先跑通）；
 * - `credential:<名>`：读 `credentials.json`（0600），文件缺失或没该键 → 明确失败。
 *
 * 失败语义：**不返回空串冒充成功**——拿不到 token 时上层应把端点标成未装配。
 */
export function resolveTokenRef(config: CompanionEnvConfig, options: ResolveTokenOptions = {}): Result<string> {
  const ref = config.tokenRef;
  if (ref.startsWith('inline:')) {
    const value = ref.slice('inline:'.length).trim();
    if (value === '') {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: 'tokenRef 是 inline: 但值为空', retryable: false, resource: 'companion.env' },
      };
    }
    return { ok: true, value };
  }
  if (ref.startsWith('credential:')) {
    const key = ref.slice('credential:'.length).trim();
    const path = options.credentialsPath;
    if (path === undefined) {
      return {
        ok: false,
        error: { code: 'UNAVAILABLE', message: `tokenRef=${ref} 需要 credentials.json 路径（未提供）`, retryable: false, resource: ref },
      };
    }
    if (!existsSync(path)) {
      return {
        ok: false,
        error: {
          code: 'NOT_FOUND',
          message: `找不到凭据文件 ${path}（用 connect-qq.mjs --write-token 生成，或改用 inline:<token>）`,
          retryable: false,
          resource: path,
        },
      };
    }
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      const value = parsed[key];
      if (typeof value !== 'string' || value === '') {
        return { ok: false, error: { code: 'NOT_FOUND', message: `凭据文件里没有键 ${key}`, retryable: false, resource: path } };
      }
      return { ok: true, value };
    } catch (error) {
      return {
        ok: false,
        error: { code: 'UNAVAILABLE', message: `凭据文件解析失败：${String((error as Error)?.message ?? error)}`, retryable: false, resource: path },
      };
    }
  }
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENT',
      message: '无法识别的 tokenRef（支持 inline:<token> 与 credential:<名>）',
      retryable: false,
      resource: 'companion.env',
    },
  };
}

/**
 * 把某个键写回 `companion.env`（2026-11-09）。
 *
 * 用户要求：「能够和配置里面同步，根据 QQ 当前昵称更改而更改」。
 *
 * 为什么需要它：`DSH_COMPANION_BOT_NICK` 以前只解析、没人用 —— 配置里写一个旧昵称，
 * QQ 那边改过之后，配置还是旧的。下次谁读配置就会拿到过期值。
 *
 * ## 三条实现约束
 *
 * 1. **只改目标那一行**，其余字节原样保留（注释、顺序、空行都不动）。
 *    用「逐行重写」而不是「解析成对象再序列化」—— 后者会把注释全吃掉。
 * 2. **原子写**：先写 `.tmp` 再 `rename`，中途断电不会留下半个文件。
 * 3. **键不存在就追加**：老配置可能没有这一行，不能因为找不到就静默不写。
 *
 * 失败语义：返回 `Result`，不抛。写不进去（只读挂载、磁盘满）时上层要如实报，
 * 不能假装同步成功。
 */
export function writeCompanionEnvKey(
  path: string,
  key: string,
  value: string,
): Result<{ readonly changed: boolean }> {
  if (!existsSync(path)) {
    return {
      ok: false,
      error: { code: 'NOT_FOUND', message: `找不到 ${path}`, retryable: false, resource: path },
    }
  }

  try {
    const text = readFileSync(path, 'utf8')
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    const lines = text.split(/\r?\n/)

    let changed = false
    let found = false
    const next = lines.map((line) => {
      const trimmed = line.trim()
      if (trimmed === '' || trimmed.startsWith('#')) return line
      const index = trimmed.indexOf('=')
      if (index <= 0) return line
      if (trimmed.slice(0, index).trim() !== key) return line
      found = true
      const current = trimmed.slice(index + 1).trim()
      if (current === value) return line
      changed = true
      return `${key}=${value}`
    })

    if (!found) {
      // 键不存在：追加到末尾（跳过末尾空行，避免留下两个空行）
      while (next.length > 0 && next[next.length - 1] === '') next.pop()
      next.push(`${key}=${value}`)
      next.push('')
      changed = true
    }

    if (!changed) return { ok: true, value: { changed: false } }

    const temp = `${path}.tmp-${String(process.pid)}`
    writeFileSync(temp, next.join(eol), 'utf8')
    renameSync(temp, path)
    return { ok: true, value: { changed: true } }
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'UNAVAILABLE',
        message: `写回 ${path} 失败：${String((error as Error)?.message ?? error)}`,
        retryable: false,
        resource: path,
      },
    }
  }
}

/** 语义别名（与 lead 的措辞对齐）。 */
export const resolveInlineToken = resolveTokenRef;
