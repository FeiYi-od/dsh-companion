/**
 * 文件存储。总览返回全局统计与筛选后的文件，文本经 workspace/read 读取。
 * 托管作品和日记只提供预览与下载。源码仅作为文本节点显示，不内嵌 raw。
 */

import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'

import {
  fetchWorkspaceOverview,
  readWorkspaceFileContent,
  removeWorkspaceEntry,
  updateStoragePolicy,
  workspaceRawUrl,
  type WorkspaceCategoryStat,
  type WorkspaceOverview,
  type WorkspaceOverviewFile,
  type WorkspaceOverviewQuery,
  type WorkspaceScope,
  type WorkspaceStoragePolicy,
} from '../../api/storage.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { Button, Field, Input, Notice, Panel, SearchField, Segmented } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import {
  archiveFolder,
  buildQuotaSegments,
  CATEGORY_LABELS,
  excerptTitle,
  formatBytes,
  formatModifiedAt,
  isArchiveCategory,
  isCreationSource,
  isPdf,
  parseGigabytes,
  previewKindOf,
  quotaTone,
  rootLabel,
  sortNewestFirst,
  STORAGE_CATEGORIES,
  typeBadge,
} from './storage-logic.ts'
import type { WorkspaceFileCategory } from '../../../src/host/dsh/workspace-file-types.ts'

export interface FileStoragePageProps {
  readonly transport?: AnyTransport
}

const DEFAULT_HTTP_TRANSPORT: AnyTransport = { kind: 'http' }

type StorageOverview = WorkspaceOverview & {
  readonly archive?: { readonly pending: number; readonly issue?: string }
  readonly request: WorkspaceOverviewQuery
}

type CategoryFilter = WorkspaceFileCategory | 'all'

/** 根据面板可用宽度分成 2、4 或 8 列，避免最后一类独占一行。 */
const STORAGE_LAYOUT = `
  .dshc-root .dshc-storage .dshc-panel__head { flex-wrap: wrap; }
  .dshc-root .dshc-storage__section { container-type: inline-size; }
  .dshc-root .dshc-storage__cats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .dshc-root .dshc-storage__cat { grid-template-areas: 'icon label' 'icon count'; block-size: 100%; }
  .dshc-root .dshc-storage__cat-label { font-weight: var(--dshc-fw-medium); }
  .dshc-root .dshc-storage__cat-count { overflow-wrap: anywhere; }
  @container (max-width: 17rem) {
    .dshc-root .dshc-storage__cat-icon { display: none; }
  }
  @container (min-width: 36rem) {
    .dshc-root .dshc-storage__cats { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  }
  @container (min-width: 72rem) {
    .dshc-root .dshc-storage__cats { grid-template-columns: repeat(8, minmax(0, 1fr)); }
  }
  .dshc-root .dshc-storage [data-category="creations"] {
    background-color: color-mix(in srgb, var(--dshc-viz-series-4), var(--dshc-viz-series-5));
  }
  .dshc-root .dshc-storage [data-category="diaries"] { background-color: var(--dshc-viz-series-2); }
  .dshc-root .dshc-storage__list { max-block-size: 56vh; overflow-y: auto; }
  .dshc-root .dshc-storage__row[data-managed] .dshc-storage__row-name {
    white-space: normal; overflow-wrap: anywhere; display: -webkit-box;
    -webkit-line-clamp: 2; -webkit-box-orient: vertical;
  }
`

const SCOPE_OPTIONS = [
  { value: 'all', label: '全部' },
  { value: 'download', label: '下载区' },
  { value: 'work', label: '工作区' },
] as const

/** 列表最多展示多少行：服务端上限 500，页面上再多也看不过来。 */
const LIST_LIMIT = 300

const PREVIEWABLE_HINT: Readonly<Record<string, string>> = {
  image: '图片可直接预览',
  audio: '可在线播放',
  video: '可在线播放',
  text: '可阅读正文摘录',
  none: '仅支持下载',
}

