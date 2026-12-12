/**
 * 生图分享装配：**`ImageGenPort.generate` 的调用方**。
 *
 * 与 `media-sender.ts` 同理：端口有了、`put` 有了、发送有了，但没人串起来就等于零。
 * 本文件是唯一串联点：
 *
 *   ImageGenPort.generate(prompt)          （端口；Stub/ComfyUI/网页版）
 *     → MediaStore.put({synthetic: true})   （**合成素材必须标 synthetic**，§08.19）
 *       → MediaSender.send(target, asset)   （落盘后构造段并真正发送）
 *
 * 调用方：`companion_share` 之类的工具（由 life/share 模块挂载）。这里只提供装配好的服务，
 * 不自己订阅任何事件，也不做受众判定（§06.13：目标必须由可信绑定给出）。
 *
 * 失败语义：**任何一步失败都不发半截**；`generate` 失败直接透传（不会 put 一个空图）。
 */

import type { Result } from '../../contracts/common.ts';
import type { MediaAsset } from '../../contracts/providers/media.ts';
import type { ImageGenPort, ImageGenOptions } from './image-gen.ts';
import type { MediaStore } from '../../infrastructure/media/store.ts';
import type { MediaSendResult, MediaSendTarget, MediaSender } from '../../channels/onebot11/media-sender.ts';

export interface ImageShareDeps {
  readonly imageGen: ImageGenPort;
  readonly media: MediaStore;
  readonly sender: MediaSender;
}

export interface ImageShareResult {
  readonly asset: MediaAsset;
  readonly sent: MediaSendResult;
}

export interface ImageShareService {
  /** 生成 → 落盘（synthetic:true）→ 发送。返回资产与发送结果，便于面板显示"发了什么"。 */
  share(target: MediaSendTarget, prompt: string, options?: ImageGenOptions): Promise<Result<ImageShareResult>>;
  /** 只生成并落盘，不发送（预览/人工确认后再发）。 */
  prepare(prompt: string, options?: ImageGenOptions): Promise<Result<MediaAsset>>;
}

/** 生成器报告自己是什么，写进资产 origin（便于面板区分 stub 与真模型）。 */
function originOf(kind: string): string {
  return `image-gen:${kind}`;
}

export function createImageShareService(deps: ImageShareDeps): ImageShareService {
  const prepare = async (prompt: string, options?: ImageGenOptions): Promise<Result<MediaAsset>> => {
    const generated = await deps.imageGen.generate(prompt, options);
    if (!generated.ok) return generated;
    const { bytes, mimeType } = generated.value;
    if (bytes.byteLength === 0) {
      return {
        ok: false,
        error: { code: 'INVALID_ARGUMENT', message: '生成器返回了空图片', retryable: false, resource: 'image-gen' },
      };
    }
    const health = await deps.imageGen.health();
    const kind = health.ok ? health.value.kind : 'unknown';
    return deps.media.put({
      kind: 'image',
      mimeType,
      bytes: bytes.byteLength,
      data: bytes,
      // 生成素材一律 synthetic:true（契约 §08.19：对外表达必须标注）
      synthetic: true,
      origin: originOf(kind),
      meta: { generator: kind, promptLength: prompt.length, ...(options?.size ? { size: options.size } : {}) },
    });
  };

  return {
    prepare,
    async share(target, prompt, options) {
      const prepared = await prepare(prompt, options);
      if (!prepared.ok) return prepared;
      const sent = await deps.sender.send(target, prepared.value);
      if (!sent.ok) return sent;
      return { ok: true, value: { asset: prepared.value, sent: sent.value } };
    },
  };
}
