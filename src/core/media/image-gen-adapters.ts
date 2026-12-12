/**
 * 生图适配器（`image-gen-adapters.ts`）
 *
 * ── 这个文件解决什么 ──────────────────────────────────────────────────────
 *
 * 把**各家生图后端**翻译成统一的 `ImageGenPort`。核心（`image-gen.ts`）不认识
 * 任何具体后端，只认端口；差异全部收敛在这里。
 *
 * ── 覆盖范围 ──────────────────────────────────────────────────────────────
 *
 * 本地：
 *   · `comfyui`            —— ComfyUI 的 `/prompt` + `/history` + `/view`
 *   · `a1111`              —— Automatic1111 / SD.Next / Forge 的 `/sdapi/v1/txt2img`
 *
 * 在线：
 *   · `openai-compatible`  —— 任何兼容 OpenAI Images API 的服务
 *                             （OpenAI 官方 / Azure / 通义 / 豆包 / 硅基流动 /
 *                              自建 one-api、new-api 网关…… 只要它认
 *                              `POST /v1/images/generations` 这套形状）
 *
 * ── 为什么这么分 ──────────────────────────────────────────────────────────
 *
 * 不是按"厂商"分，是按**协议形状**分。市面上的在线生图服务绝大多数要么兼容
 * OpenAI Images，要么有自己的私有形状；前者用一个适配器全吃掉，
 * 后者由使用方写 `custom` 适配器注册进来 —— 不需要改本仓库。
 *
 * ── 三条硬约束 ────────────────────────────────────────────────────────────
 *
 * 1. **不猜**：模型名、尺寸、端点都由配置给；配置不合法就明确失败。
 * 2. **不假装**：任何一步失败都返回带 code 的错误，绝不返回占位图。
 * 3. **有界**：整体超时 + 轮询上限，绝不无限挂住调用方。
 */

import type { Result } from '../../contracts/common.ts';
import type {
  ImageGenConfig,
  ImageGenKind,
  ImageGenPort,
  ImageGenRegistry,
  ImageSize,
} from './image-gen.ts';

/* ══════════════════════════════════════════════════════════════════════════
 * 公共工具
 * ══════════════════════════════════════════════════════════════════════════ */

const DEFAULT_TIMEOUT_MS = 120_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 把语义尺寸翻译成像素。各后端再按自己支持的范围就近取。 */
export function sizeToPixels(size: ImageSize | undefined): { width: number; height: number } {
  switch (size) {
    case '512':
      return { width: 512, height: 512 };
    case '768':
      return { width: 768, height: 768 };
    case 'portrait':
      return { width: 832, height: 1216 };
    case 'landscape':
      return { width: 1216, height: 832 };
    case 'square':
    case '1024':
    default:
      return { width: 1024, height: 1024 };
  }
}

/**
 * 读凭据：**只从环境变量读**，配置里存的是变量名。
 *
 * 为什么不做"配置里也能写 key"的兼容：那会让密钥进版本库/备份，
 * 是这类插件最常见的事故来源。宁可多一步环境变量。
 */
