/**
 * 生图端口（`ImageGenPort`）——**只做端口与接入层，不做任何具体后端**。
 *
 * ── 定位（2026-11-08 定稿）────────────────────────────────────────────────
 *
 * 这里回答的是「**怎么把任意一家生图后端接进来**」，不是「怎么调 ComfyUI」。
 *
 * 曾经写死过一版 ComfyUI 调用（提交工作流 → 轮询 → 取图），已全部回滚。
 * 原因不是实现有 bug，是**定位错了**：那是把"某台机器恰好装了 ComfyUI"
 * 当成产品需求。成品要普适 —— 不能假设用户有 ComfyUI、跑在 8188、
 * 有 GPU、用 SDXL 那套节点。
 *
 * ── 三层结构 ──────────────────────────────────────────────────────────────
 *
 *   ① **端口**（本文件）：`ImageGenPort` —— 只要 `generate` / `health`。
 *      调用方只认这个，永远不知道背后是谁。
 *
 *   ② **适配器**（`image-gen-adapters.ts`）：把各家 API 翻译成端口。
 *      本地（ComfyUI / Automatic1111 / SD.Next / Ollama 系）与在线
 *      （OpenAI Images / Stability / 通义 / 豆包 / 自建 OpenAI 兼容网关）
 *      都走同一套形状，差异只体现在"怎么发请求、怎么取结果"。
 *
 *   ③ **注册表**（本文件下半段）：按配置挑一个适配器，挑不到就
 *      **如实报 unavailable**，不假装能出图。
 *
 * ── 三条硬约束 ────────────────────────────────────────────────────────────
 *
 * 1. **零后端假设**：核心不 import 任何具体 SDK，不写死端口/路径/模型名。
 *    所有后端细节都在适配器里，且由配置驱动。
 * 2. **能力缺失显式声明**：没有适配器 → `UNSUPPORTED_CAPABILITY`；
 *    适配器在但探不到 → `UNAVAILABLE`；两者都不返回占位图。
 * 3. **凭据不进配置**：在线 API 的 key 从环境变量或宿主凭据读取，
 *    配置文件里只写"用哪个环境变量的名字"。
 */

import type { Result } from '../../contracts/common.ts';
import type { CapabilityStatus } from '../../contracts/capabilities.ts';

/* ══════════════════════════════════════════════════════════════════════════
 * ① 端口
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 生图参数。
 *
 * 刻意用**语义化**字段而不是像素/步数：不同后端对"尺寸""质量"的表达差异极大
 * （SDXL 认 1024×1024，DALL·E 只认几个固定档，通义认 1024*1024 字符串）。
 * 由适配器负责把语义翻译成各家的具体参数。
 */
export interface ImageGenOptions {
  /** 期望尺寸档位；适配器按自己支持的范围就近取。 */
  readonly size?: ImageSize;
  /** 随机种子；不传则由适配器决定（可复现性由调用方负责）。 */
  readonly seed?: number;
  /** 风格提示（自由文本，适配器可拼进 prompt 或映射成自家参数）。 */
  readonly style?: string;
  /** 负面提示（本地模型常用；在线 API 多数不支持，适配器可忽略）。 */
  readonly negative?: string;
  /** 一次生成几张（默认 1；不支持多张的适配器只返回第一张）。 */
  readonly count?: number;
}

/** 尺寸档位（语义化，不是像素承诺）。 */
export type ImageSize = 'square' | 'portrait' | 'landscape' | '512' | '768' | '1024';

export interface ImageGenResult {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  /** 实际使用的后端（排障用：面板上要能看出这张图是谁出的）。 */
  readonly provider?: string;
  /** 适配器能拿到的话就回传（便于复现）。 */
  readonly seed?: number;
}

/** 后端种类（仅用于展示与排障，**不参与逻辑分支**）。 */
export type ImageGenKind = 'stub' | 'comfyui' | 'a1111' | 'openai-compatible' | 'custom';

export interface ImageGenPort {
  generate(prompt: string, options?: ImageGenOptions): Promise<Result<ImageGenResult>>;
  health(): Promise<Result<{ readonly reachable: boolean; readonly kind: ImageGenKind; readonly detail?: string }>>;
}

/* ══════════════════════════════════════════════════════════════════════════
 * ② Stub（链路证明，不带任何后端）
 * ══════════════════════════════════════════════════════════════════════════ */

/** 1×1 透明 PNG（67 字节）。解析器可校验 `\x89PNG` 头与 `IEND` 尾。 */
const STUB_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==';

function unsupported(message: string, resource?: string): Result<never> {
  return { ok: false, error: { code: 'UNSUPPORTED_CAPABILITY', message, retryable: false, resource } };
}

/**
 * 链路证明用：不调用任何模型，返回固定 1×1 PNG。
 *
 * 用途只有一个：验证"调用方 → 端口 → 落盘 → 展示"这条链是通的。
 * **它不产生任何内容**，能力表里必须标成 stub，不能当成"生图可用"。
 */
