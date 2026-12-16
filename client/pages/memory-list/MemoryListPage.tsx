import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
/**
 * 记忆列表页（§10.3 + B4，2026-12 Wave B）
 *
 * 五分区 / 七状态 / 九类型 / 关键词筛选，表格行点击开证据抽屉（§10.4）。
 * 边界：超长正文截断+可展开、空正文显示空态、墓碑默认隐藏（勾选"含已删除"才可见）。
 *
 * ## B4 升级
 *
 * - kind chips（九类）+「仅看置顶」开关 + 排序下拉（含新增 `recalled_desc`）；
 * - 文本搜索改**服务端 FTS**（防抖进 `text` 查询参数；输入未防抖时先本地滤一道保手感）；
 * - 表格补 重要度 / 置顶 两列，行内快捷 置顶/归档（乐观修订号，409 落回抽屉走冲突面板）；
 * - 抽屉补「相关知识」联想（只读 knowledge/search，点行跳知识库页）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Drawer, FilterBar, Notice, Panel, SearchField } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import type { MemoryApi } from '../../api/memory.ts'
import type { KnowledgeApi } from '../../api/knowledge.ts'
import type { KnowledgeFilterKey } from '../../components/memory-stats-model.ts'
import type { MemoryPanelViewer } from '../../../src/contracts/providers/memory-panel.ts'
import { PanelApiError } from '../../api/transport.ts'
import { MutationPanel } from '../../components/MutationPanel.tsx'
import { MemoryViewerPicker, useMemoryViewer, type MemoryViewerSelection } from '../../components/MemoryViewerPicker.tsx'
import { MemoryStatsBar, useMemoryStatsBarData } from '../../components/MemoryStatsBar.tsx'
import {
  MEMORY_KIND_LABEL,
  memoryKindName,
  memoryStatusName,
  recallReasonLines,
} from '../../components/memory-labels.ts'
import { buildMemoryListQuery } from './list-query.ts'
import { RelatedKnowledge } from '../../components/RelatedKnowledge.tsx'

type Summary = {
  readonly memoryId: string
  readonly scope: string
  readonly kind: string
  readonly content: string
  readonly occurredAt: string
  readonly importance: number
  readonly status: string
  readonly subjectLabel?: string
  readonly pinned: boolean
  readonly conflictCount: number
  readonly revision: number
  readonly recallCount?: number
  readonly lastRecalledAt?: string
  readonly updatedAt?: string
}

const SCOPE_LABELS: Readonly<Record<string, string>> = {
  contact_private: '私密对话',
  'world-public': '公共世界',
  'bot-autobiography': '角色自传',
  platform_interaction: '平台互动',
  group_public: '群聊记忆',
}

function memoryScopeName(scope: string): string {
  return SCOPE_LABELS[scope] ?? scope
}

type Detail = Summary & {
  readonly contentFull: string
  readonly evidence?: readonly unknown[]
  readonly revisions?: readonly unknown[]
  readonly conflictsWith?: readonly string[]
  readonly visibility?: { readonly scope?: string; readonly ownerId?: string }
  /**
   * 最近一次召回（契约 `RecallExplanation & { at }`）：分数在 `factors.score`，
   * 命中词在 `matchedTerms`，路径在 `path`，说明在 `notes` —— **没有**顶层
   * `score` / `matchedReason`（m108 / GLM #11：此前读错字段，抽屉永远显示 —）。
   */
  readonly lastRecall?: {
    readonly at?: string
    readonly path?: string
    readonly matchedTerms?: readonly string[]
    readonly notes?: readonly string[]
    readonly factors?: { readonly score?: number }
  }
}

const STATUS_ORDER = ['active', 'disputed', 'candidate', 'merged', 'archived', 'forgotten', 'deleted'] as const

/** 排序下拉（B4 ③）：`recalled_desc` 为 P1 #12 新增枚举。 */
const SORT_OPTIONS = [
  { value: 'occurred_desc', label: '最近发生' },
  { value: 'updated_desc', label: '最近更新' },
  { value: 'importance_desc', label: '重要度优先' },
  { value: 'recalled_desc', label: '最常召回' },
] as const
type SortKey = (typeof SORT_OPTIONS)[number]['value']

/** 九类记忆 chips：全选空值 = 不筛选。 */
const KIND_KEYS = Object.keys(MEMORY_KIND_LABEL) as readonly string[]