function readApiKey(envName: string | undefined, env: Record<string, string | undefined>): string | undefined {
  if (envName === undefined || envName.trim() === '') return undefined;
  const value = env[envName];
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function fail(
  code: 'INVALID_ARGUMENT' | 'UNAVAILABLE' | 'BACKEND_ERROR' | 'TIMEOUT' | 'UNSUPPORTED_CAPABILITY',
  message: string,
  resource?: string,
): Result<never> {
  return { ok: false, error: { code, message, retryable: code !== 'INVALID_ARGUMENT' && code !== 'UNSUPPORTED_CAPABILITY', ...(resource === undefined ? {} : { resource }) } };
}

/** 从响应里猜 mime（优先 content-type，其次扩展名）。 */
function guessMime(contentType: string | null, url: string): string {
  const ct = (contentType ?? '').toLowerCase();
  if (ct.includes('image/png')) return 'image/png';
  if (ct.includes('image/jpeg') || ct.includes('image/jpg')) return 'image/jpeg';
  if (ct.includes('image/webp')) return 'image/webp';
  if (ct.includes('image/gif')) return 'image/gif';
  const lower = url.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.gif')) return 'image/gif';
  return 'image/png';
}

/* ══════════════════════════════════════════════════════════════════════════
 * 本地 · ComfyUI
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * ComfyUI 适配器。
 *
 * 协议：`POST /prompt` → `GET /history/{id}` 轮询 → `GET /view` 取图。
 *
 * 工作流：用**最朴素的六个原生节点**（CheckpointLoader / CLIPTextEncode×2 /
 * EmptyLatentImage / KSampler / VAEDecode / SaveImage）。这套在所有版本都有，
 * 不依赖任何自定义节点 —— 否则用户装个纯净版 ComfyUI 就跑不了。
 *
 * 模型：不写死。配置给了 `model` 就用它，没给就从 `/object_info` 里取第一个；
 * 指定的模型不存在时**明确失败**，不静默换一个（换模型会改变出图风格，是用户的决定）。
 */
export function createComfyUiAdapter(config: ImageGenConfig): ImageGenPort {
  const baseUrl = (config.baseUrl ?? 'http://127.0.0.1:8188').replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const pollMs = 800;

  const listCheckpoints = async (): Promise<string[]> => {
    try {
      const response = await fetch(`${baseUrl}/object_info/CheckpointLoaderSimple`, {
        signal: AbortSignal.timeout(Math.min(timeoutMs, 10_000)),
      });
      if (!response.ok) return [];
      const body = (await response.json()) as {
        CheckpointLoaderSimple?: { input?: { required?: { ckpt_name?: [string[]] } } };
      };
      const names = body.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
      return Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : [];
    } catch {
      return [];
    }
  };

  const buildWorkflow = (input: {
    prompt: string;
    negative: string;
    checkpoint: string;
    width: number;
    height: number;
    seed: number;
  }): Record<string, unknown> => ({
    '3': {
      class_type: 'KSampler',
      inputs: {
        seed: input.seed,
        steps: 24,
        cfg: 7,
        sampler_name: 'euler',
        scheduler: 'normal',
        denoise: 1,
        model: ['4', 0],
        positive: ['6', 0],
        negative: ['7', 0],
        latent_image: ['5', 0],
      },
    },
    '4': { class_type: 'CheckpointLoaderSimple', inputs: { ckpt_name: input.checkpoint } },
    '5': { class_type: 'EmptyLatentImage', inputs: { width: input.width, height: input.height, batch_size: 1 } },
    '6': { class_type: 'CLIPTextEncode', inputs: { text: input.prompt, clip: ['4', 1] } },
    '7': { class_type: 'CLIPTextEncode', inputs: { text: input.negative, clip: ['4', 1] } },
    '8': { class_type: 'VAEDecode', inputs: { samples: ['3', 0], vae: ['4', 2] } },
    '9': { class_type: 'SaveImage', inputs: { filename_prefix: 'dsh-companion', images: ['8', 0] } },
  });

  return {
    async generate(prompt, options) {
      if (prompt.trim() === '') return fail('INVALID_ARGUMENT', 'prompt 不能为空', baseUrl);

      const available = await listCheckpoints();
      if (available.length === 0) {
        return fail(
          'UNAVAILABLE',
          `ComfyUI 可达但读不到 checkpoint（${baseUrl}/object_info/CheckpointLoaderSimple）——检查模型目录是否为空`,
          baseUrl,
        );
      }
      const fallback = available[0];
      if (fallback === undefined) return fail('UNAVAILABLE', 'ComfyUI 没有可用 checkpoint', baseUrl);
      const checkpoint = config.model ?? fallback;
      if (!available.includes(checkpoint)) {
        return fail(
          'INVALID_ARGUMENT',
          `指定的模型不存在：${checkpoint}（可用：${available.slice(0, 4).join('、')}${available.length > 4 ? '…' : ''}）`,
          baseUrl,
        );
      }

      const { width, height } = sizeToPixels(options?.size);
      const seed = options?.seed ?? Math.floor(Math.random() * 2 ** 31);
      const workflow = buildWorkflow({
        prompt: options?.style === undefined ? prompt : `${prompt}, ${options.style}`,
        negative: options?.negative ?? 'lowres, blurry, watermark, text, deformed',
        checkpoint,
        width,
        height,
        seed,
      });

      const deadline = Date.now() + timeoutMs;

      // ① 提交
      let promptId: string;
      try {
        const response = await fetch(`${baseUrl}/prompt`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: workflow }),
          signal: AbortSignal.timeout(Math.min(timeoutMs, 30_000)),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          return fail('BACKEND_ERROR', `ComfyUI 拒绝工作流（${response.status}）：${text.slice(0, 200)}`, baseUrl);
        }
        const body = (await response.json()) as { prompt_id?: string };
        if (typeof body.prompt_id !== 'string' || body.prompt_id === '') {
          return fail('BACKEND_ERROR', 'ComfyUI 没有返回 prompt_id', baseUrl);
        }
        promptId = body.prompt_id;
      } catch (error) {
        return fail('UNAVAILABLE', `提交到 ComfyUI 失败：${error instanceof Error ? error.message : String(error)}`, baseUrl);
      }

      // ② 轮询
      let image: { filename: string; subfolder: string; type: string } | undefined;
      while (Date.now() < deadline) {
        await sleep(pollMs);
        try {
          const response = await fetch(`${baseUrl}/history/${promptId}`, { signal: AbortSignal.timeout(10_000) });
          if (!response.ok) continue;
          const body = (await response.json()) as Record<
            string,
            { outputs?: Record<string, { images?: { filename?: string; subfolder?: string; type?: string }[] }> }
          >;
          const entry = body[promptId];
          if (entry?.outputs === undefined) continue;
          for (const output of Object.values(entry.outputs)) {
            const first = output.images?.[0];
            if (first?.filename !== undefined) {
              image = { filename: first.filename, subfolder: first.subfolder ?? '', type: first.type ?? 'output' };
              break;
            }
          }
          if (image !== undefined) break;
        } catch {
          // 单次轮询失败不算失败：继续等，直到 deadline
        }
      }
      if (image === undefined) {
        return fail('TIMEOUT', `ComfyUI 在 ${Math.round(timeoutMs / 1000)}s 内没有产出图片（prompt_id=${promptId}）`, baseUrl);
      }

      // ③ 取图
      try {
        const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder, type: image.type });
        const response = await fetch(`${baseUrl}/view?${query.toString()}`, { signal: AbortSignal.timeout(30_000) });
        if (!response.ok) return fail('BACKEND_ERROR', `取图失败（${response.status}）：${image.filename}`, baseUrl);
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength === 0) return fail('BACKEND_ERROR', '取到的图片是空字节', baseUrl);
        return {
          ok: true,
          value: { bytes, mimeType: guessMime(response.headers.get('content-type'), image.filename), provider: 'comfyui', seed },
        };
      } catch (error) {
        return fail('BACKEND_ERROR', `取图异常：${error instanceof Error ? error.message : String(error)}`, baseUrl);
      }
    },

    async health() {
      try {
        const response = await fetch(`${baseUrl}/system_stats`, { signal: AbortSignal.timeout(3000) });
        return { ok: true, value: { reachable: response.ok, kind: 'comfyui', detail: baseUrl } };
      } catch {
        return { ok: true, value: { reachable: false, kind: 'comfyui', detail: baseUrl } };
      }
    },
  };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 本地 · A1111 / SD.Next / Forge
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * Automatic1111 系适配器（A1111 / SD.Next / Forge / reForge 都兼容）。
 *
 * 协议：`POST /sdapi/v1/txt2img`，返回 JSON 里 `images[]` 是 base64。
 * 比 ComfyUI 简单得多：一次请求就出图，不需要轮询。
 *
 * 鉴权：A1111 默认无鉴权；开了 `--api-auth` 时用 Basic Auth，
 * 配置里通过 `apiKeyEnv` 指向 `user:pass` 形式的环境变量。
 */
