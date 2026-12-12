/**
 * 公共契约 · QQ / 微信原生表情包与双端联动模型
 *
 * 作用域：平台原生表情托管（实体存于 QQ 收藏表情 / 微信自定义表情，DSH 仅存轻量语义索引）、
 * 双端联动同步（`logical_sticker` ↔ `platform_sticker_binding`）与原生发送/收藏端口。
 * 本文件只放类型与常量，不导入任何 DSH SDK 或运行时代码。
 *
 * 失败语义：原生表情操作均返回显式结构化结果（`ok: true | false`），不得把不支持或不确定回执
 * 伪装成成功；发送超时后记为 `uncertain`，禁止盲目重发。
 *
 * 超时行为：凡涉及协议端网络请求或转码的方法，调用方与实现必须自带上界超时（协议端默认 15s，
 * 视觉打标默认 20s，转码默认 60s），超时返回失败或 `uncertain`，不得阻塞主对话。
 */

/** 支持原生自定义表情包的平台集合（其余平台无原生自定义表情协议，不开放表情包工具）。 */
export const NATIVE_STICKER_PLATFORMS = ['qq', 'wechat'] as const

/** 原生表情平台标识。 */
export type NativeStickerPlatform = (typeof NATIVE_STICKER_PLATFORMS)[number]

/** 表情包来源分类。 */
export type NativeStickerSource = 'user_sync' | 'chat_collect' | 'web_acquire' | 'legacy_migrated'

/** 单端同步状态。 */
export type PlatformStickerSyncState = 'synced' | 'pending_sync' | 'deleted_remote' | 'failed'

/** 平台原生发送结果三态（与 OneBot outbox 口径一致）。 */
export type NativeStickerSendStatus = 'sent' | 'failed' | 'uncertain'

/** Emoji 克制策略档位（减少 AI 式 Unicode emoji 滥用）。 */
export const EMOJI_POLICIES = ['strict', 'restrained', 'natural'] as const

/** Emoji 表达策略类型。 */
export type EmojiPolicy = (typeof EMOJI_POLICIES)[number]

/**
 * 逻辑表情包语义卡（跨平台共享一份，不存原图字节）。
 *
 * 作用域：以 `contentMd5` 为内容去重锚点，QQ 与微信的远端表情 ID 分别挂在
 * `PlatformStickerBinding` 下，避免重复视觉打标与本地囤图。
 */
export interface LogicalStickerRecord {
  /** 逻辑主键（`ls-<12位hex>`）。 */
  readonly logicalId: string
  /** 规范化后素材字节的 32 位小写 MD5。 */
  readonly contentMd5: string
  /** 画面字面描述（给检索与模型判断用，例如「一只白猫趴桌叹气」）。 */
  readonly literal: string
  /** 简短云端备注（≤24 字，可同步写入 QQ `modify_custom_face.desc`）。 */
  readonly shortDesc: string
  /** 情绪标签列表。 */
  readonly emotions: readonly string[]
  /** 意图标签列表（如「撒娇」「敷衍」「点赞」「吐槽」）。 */
  readonly intents: readonly string[]
  /** 适用场景列表。 */
  readonly scenes: readonly string[]
  /** 禁用场景列表（如「严肃报错」「对方倾诉难过」）。 */
  readonly avoidWhen: readonly string[]
  /** 冒犯/攻击性分值（0..1），高攻击性仅熟人轻松语境可用。 */
  readonly aggression: number
  /** 人设契合度分值（0..1）。 */
  readonly personaFit: number
  /** 语义卡来源。 */
  readonly source: NativeStickerSource
  /** 原始来源 URL（仅审计用，脱敏不含凭据）。 */
  readonly sourceUrl?: string
  /** 创建时间（UTC 毫秒）。 */
  readonly createdAt: number
  /** 更新时间（UTC 毫秒）。 */
  readonly updatedAt: number
}

/**
 * 逻辑表情在某个具体平台账号上的绑定映射。
 *
 * 作用域：QQ 存 `emoji_id`（与可选 `url`），微信存 `md5`（与 `remoteLength`）。
 */
export interface PlatformStickerBinding {
  /** 关联的逻辑表情 ID。 */
  readonly logicalId: string
  /** 平台（`qq` | `wechat`）。 */
  readonly platform: NativeStickerPlatform
  /** 平台 Bot 账号标识（如 QQ 号或微信 wxid）。 */
  readonly accountId: string
  /** 平台原生远端 ID（QQ: `emoji_id`；微信: `md5`）。 */
  readonly remoteEmojiId: string
  /** 远端文件字节数（微信 `SendEmojiMessage` 的 `totalLen` 必填）。 */
  readonly remoteLength?: number
  /** 平台云端预览/拉取 URL（QQ `fetch_custom_face_detail.url`，可用于离线端补同步）。 */
  readonly remoteUrl?: string
  /** 同步状态。 */
  readonly syncState: PlatformStickerSyncState
  /** 失败或降级原因。 */
  readonly lastError?: string
  /** 最近同步时间（UTC 毫秒）。 */
  readonly syncedAt: number
}

