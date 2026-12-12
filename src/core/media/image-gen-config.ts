/**
 * 生图配置读取（`image-gen-config.ts`）
 *
 * ── 为什么单独一个文件、单独一份配置 ──────────────────────────────────────
 *
 * `config/companion.env` 是**通道专用**的（QQ 端点、botUin、token 引用），
 * 它的解析器 `parseCompanionEnv` 缺关键键就直接失败 —— 那是通道该有的严格。
 *
 * 生图是**可选能力**：没配就该安静地不可用，不能因为"没写生图配置"
 * 让整个插件起不来。所以：
 *   · 独立文件 `config/image-gen.json`；
 *   · 文件不存在 = 不启用（正常状态，不是错误）；
 *   · 文件存在但写坏了 = 明确报错（不静默退回默认，否则用户以为配了却没生效）。
 *
 * ── 凭据 ──────────────────────────────────────────────────────────────────
 *
 * 配置里只写**环境变量名**（`apiKeyEnv`），不写 key 本身。
 * 这个文件可能被备份、被贴进 issue、被同步到网盘 —— key 不能跟着走。
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import type { Result } from '../../contracts/common.ts';
import type { ImageGenConfig } from './image-gen.ts';

/** 配置文件名（放在 `<home>/config/` 下）。 */
export const IMAGE_GEN_CONFIG_FILE = 'image-gen.json';

/** 合法的后端类型（与 `image-gen.ts` 的 `ImageGenConfig.kind` 保持一致）。 */
const VALID_KINDS = new Set(['none', 'stub', 'comfyui', 'a1111', 'openai-compatible', 'custom']);

/**
 * 校验并规整一份配置。
 *
 * 失败语义：结构不对 → `INVALID_ARGUMENT`，并说清**哪个字段**不对。
 * 不静默丢字段、不猜默认值 —— 用户改配置时要知道自己改错了哪一行。
 */
export function validateImageGenConfig(raw: unknown): Result<ImageGenConfig> {
  if (raw === null || raw === undefined) {
    return { ok: true, value: { kind: 'none' } };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: 'image-gen.json 必须是一个 JSON 对象', retryable: false },
    };
  }
  const record = raw as Record<string, unknown>;

  const kind = record['kind'];
  if (kind !== undefined) {
    if (typeof kind !== 'string' || !VALID_KINDS.has(kind)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `kind 无效：${String(kind)}（可选：${[...VALID_KINDS].join(' / ')}）`,
          retryable: false,
        },
      };
    }
  }

  const readString = (key: string): string | undefined => {
    const value = record[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string') {
      throw new Error(`${key} 必须是字符串`);
    }
    const trimmed = value.trim();
    return trimmed === '' ? undefined : trimmed;
  };

  try {
    const baseUrl = readString('baseUrl');
    const apiKeyEnv = readString('apiKeyEnv');
    const model = readString('model');
    const customProviderId = readString('customProviderId');

    /**
     * 凭据形态检查：`apiKeyEnv` 看起来像密钥本身时**拒绝**。
     *
     * 这是最容易犯的错——用户会把 `sk-xxx` 直接填进 `apiKeyEnv`。
     * 与其让它悄悄失效（读环境变量 `sk-xxx` 当然读不到），不如当场说清。
     */
    if (apiKeyEnv !== undefined && /^(sk-|Bearer\s)/i.test(apiKeyEnv)) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: `apiKeyEnv 里填的像是密钥本身（${apiKeyEnv.slice(0, 8)}…）。这里要填**环境变量名**（如 OPENAI_API_KEY），密钥放环境变量里`,
          retryable: false,
        },
      };
    }

    const timeoutRaw = record['timeoutMs'];
    let timeoutMs: number | undefined;
    if (timeoutRaw !== undefined) {
      if (typeof timeoutRaw !== 'number' || !Number.isFinite(timeoutRaw) || timeoutRaw <= 0) {
        return {
          ok: false,
          error: { code: 'INVALID_ARGUMENT', message: 'timeoutMs 必须是正数（毫秒）', retryable: false },
        };
      }
      timeoutMs = Math.round(timeoutRaw);
    }

    // `custom` 必须给 providerId，否则注册表不知道去找哪个适配器
    if (kind === 'custom' && customProviderId === undefined) {
      return {
        ok: false,
        error: {
          code: 'INVALID_ARGUMENT',
          message: 'kind=custom 时必须给 customProviderId（第三方适配器的注册名）',
          retryable: false,
        },
      };
    }

    return {
      ok: true,
      value: {
        kind: (kind as ImageGenConfig['kind']) ?? 'none',
        ...(baseUrl === undefined ? {} : { baseUrl }),
        ...(apiKeyEnv === undefined ? {} : { apiKeyEnv }),
        ...(model === undefined ? {} : { model }),
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        ...(customProviderId === undefined ? {} : { customProviderId }),
      },
    };
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: error instanceof Error ? error.message : '配置字段类型不对',
        retryable: false,
      },
    };
  }
}

/**
 * 从磁盘读配置。
 *
 * 三种结果，语义必须分清：
 *   · 文件不存在 → `{ kind: 'none' }`（**正常**，未启用生图）
 *   · 文件存在但 JSON 坏了 → `INVALID_ARGUMENT`（**错误**，用户以为配了却没生效）
 *   · 文件存在且合法 → 配置
 */
export function readImageGenConfig(configDir: string): Result<ImageGenConfig> {
  const path = join(configDir, IMAGE_GEN_CONFIG_FILE);
  if (!existsSync(path)) return { ok: true, value: { kind: 'none' } };

  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'UNAVAILABLE',
        message: `读不到 ${path}：${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
      },
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `${IMAGE_GEN_CONFIG_FILE} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
        retryable: false,
      },
    };
  }

  return validateImageGenConfig(parsed);
}

/**
 * 生成一份可直接抄的示例（面板/文档用）。
 *
 * 三种后端的示例都列出来，用户删掉不要的、填上自己的地址即可。
 * 注意示例里 `apiKeyEnv` 全是**变量名**，没有一个是真 key。
 */
export function imageGenConfigExample(): string {
  return JSON.stringify(
    {
      _说明: '复制本文件为 config/image-gen.json，删掉不需要的后端，只留一个 kind。凭据只写环境变量名。',
      _本地ComfyUI: { kind: 'comfyui', baseUrl: 'http://127.0.0.1:8188', model: '（可留空，自动取第一个 checkpoint）' },
      _本地A1111: { kind: 'a1111', baseUrl: 'http://127.0.0.1:7860', model: '（可留空，用当前加载的模型）' },
      _在线OpenAI兼容: {
        kind: 'openai-compatible',
        baseUrl: 'https://api.openai.com/v1',
        apiKeyEnv: 'OPENAI_API_KEY',
        model: 'gpt-image-1',
      },
      kind: 'none',
    },
    null,
    2,
  );
}
