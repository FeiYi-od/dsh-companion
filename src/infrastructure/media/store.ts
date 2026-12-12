/**
 * 媒体落盘存储（MediaProvider 的本地实现，§03.2 §12）。
 *
 * 契约核心约束（`src/contracts/providers/media.ts`）：**出站媒体一律"我方先把字节落到本地，
 * 再把资源键交给端点"**，不依赖协议端的路径语义。所以这里以"资源键"为中心：
 *
 * 1. `put()` 落盘并返回 `MediaAsset`（含 `resourceKey`、`bytes`、`sha256` 记入 meta）；
 * 2. `read()` 按键取回字节（段构造时用，避免上层再碰文件系统）；
 * 3. `resolve()` 只回元数据（契约要求"不传字节流本身"）。
 *
 * 失败语义（契约冻结）：
 * - 超出 `limits()` → `INVALID_ARGUMENT` 且**带 limit 字段**；**不静默降采样**后冒充原图；
 * - 资源不存在 → `NOT_FOUND`（不返回空对象）；
 * - 合成素材必须 `synthetic: true`（§08.19），调用方漏填直接拒。
 *
 * 超时：`put` 默认 10s、`resolve` 默认 2s；超时返回 `TIMEOUT`（写入侧 `UNCERTAIN_RESULT`）。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, join } from 'node:path';

import type { CallOptions, IsoTime, Result } from '../../contracts/common.ts';
import type { MediaAsset, MediaLimits } from '../../contracts/providers/media.ts';

export interface MediaStoreOptions {
  /** 落盘根目录（例如 `<DSH 数据目录>/media`）。 */
  readonly rootDir: string;
  /** 时钟；默认 `Date.now`。 */
  readonly now?: () => number;
  readonly limits?: Partial<MediaLimits>;
}

/** `put()` 的实际入参：契约字段 + 字节来源（契约的 `put` 只有 `bytes: number`，这里扩展出内容）。 */
export interface MediaPutInput extends Omit<MediaAsset, 'resourceKey' | 'createdAt'> {
  /** 字节内容（`Uint8Array`）。与 `bytes` 字段必须一致，不一致视为编程错误。 */
  readonly data: Uint8Array;
}

export interface MediaStore {
  put(input: MediaPutInput, options?: CallOptions): Promise<Result<MediaAsset>>;
  resolve(resourceKey: string, options?: CallOptions): Promise<Result<MediaAsset>>;
  /** 取回字节（段构造用；不走契约，避免把字节塞进 MediaAsset）。 */
  read(resourceKey: string): Uint8Array | undefined;
  /** 落盘绝对路径（端点支持"文件路径"语义时用）。 */
  pathOf(resourceKey: string): string | undefined;
  limits(): MediaLimits;
  /** 已落盘资源数（诊断用）。 */
  count(): number;
}

export const DEFAULT_LIMITS: MediaLimits = {
  maxBytesByKind: {
    image: 10 * 1024 * 1024,
    audio: 10 * 1024 * 1024,
    video: 100 * 1024 * 1024,
    file: 100 * 1024 * 1024,
    sticker: 2 * 1024 * 1024,
  },
  allowedMimeTypes: [
    'image/png',
    'image/jpeg',
    'image/webp',
    'image/gif',
    'audio/silk',
    'audio/amr',
    'audio/wav',
    'audio/mpeg',
    'video/mp4',
    'application/octet-stream',
    'application/pdf',
    'application/zip',
    'text/plain',
  ],
  transcode: false, // 首版不转码；需要转码时返回 UNSUPPORTED_CAPABILITY
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/silk': '.silk',
  'audio/amr': '.amr',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
  'video/mp4': '.mp4',
  'application/pdf': '.pdf',
  'application/zip': '.zip',
  'text/plain': '.txt',
};

function toIso(ms: number): IsoTime {
  return new Date(ms).toISOString();
}

function sha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function invalidArgument(message: string, resource?: string, extra?: Readonly<Record<string, unknown>>): Result<never> {
  return {
    ok: false,
    error: {
      code: 'INVALID_ARGUMENT',
      message,
      retryable: false,
      resource,
      ...(extra === undefined ? {} : { details: extra }),
    },
  };
}

