import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
/**
 * 记忆时间线（§10.5 + B5，2026-12 Wave B）——按概念稿 C 还原：**左 30% 摘要 + 底部进度卡 / 右 70% 时间轴拉满 / 32px 细侧栏**
 *
 * 版式来源：`docs/design/assets/gen/concept-overview-C.png`
 *   · 左栏（30fr）：上面 4 组「标签 + 值」的圆角小块（图标 + 两行 + 尾部小点），
 *     底部一张进度卡：一条主进度（私密隐藏占比）+ 三行子进度（现实/模拟/私密）；
 *   · 右栏（70fr）：竖向时间轴，圆点 + 时间条 + 两行正文，拉满整个右栏高度；
 *   · 最右 32px：细长侧边栏，3 个图标按钮竖排（记忆列表 / 关系图 / 安全诊断）。
 *
 * ## B5 升级（2026-12）
 *
 * - 状态/类型 chips + 文本搜索接进 `timeline(query, { limit, cursor })`
 *   （此前是零筛选 `timeline({}, { limit: 30 })`，再硬砍 12 行）；
 * - 去掉 `MAX_ROWS=12` 硬上限，改 **「加载更多」** 走 `nextCursor` 分页；
 * - 状态/类型文案走共享映射（List/Timeline/Graph 同一份，不再裸显 `active`）；
 * - 行可点：点开与列表页同款的详情抽屉（正文 / 证据 / 写操作）。
 */

import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Drawer, FilterBar, Icon, Notice, Panel, SearchField } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import type { MemoryApi } from '../../api/memory.ts'
import type { KnowledgeApi } from '../../api/knowledge.ts'
import type { KnowledgeFilterKey } from '../../components/memory-stats-model.ts'
import { PanelApiError } from '../../api/transport.ts'
import { MemoryViewerPicker, useMemoryViewer, type MemoryViewerSelection } from '../../components/MemoryViewerPicker.tsx'
import { MemoryStatsBar, useMemoryStatsBarData } from '../../components/MemoryStatsBar.tsx'
import { MEMORY_KIND_LABEL, MEMORY_STATUS_LABEL, memoryKindName, memoryStatusName } from '../../components/memory-labels.ts'
import { MutationPanel } from '../../components/MutationPanel.tsx'
import { RelatedKnowledge } from '../../components/RelatedKnowledge.tsx'

type TimelineItem = {
  readonly memoryId: string
  readonly content: string
  readonly scope: string
  readonly kind?: string
  readonly status: string
  readonly occurredAt: string
  readonly origin?: 'real' | 'simulated'
}
type Bucket = { readonly dayKey: string; readonly items: readonly TimelineItem[] }

type Detail = {
  readonly memoryId: string
  readonly contentFull: string
  readonly scope: string
  readonly kind: string
  readonly status: string
  readonly occurredAt: string
  readonly revision: number
  readonly pinned?: boolean
  readonly evidence?: readonly unknown[]
}

const STATUS_KEYS = Object.keys(MEMORY_STATUS_LABEL) as readonly string[]
const KIND_KEYS = Object.keys(MEMORY_KIND_LABEL) as readonly string[]
const PAGE_LIMIT = 30

/** `2026-11-07T19:10:00+08:00` → `11-07` / `19:10`；取不到返回 `—`。 */
const dayOf = (iso: string): string => (iso.length >= 10 ? iso.slice(5, 10) : '—')
const clockOf = (iso: string): string => (iso.length >= 16 ? iso.slice(11, 16) : '—')

const pct = (part: number, whole: number): string => (whole <= 0 ? '0%' : `${String(Math.max(0, Math.min(100, Math.round((part / whole) * 100))))}%`)

