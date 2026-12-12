/**
 * 文件存储（m114）
 *
 * 一个专门的「看盘 + 翻文件」页面，管两刀切：
 *
 *   1. 存储路径与可视化空间占用 —— 改下载区/工作区目录与 GB 上限，
 *      再用一条按类别分段的配额条 + 六张可点的类别卡说明"空间被谁吃了"；
 *   2. 可视化文件浏览器 —— 左列表右预览：图片直接贴图、音频视频直接播、
 *      文本/PDF/docx 走 `workspace/read` 抽正文摘录，其余给类型徽标 + 下载。
 *
 * 数据只来自一次 `workspace/overview`：它同时带策略、占用、六类统计和文件清单，
 * 页面自己**不再拼多个请求** —— m113 的 `stickers` 页每加一块统计就多打一发网络，
 * 这里一次拿全，刷新就是一个按钮。
 *
 * 安全边界（都写在这里，改代码前先看）：
 *   · `workspace/read|overview|raw` 只对可信 owner 会话开放（非 owner 403）；
 *   · 媒体走 `workspace/raw` 的相对 URL，服务端只认 `download=1` 才是附件；
 *   · `.svg` 之类被归为图片但 `previewable: 'none'` 的文件**不内嵌**，
 *     一律只给下载，避免把可执行内容当图片喂给浏览器。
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
  type WorkspaceScope,
  type WorkspaceStoragePolicy,
} from '../../api/storage.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { Button, Field, Input, Notice, Panel, SearchField, Segmented } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import {
  buildQuotaSegments,
  CATEGORY_LABELS,
  excerptTitle,
  filterByCategory,
  filterByQuery,
  formatBytes,
  formatModifiedAt,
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

/** 「全部」在类别筛选里表示"清掉过滤"，不是第七个类别。 */
type CategoryFilter = WorkspaceFileCategory | 'all'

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
  readonly category: { readonly id: WorkspaceFileCategory; readonly label: string; readonly count: number; readonly bytes: number }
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
      <span className="dshc-storage__cat-num">{formatBytes(category.bytes)}</span>
      <span className="dshc-storage__cat-count">{category.count} 个</span>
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
  return (
    <li className="dshc-storage__row" data-selected={selected ? 'true' : 'false'} data-kind={kind}>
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
            {PREVIEWABLE_HINT[kind] ?? PREVIEWABLE_HINT.none}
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
        <Button size="sm" variant="danger" onClick={onDelete} loading={deleting} disabled={deleting}>
          删除
        </Button>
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
        <dd>{file.mimeType}</dd>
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
            <span className="dshc-storage__ellipsis">{excerptTitle(file)}</span>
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
          这个格式不支持在面板里内嵌预览，可以下载后用本机程序打开。
        </p>
      ) : null}

      {meta}
    </div>
  )
}

/* ────────────────────────── 页面 ────────────────────────── */