function describeError(error: unknown, fallback: string): string {
  if (error instanceof PanelApiError) return error.message
  if (error instanceof Error && error.message.trim() !== '') return error.message
  return fallback
}

/** 预览区里那份"抽出来的正文"。 */
interface ExcerptState {
  readonly key: string
  readonly loading: boolean
  readonly ok: boolean
  readonly content: string
  readonly reason: string
  readonly truncated: boolean
  readonly bytes: number
}

function fileKey(file: Pick<WorkspaceOverviewFile, 'root' | 'relativePath'>): string {
  return `${file.root}:${file.relativePath}`
}

/* ────────────────────────── 类别卡 ────────────────────────── */

function CategoryCard({
  category,
  active,
  onToggle,
}: {
  readonly category: WorkspaceCategoryStat
  readonly active: boolean
  readonly onToggle: () => void
}): JSX.Element {
  const meta = STORAGE_CATEGORIES.find((item) => item.id === category.id)
  return (
    <button
      type="button"
      className="dshc-storage__cat"
      data-active={active ? 'true' : 'false'}
      data-accent={meta?.accent ?? 0}
      aria-pressed={active}
      aria-label={`${category.label}：${String(category.count)} 个文件，${formatBytes(category.bytes)}。${active ? '再次点击取消筛选' : '点击只看这一类'}`}
      onClick={onToggle}
    >
      <span className="dshc-storage__cat-icon" aria-hidden="true">{meta?.icon ?? '件'}</span>
      <span className="dshc-storage__cat-label">{category.label}</span>
      <span className="dshc-storage__cat-count">{category.count} 个 · {formatBytes(category.bytes)}</span>
    </button>
  )
}

/* ────────────────────────── 配额条 ────────────────────────── */

function QuotaBar({
  categories,
  limitBytes,
  usage,
}: {
  readonly categories: readonly WorkspaceCategoryStat[]
  readonly limitBytes: number
  readonly usage: WorkspaceOverview['usage']
}): JSX.Element {
  const { segments } = useMemo(() => buildQuotaSegments(categories, limitBytes), [categories, limitBytes])
  const used = Math.min(100, Math.max(0, usage.ratio * 100))
  const usedText = Number.isFinite(used) ? used.toFixed(1) : '0.0'
  return (
    <div
      className="dshc-storage__bar"
      data-over={usage.hardExceeded ? 'true' : 'false'}
      role="img"
      aria-label={`空间占用 ${usedText}%：${formatBytes(usage.totalBytes)} / ${usage.limitGb.toFixed(1)} GB；${segments
        .filter((segment) => segment.bytes > 0)
        .map((segment) => `${segment.label} ${formatBytes(segment.bytes)}`)
        .join('，') || '暂无文件'}`}
    >
      {segments.map((segment) => (
        <span
          key={segment.id}
          className="dshc-storage__bar-seg"
          data-category={segment.id}
          style={{ inlineSize: `${segment.percent.toFixed(3)}%` }}
          title={`${segment.label} ${formatBytes(segment.bytes)}`}
        />
      ))}
      {/* 未用满的那一截：只在上限还有余量时画，超限时条子本来就已经满了 */}
      {used < 100 ? <span className="dshc-storage__bar-rest" style={{ inlineSize: `${(100 - used).toFixed(3)}%` }} /> : null}
    </div>
  )
}

/* ────────────────────────── 文件行 ────────────────────────── */

