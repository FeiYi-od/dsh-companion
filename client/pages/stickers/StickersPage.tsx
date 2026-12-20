/**
 * 表情包、存储配额与工作区管理面板
 *
 * 三个核心区块：
 *   1. 存储目录、GB 配额与 Emoji 克制策略（自定义下载区/工作区目录、配额进度条、大文件一键清理）
 *   2. QQ / 微信原生表情双端联动（原生托管语义索引、双向同步、链接采集、本地直传与删除）
 *   3. 下载区 / 工作区文件浏览器、操作审计台账与旧版局部表情兼容视图
 */

import { useCallback, useEffect, useId, useMemo, useRef, useState, type JSX } from 'react'

import {
  createStickersApi,
  type BundledStickerItem,
  type DownloadAssetPurpose,
  type EmojiPolicy,
  type LegacyStickerItem,
  type LegacyStickerList,
  type LogicalStickerWithBindings,
  type NativeStickerPlatform,
  type NativeStickerStats,
  type PlatformStickerBinding,
  type PlatformStickerSyncState,
  type WorkspaceAuditEntry,
  type WorkspaceFileEntry,
  type WorkspaceRootKind,
  type WorkspaceStoragePolicy,
  type WorkspaceStorageUsage,
} from '../../api/stickers.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { Button, Field, Input, Notice, Panel, Progress, Segmented } from '../../design-system/components/index.ts'
import { BundledStickers } from './BundledStickers.tsx'

export interface StickersPageProps {
  readonly transport?: AnyTransport
}

const DEFAULT_HTTP_TRANSPORT: AnyTransport = { kind: 'http' }

const EMOTIONS = [
  'happy',
  'shy',
  'angry',
  'sad',
  'tired',
  'think',
  'smug',
  'surprised',
  'love',
  'confused',
] as const

const EMOTION_LABELS: Readonly<Record<string, string>> = {
  happy: '开心',
  shy: '害羞',
  angry: '生气',
  sad: '难过',
  tired: '累',
  think: '思考',
  smug: '得意',
  surprised: '惊讶',
  love: '喜欢',
  confused: '困惑',
}

const PURPOSE_LABELS: Readonly<Record<DownloadAssetPurpose, string>> = {
  sticker_import: '入库即删原图',
  share_asset: '分享保留原图',
  workspace_temp: '工作区临时文件',
}

const SOURCE_LABELS: Readonly<Record<string, string>> = {
  user_sync: '手动导入',
  chat_collect: '聊天自动收录',
  web_acquire: '链接采集',
  legacy_migrated: '旧版迁移',
}

const SYNC_STATE_META: Readonly<
  Record<PlatformStickerSyncState, { readonly label: string; readonly badgeClass: string }>
> = {
  synced: { label: '已同步', badgeClass: 'dshc-badge--ok' },
  pending_sync: { label: '待补同步', badgeClass: 'dshc-badge--warn' },
  failed: { label: '失败', badgeClass: 'dshc-badge--error' },
  deleted_remote: { label: '远端已删', badgeClass: 'dshc-badge--muted' },
}

const AUDIT_OUTCOME_META: Readonly<
  Record<WorkspaceAuditEntry['outcome'], { readonly label: string; readonly badgeClass: string }>
> = {
  ok: { label: '成功', badgeClass: 'dshc-badge--ok' },
  denied: { label: '拒绝', badgeClass: 'dshc-badge--warn' },
  failed: { label: '失败', badgeClass: 'dshc-badge--error' },
}

type NativeFilter = 'all' | NativeStickerPlatform
type ExplorerTab = 'download' | 'work' | 'audit' | 'legacy'
type ImportPurpose = 'sticker_import' | 'share_asset'

/**
 * 下载区常用分组的筛选项（m113）。
 *
 * Agent 往下载区丢东西时会按用途分子目录（文档 / 小说 / 图片 / 音频 / 视频），
 * 混在一个长列表里不好找 —— 这里给几颗小药丸一键跳进去。
 * `dir` 为空串表示"根目录"。
 */
const DOWNLOAD_FILTERS = [
  { value: 'root', label: '根目录', dir: '' },
  { value: 'documents', label: '文档 documents', dir: 'documents' },
  { value: 'novels', label: '小说 novels', dir: 'novels' },
  { value: 'images', label: '图片 images', dir: 'images' },
  { value: 'audio', label: '音频 audio', dir: 'audio' },
  { value: 'video', label: '视频 video', dir: 'video' },
  { value: 'files', label: '其他 files', dir: 'files' },
] as const

/**
 * 能抽正文预览的扩展名。
 *
 * 跟服务端 `workspaceFsGuard.readText` 支持的格式对齐：纯文本类原样给，
 * PDF / docx 抽文本。图片、音频、视频、压缩包不在这里 —— 它们没有"正文"，
 * 给个「预览」按钮只会得到一句「无法读取文本编码」。
 */
const PREVIEW_EXTS = ['txt', 'md', 'json', 'csv', 'log', 'yaml', 'yml', 'pdf', 'docx'] as const

function extOf(relativePath: string): string {
  const base = relativePath.slice(relativePath.lastIndexOf('/') + 1)
  const dot = base.lastIndexOf('.')
  return dot === -1 ? '' : base.slice(dot + 1).toLowerCase()
}

/** 这个文件值不值得给一个「预览」按钮。 */
function canPreview(entry: WorkspaceFileEntry): boolean {
  if (entry.kind !== 'file') return false
  const ext = extOf(entry.relativePath)
  return (PREVIEW_EXTS as readonly string[]).includes(ext)
}

/** 正在预览的那个文件（面板是单开的一个，不是每行一个）。 */
interface PreviewState {
  readonly root: WorkspaceRootKind
  readonly path: string
  readonly loading: boolean
  /** 抽出来的正文；读失败时为 undefined，原因是 `error`。 */
  readonly content: string | undefined
  readonly bytes: number
  readonly truncated: boolean
  readonly error: string | null
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof PanelApiError) return error.message
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return fallback
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let val = bytes
  let idx = 0
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024
    idx += 1
  }
  const fixed = idx === 0 ? String(Math.round(val)) : val >= 100 ? val.toFixed(0) : val.toFixed(2)
  return `${fixed} ${units[idx] ?? 'B'}`
}

function formatTimeMs(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '—'
  const d = new Date(ms)
  if (Number.isNaN(d.getTime())) return '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function formatIsoTime(iso: string): string {
  if (iso.trim() === '') return '—'
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return iso
  return formatTimeMs(d.getTime())
}

/** 文件 → 裸 base64（剥掉 `data:...;base64,` 前缀）。 */
async function toBase64(
  file: File,
): Promise<{ readonly ok: true; readonly data: string; readonly ext: string } | { readonly ok: false; readonly reason: string }> {
  const ext = (file.name.split('.').pop() ?? 'png').toLowerCase()
  if (!['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(ext)) {
    return { ok: false, reason: `只支持 png / jpg / gif / webp（当前为 .${ext}）` }
  }
  if (file.size > 4 * 1024 * 1024) {
    return { ok: false, reason: `文件超过 4 MiB 上限（当前 ${formatBytes(file.size)}）` }
  }
  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  let binary = ''
  const chunkSize = 0x8000
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize))
  }
  const data = btoa(binary)
  return { ok: true, data, ext: ext === 'jpeg' ? 'jpg' : ext }
}