export function createA1111Adapter(config: ImageGenConfig, env: Record<string, string | undefined> = {}): ImageGenPort {
  const baseUrl = (config.baseUrl ?? 'http://127.0.0.1:7860').replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const auth = readApiKey(config.apiKeyEnv, env);

  return {
    async generate(prompt, options) {
      if (prompt.trim() === '') return fail('INVALID_ARGUMENT', 'prompt 不能为空', baseUrl);

      const { width, height } = sizeToPixels(options?.size);
      const payload: Record<string, unknown> = {
        prompt: options?.style === undefined ? prompt : `${prompt}, ${options.style}`,
        negative_prompt: options?.negative ?? '',
        width,
        height,
        steps: 24,
        cfg_scale: 7,
        sampler_name: 'Euler a',
        batch_size: 1,
        n_iter: 1,
      };
      if (options?.seed !== undefined) payload.seed = options.seed;
      // 模型名可选：A1111 用 `override_settings.sd_model_checkpoint` 指定
      if (config.model !== undefined && config.model !== '') {
        payload.override_settings = { sd_model_checkpoint: config.model };
      }

      try {
        const response = await fetch(`${baseUrl}/sdapi/v1/txt2img`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(auth === undefined ? {} : { authorization: `Basic ${Buffer.from(auth).toString('base64')}` }),
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          return fail('BACKEND_ERROR', `A1111 拒绝请求（${response.status}）：${text.slice(0, 200)}`, baseUrl);
        }
        const body = (await response.json()) as { images?: string[]; info?: string };
        const first = body.images?.[0];
        if (typeof first !== 'string' || first === '') {
          return fail('BACKEND_ERROR', 'A1111 返回里没有图片', baseUrl);
        }
        // base64 可能带 data URI 前缀
        const base64 = first.replace(/^data:[^;]+;base64,/, '');
        const bytes = new Uint8Array(Buffer.from(base64, 'base64'));
        if (bytes.byteLength === 0) return fail('BACKEND_ERROR', 'A1111 返回的图片是空字节', baseUrl);
        return { ok: true, value: { bytes, mimeType: 'image/png', provider: 'a1111', ...(options?.seed === undefined ? {} : { seed: options.seed }) } };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/timeout|aborted/i.test(message)) return fail('TIMEOUT', `A1111 超时（${Math.round(timeoutMs / 1000)}s）`, baseUrl);
        return fail('UNAVAILABLE', `连不上 A1111：${message}`, baseUrl);
      }
    },

    async health() {
      try {
        const response = await fetch(`${baseUrl}/sdapi/v1/options`, {
          signal: AbortSignal.timeout(3000),
          ...(auth === undefined ? {} : { headers: { authorization: `Basic ${Buffer.from(auth).toString('base64')}` } }),
        });
        return { ok: true, value: { reachable: response.ok, kind: 'a1111', detail: baseUrl } };
      } catch {
        return { ok: true, value: { reachable: false, kind: 'a1111', detail: baseUrl } };
      }
    },
  };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 在线 · OpenAI 兼容 Images API
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * OpenAI 兼容适配器。
 *
 * 协议：`POST {baseUrl}/images/generations`，返回 `{ data: [{ url } | { b64_json }] }`。
 *
 * 兼容范围（只要认这套形状就能用）：
 *   · OpenAI 官方 / Azure OpenAI
 *   · 通义万相（DashScope 的 compatible-mode）
 *   · 豆包 / 火山方舟
 *   · 硅基流动、one-api、new-api 等自建网关
 *   · 本地 vLLM / Xinference 的 OpenAI 兼容模式
 *
 * 两种返回都支持：`url`（再下载一次）与 `b64_json`（直接解码）。
 * 优先用 `b64_json`：少一次网络往返，也不会因为临时 URL 过期而失败。
 */