function FileRow({
  file,
  selected,
  deleting,
  onPreview,
  onDelete,
}: {
  readonly file: WorkspaceOverviewFile
  readonly selected: boolean
  readonly deleting: boolean
  readonly onPreview: () => void
  readonly onDelete: () => void
}): JSX.Element {
  const kind = previewKindOf(file)
  const badge = typeBadge(file)
  const managed = archiveFolder(file) !== undefined
  return (
    <li className="dshc-storage__row" data-selected={selected ? 'true' : 'false'} data-kind={kind} data-managed={managed || undefined}>
      <button
        type="button"
        className="dshc-storage__row-main"
        aria-label={`预览 ${file.name}（${rootLabel(file.root)}，${formatBytes(file.bytes)}）`}
        aria-current={selected ? 'true' : undefined}
        onClick={onPreview}
        disabled={deleting}
      >
        {kind === 'image' ? (
          <img
            className="dshc-storage__thumb"
            src={workspaceRawUrl(file.root, file.relativePath)}
            loading="lazy"
            decoding="async"
            alt=""
            width={40}
            height={40}
          />
        ) : (
          <span className="dshc-storage__type" data-kind={kind} aria-hidden="true">{badge}</span>
        )}
        <span className="dshc-storage__row-text">
          <span className="dshc-storage__row-name" title={file.relativePath}>{file.name}</span>
          <span className="dshc-storage__row-path" title={file.relativePath}>
            <span className="dshc-storage__root" data-root={file.root}>{rootLabel(file.root)}</span>
            {file.relativePath}
          </span>
          <span className="dshc-read__meta">
            {formatBytes(file.bytes)} · {formatModifiedAt(file.modifiedAt)} · {CATEGORY_LABELS[file.category] ?? file.category}
            {' · '}
            {isCreationSource(file) ? '源码' : PREVIEWABLE_HINT[kind] ?? PREVIEWABLE_HINT.none}
          </span>
        </span>
      </button>
      <span className="dshc-storage__row-actions">
        <Button size="sm" variant="ghost" onClick={onPreview} disabled={deleting}>
          预览
        </Button>
        <a
          className="dshc-storage__link"
          href={workspaceRawUrl(file.root, file.relativePath, true)}
          download={file.name}
          aria-label={`下载 ${file.name}`}
        >
          下载
        </a>
        {managed ? (
          <span className="dshc-badge dshc-badge--muted">自动归档</span>
        ) : (
          <Button size="sm" variant="danger" onClick={onDelete} loading={deleting} disabled={deleting}>
            删除
          </Button>
        )}
      </span>
    </li>
  )
}

/* ────────────────────────── 预览区 ────────────────────────── */