/** 重要度徽章：★×N（1-5，非法值按 0 处理不渲染）。 */
function ImportanceStars({ value }: { readonly value: number }) {
  const level = Number.isFinite(value) ? Math.min(5, Math.max(1, Math.round(value))) : 0
  if (level <= 0) return <span className="dshc-read__meta">—</span>
  return (
    <span className="dshc-read__meta" title={`重要度 ${String(level)} / 5`} aria-label={`重要度 ${String(level)} / 5`}>
      {'★'.repeat(level)}
      <span aria-hidden="true" className="dshc-read__meta">{'☆'.repeat(5 - level)}</span>
    </span>
  )
}

export interface MemoryListPageProps {
  readonly api?: MemoryApi
  readonly selection?: MemoryViewerSelection
  /** 202 不确定时跳去安全诊断页的入口。 */
  readonly onOpenDiagnostics?: () => void
  /** 知识库 API（只读）：抽屉「相关知识」联想用；不传则该区块隐藏。 */
  readonly knowledgeApi?: KnowledgeApi
  /** 记忆 → 知识 跨页跳转（统计条待升级格 / 相关知识行点击）。 */
  readonly onOpenKnowledge?: (opts?: { readonly category?: KnowledgeFilterKey; readonly docId?: string }) => void
}

export function MemoryListPage({ api, selection, onOpenDiagnostics, knowledgeApi, onOpenKnowledge }: MemoryListPageProps) {
  const [items, setItems] = useState<readonly Summary[]>([])
  const [cursor, setCursor] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | undefined>(undefined)
  const [text, setText] = useState('')
  /** 服务端 FTS 用防抖值；本地即时过滤用原始输入（手感优先）。 */
  const [debouncedText, setDebouncedText] = useState('')
  const [status, setStatus] = useState<string>('all')
  const [kind, setKind] = useState<string>('')
  const [pinnedOnly, setPinnedOnly] = useState(false)
  const [sort, setSort] = useState<SortKey>('occurred_desc')
  const [includeDeleted, setIncludeDeleted] = useState(false)
  const { viewer, setViewer, scopedApi } = useMemoryViewer(api, selection)
  const loadSequence = useRef(0)
  const [openId, setOpenId] = useState<string | undefined>(undefined)
  const [detail, setDetail] = useState<Detail | undefined>(undefined)
  const [stateChain, setStateChain] = useState<readonly { seq?: number; kind?: string; op?: string; revision?: number; at?: number }[]>([])
  /** 有 N 条私聊记忆因隐私设计不可见——「看不见」不等于「没记住」。 */
  const [hiddenPrivateCount, setHiddenPrivateCount] = useState(0)
  /** 行内快捷操作的进行中行（同时只允许一条，避免并发写打架）。 */
  const [quickBusyId, setQuickBusyId] = useState<string | undefined>(undefined)
  const [quickError, setQuickError] = useState<string | undefined>(undefined)

  /* 防抖：300ms 内的连续输入只发一次 FTS 查询。 */
  useEffect(() => {
    const timer = globalThis.setTimeout(() => setDebouncedText(text.trim()), 300)
    return () => globalThis.clearTimeout(timer)
  }, [text])

  /**
   * 墓碑（m108 / GLM #11 修正，构造本体在 list-query.ts 纯函数）：
   * - 单点「已删除」chip 也必须带 `includeDeleted: true`：服务端只有看到它
   *   （且管理员视角）才不追加 `deleted_at is null`，否则 `status=['deleted']`
   *   恒 0 行 —— chip 以前点了就是空列表；
   * - 「含墓碑」开关依旧把 status 切到 `deleted`（而不是 active + includeDeleted）：
   *   `status=['active']` + includeDeleted 会把 active 和 deleted 一起放出来，
   *   那不是"只看墓碑"。另外 includeDeleted 只在"已选查看范围 + admin"下有意义。
   */
  const query = useMemo(
    () => buildMemoryListQuery({ status, kind, pinnedOnly, text: debouncedText, sort, includeDeleted }),
    [status, kind, pinnedOnly, debouncedText, sort, includeDeleted],
  )

  const load = async (reset: boolean) => {
    if (!scopedApi) return
    const sequence = ++loadSequence.current
    setLoading(true)
    setError(undefined)
    try {
      const page = (await scopedApi.list(query, { limit: 20, cursor: reset ? undefined : cursor })) as {
        items?: readonly Summary[]
        nextCursor?: string
        hiddenPrivateCount?: number
      }
      if (sequence !== loadSequence.current) return
      const list = page.items ?? []
      setHiddenPrivateCount(page.hiddenPrivateCount ?? 0)
      setItems((previous) => {
        if (reset) return list
        const seen = new Set(previous.map((row) => row.memoryId))
        return [...previous, ...list.filter((row) => !seen.has(row.memoryId))]
      })
      setCursor(page.nextCursor)
    } catch (cause) {
      if (sequence === loadSequence.current) {
        setError(cause instanceof PanelApiError ? `${cause.code}: ${cause.message}` : String(cause).slice(0, 120))
      }
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }

  useEffect(() => {
    void load(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedApi, query])

  useEffect(() => {
    if (!scopedApi || !openId) return
    let cancelled = false
    setDetail(undefined)
    setStateChain([])
    scopedApi
      .get(openId)
      .then((value) => {
        if (!cancelled) setDetail(value as Detail)
      })
      .catch(() => undefined)
    // 状态变迁来自 change_log（契约：changes()），不是 detail.revisions（该表可能为空）
    scopedApi
      .changes('0')
      .then((value) => {
        if (cancelled) return
        const changes = (value as { upserts?: readonly { memUid?: string; memoryId?: string; kind?: string; op?: string; revision?: number; at?: number; seq?: number }[] }).upserts ?? []
        setStateChain(changes.filter((item) => (item.memUid ?? item.memoryId) === openId))
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [scopedApi, openId])

  const changeViewer = (next: MemoryPanelViewer | undefined) => {
    loadSequence.current += 1
    setOpenId(undefined)
    setDetail(undefined)
    setItems([])
    setCursor(undefined)
    setIncludeDeleted(false)
    if (includeDeleted) setStatus('active')
    setViewer(next)
  }

  /*
   * 本地过滤只对**尚未防抖的输入**生效（服务端 FTS 查询发出前的即时反馈）；
   * 其余筛选一律由服务端做 —— `scopes/kinds/sort/pinnedOnly` 修复后（G11），
   * 不再需要在客户端复刻一遍过滤逻辑。
   */
  const filtered = useMemo(
    () => (text.trim() === '' ? items : items.filter((item) => item.content.includes(text.trim()))),
    [items, text],
  )

  /** 行内快捷写操作（B4 ④）：乐观修订号直发；409 落回抽屉走 ConflictModal。 */
  const quickMutate = async (item: Summary, action: 'pin' | 'unpin' | 'archive' | 'restore'): Promise<void> => {
    if (!scopedApi || quickBusyId !== undefined) return
    setQuickBusyId(item.memoryId)
    setQuickError(undefined)
    try {
      await scopedApi.mutate(
        { action, memoryId: item.memoryId, expectedRevision: item.revision },
        { role: 'panel_admin' },
        item.revision,
      )
      // 成功后整页重拉：行内 revision 更新 + 状态徽章/置顶位刷新
      await load(true)
    } catch (cause) {
      if (cause instanceof PanelApiError && cause.code === 'CONFLICT_REVISION') {
        setQuickError(`「${item.content.slice(0, 24)}…」已被改动（修订号不匹配）。已打开详情，请在冲突面板里重载最新值后再操作。`)
        setOpenId(item.memoryId)
      } else if (cause instanceof PanelApiError && cause.code === 'UNCERTAIN_RESULT') {
        setQuickError('写操作结果不确定（可能已生效）：请刷新列表核对，不要重复点击。')
      } else {
        setQuickError(cause instanceof PanelApiError ? `${cause.code}: ${cause.message}` : String(cause).slice(0, 120))
      }
    } finally {
      setQuickBusyId(undefined)
    }
  }

  const statsBar = useMemoryStatsBarData({ memoryApi: scopedApi, knowledgeApi })

  return (
    <PageShell
      title="记忆列表"
      purpose="翻看她记得的片段与来龙去脉。"
      dataSource="MemoryQueryService.list（八方法之一）"
      ready={api !== undefined}
      blockedReason="未配置面板 API：设置 globalThis.__DSHC_API_BASE__ 可指向本地只读查询服务。"
      actions={
        <Button variant="secondary" size="sm" disabled>
          导出（写操作）
        </Button>
      }
    >
      <MemoryViewerPicker api={api} viewer={viewer} onChange={changeViewer} autoSelectOwner />
      {/*
        * 统计头条（B1）：记忆组四页同款。待升级 > 0 时该格可点，
        * 跳知识库并预选「待升级」chip（onOpenKnowledge 由 panel.tsx 提供）。
        */}
      <MemoryStatsBar
        memStats={statsBar.memStats}
        kbStats={statsBar.kbStats}
        loading={statsBar.loading}
        onOpenKnowledge={onOpenKnowledge}
      />

      <div className="dshc-row">
        <SearchField label="搜索记忆" value={text} onChange={setText} placeholder="搜索正文（服务端全文检索）…" loading={loading} empty={filtered.length === 0 && !loading} />
        <label className="dshc-read__meta">
          排序
          <select
            className="dshc-input"
            value={sort}
            aria-label="记忆排序"
            onChange={(event) => setSort(event.currentTarget.value as SortKey)}
          >
            {SORT_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>{option.label}</option>
            ))}
          </select>
        </label>
        <Button variant={sort === 'updated_desc' ? 'primary' : 'secondary'} size="sm" onClick={() => setSort('updated_desc')}>
          最近更新
        </Button>
        <Button variant={sort === 'recalled_desc' ? 'primary' : 'secondary'} size="sm" onClick={() => setSort('recalled_desc')}>
          最常召回
        </Button>
      </div>

      <div className="dshc-row">
        <Button
          variant={includeDeleted ? 'primary' : 'secondary'}
          size="sm"
          aria-pressed={includeDeleted}
          onClick={() => {
            const next = !includeDeleted
            setIncludeDeleted(next)
            setStatus(next ? 'deleted' : 'all')
          }}
        >
          {includeDeleted ? '只看墓碑（已开启）' : '含墓碑'}
        </Button>
        <span className="dshc-read__meta">
          墓碑默认隐藏；开启后只列已删除（含墓碑记录）——只有选了查看范围才会出现私密层的墓碑。
        </span>
      </div>
      <FilterBar
        chips={[
          {
            key: 'all',
            label: '全部可见',
            pressed: status === 'all',
            count: statsBar.memStats === undefined
              ? (status === 'all' ? filtered.length : undefined)
              : (statsBar.memStats.byStatus['active'] ?? 0)
                + (statsBar.memStats.byStatus['candidate'] ?? 0)
                + (statsBar.memStats.byStatus['disputed'] ?? 0),
          },
          ...STATUS_ORDER.map((value) => ({
            key: value,
            label: memoryStatusName(value),
            pressed: status === value,
            count: statsBar.memStats?.byStatus[value] ?? (status === value ? filtered.length : undefined),
          })),
          { key: 'incl-deleted', label: '含墓碑', pressed: includeDeleted },
        ]}
        onToggle={(key) => {
          if (key === 'incl-deleted') {
            // 注意：不能在 setState 的 updater 里再 setState（React 会丢弃/双跑），必须在外层算好
            const next = !includeDeleted
            setIncludeDeleted(next)
            setStatus(next ? 'deleted' : 'all')
          } else {
            if (includeDeleted && key !== 'deleted') setIncludeDeleted(false)
            setStatus(key)
          }
        }}
        onClear={() => {
          setStatus('all')
          setIncludeDeleted(false)
          if (viewer !== undefined) changeViewer(undefined)
          setText('')
          setKind('')
          setPinnedOnly(false)
        }}
      />

      {/* ── 类型 chips（九类）+「仅看置顶」开关（B4 ②）────────────────── */}
      <FilterBar
        chips={[
          { key: 'kind-all', label: '全部类型', pressed: kind.length === 0 && !pinnedOnly },
          ...KIND_KEYS.map((value) => ({
            key: `kind:${value}`,
            label: memoryKindName(value),
            pressed: kind === value,
            ...(statsBar.memStats?.byKind[value] !== undefined ? { count: statsBar.memStats.byKind[value] } : {}),
          })),
          { key: 'pinned-only', label: '仅看置顶', pressed: pinnedOnly },
        ]}
        onToggle={(key) => {
          if (key === 'kind-all') {
            setKind('')
            setPinnedOnly(false)
          } else if (key === 'pinned-only') {
            setPinnedOnly((value) => !value)
          } else if (key.startsWith('kind:')) {
            setKind((current) => (current === key.slice(5) ? '' : key.slice(5)))
          }
        }}
        onClear={() => {
          setKind('')
          setPinnedOnly(false)
        }}
      />

      {error ? (
        <Notice kind="danger" variant="inline" title="读取失败">
          {error}
        </Notice>
      ) : null}
      {quickError ? (
        <Notice kind="warn" variant="inline" title="快捷操作未完成">
          {quickError}
        </Notice>
      ) : null}

      <div data-dshc-query={JSON.stringify(query)} data-dshc-viewer={viewer ? `${viewer.kind}:${viewer.id}` : 'public'} style={{ display: 'contents' }}>
      <Panel title={`记忆（${String(filtered.length)} 条）`} variant="read" subtitle={status === 'all' ? '全部可见' : memoryStatusName(status)} flush>
        {loading && filtered.length === 0 ? <div className="dshc-empty">加载中…</div> : null}
        {!loading && filtered.length === 0 ? (
          <div className="dshc-empty dshc-empty--glass" role="status">
            <EmptyArt id="memory-jar" width={176} />
            <p className="dshc-empty__title">这一栏暂时空着</p>
            <p className="dshc-empty__desc">换个筛选条件，或清空筛选再看看。</p>
            {hiddenPrivateCount > 0 ? (
              <p className="dshc-empty__privacy-pill">
                另有 {String(hiddenPrivateCount)} 条私密对话记忆已为你收好，默认不在此列表公开显示
              </p>
            ) : null}
          </div>
        ) : null}
        {filtered.length > 0 ? (
          <div className="dshc-table-scroll">
            <table className="dshc-table">
              <thead>
                <tr>
                  <th scope="col">正文</th>
                  <th scope="col">重要度</th>
                  <th scope="col">置顶</th>
                  <th scope="col">分区</th>
                  <th scope="col">类型</th>
                  <th scope="col">主体</th>
                  <th scope="col">状态</th>
                  <th scope="col">召回</th>
                  <th scope="col">时间</th>
                  <th scope="col">操作</th>
                </tr>
              </thead>
              <tbody>
                {filtered.map((item) => {
                  const busy = quickBusyId === item.memoryId
                  return (
                  <tr key={item.memoryId} data-dshc-state={item.status === 'deleted' ? 'selected' : undefined}>
                    <td>
                      <span className="dshc-clamp-2">{item.content.length > 0 ? item.content : '（空正文）'}</span>
                      {item.conflictCount > 0 ? <span className="dshc-badge dshc-badge--error">冲突 {String(item.conflictCount)}</span> : null}
                    </td>
                    <td><ImportanceStars value={item.importance} /></td>
                    <td>{item.pinned ? <span className="dshc-badge dshc-badge--ready">置顶</span> : <span className="dshc-read__meta">—</span>}</td>
                    <td>{memoryScopeName(item.scope)}</td>
                    <td>{memoryKindName(item.kind)}</td>
                    <td>{item.subjectLabel ?? '—'}</td>
                    <td>
                      <span className={`dshc-badge dshc-badge--${item.status === 'active' ? 'ready' : item.status === 'deleted' ? 'error' : 'empty'}`}>{memoryStatusName(item.status)}</span>
                    </td>
                    <td>
                      {item.recallCount !== undefined && item.recallCount > 0 ? (
                        <span
                          className="dshc-badge dshc-badge--ready"
                          title={item.lastRecalledAt ? `最近召回：${item.lastRecalledAt}` : undefined}
                        >
                          被想起 {String(item.recallCount)} 次
                        </span>
                      ) : (
                        <span className="dshc-read__meta">未召回</span>
                      )}
                    </td>
                    <td>{(item.updatedAt ?? item.occurredAt).slice(0, 10)}</td>
                    <td>
                      <div className="dshc-row">
                        <Button variant="ghost" size="sm" onClick={() => setOpenId(item.memoryId)}>
                          证据
                        </Button>
                        {/*
                          * 行内快捷操作（B4 ④）：直接用行内 revision 乐观提交；
                          * 409 时上面那条 Notice 会提示并自动打开抽屉走 ConflictModal。
                          */}
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={busy}
                          disabled={quickBusyId !== undefined && !busy}
                          onClick={() => void quickMutate(item, item.pinned ? 'unpin' : 'pin')}
                        >
                          {item.pinned ? '取消置顶' : '置顶'}
                        </Button>
                        <Button
                          variant="ghost"
                          size="sm"
                          loading={busy}
                          disabled={quickBusyId !== undefined && !busy}
                          onClick={() => void quickMutate(item, item.status === 'archived' ? 'restore' : 'archive')}
                        >
                          {item.status === 'archived' ? '恢复' : '归档'}
                        </Button>
                      </div>
                    </td>
                  </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        ) : null}
        {filtered.length > 0 && hiddenPrivateCount > 0 ? (
          <p className="dshc-read__meta" style={{ padding: 'var(--dshc-s-4)' }}>
            另有 {String(hiddenPrivateCount)} 条私密对话记忆已为你收好，默认不在此列表公开显示
          </p>
        ) : null}
        {cursor ? (
          <div className="dshc-row" style={{ padding: 'var(--dshc-s-4)' }}>
            <Button variant="secondary" size="sm" loading={loading} onClick={() => void load(false)}>
              加载更多
            </Button>
          </div>
        ) : null}
      </Panel>
      </div>

      <Drawer open={openId !== undefined} title="记忆详情与证据" onClose={() => setOpenId(undefined)} state={detail ? undefined : 'loading'} emptyText="该记忆没有详情">
        {detail ? (
          <div className="dshc-stack">
            <p className="dshc-read__body">{detail.contentFull.length > 0 ? detail.contentFull : '（这条记忆没有正文：已清空或从未写入）'}</p>
            <dl className="dshc-read__meta">
              <div>分区：{detail.scope}</div>
              <div>类型：{memoryKindName(detail.kind)}</div>
              <div>状态：{memoryStatusName(detail.status)}</div>
              <div>重要度：{Number.isFinite(detail.importance) ? `${String(Math.min(5, Math.max(1, Math.round(detail.importance))) )} / 5` : '未标注'}</div>
              <div>{detail.pinned ? '已置顶（提高召回优先级）' : '未置顶'}</div>
              <div>修订号：{String(detail.revision)}</div>
              <div>发生时间：{detail.occurredAt}</div>
              <div>可见范围：{detail.visibility?.scope ?? detail.scope}</div>
            </dl>
            <Panel title="证据" variant="plain" subtitle={detail.evidence ? `${String(detail.evidence.length)} 条` : '无'}>
              {detail.evidence && detail.evidence.length > 0 ? (
                <pre className="dshc-read__meta" style={{ whiteSpace: 'pre-wrap', margin: 0 }}>
                  {JSON.stringify(detail.evidence.slice(0, 3), null, 2)}
                </pre>
              ) : (
                <p className="dshc-read__meta">该记忆暂无原始证据</p>
              )}
            </Panel>
            {/*
              * 相关知识（B4 ⑥ / B9）：拿正文去知识库做只读联想（不追加回执），
              * 点命中行跳知识库页。knowledgeApi 缺席（老宿主）时整块不渲染。
              */}
            {knowledgeApi === undefined ? null : (
              <RelatedKnowledge
                knowledgeApi={knowledgeApi}
                text={detail.contentFull}
                onOpenKnowledge={onOpenKnowledge}
              />
            )}
            <MutationPanel
              api={scopedApi}
              memoryId={detail.memoryId}
              revision={detail.revision}
              query={query}
              currentContent={detail.contentFull}
              onMutated={() => void load(true)}
              onOpenDiagnostics={onOpenDiagnostics}
            />
            <Panel title="状态变迁 / 修改记录" variant="plain" subtitle={stateChain.length > 0 ? `${String(stateChain.length)} 步` : '无记录'}>
              {stateChain.length > 0 ? (
                <ol className="dshc-timeline__steps">
                  {stateChain.map((step, index) => (
                    <li key={`${step.seq ?? index}`}>
                      <span className="dshc-dot dshc-dot--real" aria-hidden="true" />
                      <span className="dshc-read__meta">
                        第 {String(index + 1)} 步：{step.kind ?? step.op ?? '变更'}
                        {step.revision !== undefined ? ` · r${String(step.revision)}` : ''}
                      </span>
                    </li>
                  ))}
                </ol>
              ) : (
                <p className="dshc-read__meta">该记忆没有状态变迁记录（change_log 中无此项）</p>
              )}
            </Panel>
            {/*
              * 最近召回原因（m108 / GLM #11）：契约形状是 `RecallExplanation & { at }` ——
              * 分数在 `factors.score`、命中词在 `matchedTerms`、路径在 `path`、
              * 补充说明在 `notes`。此前读顶层 `score` / `matchedReason`（不存在），
              * 这里永远渲染「— · 分数 — · —」。拼装逻辑在 memory-labels.ts（纯函数可单测）。
              */}
            <Panel title="最近召回原因" variant="plain" subtitle="只读诊断">
              {detail.lastRecall ? (
                <div className="dshc-stack">
                  {recallReasonLines(detail.lastRecall).map((line) => (
                    <p key={line} className="dshc-read__meta">{line}</p>
                  ))}
                </div>
              ) : (
                <p className="dshc-read__meta">没有召回记录</p>
              )}
            </Panel>
          </div>
        ) : null}
      </Drawer>
    </PageShell>
  )
}