export function FileStoragePage({ transport = DEFAULT_HTTP_TRANSPORT }: FileStoragePageProps = {}): JSX.Element {
  const [overview, setOverview] = useState<WorkspaceOverview | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [refreshError, setRefreshError] = useState<string | null>(null)

  const [scope, setScope] = useState<WorkspaceScope>('all')
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState<CategoryFilter>('all')
  const [selectedKey, setSelectedKey] = useState<string | null>(null)

  const [downloadDir, setDownloadDir] = useState('')
  const [workDir, setWorkDir] = useState('')
  const [maxGb, setMaxGb] = useState('')
  const [policyDirty, setPolicyDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [policyError, setPolicyError] = useState<string | null>(null)
  const [toast, setToast] = useState<{ readonly kind: 'success' | 'danger'; readonly text: string } | null>(null)

  const [deletingKey, setDeletingKey] = useState<string | null>(null)
  const [excerpt, setExcerpt] = useState<ExcerptState | undefined>(undefined)

  /** 只有最后一次发出的预览请求能落地（用户连点两行时）。 */
  const requestSeq = useRef(0)
  const alive = useRef(true)

  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const applyOverview = useCallback((next: WorkspaceOverview) => {
    setOverview(next)
    setDownloadDir(next.policy.downloadDir)
    setWorkDir(next.policy.workDir)
    setMaxGb(String(next.policy.maxStorageGb))
  }, [])

  const refresh = useCallback(
    async (options: { readonly keepPolicyForm?: boolean } = {}) => {
      setLoading(true)
      try {
        const next = await fetchWorkspaceOverview(transport, { root: scope, limit: LIST_LIMIT })
        if (!alive.current) return
        if (options.keepPolicyForm === true) {
          // 保存成功后回读：策略输入框保留用户刚输入的原文，不被服务端规整后的值回填打断
          setOverview(next)
        } else {
          applyOverview(next)
        }
        setRefreshError(null)
      } catch (error) {
        if (!alive.current) return
        setRefreshError(describeError(error, '读取存储总览失败'))
      } finally {
        if (alive.current) setLoading(false)
      }
    },
    [applyOverview, scope, transport],
  )

  useEffect(() => {
    void refresh()
  }, [refresh])

  /* ── 策略表单 ── */

  const onPolicyChange = (setter: (value: string) => void) => (event: { currentTarget: HTMLInputElement }) => {
    setter(event.currentTarget.value)
    setPolicyDirty(true)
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
      setPolicyDirty(false)
      setToast({ kind: 'success', text: `已保存：上限 ${saved.policy.maxStorageGb} GB，当前占用 ${formatBytes(saved.usage.totalBytes)}` })
      await refresh({ keepPolicyForm: true })
    } catch (error) {
      if (!alive.current) return
      setPolicyError(describeError(error, '保存存储策略失败'))
    } finally {
      if (alive.current) setSaving(false)
    }
  }, [downloadDir, maxGb, refresh, transport, workDir])

  /* ── 列表 ── */

  const files = useMemo(() => {
    const all = overview?.files ?? []
    return sortNewestFirst(filterByQuery(filterByCategory(all, category), query))
  }, [category, overview, query])

  const selected = useMemo(
    () => files.find((file) => fileKey(file) === selectedKey) ?? null,
    [files, selectedKey],
  )

  /* 选中项被删/被筛掉后，预览区跟着清空，别留一个已经不存在的文件。 */
  useEffect(() => {
    if (selectedKey !== null && selected === null && !loading) setSelectedKey(null)
  }, [loading, selected, selectedKey])

  /* ── 正文摘录：只有 text 形态才请求 ── */

  useEffect(() => {
    if (selected === null || previewKindOf(selected) !== 'text') {
      setExcerpt(undefined)
      return
    }
    const key = fileKey(selected)
    const seq = ++requestSeq.current
    setExcerpt({ key, loading: true, ok: false, content: '', reason: '', truncated: false, bytes: selected.bytes })
    void (async () => {
      try {
        const result = await readWorkspaceFileContent(transport, { root: selected.root, path: selected.relativePath })
        if (!alive.current || requestSeq.current !== seq) return
        setExcerpt(
          result.ok
            ? { key, loading: false, ok: true, content: result.content, reason: '', truncated: result.truncated, bytes: result.bytes }
            : { key, loading: false, ok: false, content: '', reason: result.reason, truncated: false, bytes: selected.bytes },
        )
      } catch (error) {
        if (!alive.current || requestSeq.current !== seq) return
        setExcerpt({
          key,
          loading: false,
          ok: false,
          content: '',
          reason: describeError(error, '读取正文失败（可能是权限不足或文件已被删除）'),
          truncated: false,
          bytes: selected.bytes,
        })
      }
    })()
  }, [selected, transport])

  /* ── 删除 ── */

  const onDelete = useCallback(
    async (file: WorkspaceOverviewFile) => {
      const confirmed = window.confirm(`确定删除「${rootLabel(file.root)} / ${file.relativePath}」吗？\n删除后不可恢复。`)
      if (!confirmed) return
      setDeletingKey(fileKey(file))
      try {
        const result = await removeWorkspaceEntry(transport, { root: file.root, relativePath: file.relativePath })
        if (!alive.current) return
        if (result.ok) {
          setToast({ kind: 'success', text: `已删除 ${result.relativePath}，释放 ${formatBytes(result.freedBytes)}` })
          if (selectedKey === fileKey(file)) setSelectedKey(null)
          await refresh({ keepPolicyForm: true })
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

  const categories: readonly WorkspaceCategoryStat[] = overview?.categories ?? []
  const usage = overview?.usage
  const tone = usage === undefined ? 'ok' : quotaTone(usage)
  const activeCategoryLabel = category === 'all' ? null : CATEGORY_LABELS[category]

  return (
    <PageShell
      title="文件存储"
      purpose="收藏与工作区文件，随时预览与整理。"
      dataSource="workspace/overview + storage/policy/save + workspace/raw"
      dataState={loading && overview === undefined ? 'loading' : refreshError !== null ? 'error' : 'ready'}
      actions={
        <>
          <Button variant="ghost" size="sm" onClick={() => void refresh()} loading={loading} disabled={deletingKey !== null}>
            刷新
          </Button>
        </>
      }
    >
      <div className="dshc-storage">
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

        {/* ── 第一刀：路径与空间占用 ── */}
        <Panel
          title="存储路径与空间占用"
          subtitle={usage === undefined ? '正在统计…' : `${formatBytes(usage.totalBytes)} / ${usage.limitGb.toFixed(1)} GB · 共 ${String(usage.fileCount)} 个文件`}
          actions={
            usage === undefined ? null : (
              <span className="dshc-badge" data-tone={tone}>
                {tone === 'error' ? '已超出上限' : tone === 'warn' ? '接近上限' : '空间充足'}
              </span>
            )
          }
        >
          <div className="dshc-storage__section">
            <div className="dshc-storage__usage">
              <div className="dshc-storage__usage-head">
                <span className="dshc-storage__usage-num">{usage === undefined ? '—' : formatBytes(usage.totalBytes)}</span>
                <span className="dshc-read__meta">
                  上限 {usage === undefined ? '—' : `${usage.limitGb.toFixed(1)} GB`}
                  {' · 已用 '}
                  {usage === undefined ? '—' : `${(usage.ratio * 100).toFixed(1)}%`}
                </span>
              </div>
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
                <p className="dshc-storage__warn">已经超出空间上限，新的下载与写入会被拒绝。先删掉一些旧文件再继续。</p>
              ) : usage?.softWarning === true ? (
                <p className="dshc-storage__warn">占用已接近上限，建议清理大文件。</p>
              ) : null}
            </div>

            <ul className="dshc-storage__cats" aria-label="按类别筛选文件">
              {categories.length === 0
                ? STORAGE_CATEGORIES.map((item) => (
                    <li key={item.id}>
                      <CategoryCard
                        category={{ id: item.id, label: item.label, count: 0, bytes: 0 }}
                        active={category === item.id}
                        onToggle={() => onCategoryToggle(item.id)}
                      />
                    </li>
                  ))
                : categories.map((item) => (
                    <li key={item.id}>
                      <CategoryCard category={item} active={category === item.id} onToggle={() => onCategoryToggle(item.id)} />
                    </li>
                  ))}
            </ul>
            <div className="dshc-storage__filterline">
              <span className="dshc-read__meta">
                {activeCategoryLabel === null ? '当前显示全部类别' : `只看「${activeCategoryLabel}」`}
              </span>
              {activeCategoryLabel !== null ? (
                <Button size="sm" variant="ghost" onClick={() => setCategory('all')} aria-label="清除类别筛选，显示全部文件">
                  全部
                </Button>
              ) : null}
            </div>
          </div>
        </Panel>

        {/* ── 路径与配额表单 ── */}
        <Panel title="路径与配额" subtitle="调整本地目录与空间上限，保存后自动刷新统计">
          <form
            className="dshc-storage__form"
            onSubmit={(event) => {
              event.preventDefault()
              void savePolicy()
            }}
          >
            <div className="dshc-form-grid">
              <Field label="下载区路径（downloadDir）" hint="Agent 下载的图片、音频、文档默认落在这里。">
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={downloadDir}
                    onChange={onPolicyChange(setDownloadDir)}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 D:\\陪伴空间\\downloads"
                  />
                )}
              </Field>
              <Field label="工作区路径（workDir）" hint="临时文件、生成结果与草稿的存放位置。">
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={workDir}
                    onChange={onPolicyChange(setWorkDir)}
                    spellCheck={false}
                    autoComplete="off"
                    placeholder="例如 D:\\陪伴空间\\workspace"
                  />
                )}
              </Field>
              <Field label="空间上限（GB）" hint="两个目录合计的上限；超出后新的写入会被拒绝。" error={policyError ?? undefined}>
                {(ids) => (
                  <Input
                    id={ids.inputId}
                    aria-describedby={ids.describedBy}
                    value={maxGb}
                    onChange={onPolicyChange(setMaxGb)}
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
              {policyDirty ? <span className="dshc-read__meta">有未保存的修改</span> : null}
            </div>
          </form>
        </Panel>

        {/* ── 第二刀：浏览器 ── */}
        <Panel
          title="文件浏览器"
          subtitle={
            overview === undefined
              ? '正在读取目录…'
              : `${String(files.length)} 个文件${overview.scanTruncated ? '（目录过大，统计为至少值）' : ''}`
          }
        >
          <div className="dshc-storage__browser">
            <div className="dshc-storage__list-pane">
              <div className="dshc-storage__toolbar">
                <Segmented
                  label="浏览范围"
                  options={SCOPE_OPTIONS.map((option) => ({ ...option }))}
                  value={scope}
                  onChange={(value) => setScope(value as WorkspaceScope)}
                  size="sm"
                  as="radiogroup"
                />
                <div className="dshc-storage__search">
                  <SearchField
                    label="按文件名或路径搜索"
                    value={query}
                    onChange={setQuery}
                    placeholder="文件名或路径"
                    loading={loading}
                    empty={files.length === 0 && query.trim() !== ''}
                  />
                </div>
              </div>

              {loading && overview === undefined ? (
                <p className="dshc-storage__placeholder" role="status">正在读取目录…</p>
              ) : files.length === 0 ? (
                <p className="dshc-storage__placeholder">
                  {query.trim() !== ''
                    ? `没有匹配「${query.trim()}」的文件`
                    : category === 'all'
                      ? '这两个目录里还没有文件。Agent 下载东西后会出现在这里。'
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
                  点击左侧任意文件即可预览图片、播放音视频或阅读文档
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
      </div>
    </PageShell>
  )
}