export function createOpenAiCompatibleAdapter(
  config: ImageGenConfig,
  env: Record<string, string | undefined> = {},
): ImageGenPort {
  const baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiKey = readApiKey(config.apiKeyEnv, env);

  /**
   * 尺寸：OpenAI 只认几个固定档（`1024x1024` / `1792x1024` / `1024x1792`），
   * 而很多兼容网关接受任意 `WxH`。这里按语义档位映射到**最保守的固定值**，
   * 保证在官方 API 上也能跑通；网关若支持更大尺寸，用户可以用 `custom` 适配器。
   */
  const sizeParam = (size: ImageSize | undefined): string => {
    switch (size) {
      case 'portrait':
        return '1024x1792';
      case 'landscape':
        return '1792x1024';
      default:
        return '1024x1024';
    }
  };

  return {
    async generate(prompt, options) {
      if (prompt.trim() === '') return fail('INVALID_ARGUMENT', 'prompt 不能为空', baseUrl);
      if (apiKey === undefined) {
        return fail(
          'UNAVAILABLE',
          `缺少凭据：配置里写的是环境变量 ${config.apiKeyEnv ?? '(未设置 apiKeyEnv)'}，但该变量为空`,
          baseUrl,
        );
      }

      const payload: Record<string, unknown> = {
        prompt: options?.style === undefined ? prompt : `${prompt}, ${options.style}`,
        n: Math.max(1, Math.min(options?.count ?? 1, 4)),
        size: sizeParam(options?.size),
        // 优先要 base64：少一次下载，也不会遇到临时 URL 过期
        response_format: 'b64_json',
      };
      if (config.model !== undefined && config.model !== '') payload.model = config.model;

      try {
        const response = await fetch(`${baseUrl}/images/generations`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          // 401/403 是凭据问题，503/429 是服务端问题 —— 分开报，用户才知道该改什么
          if (response.status === 401 || response.status === 403) {
            return fail('UNAVAILABLE', `凭据被拒（${response.status}）：检查环境变量 ${config.apiKeyEnv ?? '?'} 是否正确/过期`, baseUrl);
          }
          if (response.status === 429) {
            return fail('BACKEND_ERROR', `被限流（429）：${text.slice(0, 160)}`, baseUrl);
          }
          return fail('BACKEND_ERROR', `生图服务返回 ${response.status}：${text.slice(0, 200)}`, baseUrl);
        }
        const body = (await response.json()) as {
          data?: { b64_json?: string; url?: string }[];
        };
        const first = body.data?.[0];
        if (first === undefined) return fail('BACKEND_ERROR', '返回里没有 data[0]', baseUrl);

        // ① 优先 b64_json
        if (typeof first.b64_json === 'string' && first.b64_json !== '') {
          const bytes = new Uint8Array(Buffer.from(first.b64_json, 'base64'));
          if (bytes.byteLength === 0) return fail('BACKEND_ERROR', 'b64_json 解码后是空字节', baseUrl);
          return { ok: true, value: { bytes, mimeType: 'image/png', provider: 'openai-compatible' } };
        }

        // ② 退回 url：再下载一次
        if (typeof first.url === 'string' && first.url !== '') {
          const download = await fetch(first.url, { signal: AbortSignal.timeout(30_000) });
          if (!download.ok) return fail('BACKEND_ERROR', `下载生成结果失败（${download.status}）`, baseUrl);
          const bytes = new Uint8Array(await download.arrayBuffer());
          if (bytes.byteLength === 0) return fail('BACKEND_ERROR', '下载到的图片是空字节', baseUrl);
          return {
            ok: true,
            value: { bytes, mimeType: guessMime(download.headers.get('content-type'), first.url), provider: 'openai-compatible' },
          };
        }

        return fail('BACKEND_ERROR', '返回里既没有 b64_json 也没有 url', baseUrl);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/timeout|aborted/i.test(message)) return fail('TIMEOUT', `生图服务超时（${Math.round(timeoutMs / 1000)}s）`, baseUrl);
        return fail('UNAVAILABLE', `连不上生图服务：${message}`, baseUrl);
      }
    },

    async health() {
      if (apiKey === undefined) {
        return { ok: true, value: { reachable: false, kind: 'openai-compatible', detail: `缺少环境变量 ${config.apiKeyEnv ?? '(未设置)'}` } };
      }
      try {
        // 用 /models 探活：只读、便宜、不消耗生图额度
        const response = await fetch(`${baseUrl}/models`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5000),
        });
        return {
          ok: true,
          value: { reachable: response.ok, kind: 'openai-compatible', detail: `${baseUrl}（/models ${response.status}）` },
        };
      } catch {
        return { ok: true, value: { reachable: false, kind: 'openai-compatible', detail: baseUrl } };
      }
    },
  };
}

/* ══════════════════════════════════════════════════════════════════════════
 * 注册
 * ══════════════════════════════════════════════════════════════════════════ */

/**
 * 把内置适配器注册进注册表。
 *
 * 装配侧只需 `createImageGenRegistry()` + `registerBuiltinImageGenAdapters(registry)`，
 * 然后 `resolveImageGen(registry, config)` 就得到一个端口 —— 不关心背后是谁。
 *
 * 第三方要加自己的后端：`registry.register('my-backend', factory)`，不需要改本文件。
 */
export function registerBuiltinImageGenAdapters(
  registry: ImageGenRegistry,
  env: Record<string, string | undefined> = {},
): void {
  // ComfyUI 是本地服务，没有凭据概念 —— 不传 env
  registry.register('comfyui', (config) => createComfyUiAdapter(config));
  registry.register('a1111', (config) => createA1111Adapter(config, env));
  registry.register('openai-compatible', (config) => createOpenAiCompatibleAdapter(config, env));
}

/** 内置后端种类（面板展示"支持哪些"用）。 */
export const BUILTIN_IMAGE_GEN_KINDS: readonly ImageGenKind[] = ['comfyui', 'a1111', 'openai-compatible'];
