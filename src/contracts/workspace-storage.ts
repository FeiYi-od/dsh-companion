/**
 * 公共契约 · 自定义下载区、工作区目录与 GB 级空间配额
 *
 * 作用域：定义插件内可配置的 `downloadDir`（下载目录）、`workDir`（Agent 自主工作区）、
 * `maxStorageGb`（空间上限，单位 GB）、下载文件用途生命周期（入库即删 vs 分享留存），
 * 以及 Agent 在两目录内自主查容量与删改文件的安全边界契约。
 *
 * 失败语义：任何越界路径（`..`、符号链接逃逸、宿主敏感文件）或超额写入均返回结构化拒绝，
 * 绝不静默截断或写爆宿主磁盘。
 *
 * 超时行为：目录扫描与文件操作应保持单次 ≤5s，避免超大目录递归阻塞事件循环。
 */

/** 允许 Agent 管理的沙箱根目录槽位。 */
export type WorkspaceRootKind = 'download' | 'work'

/**
 * 下载素材的生命周期用途。
 *
 * - `sticker_import`：仅为添加到 QQ/微信表情包下载的临时素材，**入库成功后立即物理删除**；
 * - `share_asset`：为分享给他人或后续复用而下载保留的图片/文件，不自动删除，由 Agent 或用户自行管理；
 * - `workspace_temp`：工作区脚本/工具产生的中间文件，空间紧张时优先供 Agent 清理。
 */
export type DownloadAssetPurpose = 'sticker_import' | 'share_asset' | 'workspace_temp'

/** 插件存储与空间配额配置（持久化在 `data/storage-policy.json`）。 */
export interface WorkspaceStoragePolicy {
  /** 自定义下载目录绝对路径（缺省 `<dataDir>/downloads`）。 */
  readonly downloadDir: string
  /** 自定义 Agent 工作区绝对路径（缺省 `<dataDir>/workspace`）。 */
  readonly workDir: string
  /** 下载区 + 工作区合计最大可用空间（单位 GB，范围 0.1–500）。 */
  readonly maxStorageGb: number
  /** 触发软提醒的占用比例（0.5–0.98，默认 0.80）。 */
  readonly softWarnRatio: number
  /** 仅用于加表情包的临时原图入库成功后是否立即删除（默认 true）。 */
  readonly deleteStickerImportAfterSync: boolean
  /** QQ 与微信表情包是否启用双端联动同步（默认 true）。 */
  readonly dualSyncStickers: boolean
  /** 是否允许 Agent 在日常空闲/对话中自主上网搜图或使用 GitHub 工具（默认 true）。 */
  readonly allowAutonomousAcquire: boolean
  /** 单日自主上网采买表情包上限（默认 12，范围 0–100）。 */
  readonly dailyAcquireLimit: number
  /** Emoji 滥用克制策略（默认 `restrained`）。 */
  readonly emojiPolicy: 'strict' | 'restrained' | 'natural'
}

/** 空间使用快照（面板进度条与 Agent 自主清理决策共用）。 */
export interface WorkspaceStorageUsage {
  /** 下载区已用字节。 */
  readonly downloadBytes: number
  /** 工作区已用字节。 */
  readonly workBytes: number
  /** 合计已用字节。 */
  readonly totalBytes: number
  /** 配额上限字节（`maxStorageGb * 1024^3`）。 */
  readonly limitBytes: number
  /** 配额上限（GB）。 */
  readonly limitGb: number
  /** 占用比例（0..1+）。 */
  readonly ratio: number
  /** 是否已达到软预警阈值（建议 Agent 主动清理）。 */
  readonly softWarning: boolean
  /** 是否已触及或超过硬上限（禁止继续写入/下载）。 */
  readonly hardExceeded: boolean
  /** 文件总数。 */
  readonly fileCount: number
  /** 按体积降序排列的前 N 个大文件（便于 Agent 定向瘦身）。 */
  readonly largestFiles: readonly WorkspaceFileEntry[]
}

/** 沙箱目录内的单个文件或目录条目。 */
export interface WorkspaceFileEntry {
  /** 所属根目录（`download` | `work`）。 */
  readonly root: WorkspaceRootKind
  /** 相对所属根目录的 POSIX 路径。 */
  readonly relativePath: string
  /** 条目类型。 */
  readonly kind: 'file' | 'dir'
  /** 占用字节（目录为 0）。 */
  readonly bytes: number
  /** 最近修改时间（UTC ISO）。 */
  readonly modifiedAt: string
  /** 若在清单中登记过用途，带出用途标记。 */
  readonly purpose?: DownloadAssetPurpose
  /** 若登记过说明，带出备注。 */
  readonly note?: string
}

/** 下载素材清单持久化记录。 */
export interface DownloadAssetRecord {
  /** 清单主键（`asset-<12位hex>`）。 */
  readonly assetId: string
  /** 所属根目录。 */
  readonly root: WorkspaceRootKind
  /** 相对根目录的 POSIX 路径。 */
  readonly relativePath: string
  /** 用途（决定入库后是否立即删除）。 */
  readonly purpose: DownloadAssetPurpose
  /** 来源 URL（脱敏）。 */
  readonly sourceUrl?: string
  /** 字节数。 */
  readonly bytes: number
  /** 内容 MD5。 */
  readonly md5?: string
  /** 关联的逻辑表情 ID（仅 `sticker_import`）。 */
  readonly logicalStickerId?: string
  /** 备注。 */
  readonly note?: string
  /** 状态（`active` | `cleaned` | `deleted`）。 */
  readonly status: 'active' | 'cleaned' | 'deleted'
  /** 创建时间（UTC 毫秒）。 */
  readonly createdAt: number
  /** 最近访问时间（UTC 毫秒）。 */
  readonly lastUsedAt: number
}

/** Agent 工作区文件操作审计条目。 */
export interface WorkspaceAuditEntry {
  /** 审计 ID。 */
  readonly id: number
  /** 动作类型（`download` | `delete` | `write` | `rename` | `acquire_sticker` | `sync_sticker`）。 */
  readonly action: string
  /** 所属目录（可选）。 */
  readonly root?: WorkspaceRootKind
  /** 目标相对路径或逻辑 ID。 */
  readonly target: string
  /** 操作结果（`ok` | `denied` | `failed`）。 */
  readonly outcome: 'ok' | 'denied' | 'failed'
  /** 变更字节数（删除为负或释放字节）。 */
  readonly bytesDelta?: number
  /** 原因或详情。 */
  readonly detail?: string
  /** 发生时间（UTC 毫秒）。 */
  readonly at: number
}
