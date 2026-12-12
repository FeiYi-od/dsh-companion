/**
 * 出站媒体段构造（`image` / `record` / `video` / `file`）。
 *
 * 铁律（与 `docs/channel-capability-matrix.md` §5-2 一致）：**先落盘拿资源键，再构造段**，
 * 不把协议端路径语义当契约。因此本文件只接受"资源键 + 读取函数"，不接受远端 URL。
 *
 * base64 与文件路径的取舍（任务要求写死）：
 * - `bytes <= caps.base64MaxBytes` → 用 `base64://`（Uint8Array 直接编码，不依赖端点能否读盘）；
 * - 超出且端点声明 `supportsFilePath` 且本地确实有该文件 → 用绝对路径（NapCat 支持本地 path）；
 * - **两者都不行 → `UNSUPPORTED_CAPABILITY`**。绝不"假装发出去"。
 */

import type { Result } from '../../contracts/common.ts';
import type { MediaAsset } from '../../contracts/providers/media.ts';
import type { MessageSegment, NormalizedSegment } from '../../contracts/events.ts';

export interface EndpointMediaCapabilities {
  /** base64 直传上限（超过走文件路径）。默认 4 MiB：base64 会让体积膨胀 4/3，太大容易触发端点限制。 */
  readonly base64MaxBytes: number;
  /** 端点能否读取本机文件路径（NapCat 多数部署可以；SnowLuma 需实测）。 */
  readonly supportsFilePath: boolean;
}

export const DEFAULT_MEDIA_CAPS: EndpointMediaCapabilities = {
  base64MaxBytes: 4 * 1024 * 1024,
  supportsFilePath: true,
};

/** 媒体种类 → OneBot 段类型。`sticker` 复用 `image`。 */
const SEGMENT_TYPE_BY_KIND: Readonly<Record<MediaAsset['kind'], 'image' | 'record' | 'video' | 'file'>> = {
  image: 'image',
  sticker: 'image',
  audio: 'record',
  video: 'video',
  file: 'file',
};

function unsupported(message: string, resource?: string): Result<never> {
  return {
    ok: false,
    error: { code: 'UNSUPPORTED_CAPABILITY', message, retryable: false, resource },
  };
}

export interface BuildMediaSegmentInput {
  readonly asset: MediaAsset;
  readonly read: (resourceKey: string) => Uint8Array | undefined;
  readonly pathOf: (resourceKey: string) => string | undefined;
  readonly caps?: EndpointMediaCapabilities;
}

/**
 * 构造一条媒体段。
 *
 * 注意 `normalized.media` 只放稳定元数据（`resourceKey` / `fileSize` / `mediaKind`），
 * **不放 base64 或路径**——那是传输细节，留在 `raw` 里（与 `segment.ts` 对入站段的做法对称）。
 */
export function buildMediaSegment(input: BuildMediaSegmentInput): Result<MessageSegment> {
  const caps = input.caps ?? DEFAULT_MEDIA_CAPS;
  const { asset } = input;
  const segmentType = SEGMENT_TYPE_BY_KIND[asset.kind];
  if (segmentType === undefined) {
    return unsupported(`不支持的媒体种类：${asset.kind}`, asset.resourceKey);
  }

  const bytes = input.read(asset.resourceKey);
  if (bytes === undefined) {
    return {
      ok: false,
      error: {
        code: 'NOT_FOUND',
        message: `资源键存在但读不到字节：${asset.resourceKey}（先 put 再构造段）`,
        retryable: false,
        resource: asset.resourceKey,
      },
    };
  }

  const normalized: NormalizedSegment = {
    kind: asset.kind === 'file' ? 'file' : 'media',
    media: {
      mediaKind: asset.kind,
      resourceKey: asset.resourceKey,
      fileSize: bytes.byteLength,
      synthetic: asset.synthetic ? 1 : 0,
    },
  };

  if (bytes.byteLength <= caps.base64MaxBytes) {
    const file = `base64://${Buffer.from(bytes).toString('base64')}`;
    return {
      ok: true,
      value: {
        type: segmentType,
        raw: { type: segmentType, data: { file } },
        normalized,
      },
    };
  }

  if (caps.supportsFilePath) {
    const path = input.pathOf(asset.resourceKey);
    if (path !== undefined) {
      return {
        ok: true,
        value: {
          type: segmentType,
          raw: { type: segmentType, data: { file: path } },
          normalized,
        },
      };
    }
  }

  return unsupported(
    `媒体 ${asset.resourceKey} 有 ${bytes.byteLength} 字节，超过 base64 上限 ${caps.base64MaxBytes}，` +
      '且端点不支持文件路径（或本地文件不可读）：这条消息不会发出，请改用端点支持的方式或先压缩',
    asset.resourceKey,
  );
}