/** 带双端绑定状态的完整逻辑表情视图（面板与检索结果共用）。 */
export interface LogicalStickerWithBindings {
  /** 语义卡本体。 */
  readonly sticker: LogicalStickerRecord
  /** 各平台绑定映射。 */
  readonly bindings: readonly PlatformStickerBinding[]
}

/** 远端平台返回的原生自定义表情条目。 */
export interface RemoteCustomSticker {
  /** 平台远端标识（QQ: `emoji_id`；微信: `md5`）。 */
  readonly remoteEmojiId: string
  /** 32 位内容 MD5（若协议端提供）。 */
  readonly md5?: string
  /** 字节数（若协议端提供）。 */
  readonly length?: number
  /** 云端拉取 URL（用于打标或跨端补同步）。 */
  readonly url?: string
  /** 平台侧自带备注。 */
  readonly desc?: string
}

/** 平台原生表情端口能力声明（用于显式降级）。 */
export interface NativeStickerCapabilities {
  /** 是否支持读取平台原生自定义表情列表。 */
  readonly canList: boolean
  /** 是否支持添加图片到平台原生收藏/自定义表情。 */
  readonly canAdd: boolean
  /** 是否支持修改云端备注（如 QQ `modify_custom_face`）。 */
  readonly canModifyDesc: boolean
  /** 是否支持以原生表情气泡形态发送。 */
  readonly canSendNative: boolean
  /** 是否支持删除远端收藏表情。 */
  readonly canDelete: boolean
  /** 能力说明（降级时必写原因）。 */
  readonly reason?: string
}

/** 原生表情发送入参。 */
export interface SendNativeStickerInput {
  /** 目标会话键（如 `snowluma:private:123456` / `wechat:dm:wxid_xxx`）。 */
  readonly conversationId: string
  /** 平台远端表情 ID（QQ: `emoji_id`；微信: `md5`）。 */
  readonly remoteEmojiId: string
  /** 远端预览/下载地址（NapCat 降级 `sub_type=1` 发送时使用）。 */
  readonly remoteUrl?: string
  /** 文件长度（微信 `SendEmojiMessage` 使用）。 */
  readonly remoteLength?: number
  /** 可选回复目标消息 ID。 */
  readonly replyTo?: string
}

/** 原生表情发送结果。 */
export interface SendNativeStickerResult {
  /** 发送三态（`uncertain` 绝不自动重发）。 */
  readonly status: NativeStickerSendStatus
  /** 平台返回的消息 ID（确认成功时）。 */
  readonly messageId?: string
  /** 失败或不确定时的中文原因。 */
  readonly reason?: string
}

/** 添加原生表情入参。 */
export interface AddNativeStickerInput {
  /** 临时规范化后的本地文件路径（位于受控 `downloadDir`）。 */
  readonly filePath: string
  /** 图片原始字节（供不支持共享路径的协议端转 `base64://`）。 */
  readonly bytes?: Uint8Array
  /** 可选简短中文描述。 */
  readonly desc?: string
}

/** 添加原生表情结果。 */
export type AddNativeStickerResult =
  | {
      readonly ok: true
      readonly remoteEmojiId: string
      readonly md5?: string
      readonly length?: number
      readonly url?: string
      readonly descSynced?: boolean
    }
  | { readonly ok: false; readonly reason: string }

/**
 * 单平台原生自定义表情端口（QQ 与微信各自实现一份）。
 *
 * 作用域：屏蔽 SnowLuma / NapCat / WeChatPadPro / agent-wechat 的协议差异，
 * 上层双端联动服务只面向本接口编排。
 */
export interface NativeStickerPort {
  /** 所属平台。 */
  readonly platform: NativeStickerPlatform
  /** 当前绑定的平台账号 ID（未登录时返回空串）。 */
  accountId(): string
  /** 当前端口是否在线可用。 */
  isOnline(): boolean
  /** 能力探测与声明。 */
  capabilities(): NativeStickerCapabilities
  /** 拉取该账号原生表情列表。 */
  list(limit?: number): Promise<{ readonly ok: true; readonly items: readonly RemoteCustomSticker[] } | { readonly ok: false; readonly reason: string }>
  /** 添加一张图片/GIF 到平台原生表情库。 */
  add(input: AddNativeStickerInput): Promise<AddNativeStickerResult>
  /** 修改远端表情备注（不支持时返回 `{ ok: false, reason }`）。 */
  modifyDesc?(remoteEmojiId: string, desc: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
  /** 以平台原生表情形态发送。 */
  send(input: SendNativeStickerInput): Promise<SendNativeStickerResult>
  /** 从平台原生表情库删除指定表情。 */
  remove?(remoteEmojiId: string): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>
}

/** 表情包检索命中项。 */
export interface NativeStickerSearchHit {
  /** 逻辑表情 ID。 */
  readonly logicalId: string
  /** 画面字面描述。 */
  readonly literal: string
  /** 简短备注。 */
  readonly shortDesc: string
  /** 情绪标签。 */
  readonly emotions: readonly string[]
  /** 适用场景。 */
  readonly scenes: readonly string[]
  /** 攻击性 0..1。 */
  readonly aggression: number
  /** 相关性分数（越大越相关）。 */
  readonly score: number
  /** 当前目标平台上的绑定状态。 */
  readonly binding: PlatformStickerBinding
}