export function createStubImageGen(): ImageGenPort {
  return {
    async generate(prompt) {
      if (prompt.trim() === '') {
        return {
          ok: false,
          error: { code: 'INVALID_ARGUMENT', message: 'prompt 不能为空', retryable: false },
        };
      }
      return {
        ok: true,
        value: {
          bytes: new Uint8Array(Buffer.from(STUB_PNG_BASE64, 'base64')),
          mimeType: 'image/png',
          provider: 'stub',
        },
      };
    },
    async health() {
      return { ok: true, value: { reachable: true, kind: 'stub', detail: '链路证明桩，不产生内容' } };
    },
  };
}

/* ══════════════════════════════════════════════════════════════════════════
 * ③ 注册表：按配置选适配器
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 生图配置（**只写"用哪家、连哪里、凭据叫什么名字"**）。
 *
 * 关键设计：`apiKeyEnv` 存的是**环境变量名**，不是 key 本身。
 * 配置文件可能进版本库/被备份，密钥不能跟着走。
 */
export interface ImageGenConfig {
  /** 后端类型。`none` = 不启用（默认）。 */
  readonly kind?: 'none' | 'stub' | 'comfyui' | 'a1111' | 'openai-compatible' | 'custom';
  /** 后端地址（本地服务或在线 API 的 base URL）。 */
  readonly baseUrl?: string;
  /** 在线 API 的密钥**环境变量名**（如 `OPENAI_API_KEY`），不是密钥本身。 */
  readonly apiKeyEnv?: string;
  /** 默认模型名（各后端命名不同，由适配器解释）。 */
  readonly model?: string;
  /** 请求超时（毫秒），默认 120s。 */
  readonly timeoutMs?: number;
  /** 自定义适配器的 providerId（`kind: 'custom'` 时必须给）。 */
  readonly customProviderId?: string;
}

/** 适配器工厂：把配置变成端口。 */
export type ImageGenAdapterFactory = (config: ImageGenConfig) => ImageGenPort;

/**
 * 适配器注册表。
 *
 * 为什么用注册表而不是 if/else：新增一家后端只需要 `register()`，
 * 不用改核心的选路逻辑；且第三方包可以自己注册，不需要 fork 本仓库。
 */
export interface ImageGenRegistry {
  /** 注册一个适配器工厂（同名覆盖，便于测试替换）。 */
  register(kind: string, factory: ImageGenAdapterFactory): void;
  /** 按配置解析出端口；解析不出来返回 `undefined`（**不抛错**，由调用方决定怎么降级）。 */
  resolve(config: ImageGenConfig): ImageGenPort | undefined;
  /** 已注册的后端类型（面板展示"支持哪些后端"）。 */
  kinds(): readonly string[];
}

export function createImageGenRegistry(): ImageGenRegistry {
  const factories = new Map<string, ImageGenAdapterFactory>();

  return {
    register(kind, factory) {
      factories.set(kind, factory);
    },

    resolve(config) {
      const kind = config.kind ?? 'none';
      if (kind === 'none') return undefined;
      if (kind === 'stub') return createStubImageGen();
      const factory = factories.get(kind);
      if (factory === undefined) return undefined;
      try {
        return factory(config);
      } catch {
        // 适配器构造失败 = 这家后端用不了，交回调用方降级（不在这里抛，避免拖垮装配）
        return undefined;
      }
    },

    kinds() {
      return ['none', 'stub', ...factories.keys()];
    },
  };
}

/**
 * 从配置解析出生图端口（**唯一入口**）。
 *
 * 失败语义：解析不出来时返回一个"明确说不行"的端口，而不是 `undefined` ——
 * 调用方拿到的永远是可用对象，`generate()` 会给出可读原因。
 * 这样面板不需要到处判空，也不会因为少一个 if 就崩。
 */
export function resolveImageGen(
  registry: ImageGenRegistry,
  config: ImageGenConfig,
): ImageGenPort {
  const resolved = registry.resolve(config);
  if (resolved !== undefined) return resolved;

  const kind = config.kind ?? 'none';
  const reason =
    kind === 'none'
      ? '未配置生图后端（config.kind = none）。可接本地 ComfyUI / A1111，或在线 OpenAI 兼容 API'
      : `生图后端「${kind}」没有可用适配器（已注册：${registry.kinds().join('、')}）`;

  return {
    async generate() {
      return unsupported(reason);
    },
    async health() {
      return { ok: true, value: { reachable: false, kind: 'custom', detail: reason } };
    },
  };
}

/* ══════════════════════════════════════════════════════════════════════════
 * ④ 能力表状态
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 能力表状态：**端口就绪、后端未配置**。
 *
 * 诚实标注为 `degraded`（已安装但不可调用）。
 * 真正接上后端后，由装配侧按 `health()` 的实测结果覆盖这条状态 ——
 * 不是在这里写死 available。
 */
export const IMAGE_GEN_CAPABILITY: CapabilityStatus = {
  capabilityId: 'media.image-gen',
  state: 'degraded',
  evidence: 'D1',
  probeMethod: 'source-read',
  probeTimeoutMs: 3000,
  reason:
    'image-gen: 端口与适配器注册表已就绪，但**未配置任何后端**（config.kind=none）。' +
    '可接本地 ComfyUI / A1111 / SD.Next，或在线 OpenAI 兼容 API / 通义 / 豆包；凭据走环境变量名，不写进配置',
  revision: 2,
};