/** 旧版局部表情缩略图（懒加载字节）。 */
function LegacyThumb({
  stickerId,
  readImage,
  onRemove,
}: {
  readonly stickerId: string
  readonly readImage: (id: string) => Promise<{ readonly ok?: boolean; readonly dataBase64?: string }>
  readonly onRemove: () => void
}): JSX.Element {
  const [src, setSrc] = useState<string | null>(null)
  const [failed, setFailed] = useState(false)

  useEffect(() => {
    let alive = true
    void (async () => {
      try {
        const raw = await readImage(stickerId)
        if (!alive) return
        if (raw?.ok === true && typeof raw.dataBase64 === 'string') {
          setSrc(`data:image/png;base64,${raw.dataBase64}`)
        } else {
          setFailed(true)
        }
      } catch {
        if (alive) setFailed(true)
      }
    })()
    return () => {
      alive = false
    }
  }, [stickerId, readImage])

  return (
    <figure className="dshc-sticker__cell">
      {failed ? (
        <span className="dshc-sticker__broken">读不出来</span>
      ) : src === null ? (
        <span className="dshc-sticker__loading">…</span>
      ) : (
        <img className="dshc-sticker__img" src={src} alt={stickerId} />
      )}
      <button
        type="button"
        className="dshc-sticker__del"
        onClick={onRemove}
        title="删除"
        aria-label={`删除旧版表情 ${stickerId}`}
      >
        ×
      </button>
    </figure>
  )
}

function PlatformBindingBadge({
  platform,
  binding,
}: {
  readonly platform: NativeStickerPlatform
  readonly binding: PlatformStickerBinding | undefined
}): JSX.Element {
  const name = platform === 'qq' ? 'QQ' : '微信'
  if (binding === undefined) {
    return <span className="dshc-badge dshc-badge--muted">{name}：未绑定</span>
  }
  const meta = SYNC_STATE_META[binding.syncState]
  return (
    <span
      className={`dshc-badge ${meta.badgeClass}`}
      title={binding.lastError ?? `${name} 账号 ${binding.accountId || '默认'} · ID ${binding.remoteEmojiId}`}
    >
      {name}：{meta.label}
    </span>
  )
}