function PreviewPane({
  file,
  excerpt,
  onDownload,
}: {
  readonly file: WorkspaceOverviewFile
  readonly excerpt: ExcerptState | undefined
  readonly onDownload: () => void
}): JSX.Element {
  const kind = previewKindOf(file)
  const raw = workspaceRawUrl(file.root, file.relativePath)
  const meta = (
    <dl className="dshc-storage__meta">
      <div>
        <dt>位置</dt>
        <dd>{rootLabel(file.root)} / {file.relativePath}</dd>
      </div>
      <div>
        <dt>大小</dt>
        <dd>{formatBytes(file.bytes)}</dd>
      </div>
      <div>
        <dt>修改</dt>
        <dd>{formatModifiedAt(file.modifiedAt)}</dd>
      </div>
      <div>
        <dt>类型</dt>
        <dd>{isCreationSource(file) ? `${typeBadge(file)} 源码` : file.mimeType}</dd>
      </div>
    </dl>
  )

  return (
    <div className="dshc-storage__preview" data-kind={kind}>
      <div className="dshc-storage__preview-head">
        <span className="dshc-storage__type" data-kind={kind} aria-hidden="true">{typeBadge(file)}</span>
        <span className="dshc-storage__preview-name" title={file.relativePath}>{file.name}</span>
        <Button size="sm" variant="secondary" onClick={onDownload}>
          下载
        </Button>
      </div>

      {kind === 'image' ? (
        <img
          className="dshc-storage__media dshc-storage__media--image"
          src={raw}
          loading="lazy"
          decoding="async"
          alt={file.name}
        />
      ) : null}

      {kind === 'audio' ? (
        <audio className="dshc-storage__media" controls preload="none" src={raw} aria-label={`播放 ${file.name}`}>
          当前浏览器不支持音频播放，请下载后收听。
        </audio>
      ) : null}

      {kind === 'video' ? (
        <video
          className="dshc-storage__media dshc-storage__media--video"
          controls
          preload="metadata"
          src={raw}
          aria-label={`播放 ${file.name}`}
        >
          当前浏览器不支持视频播放，请下载后观看。
        </video>
      ) : null}

      {kind === 'text' ? (
        <div className="dshc-storage__excerpt">
          <div className="dshc-storage__preview-head">
            <span className="dshc-storage__ellipsis">
              {isCreationSource(file) ? '源码预览 · 仅显示纯文本，不会执行' : excerptTitle(file)}
            </span>
            {excerpt?.truncated === true ? <span className="dshc-badge dshc-badge--muted">已截断，仅显示前段</span> : null}
            {isPdf(file) ? (
              <a
                className="dshc-storage__link"
                href={workspaceRawUrl(file.root, file.relativePath, true)}
                download={file.name}
                aria-label={`打开或下载原 PDF ${file.name}`}
              >
                打开/下载原 PDF
              </a>
            ) : null}
          </div>
          {excerpt === undefined || excerpt.loading ? (
            <p className="dshc-read__meta dshc-storage__placeholder">正在读取正文…</p>
          ) : excerpt.ok ? (
            <pre className="dshc-storage__preview-body">{excerpt.content.trim() === '' ? '（这个文件没有可显示的正文）' : excerpt.content}</pre>
          ) : (
            <p className="dshc-storage__placeholder" role="status">{excerpt.reason}</p>
          )}
          {excerpt !== undefined && excerpt.ok ? (
            <span className="dshc-read__meta">
              编码 UTF-8（服务端已尝试探测） · 磁盘大小 {formatBytes(excerpt.bytes)}
              {excerpt.truncated ? ' · 内容已截断' : ''}
            </span>
          ) : null}
        </div>
      ) : null}

      {kind === 'none' ? (
        <p className="dshc-storage__placeholder">
          此格式不支持预览，可下载后打开。
        </p>
      ) : null}

      {meta}
    </div>
  )
}

/* ────────────────────────── 页面 ────────────────────────── */