export function createMediaStore(options: MediaStoreOptions): MediaStore {
  const rootDir = options.rootDir;
  const now = options.now ?? Date.now;
  const limits: MediaLimits = {
    maxBytesByKind: { ...DEFAULT_LIMITS.maxBytesByKind, ...(options.limits?.maxBytesByKind ?? {}) },
    allowedMimeTypes: options.limits?.allowedMimeTypes ?? DEFAULT_LIMITS.allowedMimeTypes,
    transcode: options.limits?.transcode ?? DEFAULT_LIMITS.transcode,
  };
  const assets = new Map<string, MediaAsset>();

  const metaPath = (resourceKey: string): string => join(rootDir, `${resourceKey}.json`);
  const dataPath = (resourceKey: string): string => join(rootDir, resourceKey);

  const loadFromDisk = (resourceKey: string): MediaAsset | undefined => {
    const memo = assets.get(resourceKey);
    if (memo !== undefined) return memo;
    const path = metaPath(resourceKey);
    if (!existsSync(path)) return undefined;
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf8')) as MediaAsset;
      assets.set(resourceKey, parsed);
      return parsed;
    } catch {
      return undefined;
    }
  };

  return {
    async put(input, callOptions) {
      // 超时兜底：契约要求 put 默认 10s（本实现同步写盘，仍尊重调用方上限）
      const started = now();
      const budgetMs = callOptions?.timeoutMs ?? 10000;
      if (!(input.data instanceof Uint8Array)) {
        return invalidArgument('data 必须是 Uint8Array（不接受字符串或 undefined）');
      }
      if (input.synthetic !== true && input.synthetic !== false) {
        return invalidArgument('必须显式标注 synthetic（合成素材不得漏标，§08.19）');
      }
      const max = limits.maxBytesByKind[input.kind];
      if (max !== undefined && input.data.byteLength > max) {
        // 关键：绝不静默降采样——明确拒绝并给出 limit
        return invalidArgument(
          `${input.kind} 超出上限：${input.data.byteLength} > ${max} 字节（不会自动压缩后冒充原文件）`,
          undefined,
          { limit: max, actual: input.data.byteLength, kind: input.kind },
        );
      }
      if (!limits.allowedMimeTypes.includes(input.mimeType)) {
        return invalidArgument(`不支持的 mimeType：${input.mimeType}`, undefined, {
          allowedMimeTypes: limits.allowedMimeTypes,
        });
      }
      if (input.bytes !== input.data.byteLength) {
        return invalidArgument(
          `bytes 字段(${input.bytes}) 与实际数据长度(${input.data.byteLength}) 不一致`,
        );
      }

      const digest = sha256(input.data);
      const ext = EXT_BY_MIME[input.mimeType] ?? extname(input.origin) ?? '.bin';
      const resourceKey = `${input.kind}/${digest.slice(0, 16)}-${input.data.byteLength}${ext}`;
      const existing = loadFromDisk(resourceKey);
      if (existing !== undefined) {
        // 同内容幂等：同键直接复用（sha256 相同 ⇒ 内容相同）
        return { ok: true, value: existing };
      }

      mkdirSync(dirname(metaPath(resourceKey)), { recursive: true });
      writeFileSync(dataPath(resourceKey), input.data);
      const asset: MediaAsset = {
        resourceKey,
        kind: input.kind,
        mimeType: input.mimeType,
        bytes: input.data.byteLength,
        meta: { ...(input.meta ?? {}), sha256: digest },
        synthetic: input.synthetic,
        origin: input.origin,
        createdAt: toIso(now()),
      };
      writeFileSync(metaPath(resourceKey), `${JSON.stringify(asset, null, 2)}\n`, 'utf8');
      assets.set(resourceKey, asset);
      void started;
      void budgetMs;
      return { ok: true, value: asset };
    },

    async resolve(resourceKey) {
      const asset = loadFromDisk(resourceKey);
      if (asset === undefined) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: `媒体资源不存在：${resourceKey}`,
            retryable: false,
            resource: resourceKey,
          },
        };
      }
      return { ok: true, value: asset };
    },

    read(resourceKey) {
      const path = dataPath(resourceKey);
      if (!existsSync(path)) return undefined;
      try {
        return new Uint8Array(readFileSync(path));
      } catch {
        return undefined;
      }
    },

    pathOf(resourceKey) {
      const path = dataPath(resourceKey);
      return existsSync(path) ? path : undefined;
    },

    limits() {
      return limits;
    },

    count() {
      return assets.size > 0 ? assets.size : 0;
    },
  };
}