export function StickersPage({ transport = DEFAULT_HTTP_TRANSPORT }: StickersPageProps = {}): JSX.Element {
  const api = useMemo(() => createStickersApi(transport), [transport])

  // 全局提示
  const [notice, setNotice] = useState<{ readonly kind: 'success' | 'warn' | 'danger'; readonly text: string } | null>(null)

  // ── 区块 A：存储目录、GB 配额与 Emoji 策略 ──
  const [policy, setPolicy] = useState<WorkspaceStoragePolicy | null>(null)
  const [usage, setUsage] = useState<WorkspaceStorageUsage | null>(null)
  const [storageUnavailable, setStorageUnavailable] = useState<string | null>(null)
  const [downloadDirDraft, setDownloadDirDraft] = useState('')
  const [workDirDraft, setWorkDirDraft] = useState('')
  const [maxStorageGbDraft, setMaxStorageGbDraft] = useState('5')
  const [dailyAcquireLimitDraft, setDailyAcquireLimitDraft] = useState('12')
  const [emojiPolicyDraft, setEmojiPolicyDraft] = useState<EmojiPolicy>('restrained')
  const [dualSyncDraft, setDualSyncDraft] = useState(true)
  const [deleteImportDraft, setDeleteImportDraft] = useState(true)
  const [allowAcquireDraft, setAllowAcquireDraft] = useState(true)
  const [savingPolicy, setSavingPolicy] = useState(false)

  const emojiSelectId = useId()
  const acquirePurposeId = useId()
  const uploadPurposeId = useId()
  const uploadFileInputId = useId()

  // ── 区块 B：QQ / 微信原生表情双端联动 ──
  const [nativeStats, setNativeStats] = useState<NativeStickerStats>({
    totalLogical: 0,
    qq: { synced: 0, pendingSync: 0, deletedRemote: 0, failed: 0 },
    wechat: { synced: 0, pendingSync: 0, deletedRemote: 0, failed: 0 },
    bySource: {},
  })
  const [nativeItems, setNativeItems] = useState<readonly LogicalStickerWithBindings[]>([])
  const [nativeFilter, setNativeFilter] = useState<NativeFilter>('all')
  const [nativeBusy, setNativeBusy] = useState(false)
  const [remoteDeleteIds, setRemoteDeleteIds] = useState<ReadonlySet<string>>(() => new Set())

  // 链接导入表单
  const [acquireUrl, setAcquireUrl] = useState('')
  const [acquireHint, setAcquireHint] = useState('')
  const [acquirePurpose, setAcquirePurpose] = useState<ImportPurpose>('sticker_import')
  const [acquiring, setAcquiring] = useState(false)

  // 本地直传表单
  const [selectedFile, setSelectedFile] = useState<File | null>(null)
  const [uploadHint, setUploadHint] = useState('')
  const [uploadPurpose, setUploadPurpose] = useState<ImportPurpose>('sticker_import')
  const [uploadingNative, setUploadingNative] = useState(false)
  const nativeFileRef = useRef<HTMLInputElement | null>(null)

  // ── 区块 C：工作区文件 & 审计台账 & 旧版兼容 ──
  const [explorerOpen, setExplorerOpen] = useState(true)
  const [explorerTab, setExplorerTab] = useState<ExplorerTab>('download')
  const [workspaceDir, setWorkspaceDir] = useState('')
  const [workspaceEntries, setWorkspaceEntries] = useState<readonly WorkspaceFileEntry[]>([])
  const [auditEntries, setAuditEntries] = useState<readonly WorkspaceAuditEntry[]>([])
  const [explorerLoading, setExplorerLoading] = useState(false)
  const [explorerError, setExplorerError] = useState<string | null>(null)
  /** 正在读的文件正文（只有一个 —— 同时开两个预览没有意义） */
  const [preview, setPreview] = useState<PreviewState | null>(null)
  /** 列表的筛选关键词（只筛当前目录已列出来的那一屏） */
  const [explorerQuery, setExplorerQuery] = useState('')

  // 旧版局部表情
  const [legacyData, setLegacyData] = useState<LegacyStickerList | null>(null)
  const [legacyEmotion, setLegacyEmotion] = useState<string>('happy')
  const [legacyBusy, setLegacyBusy] = useState(false)
  const legacyFileRef = useRef<HTMLInputElement | null>(null)

  const syncPolicyDrafts = useCallback((nextPolicy: WorkspaceStoragePolicy) => {
    setDownloadDirDraft(nextPolicy.downloadDir)
    setWorkDirDraft(nextPolicy.workDir)
    setMaxStorageGbDraft(String(nextPolicy.maxStorageGb))
    setDailyAcquireLimitDraft(String(nextPolicy.dailyAcquireLimit))
    setEmojiPolicyDraft(nextPolicy.emojiPolicy)
    setDualSyncDraft(nextPolicy.dualSyncStickers)
    setDeleteImportDraft(nextPolicy.deleteStickerImportAfterSync)
    setAllowAcquireDraft(nextPolicy.allowAutonomousAcquire)
  }, [])

  const loadStoragePolicy = useCallback(async (): Promise<void> => {
    try {
      const snap = await api.storagePolicyGet()
      setPolicy(snap.policy)
      setUsage(snap.usage)
      setStorageUnavailable(null)
      syncPolicyDrafts(snap.policy)
    } catch (error: unknown) {
      setStorageUnavailable(describeError(error, '存储策略与空间配额服务暂不可用'))
    }
  }, [api, syncPolicyDrafts])

  const loadNativeStickers = useCallback(
    async (filter: NativeFilter): Promise<void> => {
      try {
        const res = await api.nativeList({
          ...(filter === 'all' ? {} : { platform: filter }),
          limit: 200,
        })
        setNativeStats(res.stats)
        setNativeItems(res.items)
      } catch (error: unknown) {
        setNotice({ kind: 'danger', text: describeError(error, '读取原生表情库失败') })
      }
    },
    [api],
  )

  const loadLegacyStickers = useCallback(async (): Promise<void> => {
    try {
      const list = await api.legacyList()
      setLegacyData(list)
    } catch {
      // 旧版端点不可用时保持静默兼容
    }
  }, [api])

  const loadExplorer = useCallback(
    async (tab: ExplorerTab, dir: string): Promise<void> => {
      setExplorerLoading(true)
      setExplorerError(null)
      try {
        if (tab === 'download' || tab === 'work') {
          const res = await api.workspaceFiles({ root: tab, dir, limit: 150 })
          setWorkspaceEntries(res.entries)
        } else if (tab === 'audit') {
          const res = await api.workspaceAudit(80)
          setAuditEntries(res.entries)
        } else {
          await loadLegacyStickers()
        }
      } catch (error: unknown) {
        setExplorerError(describeError(error, '读取工作区数据失败'))
      } finally {
        setExplorerLoading(false)
      }
    },
    [api, loadLegacyStickers],
  )

  useEffect(() => {
    void loadStoragePolicy()
    void loadLegacyStickers()
  }, [loadStoragePolicy, loadLegacyStickers])

  useEffect(() => {
    void loadNativeStickers(nativeFilter)
  }, [loadNativeStickers, nativeFilter])

  useEffect(() => {
    if (explorerOpen) {
      void loadExplorer(explorerTab, workspaceDir)
    }
  }, [explorerOpen, explorerTab, workspaceDir, loadExplorer])

  // ── 处理存储策略保存 ──
  const onSavePolicy = useCallback(async (): Promise<void> => {
    const parsedGb = Number(maxStorageGbDraft)
    if (!Number.isFinite(parsedGb) || parsedGb < 0.1 || parsedGb > 500) {
      setNotice({ kind: 'danger', text: '空间上限必须在 0.1 到 500 GB 之间' })
      return
    }
    const parsedLimit = Number(dailyAcquireLimitDraft)
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0 || parsedLimit > 100) {
      setNotice({ kind: 'danger', text: '每日自主采集上限必须在 0 到 100 之间' })
      return
    }
    setSavingPolicy(true)
    setNotice(null)
    try {
      const saved = await api.storagePolicySave({
        downloadDir: downloadDirDraft.trim(),
        workDir: workDirDraft.trim(),
        maxStorageGb: parsedGb,
        dailyAcquireLimit: Math.round(parsedLimit),
        emojiPolicy: emojiPolicyDraft,
        dualSyncStickers: dualSyncDraft,
        deleteStickerImportAfterSync: deleteImportDraft,
        allowAutonomousAcquire: allowAcquireDraft,
      })
      setPolicy(saved.policy)
      setUsage(saved.usage)
      syncPolicyDrafts(saved.policy)
      setNotice({ kind: 'success', text: '存储策略、GB 配额与 Emoji 克制配置已保存' })
      if (explorerOpen && (explorerTab === 'download' || explorerTab === 'work' || explorerTab === 'audit')) {
        void loadExplorer(explorerTab, workspaceDir)
      }
    } catch (error: unknown) {
      setNotice({ kind: 'danger', text: describeError(error, '保存存储策略失败') })
    } finally {
      setSavingPolicy(false)
    }
  }, [
    allowAcquireDraft,
    api,
    dailyAcquireLimitDraft,
    deleteImportDraft,
    downloadDirDraft,
    dualSyncDraft,
    emojiPolicyDraft,
    explorerOpen,
    explorerTab,
    loadExplorer,
    maxStorageGbDraft,
    syncPolicyDrafts,
    workDirDraft,
    workspaceDir,
  ])

  // ── 清理工作区/下载区文件 ──
  const onRemoveWorkspaceEntry = useCallback(
    async (root: WorkspaceRootKind, relativePath: string, reason: string): Promise<void> => {
      setNotice(null)
      try {
        const res = await api.workspaceRemove({ root, relativePath, reason })
        setUsage(res.usage)
        setNotice({
          kind: 'success',
          text: `已删除 ${relativePath}，释放 ${formatBytes(res.freedBytes)}`,
        })
        if (explorerOpen && (explorerTab === root || explorerTab === 'audit')) {
          void loadExplorer(explorerTab, workspaceDir)
        }
      } catch (error: unknown) {
        setNotice({ kind: 'danger', text: describeError(error, '删除文件失败') })
      }
    },
    [api, explorerOpen, explorerTab, loadExplorer, workspaceDir],
  )

  // ── 面板内预览一个文件的正文 ──
  /**
   * 读一个文件并在列表下方摊开。
   *
   * 两种失败要分清楚：
   *   · `ok: false` —— 正常业务分支（不是文本、PDF 解析器没装…），原因原样显示；
   *   · reject      —— 没权限（非 owner 会话的 403）或网络问题，走 describeError。
   * 两种情况都只落在预览面板里，**不弹全局提示**，也不影响列表本身。
   */
  const onPreviewFile = useCallback(
    async (root: WorkspaceRootKind, relativePath: string): Promise<void> => {
      setPreview({ root, path: relativePath, loading: true, content: undefined, bytes: 0, truncated: false, error: null })
      try {
        const res = await api.workspaceRead({ root, path: relativePath })
        if (res.ok) {
          setPreview({
            root,
            path: relativePath,
            loading: false,
            content: res.content,
            bytes: res.bytes,
            truncated: res.truncated,
            error: null,
          })
        } else {
          setPreview({
            root,
            path: relativePath,
            loading: false,
            content: undefined,
            bytes: 0,
            truncated: false,
            error: res.reason,
          })
        }
      } catch (error: unknown) {
        setPreview({
          root,
          path: relativePath,
          loading: false,
          content: undefined,
          bytes: 0,
          truncated: false,
          error: describeError(error, '读取文件内容失败'),
        })
      }
    },
    [api],
  )

  const closePreview = useCallback((): void => setPreview(null), [])

  /*
   * 切目录 / 切根 / 删了文件之后，预览可能已经指向别处（或已被删掉）——
   * 直接收起来，比留着一段"过期正文"更不容易误导。
   */
  useEffect(() => {
    setPreview(null)
  }, [explorerTab, workspaceDir])

  /** 当前下载区目录对应的筛选项（根目录 → 'root'，子目录没对上就不高亮）。 */
  const activeDownloadFilter = useMemo(() => {
    if (explorerTab !== 'download') return undefined
    return DOWNLOAD_FILTERS.find((filter) => filter.dir === workspaceDir)?.value
  }, [explorerTab, workspaceDir])

  /** 按关键词过滤当前目录的条目（目录永远留着 —— 它们是导航）。 */
  const visibleEntries = useMemo(() => {
    const query = explorerQuery.trim().toLowerCase()
    if (query === '') return workspaceEntries
    return workspaceEntries.filter(
      (entry) =>
        entry.kind === 'dir' ||
        entry.relativePath.toLowerCase().includes(query) ||
        (entry.note ?? '').toLowerCase().includes(query),
    )
  }, [explorerQuery, workspaceEntries])

  /** 当前根的真实磁盘路径（用户要"能看到 agent 存的文件到底存在哪儿"）。 */
  const currentRootPath = useMemo(() => {
    if (explorerTab === 'download') return policy?.downloadDir ?? ''
    if (explorerTab === 'work') return policy?.workDir ?? ''
    return ''
  }, [explorerTab, policy])

  // ── 双端同步 ──
  const onSyncPlatform = useCallback(
    async (platform: NativeStickerPlatform | 'all'): Promise<void> => {
      setNativeBusy(true)
      setNotice(null)
      try {
        const res = await api.nativeSync(platform)
        setNativeStats(res.stats)
        const summary = res.results
          .map((item) => {
            const label = item.platform === 'qq' ? 'QQ' : '微信'
            if (!item.ok) return `${label} 同步失败（${item.reason ?? '未在线或未装配'}）`
            return `${label}：新收录 ${String(item.importedFromRemote)}，补同步 ${String(item.syncedPending)}，标记远端删除 ${String(item.markedDeletedRemote)}`
          })
          .join('；')
        setNotice({
          kind: res.results.some((r) => !r.ok) ? 'warn' : 'success',
          text: summary || '已完成原生表情同步',
        })
        await loadNativeStickers(nativeFilter)
        await loadStoragePolicy()
      } catch (error: unknown) {
        setNotice({ kind: 'danger', text: describeError(error, '双端同步失败') })
      } finally {
        setNativeBusy(false)
      }
    },
    [api, loadNativeStickers, loadStoragePolicy, nativeFilter],
  )

  // ── 从公开链接采集并入库原生表情 ──
  const onAcquireFromUrl = useCallback(async (): Promise<void> => {
    const trimmedUrl = acquireUrl.trim()
    if (trimmedUrl === '') {
      setNotice({ kind: 'danger', text: '请先输入公开图片链接（http/https）' })
      return
    }
    setAcquiring(true)
    setNotice(null)
    try {
      const hint = acquireHint.trim()
      const res = await api.nativeAcquire({
        url: trimmedUrl,
        purpose: acquirePurpose,
        ...(hint === '' ? {} : { hintText: hint }),
      })
      if (!res.ok) {
        setNotice({ kind: 'danger', text: res.reason })
        return
      }
      const platformInfo = Object.entries(res.platformResults)
        .map(([plat, st]) => `${plat === 'qq' ? 'QQ' : '微信'}:${SYNC_STATE_META[st]?.label ?? st}`)
        .join(' · ')
      setNotice({
        kind: 'success',
        text: `${res.deduped ? '命中既有语义卡' : '已采集并入库'}「${res.shortDesc || res.logicalId}」${res.cleanedTempFile ? '（临时原图已自动删除）' : '（已保留原图至下载区）'}${platformInfo ? ` [${platformInfo}]` : ''}`,
      })
      setAcquireUrl('')
      setAcquireHint('')
      await loadNativeStickers(nativeFilter)
      await loadStoragePolicy()
    } catch (error: unknown) {
      setNotice({ kind: 'danger', text: describeError(error, '链接采集失败') })
    } finally {
      setAcquiring(false)
    }
  }, [acquireHint, acquirePurpose, acquireUrl, api, loadNativeStickers, loadStoragePolicy, nativeFilter])

  // ── 本地选图直传 QQ/微信原生表情 ──
  const onUploadNative = useCallback(async (): Promise<void> => {
    if (selectedFile === null) {
      setNotice({ kind: 'danger', text: '请先选择一张本地图片（png / jpg / gif / webp）' })
      return
    }
    setUploadingNative(true)
    setNotice(null)
    try {
      const converted = await toBase64(selectedFile)
      if (!converted.ok) {
        setNotice({ kind: 'danger', text: converted.reason })
        return
      }
      const hint = uploadHint.trim()
      const res = await api.nativeUpload({
        dataBase64: converted.data,
        fileName: selectedFile.name,
        purpose: uploadPurpose,
        ...(hint === '' ? {} : { hintText: hint }),
      })
      if (!res.ok) {
        setNotice({ kind: 'danger', text: res.reason })
        return
      }
      const platformInfo = Object.entries(res.platformResults)
        .map(([plat, st]) => `${plat === 'qq' ? 'QQ' : '微信'}:${SYNC_STATE_META[st]?.label ?? st}`)
        .join(' · ')
      setNotice({
        kind: 'success',
        text: `${res.deduped ? '命中既有表情' : '已直达原生表情库'}「${res.shortDesc || res.logicalId}」${platformInfo ? ` [${platformInfo}]` : ''}`,
      })
      setSelectedFile(null)
      setUploadHint('')
      if (nativeFileRef.current !== null) nativeFileRef.current.value = ''
      await loadNativeStickers(nativeFilter)
      await loadStoragePolicy()
    } catch (error: unknown) {
      setNotice({ kind: 'danger', text: describeError(error, '上传原生表情失败') })
    } finally {
      setUploadingNative(false)
    }
  }, [api, loadNativeStickers, loadStoragePolicy, nativeFilter, selectedFile, uploadHint, uploadPurpose])

  // 单端模式由服务端按在线情况动态选端，不能在确认时承诺具体平台。
  const canImportBundled = policy?.dualSyncStickers === true && dualSyncDraft && !savingPolicy && !storageUnavailable
  async function importBundled(item: BundledStickerItem, fileName: string, gif: string, signal: AbortSignal) {
    const current = await api.storagePolicyGet().catch(() => null)
    if (current?.policy?.dualSyncStickers !== true) {
      return { message: '无法确认双端联动仍已开启，未上传。请另存 GIF 后手动收藏。', error: true }
    }
    signal.throwIfAborted()
    const dataBase64 = gif.slice(gif.indexOf(',') + 1)
    const bytes = Math.floor(dataBase64.replace(/=+$/, '').length * 3 / 4)
    if (bytes > 4 * 1024 * 1024) {
      return { message: 'GIF 超过 4 MiB，未上传。请另存后手动处理。', error: true }
    }
    const result = await api.nativeUpload({
      dataBase64,
      fileName,
      hintText: item.literal,
      purpose: 'sticker_import',
    })
    if (!result.ok) return { message: '导入失败。' + result.reason, error: true }
    if (!signal.aborted) void loadNativeStickers(nativeFilter)
    const { qq, wechat } = result.platformResults
    const label = (state?: PlatformStickerSyncState) =>
      state === 'pending_sync' ? '待同步' : state ? SYNC_STATE_META[state]?.label ?? '状态未知' : '未返回状态'
    const failed = (state?: PlatformStickerSyncState) => state !== 'synced' && state !== 'pending_sync'
    return {
      message: (result.deduped ? '已匹配已有表情。' : '') + 'QQ ' + label(qq) + ' · 微信 ' + label(wechat),
      error: failed(qq) || failed(wechat),
    }
  }

  // ── 删除逻辑表情（可选同时删远端） ──
  const onRemoveNative = useCallback(
    async (logicalId: string): Promise<void> => {
      const removeRemote = remoteDeleteIds.has(logicalId)
      setNativeBusy(true)
      setNotice(null)
      try {
        const res = await api.nativeRemove({ logicalId, removeRemote })
        if (!res.ok) {
          setNotice({ kind: 'danger', text: res.reason ?? '删除原生表情失败' })
          return
        }
        setNotice({
          kind: 'success',
          text: removeRemote ? `已删除逻辑索引并同步清理远端表情 (${logicalId})` : `已删除逻辑索引 (${logicalId})`,
        })
        await loadNativeStickers(nativeFilter)
      } catch (error: unknown) {
        setNotice({ kind: 'danger', text: describeError(error, '删除原生表情失败') })
      } finally {
        setNativeBusy(false)
      }
    },
    [api, loadNativeStickers, nativeFilter, remoteDeleteIds],
  )

  const toggleRemoteDelete = useCallback((logicalId: string, checked: boolean): void => {
    setRemoteDeleteIds((prev) => {
      const next = new Set(prev)
      if (checked) next.add(logicalId)
      else next.delete(logicalId)
      return next
    })
  }, [])

  // ── 旧版局部表情操作 ──
  const onLegacyPick = useCallback(
    async (files: FileList | null): Promise<void> => {
      if (files === null || files.length === 0) return
      setLegacyBusy(true)
      setNotice(null)
      let ok = 0
      const failures: string[] = []
      for (const file of Array.from(files)) {
        const converted = await toBase64(file)
        if (!converted.ok) {
          failures.push(`${file.name}：${converted.reason}`)
          continue
        }
        try {
          const result = await api.legacyUpload({
            emotion: legacyEmotion,
            dataBase64: converted.data,
            ext: converted.ext,
            tags: [],
            note: file.name,
          })
          if (result?.ok === true) ok += 1
          else failures.push(`${file.name}：${result?.reason ?? '上传失败'}`)
        } catch (error: unknown) {
          failures.push(`${file.name}：${describeError(error, '上传失败')}`)
        }
      }
      setLegacyBusy(false)
      if (failures.length === 0) {
        setNotice({ kind: 'success', text: `已添加 ${String(ok)} 张旧版表情到「${EMOTION_LABELS[legacyEmotion] ?? legacyEmotion}」` })
      } else {
        setNotice({
          kind: 'danger',
          text: `成功 ${String(ok)} 张，失败 ${String(failures.length)}：${failures.slice(0, 3).join('；')}`,
        })
      }
      if (legacyFileRef.current !== null) legacyFileRef.current.value = ''
      await loadLegacyStickers()
    },
    [api, legacyEmotion, loadLegacyStickers],
  )

  const onLegacyRemove = useCallback(
    async (stickerId: string): Promise<void> => {
      try {
        await api.legacyRemove(stickerId)
        await loadLegacyStickers()
        setNotice({ kind: 'success', text: '已删除旧版表情' })
      } catch (error: unknown) {
        setNotice({ kind: 'danger', text: describeError(error, '删除旧版表情失败') })
      }
    },
    [api, loadLegacyStickers],
  )

  const groupedLegacy = useMemo(() => {
    const map = new Map<string, LegacyStickerItem[]>()
    for (const item of legacyData?.items ?? []) {
      const list = map.get(item.emotion) ?? []
      list.push(item)
      map.set(item.emotion, list)
    }
    return map
  }, [legacyData])

  const usagePercent = useMemo(() => {
    if (usage === null) return 0
    return Math.min(100, Math.round(usage.ratio * 1000) / 10)
  }, [usage])

  const parentDir = useMemo(() => {
    if (workspaceDir === '') return ''
    const idx = workspaceDir.lastIndexOf('/')
    return idx === -1 ? '' : workspaceDir.slice(0, idx)
  }, [workspaceDir])

  return (
    <div className="dshc-stickers">
      {notice === null ? null : (
        <Notice kind={notice.kind} variant="inline" onClose={() => setNotice(null)}>
          {notice.text}
        </Notice>
      )}

      {Array.isArray(legacyData?.bundled) && (
        <BundledStickers items={legacyData.bundled} readImage={api.legacyRead}
          onImport={canImportBundled ? importBundled : undefined} />
      )}

      {/* ══════════════ 区块 A：存储目录、GB 配额与 Emoji 克制策略 ══════════════ */}
      <Panel
        title="存储配额与 Emoji 策略"
        actions={
          policy === null ? null : (
            <Button variant="primary" size="sm" loading={savingPolicy} onClick={() => void onSavePolicy()}>
              保存策略
            </Button>
          )
        }
      >
        {storageUnavailable !== null ? (
          <Notice kind="warn" variant="inline">
            {storageUnavailable}
          </Notice>
        ) : null}

        <div className="dshc-stickers__section-body">
          <GuideDetail title="两个目录有什么区别">下载目录存放临时表情和分享素材。Agent 在工作区整理文件、运行脚本。</GuideDetail>
          <div className="dshc-form-grid">
            <Field label="自定义下载目录 (downloadDir)">
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  value={downloadDirDraft}
                  placeholder="例如 D:/dsh-data/downloads"
                  onChange={(event) => setDownloadDirDraft(event.currentTarget.value)}
                />
              )}
            </Field>
            <Field label="自定义工作区目录 (workDir)">
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  value={workDirDraft}
                  placeholder="例如 D:/dsh-data/workspace"
                  onChange={(event) => setWorkDirDraft(event.currentTarget.value)}
                />
              )}
            </Field>
            <Field label="空间上限 (GB)" hint="下载区与工作区合计上限（0.1–500 GB）">
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  type="number"
                  min={0.1}
                  max={500}
                  step={0.1}
                  value={maxStorageGbDraft}
                  onChange={(event) => setMaxStorageGbDraft(event.currentTarget.value)}
                />
              )}
            </Field>
            <Field label="每日自主采集上限" hint="搜图入库 0–100 张">
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  type="number"
                  min={0}
                  max={100}
                  step={1}
                  value={dailyAcquireLimitDraft}
                  onChange={(event) => setDailyAcquireLimitDraft(event.currentTarget.value)}
                />
              )}
            </Field>
          </div>

          <div className="dshc-field">
            <label className="dshc-field__label" htmlFor={emojiSelectId}>
              Emoji 克制策略
            </label>
            <select
              id={emojiSelectId}
              className="dshc-input"
              value={emojiPolicyDraft}
              onChange={(event) => {
                const v = event.currentTarget.value
                setEmojiPolicyDraft(v === 'strict' || v === 'natural' ? v : 'restrained')
              }}
            >
              <option value="strict">禁用 Unicode Emoji，优先原生表情</option>
              <option value="restrained">克制少用</option>
              <option value="natural">按语境自然使用</option>
            </select>
          </div>

          <div className="dshc-stickers__checks" role="group" aria-label="存储与同步策略开关">
            <label className="dshc-stickers__check">
              <input
                type="checkbox"
                checked={dualSyncDraft}
                onChange={(event) => setDualSyncDraft(event.currentTarget.checked)}
              />
              <span>QQ / 微信表情包双端联动</span>
            </label>
            <label className="dshc-stickers__check">
              <input
                type="checkbox"
                checked={deleteImportDraft}
                onChange={(event) => setDeleteImportDraft(event.currentTarget.checked)}
              />
              <span>仅用于添加表情包的下载图入库后立即删除</span>
            </label>
            <label className="dshc-stickers__check">
              <input
                type="checkbox"
                checked={allowAcquireDraft}
                onChange={(event) => setAllowAcquireDraft(event.currentTarget.checked)}
              />
              <span>允许 Agent 自主上网搜图 / 使用工作区工具</span>
            </label>
          </div>

          {usage === null ? null : (
            <div className="dshc-stickers__subcard">
              <div className="dshc-stickers__row-head">
                <h3 className="dshc-stickers__subcard-title">实时空间占用</h3>
                <div className="dshc-stickers__badges">
                  <span className="dshc-badge dshc-badge--muted">下载区 {formatBytes(usage.downloadBytes)}</span>
                  <span className="dshc-badge dshc-badge--muted">工作区 {formatBytes(usage.workBytes)}</span>
                  <span className="dshc-badge dshc-badge--muted">共 {String(usage.fileCount)} 个文件</span>
                  {usage.hardExceeded ? (
                    <span className="dshc-badge dshc-badge--error">已超硬上限（禁止写入）</span>
                  ) : usage.softWarning ? (
                    <span className="dshc-badge dshc-badge--warn">接近配额预警</span>
                  ) : (
                    <span className="dshc-badge dshc-badge--ok">空间充足</span>
                  )}
                </div>
              </div>

              <Progress
                label="总占用进度"
                value={usagePercent}
                max={100}
                unit="%"
                tone={usage.hardExceeded || usage.softWarning ? 'warning' : 'normal'}
                note={`${formatBytes(usage.totalBytes)} / ${formatBytes(usage.limitBytes)} (${usage.limitGb.toFixed(1)} GB)`}
              />

              {usage.largestFiles.length > 0 ? (
                <div className="dshc-stickers__list" aria-label="占用空间最大的文件">
                  <span className="dshc-read__meta">大文件快速清理（Top {String(usage.largestFiles.length)}）</span>
                  {usage.largestFiles.map((entry) => (
                    <div key={`${entry.root}:${entry.relativePath}`} className="dshc-stickers__file-row">
                      <div className="dshc-stickers__file-meta">
                        <span className="dshc-badge dshc-badge--muted">
                          {entry.root === 'download' ? '下载区' : '工作区'}
                        </span>
                        <span className="dshc-stickers__mono">{entry.relativePath}</span>
                        <span className="dshc-read__meta">{formatBytes(entry.bytes)}</span>
                        {entry.purpose === undefined ? null : (
                          <span className="dshc-badge dshc-badge--muted">
                            {PURPOSE_LABELS[entry.purpose] ?? entry.purpose}
                          </span>
                        )}
                      </div>
                      <Button
                        variant="danger"
                        size="sm"
                        aria-label={`删除释放空间 ${entry.relativePath}`}
                        onClick={() => void onRemoveWorkspaceEntry(entry.root, entry.relativePath, '面板大文件一键清理')}
                      >
                        删除释放空间
                      </Button>
                    </div>
                  ))}
                </div>
              ) : (
                <span className="dshc-read__meta">当前下载区与工作区暂无大文件。</span>
              )}
            </div>
          )}
        </div>
      </Panel>

      {/* ══════════════ 区块 B：QQ / 微信原生表情双端联动 ══════════════ */}
      <Panel
        title="QQ / 微信原生表情双端联动"
        actions={
          <div className="dshc-stickers__actions">
            <Button variant="primary" size="sm" loading={nativeBusy} onClick={() => void onSyncPlatform('all')}>
              双向同步 QQ &amp; 微信
            </Button>
            <Button variant="secondary" size="sm" disabled={nativeBusy} onClick={() => void onSyncPlatform('qq')}>
              仅同步 QQ
            </Button>
            <Button variant="secondary" size="sm" disabled={nativeBusy} onClick={() => void onSyncPlatform('wechat')}>
              仅同步微信
            </Button>
          </div>
        }
      >
        <div className="dshc-stickers__section-body">
          <GuideDetail title="原生表情存在哪里">表情保存在 QQ 收藏表情或微信自定义表情中。DSH 的表情库只保存语义索引。选择分享或复用时，下载区会保留原图。</GuideDetail>
          <div className="dshc-kb-facts" aria-label="原生表情同步统计">
            <div className="dshc-stickers__subcard">
              <span className="dshc-stickers__stat-label">逻辑表情总数</span>
              <strong className="dshc-stickers__stat-num">{String(nativeStats.totalLogical)}</strong>
            </div>
            <div className="dshc-stickers__subcard">
              <span className="dshc-stickers__stat-label">QQ 已同步 / 待补同步</span>
              <strong className="dshc-stickers__stat-num">
                {String(nativeStats.qq.synced)} / {String(nativeStats.qq.pendingSync)}
              </strong>
              {nativeStats.qq.failed > 0 ? (
                <span className="dshc-read__meta">失败 {String(nativeStats.qq.failed)}</span>
              ) : null}
            </div>
            <div className="dshc-stickers__subcard">
              <span className="dshc-stickers__stat-label">微信 已同步 / 待补同步</span>
              <strong className="dshc-stickers__stat-num">
                {String(nativeStats.wechat.synced)} / {String(nativeStats.wechat.pendingSync)}
              </strong>
              {nativeStats.wechat.failed > 0 ? (
                <span className="dshc-read__meta">失败 {String(nativeStats.wechat.failed)}</span>
              ) : null}
            </div>
          </div>

          <div className="dshc-stickers__forms">
            {/* 表单 1：从公开链接添加表情 */}
            <div className="dshc-stickers__subcard">
              <h3 className="dshc-stickers__subcard-title">从公开链接添加表情</h3>
              <Field label="图片链接 (URL)" required>
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    type="url"
                    placeholder="https://example.com/sticker.png"
                    value={acquireUrl}
                    onChange={(event) => setAcquireUrl(event.currentTarget.value)}
                  />
                )}
              </Field>
              <Field label="语义备注（可选）">
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    placeholder="例如：白猫趴桌叹气、摸鱼开心"
                    value={acquireHint}
                    onChange={(event) => setAcquireHint(event.currentTarget.value)}
                  />
                )}
              </Field>
              <div className="dshc-field">
                <label className="dshc-field__label" htmlFor={acquirePurposeId}>
                  下载原图用途
                </label>
                <select
                  id={acquirePurposeId}
                  className="dshc-input"
                  value={acquirePurpose}
                  onChange={(event) =>
                    setAcquirePurpose(event.currentTarget.value === 'share_asset' ? 'share_asset' : 'sticker_import')
                  }
                >
                  <option value="sticker_import">仅用于添加表情（入库后立即删除原图）</option>
                  <option value="share_asset">用于分享/复用（保留原图至下载区）</option>
                </select>
              </div>
              <div className="dshc-stickers__actions">
                <Button variant="primary" size="sm" loading={acquiring} onClick={() => void onAcquireFromUrl()}>
                  从链接导入原生表情
                </Button>
              </div>
            </div>

            {/* 表单 2：上传本地图片直达 QQ/微信原生表情 */}
            <div className="dshc-stickers__subcard">
              <h3 className="dshc-stickers__subcard-title">上传本地图片直达 QQ / 微信原生表情</h3>
              <div className="dshc-field">
                <label className="dshc-field__label" htmlFor={uploadFileInputId}>
                  选择图片文件（png / jpg / gif / webp，≤ 4 MiB）
                </label>
                <input
                  id={uploadFileInputId}
                  ref={nativeFileRef}
                  type="file"
                  accept=".png,.jpg,.jpeg,.gif,.webp,image/*"
                  className="dshc-stickers__sr-input"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0] ?? null
                    setSelectedFile(file)
                  }}
                />
                <div className="dshc-stickers__actions">
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() => nativeFileRef.current?.click()}
                  >
                    {selectedFile === null ? '选取本地图片…' : `已选：${selectedFile.name}`}
                  </Button>
                  {selectedFile === null ? null : (
                    <span className="dshc-read__meta">{formatBytes(selectedFile.size)}</span>
                  )}
                </div>
              </div>
              <Field label="语义备注（可选）">
                {({ inputId }) => (
                  <Input
                    id={inputId}
                    placeholder="例如：撒娇抱抱、加班好累"
                    value={uploadHint}
                    onChange={(event) => setUploadHint(event.currentTarget.value)}
                  />
                )}
              </Field>
              <div className="dshc-field">
                <label className="dshc-field__label" htmlFor={uploadPurposeId}>
                  临时素材处理策略
                </label>
                <select
                  id={uploadPurposeId}
                  className="dshc-input"
                  value={uploadPurpose}
                  onChange={(event) =>
                    setUploadPurpose(event.currentTarget.value === 'share_asset' ? 'share_asset' : 'sticker_import')
                  }
                >
                  <option value="sticker_import">同步到原生收藏后不保留本地原图</option>
                  <option value="share_asset">同步并留存一份至下载区用于分享</option>
                </select>
              </div>
              <div className="dshc-stickers__actions">
                <Button
                  variant="primary"
                  size="sm"
                  loading={uploadingNative}
                  disabled={selectedFile === null}
                  onClick={() => void onUploadNative()}
                >
                  上传并同步到原生表情
                </Button>
              </div>
            </div>
          </div>

          <div className="dshc-stickers__row-head">
            <Segmented
              label="按平台筛选原生表情"
              size="sm"
              value={nativeFilter}
              onChange={(value) => setNativeFilter(value === 'qq' || value === 'wechat' ? value : 'all')}
              options={[
                { value: 'all', label: `全部 (${String(nativeStats.totalLogical)})` },
                { value: 'qq', label: `QQ (${String(nativeStats.qq.synced)})` },
                { value: 'wechat', label: `微信 (${String(nativeStats.wechat.synced)})` },
              ]}
            />
            <Button variant="ghost" size="sm" onClick={() => void loadNativeStickers(nativeFilter)}>
              刷新列表
            </Button>
          </div>

          {nativeItems.length === 0 ? (
            <p className="dshc-read__meta">
              暂无原生表情索引。
            </p>
          ) : (
            <div className="dshc-stickers__list" aria-label="逻辑表情索引列表">
              {nativeItems.map(({ sticker, bindings }) => {
                const qqBinding = bindings.find((b) => b.platform === 'qq')
                const wechatBinding = bindings.find((b) => b.platform === 'wechat')
                const removeRemoteChecked = remoteDeleteIds.has(sticker.logicalId)
                return (
                  <article key={sticker.logicalId} className="dshc-stickers__row-card">
                    <div className="dshc-stickers__row-head">
                      <div className="dshc-stickers__badges">
                        <strong>{sticker.shortDesc || '（未命名表情）'}</strong>
                        <span className="dshc-stickers__mono">{sticker.logicalId}</span>
                        <span className="dshc-badge dshc-badge--muted">
                          {SOURCE_LABELS[sticker.source] ?? sticker.source}
                        </span>
                      </div>
                      <div className="dshc-stickers__actions">
                        <PlatformBindingBadge platform="qq" binding={qqBinding} />
                        <PlatformBindingBadge platform="wechat" binding={wechatBinding} />
                      </div>
                    </div>

                    <p className="dshc-read__meta">{sticker.literal || '暂无画面描述'}</p>

                    <div className="dshc-stickers__row-head">
                      <div className="dshc-stickers__badges">
                        {sticker.emotions.map((emo) => (
                          <span key={`emo-${emo}`} className="dshc-badge">
                            情绪：{EMOTION_LABELS[emo] ?? emo}
                          </span>
                        ))}
                        {sticker.scenes.map((scene) => (
                          <span key={`scene-${scene}`} className="dshc-badge dshc-badge--muted">
                            场景：{scene}
                          </span>
                        ))}
                      </div>
                      <div className="dshc-stickers__actions">
                        <label className="dshc-stickers__check">
                          <input
                            type="checkbox"
                            checked={removeRemoteChecked}
                            onChange={(event) => toggleRemoteDelete(sticker.logicalId, event.currentTarget.checked)}
                          />
                          <span>同时删远端</span>
                        </label>
                        <Button
                          variant="danger"
                          size="sm"
                          disabled={nativeBusy}
                          aria-label={`删除逻辑表情 ${sticker.shortDesc || sticker.logicalId}`}
                          onClick={() => void onRemoveNative(sticker.logicalId)}
                        >
                          删除
                        </Button>
                      </div>
                    </div>
                  </article>
                )
              })}
            </div>
          )}
        </div>
      </Panel>

      {/* ══════════════ 区块 C：下载区与工作区文件 & 审计台账 & 旧版兼容 ══════════════ */}
      <Panel
        title="文件、操作审计与旧版表情"
        actions={
          <div className="dshc-stickers__actions">
            <Button variant="ghost" size="sm" aria-expanded={explorerOpen} onClick={() => setExplorerOpen((prev) => !prev)}>
              {explorerOpen ? '收起' : '展开'}
            </Button>
            {explorerOpen ? (
              <Button variant="secondary" size="sm" loading={explorerLoading} onClick={() => void loadExplorer(explorerTab, workspaceDir)}>
                刷新
              </Button>
            ) : null}
          </div>
        }
      >
        {explorerOpen && (
          <div className="dshc-stickers__section-body">
            <Segmented
              label="工作区与审计视图切换"
              size="sm"
              value={explorerTab}
              onChange={(value) => {
                const next: ExplorerTab =
                  value === 'work' || value === 'audit' || value === 'legacy' ? value : 'download'
                setExplorerTab(next)
                setWorkspaceDir('')
              }}
              options={[
                { value: 'download', label: '下载区 (download)' },
                { value: 'work', label: '工作区 (work)' },
                { value: 'audit', label: '操作审计' },
                {
                  value: 'legacy',
                  label: legacyData !== null && legacyData.total > 0 ? `旧版局部表情 (${String(legacyData.total)})` : '旧版局部表情兼容视图',
                },
              ]}
            />

            {explorerError === null ? null : (
              <Notice kind="warn" variant="inline">
                {explorerError}
              </Notice>
            )}

            {explorerTab === 'download' || explorerTab === 'work' ? (
              <div className="dshc-stickers__list">
                {/*
                  路径条：上面一行是"相对路径"（列表用的口径），下面一行是
                  **磁盘上的真实路径** —— 用户要的就是能认出文件到底存在哪，
                  好自己去资源管理器里找。
                */}
                <div className="dshc-stickers__row-head">
                  <div className="dshc-stickers__path-block">
                    <span className="dshc-stickers__mono">
                      当前路径：/{explorerTab}
                      {workspaceDir === '' ? '' : `/${workspaceDir}`}
                    </span>
                    {currentRootPath === '' ? null : (
                      <span className="dshc-stickers__disk-path" title="磁盘上的实际位置">
                        磁盘位置：{currentRootPath}
                        {workspaceDir === '' ? '' : `\\${workspaceDir.replaceAll('/', '\\')}`}
                      </span>
                    )}
                  </div>
                  {workspaceDir === '' ? null : (
                    <Button variant="ghost" size="sm" onClick={() => setWorkspaceDir(parentDir)}>
                      返回上级
                    </Button>
                  )}
                </div>

                {/* 下载区的常用分组：Agent 按用途分目录存，一键跳进去 */}
                {explorerTab !== 'download' ? null : (
                  <div className="dshc-stickers__filter-row" role="group" aria-label="下载区常用目录">
                    {DOWNLOAD_FILTERS.map((filter) => {
                      const active = activeDownloadFilter === filter.value
                      return (
                        <button
                          key={filter.value}
                          type="button"
                          className="dshc-stickers__pill"
                          data-active={active}
                          aria-pressed={active}
                          onClick={() => setWorkspaceDir(filter.dir)}
                        >
                          {filter.label}
                        </button>
                      )
                    })}
                  </div>
                )}

                <Field label="在当前目录中筛选" hint="子目录始终显示">
                  {({ inputId, describedBy }) => (
                    <Input
                      id={inputId}
                      aria-describedby={describedBy}
                      type="search"
                      value={explorerQuery}
                      placeholder="文件名或备注"
                      onChange={(event) => setExplorerQuery(event.currentTarget.value)}
                    />
                  )}
                </Field>

                {workspaceEntries.length === 0 ? (
                  <p className="dshc-read__meta">当前目录下暂无文件。</p>
                ) : visibleEntries.length === 0 ? (
                  <p className="dshc-read__meta">没有匹配「{explorerQuery.trim()}」的文件。</p>
                ) : (
                  visibleEntries.map((entry) => (
                    <div key={`${entry.root}:${entry.relativePath}`} className="dshc-stickers__file-row">
                      <div className="dshc-stickers__file-meta">
                        <span className="dshc-badge dshc-badge--muted">{entry.kind === 'dir' ? '目录' : '文件'}</span>
                        {entry.kind === 'dir' ? (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => setWorkspaceDir(entry.relativePath)}
                          >
                            {entry.relativePath}
                          </Button>
                        ) : (
                          <span className="dshc-stickers__mono">{entry.relativePath}</span>
                        )}
                        <span className="dshc-read__meta">
                          {entry.kind === 'dir' ? '目录' : formatBytes(entry.bytes)} · {formatIsoTime(entry.modifiedAt)}
                        </span>
                        {entry.purpose === undefined ? null : (
                          <span className="dshc-badge dshc-badge--muted">
                            {PURPOSE_LABELS[entry.purpose] ?? entry.purpose}
                          </span>
                        )}
                        {entry.note === undefined || entry.note === '' ? null : (
                          <span className="dshc-read__meta">{entry.note}</span>
                        )}
                      </div>
                      {!canPreview(entry) ? null : (
                        <Button
                          variant="secondary"
                          size="sm"
                          aria-label={`预览 ${entry.relativePath}`}
                          onClick={() => void onPreviewFile(entry.root, entry.relativePath)}
                        >
                          预览
                        </Button>
                      )}
                      <Button
                        variant="danger"
                        size="sm"
                        aria-label={`删除 ${entry.relativePath}`}
                        onClick={() => void onRemoveWorkspaceEntry(entry.root, entry.relativePath, '面板工作区清理')}
                      >
                        删除
                      </Button>
                    </div>
                  ))
                )}

                {preview === null ? null : (
                  <section className="dshc-stickers__preview" aria-label={`文件预览：${preview.path}`}>
                    <div className="dshc-stickers__preview-head">
                      <span className="dshc-stickers__mono">
                        预览：/{preview.root}/{preview.path}
                      </span>
                      <div className="dshc-stickers__actions">
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={preview.loading}
                          onClick={() => void onPreviewFile(preview.root, preview.path)}
                        >
                          重新读取
                        </Button>
                        <Button variant="ghost" size="sm" onClick={closePreview}>
                          关闭预览
                        </Button>
                      </div>
                    </div>
                    {preview.error === null ? null : (
                      <Notice kind="warn" variant="inline">
                        {preview.error}
                      </Notice>
                    )}
                    {preview.content === undefined ? null : (
                      <>
                        <p className="dshc-read__meta">
                          {formatBytes(preview.bytes)}
                          {preview.truncated ? ' · 文件较大，这里只显示前面一段' : ''}
                        </p>
                        <pre className="dshc-stickers__preview-body">{preview.content}</pre>
                      </>
                    )}
                  </section>
                )}
              </div>
            ) : explorerTab === 'audit' ? (
              auditEntries.length === 0 ? (
                <p className="dshc-read__meta">暂无工作区文件操作审计记录。</p>
              ) : (
                <div className="dshc-table-scroll">
                  <table className="dshc-table" aria-label="工作区操作审计台账">
                    <thead>
                      <tr>
                        <th scope="col">时间</th>
                        <th scope="col">动作</th>
                        <th scope="col">目录</th>
                        <th scope="col">目标</th>
                        <th scope="col">结果</th>
                        <th scope="col">体积变化</th>
                        <th scope="col">详情</th>
                      </tr>
                    </thead>
                    <tbody>
                      {auditEntries.map((row) => {
                        const outcomeMeta = AUDIT_OUTCOME_META[row.outcome]
                        return (
                          <tr key={row.id}>
                            <td>{formatTimeMs(row.at)}</td>
                            <td>{row.action}</td>
                            <td>{row.root ?? '—'}</td>
                            <td className="dshc-stickers__mono">{row.target}</td>
                            <td>
                              <span className={`dshc-badge ${outcomeMeta.badgeClass}`}>{outcomeMeta.label}</span>
                            </td>
                            <td>
                              {row.bytesDelta === undefined
                                ? '—'
                                : row.bytesDelta < 0
                                  ? `-${formatBytes(Math.abs(row.bytesDelta))}`
                                  : `+${formatBytes(row.bytesDelta)}`}
                            </td>
                            <td className="dshc-autosize">{row.detail ?? '—'}</td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              )
            ) : (
              <div className="dshc-stickers__section-body">
                <p className="dshc-read__meta">
                  旧版局部表情共 {String(legacyData?.total ?? 0)} 张。
                </p>
                <div className="dshc-stickers__stats">
                  {EMOTIONS.map((key) => {
                    const count = legacyData?.byEmotion[key] ?? 0
                    return (
                      <button
                        key={key}
                        type="button"
                        className="dshc-stickers__stat"
                        data-active={legacyEmotion === key ? 'true' : 'false'}
                        onClick={() => setLegacyEmotion(key)}
                      >
                        <span className="dshc-stickers__stat-label">{EMOTION_LABELS[key] ?? key}</span>
                        <span className="dshc-stickers__stat-num">{String(count)}</span>
                      </button>
                    )
                  })}
                </div>
                <div className="dshc-kb-form__foot">
                  <input
                    ref={legacyFileRef}
                    type="file"
                    accept=".png,.jpg,.jpeg,.gif,.webp,image/*"
                    multiple
                    aria-label="选择旧版局部表情图片"
                    className="dshc-stickers__sr-input"
                    onChange={(event) => void onLegacyPick(event.target.files)}
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    loading={legacyBusy}
                    onClick={() => legacyFileRef.current?.click()}
                  >
                    选图加到旧版「{EMOTION_LABELS[legacyEmotion] ?? legacyEmotion}」
                  </Button>
                  <span className="dshc-read__meta">png / jpg / gif / webp，单张 ≤ 2MB</span>
                </div>

                {EMOTIONS.filter((key) => (groupedLegacy.get(key)?.length ?? 0) > 0).map((key) => (
                  <div key={key} className="dshc-stickers__subcard">
                    <h3 className="dshc-stickers__subcard-title">
                      {EMOTION_LABELS[key] ?? key}（{String(groupedLegacy.get(key)?.length ?? 0)} 张）
                    </h3>
                    <div className="dshc-stickers__grid">
                      {(groupedLegacy.get(key) ?? []).map((item) => (
                        <LegacyThumb
                          key={item.stickerId}
                          stickerId={item.stickerId}
                          readImage={api.legacyRead}
                          onRemove={() => void onLegacyRemove(item.stickerId)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </Panel>
    </div>
  )
}
