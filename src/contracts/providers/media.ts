/**
 * 公共契约 · MediaProvider（§03.2 §12）
 *
 * 作用域：媒体资源的落盘、查回、转码与限制声明（图片/语音/视频/文件/表情包）。首版不做语音
 * 输出与视觉理解（§00.7），但接口先冻结，缺失能力必须显式声明为不支持（§03.4）。
 *
 * 关键约束（冻结）：出站媒体一律"我方先把字节落到本地，再把资源键交给端点"，不依赖协议端的
 * 路径语义（`docs/channel-capability-matrix.md` §6-2）。因此本接口以**资源键**为中心，
 * 不以远端 URL 为中心。
 *
 * 失败语义：资源不存在返回 `NOT_FOUND`；超限返回 `INVALID_ARGUMENT`（带限制字段），
 * 不得静默降采样后冒充原图。合成素材必须带 `synthetic: true` 标记（§08.19）。
 *
 * 超时行为：`put()` 默认 10s；`resolve()` 默认 2s；`transcode()` 默认 30s（可能调外部工具）。
 * 超时返回 `TIMEOUT`（写入路径超时返回 `UNCERTAIN_RESULT`）。
 */
import type { CallOptions, HealthSnapshot, IsoTime, Result } from '../common.ts'
import type { ProviderAvailability, ProviderDescriptor } from './base.ts'

/** 媒体种类。 */
/** 媒体种类五值。作用域：`MediaAsset` 分类与 `MediaLimits` 限制声明。失败语义：无。 */
export type MediaKind = 'image' | 'audio' | 'video' | 'file' | 'sticker'

/**
 * 媒体资源描述。
 *
 * 作用域：跨模块传递媒体都用资源键 + 元数据，不传字节流本身（避免内存与序列化问题）。
 * 失败语义：`synthetic` 为 true 表示生成/合成素材，对外表达必须标注（§08.19）。
 */
export interface MediaAsset {
  /** 资源键（本地稳定标识，不是远端 URL）。 */
  readonly resourceKey: string
  readonly kind: MediaKind
  readonly mimeType: string
  readonly bytes: number
  /** 尺寸/时长等非敏感元数据。 */
  readonly meta?: Readonly<Record<string, string | number>>
  /** 是否合成素材。 */
  readonly synthetic: boolean
  /** 来源（工具回执/用户上传/生成器）。 */
  readonly origin: string
  readonly createdAt: IsoTime
}

/**
 * 媒体能力限制声明。
 *
 * 作用域：调用方在 `put()` 之前就能知道"多大能发、什么格式能转"，避免发出去才失败。
 */
export interface MediaLimits {
  readonly maxBytesByKind: Readonly<Partial<Record<MediaKind, number>>>
  readonly allowedMimeTypes: readonly string[]
  /** 是否支持转码；不支持时 `transcode()` 返回 `UNSUPPORTED_CAPABILITY`。 */
  readonly transcode: boolean
}

/**
 * 媒体 Provider。
 *
 * 作用域：附件落盘、分享素材投递、表情包选择（后续阶段）。
 */
export interface MediaProvider {
  /** 静态描述；不得失败。 */
  describe(): ProviderDescriptor

  /** 可用性快照（只读）；不得失败。 */
  availability(options?: CallOptions): Promise<Result<ProviderAvailability>>

  /** 限制声明；不得失败。 */
  limits(): MediaLimits

  /**
   * 落盘一个资源。
   *
   * 失败语义：超出 `limits()` 返回 `INVALID_ARGUMENT`；写入超时返回 `UNCERTAIN_RESULT`。
   * 超时行为：默认 10s。
   */
  put(asset: Omit<MediaAsset, 'resourceKey' | 'createdAt'>, options?: CallOptions): Promise<Result<MediaAsset>>

  /**
   * 按资源键取回元数据。
   *
   * 失败语义：不存在返回 `NOT_FOUND`（不返回空对象）。
   * 超时行为：默认 2s。
   */
  resolve(resourceKey: string, options?: CallOptions): Promise<Result<MediaAsset>>

  /**
   * 转码（可选）。
   *
   * 失败语义：不支持返回 `UNSUPPORTED_CAPABILITY`；目标格式不在白名单返回 `INVALID_ARGUMENT`。
   * 超时行为：默认 30s。
   */
  transcode(
    resourceKey: string,
    target: { readonly mimeType: string },
    options?: CallOptions,
  ): Promise<Result<MediaAsset>>

  /** 健康快照；不得失败。 */
  health(): HealthSnapshot
}