export function FileStoragePage({ transport = DEFAULT_HTTP_TRANSPORT }: FileStoragePageProps = {}): JSX.Element {
  const [overview, setOverview] = useState<StorageOverview | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  const [revision, setRevision] = useState(0)
  const [syncTick, setSyncTick] = useState(0)
  const refresh = useCallback(() => setRevision((current) => current + 1), [])

  const [scope, setScope] = useState<WorkspaceScope>('all')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)

  // 搜索、切换分类和同步刷新都不能覆盖尚未保存的路径。
  const [edits, setEdits] = useState<{ downloadDir?: string; workDir?: string; maxGb?: string }>({})
  const downloadDir = edits.downloadDir ?? overview?.policy.downloadDir ?? ''
  const workDir = edits.workDir ?? overview?.policy.workDir ?? ''
  const maxGb = edits.maxGb ?? String(overview?.policy.maxStorageGb ?? '')
  const [saving, setSaving] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ readonly kind: 'success' | 'danger'; readonly text: string } | null>(null)

  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [excerpt, setExcerpt] = useState<ExcerptState | undefined>(undefined)

  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  // 类别和关键词在服务端截取前生效。清理旧请求，避免较慢的响应覆盖新筛选。
  const keyword = query.trim()
  const request = useMemo<WorkspaceOverviewQuery>(() => ({
    root: isArchiveCategory(category) ? 'work' : scope,
    category: category === 'all' ? undefined : category,
    q: keyword || undefined,
    limit: LIST_LIMIT,
  }), [category, keyword, scope])

  useEffect(() => {
    let cancelled = false
    setLoading(true)
    const load = async () => {
      try {
        const next = await fetchWorkspaceOverview(transport, request)
        if (cancelled) return
        setOverview({ ...next, request })
        setRefreshError(null)
      } catch (error) {
        if (!cancelled) setRefreshError(describeError(error, '读取存储总览失败'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    }
    const timer = window.setTimeout(() => void load(), request.q ? 250 : 0)
    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [request, revision, syncTick, transport])

  const archive = overview?.archive
  const issue = archive?.issue?.trim()
  useEffect(() => {
    if (!archive?.pending || issue || loading || refreshError) return
    const timer = window.setTimeout(() => setSyncTick((tick) => tick + 1), 5000)
    return () => window.clearTimeout(timer)
  }, [archive, issue, loading, refreshError])

  /* ── 策略表单 ── */

  const onPolicyChange = (key: keyof typeof edits) => (event: { currentTarget: HTMLInputElement }) => {
    setEdits({ ...edits, [key]: event.currentTarget.value })
    setPolicyError(null)
  }

  const savePolicy = useCallback(async () => {
    const gb = parseGigabytes(maxGb)
    if (gb === null) {
      setPolicyError('空间上限需要是大于 0 的数字（单位 GB）。')
      return
    }
    if (downloadDir.trim() === '' || workDir.trim() === '') {
      setPolicyError('下载区和工作区都要填路径。')
      return
    }
    setSaving(true)
    setPolicyError(null)
    try {
      const saved = await updateStoragePolicy(transport, {
        downloadDir: downloadDir.trim(),
        workDir: workDir.trim(),
        maxStorageGb: gb,
      } satisfies Partial<WorkspaceStoragePolicy>)
      if (!alive.current) return
      setEdits({})
      setSelectedKey(null)
      setOverview((current) => current && {
        ...current, policy: saved.policy, usage: saved.usage, files: [], archive: undefined,
      })
      setToast({ kind: 'success', text: `已保存：上限 ${saved.policy.maxStorageGb} GB，当前占用 ${formatBytes(saved.usage.totalBytes)}` })
      refresh()
    } catch (error) {
      if (!alive.current) return
      setPolicyError(describeError(error, '保存存储策略失败'))
    } finally {
      if (alive.current) setSaving(false)
    }
  }, [downloadDir, maxGb, refresh, transport, workDir])

  /* ── 列表 ── */

  // 服务端还会匹配作品别名和备注，不能再按路径做一次子串过滤。
  const files = useMemo(() => overview?.request === request ? sortNewestFirst(overview.files) : [], [overview, request])

  const selected = useMemo(
    () => files.find((file) => fileKey(file) === selectedKey) ?? null,
    [files, selectedKey],
  )

  /* 选中项被删/被筛掉后，预览区跟着清空，别留一个已经不存在的文件。 */
  useEffect(() => {
    if (selectedKey !== null && selected === null && overview?.request === request) setSelectedKey(null)
  }, [overview, request, selected, selectedKey])

  // 同步轮询会返回新的文件对象。同一文件未改动时保留当前正文和滚动位置。
  const textFile = selected && previewKindOf(selected) === 'text' ? selected : null
  const textRoot = textFile?.root
  const textPath = textFile?.relativePath
  const textBytes = textFile?.bytes ?? 0
  useEffect(() => {
    if (!textRoot || !textPath) {
      setExcerpt(undefined)
      return
    }
    const key = fileKey({ root: textRoot, relativePath: textPath })
    let cancelled = false
    setExcerpt({ key, loading: true, ok: false, content: '', reason: '', truncated: false, bytes: textBytes })
    void (async () => {
      try {
        const result = await readWorkspaceFileContent(transport, { root: textRoot, path: textPath })
        if (cancelled) return
        setExcerpt(
          result.ok
            ? { key, loading: false, ok: true, content: result.content, reason: '', truncated: result.truncated, bytes: result.bytes }
            : { key, loading: false, ok: false, content: '', reason: result.reason, truncated: false, bytes: textBytes },
        )
      } catch (error) {
        if (cancelled) return
        setExcerpt({
          key,
          loading: false,
          ok: false,
          content: '',
          reason: describeError(error, '读取正文失败（可能是权限不足或文件已被删除）'),
          truncated: false,
          bytes: textBytes,
        })
      }
    })()
    return () => { cancelled = true }
  }, [textRoot, textPath, textBytes, textFile?.modifiedAt, revision, transport])

  /* ── 删除 ── */

  const onDelete = useCallback(
    async (file: WorkspaceOverviewFile) => {
      if (archiveFolder(file) !== undefined) return
      const confirmed = window.confirm(`确定删除「${rootLabel(file.root)} / ${file.relativePath}」吗？\n删除后不可恢复。`)
      if (!confirmed) return
      setDeletingKey(fileKey(file))
      try {
        const result = await removeWorkspaceEntry(transport, { root: file.root, relativePath: file.relativePath })
        if (!alive.current) return
        if (result.ok) {
          setToast({ kind: 'success', text: `已删除 ${result.relativePath}，释放 ${formatBytes(result.freedBytes)}` })
          if (selectedKey === fileKey(file)) setSelectedKey(null)
          refresh()
        } else {
          // 服务端拒绝删除（越权/仍被占用）不是异常，是给人看的一句话
          setToast({ kind: 'danger', text: `删除失败：${result.relativePath}` })
        }
      } catch (error) {
        if (!alive.current) return
        setToast({ kind: 'danger', text: describeError(error, '删除文件失败') })
      } finally {
        if (alive.current) setDeletingKey(null)
      }
    },
    [refresh, selectedKey, transport],
  )

  const onCategoryToggle = (id: WorkspaceFileCategory) => {
    if (isArchiveCategory(id) && scope === 'download') setScope('work')
    setCategory((current) => (current === id ? 'all' : id))
  }

  const onDownload = (file: WorkspaceOverviewFile) => {
    // 用隐藏链接触发浏览器原生下载（带 content-disposition，不会把当前页导航走）
    const anchor = document.createElement('a')
    anchor.href = workspaceRawUrl(file.root, file.relativePath, true)
    anchor.download = file.name
    anchor.rel = 'noopener'
    anchor.click()
  }

  const categories = useMemo(() => STORAGE_CATEGORIES.map(({ id, label }) =>
    overview?.categories.find((stat) => stat.id === id) ?? { id, label, count: 0, bytes: 0 },
  ), [overview])
  const usage = overview?.usage
  const tone = usage === undefined ? 'ok' : quotaTone(usage)
  const activeCategoryLabel = category === 'all' ? null : CATEGORY_LABELS[category]

  return (
    <PageShell
      title="文件存储"
      purpose="查找自主创作、日记和其他文件，预览或下载。"
      dataSource="workspace/overview + storage/policy/save + workspace/raw"
      dataState={loading && overview === undefined ? 'loading' : refreshError !== null ? 'error' : 'ready'}
      actions={
        <>
          <Button variant="ghost" size="sm" onClick={refresh} loading={loading} disabled={deletingKey !== null}>
            刷新
          </Button>
        </>
      }
    >
      <div className="dshc-storage">
        <style>{STORAGE_LAYOUT}</style>
        {refreshError !== null ? (
          <Notice kind="danger" title="读取失败">
            {refreshError}
          </Notice>
        ) : null}
        {toast !== null ? (
          <Notice
            kind={toast.kind}
            variant="toast"
            onClose={() => setToast(null)}
          >
            {toast.text}
          </Notice>
        ) : null}

        <Panel
          title="文件分类"
          subtitle={usage === undefined ? (loading ? '正在统计…' : undefined) : `共 ${usage.fileCount} 个文件`}
          actions={
            usage === undefined ? null : (
              <span className="dshc-badge" data-tone={tone}>
                {tone === 'error' ? '已超出上限' : tone === 'warn' ? '接近上限' : '空间充足'}
              </span>
            )
          }
        >
          <div className="dshc-storage__section">
            <div className="dshc-storage__filterline">
              <span className="dshc-read__meta">
                新作品和日记自动存入工作区。源记录会保留，更换工作区后会自动补齐。内置表情请到「表情包」页查看。
              </span>
              {archive && !issue ? (
                <span className="dshc-badge dshc-badge--muted" role="status">
                  {archive.pending > 0 ? `归档同步中 · ${archive.pending} 项待同步` : '归档已同步'}
                </span>
              ) : null}
            </div>
            {issue ? (
              <Notice kind="danger" title="归档同步异常">
                {archive?.pending ? `${archive.pending} 项待同步。 ` : ''}{issue}
              </Notice>
            ) : null}
            <ul className="dshc-storage__cats" aria-label="按类别筛选文件">
              {categories.map((item) => (
                <li key={item.id}>
                  <CategoryCard category={item} active={category === item.id} onToggle={() => onCategoryToggle(item.id)} />
                </li>
              ))}
            </ul>
            <div className="dshc-storage__usage">
              {usage === undefined ? <div className="dshc-storage__bar" data-empty="true" /> : (
                <QuotaBar categories={categories} limitBytes={usage.limitBytes} usage={usage} />
              )}
              <div className="dshc-storage__legend">
                {STORAGE_CATEGORIES.map((item) => (
                  <span key={item.id} className="dshc-storage__legend-item">
                    <span className="dshc-storage__swatch" data-category={item.id} aria-hidden="true" />
                    {item.label}
                  </span>
                ))}
                {usage === undefined ? null : (
                  <>
                    <span className="dshc-storage__legend-sep" aria-hidden="true" />
                    <span>已用 {formatBytes(usage.totalBytes)} / {usage.limitGb.toFixed(1)} GB（{(usage.ratio * 100).toFixed(1)}%）</span>
                    <span className="dshc-storage__legend-item">
                      <span className="dshc-storage__swatch" data-root="download" aria-hidden="true" />
                      下载区 {formatBytes(usage.downloadBytes)}
                    </span>
                    <span className="dshc-storage__legend-item">
                      <span className="dshc-storage__swatch" data-root="work" aria-hidden="true" />
                      工作区 {formatBytes(usage.workBytes)}
                    </span>
                  </>
                )}
              </div>
              {usage?.hardExceeded === true ? (
                <p className="dshc-storage__warn">空间已满，新的下载与写入会被拒绝。请清理普通文件或提高空间上限。</p>
              ) : usage?.softWarning === true ? (
                <p className="dshc-storage__warn">占用已接近上限，建议清理大文件。</p>
              ) : null}
            </div>
          </div>
        </Panel>

        <Panel
          title="文件浏览器"
          subtitle={
            overview === undefined ? undefined :
              `${activeCategoryLabel ?? '全部类别'} · ${files.length >= LIST_LIMIT ? '最近 ' : ''}${files.length} 个文件${overview.scanTruncated ? '（目录过大，仅统计部分文件）' : ''}`
          }
          actions={
            activeCategoryLabel !== null ? (
              <Button size="sm" variant="ghost" onClick={() => setCategory('all')} aria-label="清除类别筛选，显示全部文件">
                清除分类
              </Button>
            ) : null
          }
        >
          <div className="dshc-storage__browser">
            <div className="dshc-storage__list-pane">
              <div className="dshc-storage__toolbar">
                <Segmented
                  label="浏览范围"
                  options={SCOPE_OPTIONS.map((option) => ({ ...option }))}
                  value={scope}
                  onChange={(value) => {
                    if (value === 'download' && isArchiveCategory(category)) setCategory('all')
                    setScope(value as WorkspaceScope)
                  }}
                  size="sm"
                  as="radiogroup"
                />
                <div className="dshc-storage__search">
                  <SearchField
                    label="按文件名或路径搜索"
                    value={query}
                    onChange={setQuery}
                    placeholder="文件名、身份或路径"
                    loading={loading}
                    empty={!loading && !refreshError && files.length === 0 && keyword !== ''}
                  />
                </div>
              </div>

              {loading && files.length === 0 ? (
                <p className="dshc-storage__placeholder" role="status">正在读取目录…</p>
              ) : refreshError && files.length === 0 ? (
                <p className="dshc-storage__placeholder">暂时无法读取文件，请刷新后重试。</p>
              ) : files.length === 0 ? (
                <p className="dshc-storage__placeholder">
                  {keyword !== ''
                    ? `没有匹配「${keyword}」的文件`
                    : category === 'all'
                      ? `${scope === 'all' ? '下载区和工作区' : rootLabel(scope)}暂无文件。`
                      : `「${CATEGORY_LABELS[category]}」里还没有文件`}
                </p>
              ) : (
                <ul className="dshc-storage__list" aria-label="文件列表">
                  {files.map((file) => {
                    const key = fileKey(file)
                    return (
                      <FileRow
                        key={key}
                        file={file}
                        selected={key === selectedKey}
                        deleting={deletingKey === key}
                        onPreview={() => setSelectedKey(key)}
                        onDelete={() => void onDelete(file)}
                      />
                    )
                  })}
                </ul>
              )}
            </div>

            <div className="dshc-storage__preview-pane" aria-live="polite">
              {selected === null ? (
                <p className="dshc-storage__placeholder dshc-storage__placeholder--center">
                  选择文件以预览
                </p>
              ) : (
                <PreviewPane
                  file={selected}
                  excerpt={excerpt?.key === fileKey(selected) ? excerpt : undefined}
                  onDownload={() => onDownload(selected)}
                />
              )}
            </div>
          </div>
        </Panel>

        {/* ── 路径与配额表单 ── */}
        <Panel title="路径与配额">
          <GuideDetail title="两个目录有什么区别">下载区存放下载的图片、音频和文档。工作区存放草稿和自动归档的文件。作品在 creations 下按身份和类型分组，日记在 diaries 下按身份分组。</GuideDetail>
          <form
            className="dshc-storage__form"
            onSubmit={(event) => {
              event.preventDefault()
              void savePolicy()
            }}
          >
            <div className="dshc-form-grid">
              <Field label="下载区路径（downloadDir）">
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={downloadDir}
                    onChange={onPolicyChange('downloadDir')}
                    disabled={saving}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 D:\\Companion\\downloads"
                  />
                )}
              </Field>
              <Field label="工作区路径（workDir）" hint="更换路径后，作品和日记会自动同步到新工作区。">
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={workDir}
                    onChange={onPolicyChange('workDir')}
                    disabled={saving}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 D:\\Companion\\workspace"
                  />
                )}
              </Field>
              <Field label="空间上限（GB）" hint="两个目录合计的上限；超出后新的写入会被拒绝。" error={policyError ?? undefined}>
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={maxGb}
                    onChange={onPolicyChange('maxGb')}
                    disabled={saving}
                    inputMode="decimal"
                    spellCheck={false}
                    autoComplete="off"
                    state={policyError === null ? undefined : 'error'}
                  />
                )}
              </Field>
            </div>
            <div className="dshc-storage__actions">
              <Button type="submit" variant="primary" loading={saving} disabled={saving}>
                保存路径与配额
              </Button>
              {Object.keys(edits).length > 0 ? <span className="dshc-read__meta">有未保存的修改</span> : null}
            </div>
          </form>
        </Panel>
      </div>
    </PageShell>
  )
}