/** 今天锚点（B5）：本地日期的 `MM-DD`。 */
const todayKey = (): string => {
  const now = new Date()
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

export interface MemoryTimelinePageProps {
  readonly api?: MemoryApi
  readonly selection?: MemoryViewerSelection
  /** 32px 细侧栏的三个快捷入口；不传则按钮只作标注（disabled + title 说明）。 */
  readonly onNavigate?: (key: string) => void
  /** 知识库 API（只读）：详情抽屉「相关知识」联想；不传则隐藏。 */
  readonly knowledgeApi?: KnowledgeApi
  /** 相关知识行 / 统计条待升级格点跳知识库。 */
  readonly onOpenKnowledge?: (opts?: { readonly category?: KnowledgeFilterKey; readonly docId?: string }) => void
}

export function MemoryTimelinePage({ api, selection, onNavigate, knowledgeApi, onOpenKnowledge }: MemoryTimelinePageProps) {
  const { viewer, setViewer, scopedApi } = useMemoryViewer(api, selection)
  const [status, setStatus] = useState('')
  const [kind, setKind] = useState('')
  const [text, setText] = useState('')
  /** 服务端 FTS 防抖值（300ms）。 */
  const [debouncedText, setDebouncedText] = useState('')
  const [buckets, setBuckets] = useState<readonly Bucket[]>([])
  const [nextCursor, setNextCursor] = useState<string | undefined>(undefined)
  const [hiddenPrivateCount, setHiddenPrivateCount] = useState(0)
  const [error, setError] = useState<string | undefined>(undefined)
  const [loading, setLoading] = useState(false)
  const [openId, setOpenId] = useState<string | undefined>(undefined)
  const [detail, setDetail] = useState<Detail | undefined>(undefined)
  const loadSequence = useRef(0)
  const today = todayKey()

  useEffect(() => {
    const timer = globalThis.setTimeout(() => setDebouncedText(text.trim()), 300)
    return () => globalThis.clearTimeout(timer)
  }, [text])

  /** 统一筛选（三视图共享同一个 `MemoryQuery` 形状，§10.16）。 */
  const query = useMemo(
    () => ({
      ...(status.length > 0 ? { status: [status] } : {}),
      ...(kind.length > 0 ? { kinds: [kind] } : {}),
      ...(debouncedText.length > 0 ? { text: debouncedText } : {}),
    }),
    [status, kind, debouncedText],
  )

  const load = async (reset: boolean) => {
    if (!scopedApi) return
    const sequence = ++loadSequence.current
    setLoading(true)
    setError(undefined)
    try {
      const page = (await scopedApi.timeline(query, { limit: PAGE_LIMIT, cursor: reset ? undefined : nextCursor })) as {
        items?: readonly Bucket[]
        nextCursor?: string
        hiddenPrivateCount?: number
      }
      if (sequence !== loadSequence.current) return
      const list = page.items ?? []
      setHiddenPrivateCount(page.hiddenPrivateCount ?? 0)
      setBuckets((previous) => {
        if (reset) return list
        const merged = previous.map((bucket) => ({
          dayKey: bucket.dayKey,
          items: [...bucket.items],
        }))
        const byDay = new Map(merged.map((bucket) => [bucket.dayKey, bucket]))
        const seenIds = new Set(merged.flatMap((bucket) => bucket.items.map((item) => item.memoryId)))
        for (const incoming of list) {
          const fresh = incoming.items.filter((item) => {
            if (seenIds.has(item.memoryId)) return false
            seenIds.add(item.memoryId)
            return true
          })
          if (fresh.length === 0) continue
          const target = byDay.get(incoming.dayKey)
          if (target !== undefined) {
            target.items.push(...fresh)
          } else {
            const next = { dayKey: incoming.dayKey, items: [...fresh] }
            byDay.set(incoming.dayKey, next)
            merged.push(next)
          }
        }
        return merged
      })
      setNextCursor(page.nextCursor)
    } catch (cause) {
      if (sequence === loadSequence.current) {
        setError(cause instanceof PanelApiError ? `${cause.code}: ${cause.message}` : String(cause).slice(0, 140))
      }
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }

  useEffect(() => {
    void load(true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scopedApi, query])

  /* 详情抽屉（B5 ④）：与列表页同款 —— 行点开就能看全文与证据。 */
  useEffect(() => {
    if (!scopedApi || !openId) return
    let cancelled = false
    setDetail(undefined)
    void scopedApi
      .get(openId)
      .then((value) => {
        if (!cancelled) setDetail(value as Detail)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [scopedApi, openId])

  /**
   * 时间线是"事件流"不是"记忆流"：**不做状态变迁分组**。
   * 同一条记忆的状态迁移属于「修改记录」，在记忆详情页展示（数据源 changes()/change_log）。
   */
  const days = useMemo(() => buckets.map((bucket) => ({ dayKey: bucket.dayKey, items: bucket.items })), [buckets])

  const totals = useMemo(() => {
    let total = 0
    let real = 0
    let simulated = 0
    for (const day of days) {
      for (const item of day.items) {
        total += 1
        if (item.origin === 'simulated') simulated += 1
        else real += 1
      }
    }
    return { total, real, simulated, days: days.length }
  }, [days])

  /** 展示行：不再硬砍 12 条（B5）——全部铺平，「加载更多」按 nextCursor 续。 */
  const rows = useMemo(() => {
    const flat: { id: string; dayKey: string; item: TimelineItem }[] = []
    for (const day of days) {
      for (const item of day.items) flat.push({ id: `${day.dayKey}-${item.memoryId}-${flat.length}`, dayKey: day.dayKey, item })
    }
    return flat
  }, [days])

  const hiddenRatio = pct(hiddenPrivateCount, totals.total + hiddenPrivateCount)
  const realRatio = pct(totals.real, Math.max(1, totals.total))
  const simRatio = pct(totals.simulated, Math.max(1, totals.total))

  /** 左栏 4 组「标签 + 值」（概念稿 C 的左上四连块）。 */
  const blocks = [
    { id: 'total', tone: 'blue' as const, icon: 'memory' as const, label: '条目总数', value: `${String(totals.total)} 条` },
    { id: 'days', tone: 'green' as const, icon: 'calendar' as const, label: '涉及天数', value: `${String(totals.days)} 天` },
    { id: 'real', tone: 'amber' as const, icon: 'overview' as const, label: '现实事件', value: `${String(totals.real)} 条` },
    { id: 'sim', tone: 'violet' as const, icon: 'graph' as const, label: '角色世界', value: `${String(totals.simulated)} 条` },
  ]

  const rail: readonly { key: string; label: string; icon: 'memory' | 'graph' | 'security' }[] = [
    { key: 'memory-list', label: '记忆列表', icon: 'memory' },
    { key: 'memory-graph', label: '关系图', icon: 'graph' },
    { key: 'security-diagnostics', label: '安全诊断', icon: 'security' },
  ]

  const statsBar = useMemoryStatsBarData({ memoryApi: scopedApi, knowledgeApi })

  return (
    <PageShell
      title="记忆时间线"
      purpose="沿时间回望共同走过的日子。"
      dataSource="MemoryQueryService.timeline"
      ready={api !== undefined}
    >
      <MemoryViewerPicker api={api} viewer={viewer} onChange={setViewer} />
      <MemoryStatsBar
        memStats={statsBar.memStats}
        kbStats={statsBar.kbStats}
        loading={statsBar.loading}
        onOpenKnowledge={onOpenKnowledge}
      />

      {/* ── 筛选（B5 ①）：状态/类型 chips + 服务端 FTS 搜索 ───────────────── */}
      <div className="dshc-row">
        <SearchField label="搜索时间线" value={text} onChange={setText} placeholder="搜索正文（服务端全文检索）…" loading={loading} empty={rows.length === 0 && !loading} />
      </div>
      <FilterBar
        chips={[
          { key: 'status-all', label: '全部状态', pressed: status.length === 0 },
          ...STATUS_KEYS.map((value) => ({
            key: `status:${value}`,
            label: memoryStatusName(value),
            pressed: status === value,
          })),
        ]}
        onToggle={(key) => {
          if (key === 'status-all') setStatus('')
          else if (key.startsWith('status:')) setStatus((current) => (current === key.slice(7) ? '' : key.slice(7)))
        }}
        onClear={() => {
          setStatus('')
          setKind('')
          setText('')
        }}
      />
      <FilterBar
        chips={[
          { key: 'kind-all', label: '全部类型', pressed: kind.length === 0 },
          ...KIND_KEYS.map((value) => ({
            key: `kind:${value}`,
            label: memoryKindName(value),
            pressed: kind === value,
          })),
        ]}
        onToggle={(key) => {
          if (key === 'kind-all') setKind('')
          else if (key.startsWith('kind:')) setKind((current) => (current === key.slice(5) ? '' : key.slice(5)))
        }}
        onClear={() => setKind('')}
      />

      <div className="dshc-page">
        <div className="dshc-cols dshc-cols--reading">
          {/* 左栏：4 组标签+值 + 底部进度卡（概念稿 C 的左栏） */}
          <div className="dshc-cols__aside" aria-label="时间线摘要">
            <div className="dshc-kvblocks">
              {blocks.map((block) => (
                <article key={block.id} className="dshc-tile" data-tone={block.tone}>
                  <span className="dshc-tile__lead" aria-hidden="true">
                    <Icon name={block.icon} />
                  </span>
                  <div className="dshc-tile__body">
                    <p className="dshc-tile__label">{block.label}</p>
                    <p className="dshc-tile__value">{block.value}</p>
                  </div>
                  <span className="dshc-tile__enddot" aria-hidden="true" />
                </article>
              ))}
            </div>

            <article className="dshc-tile dshc-tile--plain dshc-progress" data-tone="blue">
              <div className="dshc-tile__body">
                <p className="dshc-tile__label">
                  <span className="dshc-tile__pindot" aria-hidden="true" />
                  私密隐藏占比
                  <span className="dshc-tile__enddot" aria-hidden="true" />
                </p>
                <div className="dshc-progress__bar" role="img" aria-label={`私密隐藏 ${String(hiddenPrivateCount)} 条，占 ${hiddenRatio}`}>
                  <span className="dshc-progress__fill" style={{ width: hiddenRatio }} />
                </div>
                <ul className="dshc-progress__rows">
                  <li className="dshc-progress__row" data-tone="amber">
                    <span>现实事件 {String(totals.real)}</span>
                    <span className="dshc-progress__mini" aria-hidden="true">
                      <span style={{ width: realRatio }} />
                    </span>
                  </li>
                  <li className="dshc-progress__row" data-tone="violet">
                    <span>角色世界 {String(totals.simulated)}</span>
                    <span className="dshc-progress__mini" aria-hidden="true">
                      <span style={{ width: simRatio }} />
                    </span>
                  </li>
                  <li className="dshc-progress__row" data-tone="muted">
                    <span>私密隐藏 {String(hiddenPrivateCount)}</span>
                    <span className="dshc-progress__mini" aria-hidden="true">
                      <span style={{ width: hiddenRatio }} />
                    </span>
                  </li>
                </ul>
              </div>
            </article>
          </div>

          {/* 右栏：竖向时间轴，圆点 + 时间条 + 两行正文，拉满整个右栏高度 */}
          <section className="dshc-surface" aria-labelledby="dshc-mt-axis-title">
            <header className="dshc-surface__head">
              <h3 className="dshc-surface__title" id="dshc-mt-axis-title">
                最近的时间线
              </h3>
              <p className="dshc-surface__meta">
                {loading && rows.length === 0 ? '正在加载…' : totals.total === 0
                  ? '暂无条目'
                  : `显示 ${String(rows.length)} 条 · ${String(totals.days)} 天${nextCursor !== undefined ? ' · 还有更多' : ''}${hiddenPrivateCount > 0 ? ` · 另有 ${String(hiddenPrivateCount)} 条私聊记忆按隐私设计不显示` : ''}`}
              </p>
            </header>

            {error !== undefined ? (
              <Notice kind="danger" variant="inline" title="时间线读取失败">
                {error}
              </Notice>
            ) : loading && rows.length === 0 ? (
              <p className="dshc-read__meta" role="status">正在加载时间线…</p>
            ) : rows.length === 0 ? (
              <div className="dshc-empty" role="status">
                <EmptyArt id="memory-timeline" />
                {viewer === undefined ? '公共时间线暂无记忆。可在上方选择联系人或群。' : '当前筛选下暂无时间线记忆——可清空筛选或换一类看看。'}
                {hiddenPrivateCount > 0 ? (
                  <p className="dshc-tile__meta">当前范围隐藏了 {String(hiddenPrivateCount)} 条私聊记忆。</p>
                ) : null}
              </div>
            ) : (
              <>
                <ol className="dshc-axis dshc-axis--reading" aria-labelledby="dshc-mt-axis-title">
                  {rows.map(({ id, dayKey, item }) => {
                    const simulated = item.origin === 'simulated'
                    const isToday = dayKey.length >= 10 && dayKey.slice(5, 10) === today
                    return (
                      <li key={id} className="dshc-axis__row" data-tone={simulated ? 'violet' : 'green'}>
                        <span className="dshc-axis__dot" aria-hidden="true" />
                        <time className="dshc-axis__time" dateTime={item.occurredAt.length > 0 ? item.occurredAt : undefined}>
                          {isToday ? '今天' : dayKey.length >= 10 ? dayKey.slice(5, 10) : dayOf(item.occurredAt)}
                        </time>
                        <div className="dshc-axis__body">
                          {/*
                            * 行可点（B5 ④）：点开与列表页同款的详情抽屉。
                            * 整块做成 button 会把两行正文都卷进焦点环，这里只让
                            * 标题行可点 + 整行 cursor 提示。
                            */}
                          <p className="dshc-axis__title">
                            <button
                              type="button"
                              className="dshc-axis__open dshc-interactive"
                              onClick={() => setOpenId(item.memoryId)}
                              title="打开这条记忆的详情"
                            >
                              {item.content}
                            </button>
                          </p>
                          <p className="dshc-axis__meta">
                            <span className={`dshc-dot dshc-dot--${simulated ? 'sim' : 'real'}`} aria-hidden="true" />
                            <span>{simulated ? '角色世界经历（模拟）' : '现实事件'}</span>
                            <span>· {clockOf(item.occurredAt)}</span>
                            <span>· {item.scope}</span>
                            {/* 类型徽章（B5 ③）：九类共享文案，不再裸显枚举名 */}
                            <span className="dshc-badge dshc-badge--empty">{memoryKindName(item.kind)}</span>
                            <span className={`dshc-badge dshc-badge--${item.status === 'active' ? 'ready' : 'empty'}`}>
                              {memoryStatusName(item.status)}
                            </span>
                          </p>
                        </div>
                      </li>
                    )
                  })}
                </ol>
                {/*
                  * 分页（B5 ②）：去掉 MAX_ROWS=12 硬砍，按服务端 nextCursor 续拉。
                  */}
                <div className="dshc-row" style={{ padding: 'var(--dshc-s-4)' }}>
                  {nextCursor === undefined ? (
                    <span className="dshc-read__meta">到底了——更早的经历会随着对话继续记下来。</span>
                  ) : (
                    <Button variant="secondary" size="sm" loading={loading} onClick={() => void load(false)}>
                      加载更多
                    </Button>
                  )}
                </div>
              </>
            )}
          </section>

          {/* 最右 32px 细侧栏：3 个图标按钮竖排（概念稿 C 的最右那一条） */}
          <nav className="dshc-minirail" aria-label="时间线快捷入口">
            {rail.map((entry) => (
              <Button
                key={entry.key}
                variant="icon"
                label={entry.label}
                disabled={onNavigate === undefined}
                title={onNavigate === undefined ? `${entry.label}（当前页不可跳转）` : entry.label}
                onClick={() => onNavigate?.(entry.key)}
              >
                <Icon name={entry.icon} />
              </Button>
            ))}
          </nav>
        </div>
      </div>

      {/* 详情抽屉（B5 ④）：时间线行点开同款详情 */}
      <Drawer open={openId !== undefined} title="记忆详情" onClose={() => setOpenId(undefined)} state={detail ? undefined : 'loading'} emptyText="该记忆没有详情">
        {detail ? (
          <div className="dshc-stack">
            <p className="dshc-read__body">{detail.contentFull.length > 0 ? detail.contentFull : '（这条记忆没有正文：已清空或从未写入）'}</p>
            <dl className="dshc-read__meta">
              <div>分区：{detail.scope}</div>
              <div>类型：{memoryKindName(detail.kind)}</div>
              <div>状态：{memoryStatusName(detail.status)}</div>
              <div>修订号：{String(detail.revision)}</div>
              <div>发生时间：{detail.occurredAt}</div>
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
            {knowledgeApi === undefined ? null : (
              <RelatedKnowledge knowledgeApi={knowledgeApi} text={detail.contentFull} onOpenKnowledge={onOpenKnowledge} />
            )}
            <MutationPanel
              api={scopedApi}
              memoryId={detail.memoryId}
              revision={detail.revision}
              query={query}
              currentContent={detail.contentFull}
              onMutated={() => void load(true)}
              onOpenDiagnostics={onNavigate === undefined ? undefined : () => onNavigate('security-diagnostics')}
            />
          </div>
        ) : null}
      </Drawer>
    </PageShell>
  )
}
