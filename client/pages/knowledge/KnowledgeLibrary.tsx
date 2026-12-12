import { useEffect, useMemo, useRef, useState } from 'react'
import type {
  KnowledgeApi,
  KnowledgeChunkPage,
  KnowledgeDoc,
  KnowledgeFilterKey,
} from '../../api/knowledge.ts'
import {
  ADDED_BY_LABEL,
  KNOWLEDGE_CATEGORY_LABEL,
  categoryLabelOf,
  clampPercent,
  effectiveCategory,
  formatCharCount,
  formatMoment,
  formatRecallAgo,
  isUpgradeableVideoDoc,
  memoryStrengthTone,
  summaryBadgeOf,
} from '../../api/knowledge.ts'
import type { MemoryApi } from '../../api/memory.ts'
import { Button, Icon, Input, Notice, Panel } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { PanelApiError } from '../../api/transport.ts'
/*
 * 干净摘要预览（B2 ③）：`cleanChunkText` 是 host/client 共用的**纯函数**
 * （`src/core/knowledge/knowledge-display.ts`，无任何 import，可安全进 client bundle）。
 * 剥掉 `<web>` 围栏与「外部公开资料」声明行，把字段/总结/要点分桶展示。
 */
import { cleanChunkText } from '../../../src/core/knowledge/knowledge-display.ts'

const TIER = { world: '世界常识', skill: '手艺知识', misc: '参考资料' } as const
const PAGE_SIZE = 20

/** 全文一次读多少字（服务端上限 24000；6000 大约是一屏半，首屏不会卡）。 */
const FULLTEXT_PAGE = 6000

/** chip 固定顺序（`学习笔记` 只在有货时插在 manual 前，避免常年空 chip）。 */
const CATEGORY_CHIP_ORDER: readonly KnowledgeFilterKey[] = ['video', 'article', 'research', 'novel', 'manual']

/** 按类别 chip 过滤后的空态文案（「这一类还没有内容」要说清怎么攒出内容来）。 */
const CATEGORY_EMPTY_HINT: Readonly<Record<KnowledgeFilterKey, string>> = {
  all: '知识库还是空的——导入一份资料，或让她看个 B 站视频、读篇小说，她会自己记下来。',
  video: '这一类还没有内容——看个 B 站视频，她会自己记下来。',
  article: '这一类还没有内容——逛过的知乎/资讯页会归到这里。',
  research: '这一类还没有内容——她主动检索过的资料会归到这里。',
  novel: '这一类还没有内容——读一章小说，她会自己记下来。',
  note: '这一类还没有内容——学习笔记会归到这里。',
  manual: '这一类还没有内容——手动上传一份文档就出现在这里。',
  upgradeable: '没有等待升级的视频总结——已有的视频总结都是完整版。',
}

/** 清洗段的中文标注（字段 / 核心总结 / 核心要点）。 */
const SEGMENT_KIND_LABEL: Readonly<Record<'fields' | 'summary' | 'points', string>> = {
  fields: '资料字段',
  summary: '核心总结',
  points: '核心要点',
}

interface LibraryProps {
  readonly api: KnowledgeApi
  readonly docs: readonly KnowledgeDoc[]
  /*
   * `enabledCount` / `totalChunks` 曾经只喂给那条被删掉的概览 `dl`；
   * 现在这两个数只在页级 KPI 条出现一次，所以这里不再收 —— 传进来也只会
   * 让人以为本页还有一个统计位。
   */
  readonly loading: boolean
  readonly loadFailed: boolean
  readonly busy: boolean
  readonly selectedId: string | null
  readonly onSelect: (docId: string) => void
  readonly onImport: () => void
  readonly onToggle: (doc: KnowledgeDoc) => Promise<void>
  readonly onRemove: (doc: KnowledgeDoc) => Promise<void>
  /** v2（B2/B9）新增，全部可选： */
  /** 预选类别 chip（含「待升级」）；统计条点跳时由父页驱动。 */
  readonly initialCategory?: KnowledgeFilterKey
  /** 同值重复预选的信号量（父页点跳两次同一类别时靠它重播）。 */
  readonly categoryNonce?: number
  /** 相关记忆只读联想（B9 知识→记忆）：传了才渲染该区块。 */
  readonly memoryApi?: MemoryApi
  /** 相关记忆行点击跳记忆列表；不传则只展示不可点。 */
  readonly onOpenMemory?: () => void
  /** 重总结成功后通知父页刷新 docs（拿到新质量档与徽章）。 */
  readonly onResummarized?: (docId: string) => void
}

/* ── 干净摘要预览 ─────────────────────────────────────────────────────────── */

/** 一段原文的「干净版 + 原文排障版」。 */
function CleanChunkView({ text, heading, charCount, defaultOpen }: {
  readonly text: string
  readonly heading: string
  readonly charCount: number
  readonly defaultOpen: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const segments = useMemo(() => cleanChunkText(text), [text])
  return (
    <li className="dshc-kb-hit">
      <div className="dshc-kb-hit__head">
        <button
          type="button"
          className="dshc-kb-hit__where dshc-interactive"
          aria-expanded={open}
          onClick={() => setOpen((value) => !value)}
          title={open ? '收起这段摘要' : '展开这段摘要'}
        >
          {open ? '▾' : '▸'} {heading}
        </button>
        <span className="dshc-read__meta">{String(charCount)} 字</span>
      </div>
      {open ? (
        segments.length === 0 ? (
          <p className="dshc-read__meta">这一段只有围栏与声明，没有可展示的正文。</p>
        ) : (
          <div className="dshc-kb-clean">
            {segments.map((segment, index) => (
              <div key={`${segment.kind}-${String(index)}`} className="dshc-kb-clean__block" data-kind={segment.kind}>
                <p className="dshc-kb-clean__kind">{SEGMENT_KIND_LABEL[segment.kind]}</p>
                <p className="dshc-kb-clean__body">{segment.body}</p>
              </div>
            ))}
          </div>
        )
      ) : null}
      {/*
        * 原文排障视图（B2 ③）：默认折叠。干净版是给「读」的，原文是给
        * 「查」的（切段是否丢字、围栏是否配对），两层不要混在一处。
        */}
      <details className="dshc-kb-chunks dshc-kb-chunks--raw">
        <summary>查看原始分段</summary>
        <p className="dshc-kb-hit__text">{text}</p>
      </details>
    </li>
  )
}

function ChunkBrowser({ api, docId, fullTextOpen, onToggleFullText }: {
  readonly api: KnowledgeApi
  readonly docId: string
  readonly fullTextOpen: boolean
  readonly onToggleFullText: () => void
}) {
  const [offset, setOffset] = useState(0)
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<{ readonly offset: number; readonly page?: KnowledgeChunkPage; readonly error?: string } | undefined>(undefined)
  const [expanded, setExpanded] = useState(true)

  useEffect(() => {
    if (!expanded) return
    let active = true
    void api.chunks(docId, offset, PAGE_SIZE).then(
      (page) => { if (active) setResult({ offset, page }) },
      (error: unknown) => { if (active) setResult({ offset, error: error instanceof Error ? error.message : String(error) }) },
    )
    return () => { active = false }
  }, [api, docId, offset, attempt, expanded])

  const current = result?.offset === offset ? result : undefined
  const page = current?.page

  return (
    <details className="dshc-kb-chunks" open={expanded} onToggle={(event) => setExpanded(event.currentTarget.open)}>
      <summary>摘要预览（干净版）</summary>
      {/*
        * 「查看全文」贴在摘要预览旁边：两个按钮问的是同一件事——
        * 「她到底看到了什么」，只是一个看分块后的摘要、一个看未经加工的原文。
        * 放在折叠体外面，收起分段时按钮仍然可点。
        */}
      <div className="dshc-kb-chunks__tools">
        <Button size="sm" variant={fullTextOpen ? 'secondary' : 'ghost'} aria-expanded={fullTextOpen} onClick={onToggleFullText}>
          {fullTextOpen ? '收起全文' : '查看全文'}
        </Button>
      </div>
      {!expanded ? null : current === undefined ? <p className="dshc-read__meta" role="status">正在读取分段…</p>
        : current.error !== undefined ? (
          <Notice kind="danger">
            {current.error}{' '}
            <Button size="sm" variant="ghost" onClick={() => { setResult(undefined); setAttempt((value) => value + 1) }}>重试</Button>
          </Notice>
        ) : page === undefined || page.chunks.length === 0 ? (
          <p className="dshc-read__meta">暂无可预览分段。</p>
        ) : (
          <>
            <ol className="dshc-kb-hits" start={offset + 1}>
              {page.chunks.map((chunk, index) => (
                <CleanChunkView
                  key={chunk.chunkId}
                  text={chunk.text}
                  heading={chunk.headingPath.join(' › ') || `第 ${String(chunk.ordinal + 1)} 段`}
                  charCount={chunk.charCount}
                  defaultOpen={index === 0 && offset === 0}
                />
              ))}
            </ol>
            {page.total > PAGE_SIZE ? (
              <div className="dshc-kb-pagination">
                <span className="dshc-read__meta" role="status">{String(offset + 1)}–{String(offset + page.chunks.length)} / {String(page.total)} 段</span>
                <Button size="sm" variant="ghost" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>上一页</Button>
                <Button size="sm" variant="ghost" disabled={offset + PAGE_SIZE >= page.total} onClick={() => setOffset(offset + PAGE_SIZE)}>下一页</Button>
              </div>
            ) : null}
          </>
        )}
    </details>
  )
}

/* ── 全文与记忆热度（m115）──────────────────────────────────────────────── */

/**
 * 全文状态徽章：存了原文就报字数，没存就**明说**只有分块摘要。
 *
 * 这一格存在的意义是让「点开全文能不能看到真原文」在点之前就有答案 ——
 * `hasFullText` 缺省（老后端/老库）按"没有"处理，不拿 `fullTextChars` 单独冒充。
 */
function FullTextBadge({ doc }: { readonly doc: KnowledgeDoc }) {
  return doc.hasFullText === true ? (
    <span className="dshc-badge dshc-badge--ok" title="已存完整原文，查看全文可读原样内容">
      全文已存 · {formatCharCount(doc.fullTextChars)}
    </span>
  ) : (
    <span className="dshc-badge dshc-badge--muted" title="没有落盘原文，全文由分段拼回">
      仅分块摘要
    </span>
  )
}

/* ── 记忆热度条（m115）───────────────────────────────────────────────────── */

/**
 * 卡片上的紧凑强度条：一个进度条 + 一行「记忆强度 N% · 回忆 N 次 · 最近回想 …」。
 *
 * 为什么值得占一行：`memoryStrength` 会随时间衰减、被召回后回升，是这份资料
 * 「在她还记不记得」的唯一直接读数。颜色只是第二通道 —— 旁边永远有百分比数字，
 * 所以低档的浅色不影响可读性。
 */
function MemoryStrengthBar({ doc }: { readonly doc: KnowledgeDoc }) {
  const strength = clampPercent(doc.memoryStrength)
  const tone = memoryStrengthTone(doc.memoryStrength)
  const recallCount = doc.recallCount ?? 0
  const ago = formatRecallAgo(doc.lastRecalledAt)
  return (
    <div className="dshc-kb-strength" data-tone={tone}>
      <div
        className="dshc-kb-strength__track"
        role="img"
        aria-label={`记忆强度 ${String(strength)}%：回忆 ${String(recallCount)} 次${ago === undefined ? '' : `，最近回想 ${ago}`}`}
      >
        <span
          className="dshc-kb-strength__fill"
          style={{ inlineSize: `${String(strength)}%` }}
          data-zero={strength === 0 ? '' : undefined}
        />
      </div>
      <p className="dshc-kb-strength__label">
        <span className="dshc-kb-strength__pct">记忆强度 {String(strength)}%</span>
        <span aria-hidden="true"> · </span>
        <span>回忆 {String(recallCount)} 次</span>
        {ago === undefined ? null : (
          <>
            <span aria-hidden="true"> · </span>
            <span className="dshc-kb-strength__when">最近回想 {ago}</span>
          </>
        )}
      </p>
    </div>
  )
}

/* ── 全文阅读器（m115）───────────────────────────────────────────────────── */

type FullTextState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading'; readonly appending: boolean }
  | {
      readonly phase: 'ok'
      /** 已加载的连续内容（翻页只在尾部追加，不重排 —— 滚动位置不会跳）。 */
      readonly content: string
      readonly totalChars: number
      readonly hasFullText: boolean
      readonly truncated: boolean
      readonly matchedExcerpts?: readonly string[]
    }
  | { readonly phase: 'error'; readonly message: string }

/**
 * 「查看全文」：首屏读 `FULLTEXT_PAGE` 字，尾部「继续加载」把后面一截**接上去**。
 *
 * 三个容易出错的点，都在这一个组件里收住：
 *   1. 翻页用 `offset + content.length` 推进，**不用服务端回显的 offset**（它夹过值，未必等于我们想要的起点）；
 *   2. 关键词模式下 `content` 是若干摘录的拼接，不是连续切片 —— 此时 `truncated` 没有意义，
 *      所以查找模式一律不出「继续加载」，退出查找时**重读首屏**而不是接着拼，否则正文会串行错乱；
 *   3. 旧库没有落盘原文，服务端用分段拼回正文，顺序与完整性都不保证 —— 徽章明说「旧版分块回退」。
 */
function FullTextViewer({ api, doc, onClose }: {
  readonly api: KnowledgeApi
  readonly doc: KnowledgeDoc
  readonly onClose: () => void
}) {
  const [state, setState] = useState<FullTextState>({ phase: 'idle' })
  const [draft, setDraft] = useState('')
  const [attempt, setAttempt] = useState(0)
  /*
   * 过期响应守卫：收起全文 / 换文档 / 连续点两次查找，都可能让前一个请求后到。
   * 用一个自增序号代替 AbortController —— `call()` 走 IPC 时不可中断，只能丢弃结果。
   */
  const requestSeq = useRef(0)
  useEffect(() => () => { requestSeq.current += 1 }, [])

  /*
   * 当前生效的关键词单独存：不能从 `state` 里读 —— 加载中 `state` 不是 `ok`，
   * 而这时正好要靠它决定「正在检索全文…」还是「正在加载后续内容…」的措辞。
   */
  const [activeQuery, setActiveQuery] = useState<string | undefined>(undefined)

  /** 统一的取数入口：`query` 有值走检索，`appendTo` 有值走追加，否则重读首屏。 */
  const request = (options: { readonly query?: string; readonly appendTo?: string }): void => {
    const seq = ++requestSeq.current
    const base = options.appendTo
    const query = options.query
    setActiveQuery(query)
    setState({ phase: 'loading', appending: base !== undefined })
    void api.fulltext(doc.docId, {
      offset: base === undefined ? 0 : base.length,
      limit: FULLTEXT_PAGE,
      ...(query === undefined ? {} : { query }),
    }).then(
      (page) => {
        if (seq !== requestSeq.current) return
        setState({
          phase: 'ok',
          // 追加时两截直接接上：原文里本来就没有分隔符
          content: base === undefined || page.content.length === 0 ? page.content : base + page.content,
          totalChars: page.totalChars,
          hasFullText: page.hasFullText,
          truncated: page.truncated,
          ...(page.matchedExcerpts === undefined ? {} : { matchedExcerpts: page.matchedExcerpts }),
        })
      },
      (error: unknown) => {
        if (seq !== requestSeq.current) return
        setState({ phase: 'error', message: error instanceof Error ? error.message : String(error) })
      },
    )
  }

  useEffect(() => {
    request({})
    // 只在换文档/重试时重读首屏。`request` 是渲染期闭包，捕获的 api/docId/seq 都是本次的，
    // 放进依赖列表只会让它每次渲染重跑，反而变成死循环。
  }, [api, doc.docId, attempt])

  const loadMore = (): void => {
    if (state.phase !== 'ok' || !state.truncated) return
    request({ appendTo: state.content })
  }

  const runSearch = (): void => {
    const query = draft.trim()
    if (query !== '') request({ query })
  }

  const reset = (): void => {
    setDraft('')
    // 退出检索要**重读首屏**而不是接着拼：检索模式下 content 是摘录拼接，不是连续切片
    if (activeQuery !== undefined) setAttempt((value) => value + 1)
  }

  const searchMode = activeQuery !== undefined
  const excerpts = state.phase === 'ok' ? state.matchedExcerpts : undefined
  const badge = state.phase === 'ok' ? (state.hasFullText ? '完整原文' : '旧版分块回退') : undefined

  return (
    <section className="dshc-kb-fulltext" aria-label={`《${doc.title}》全文`}>
      <div className="dshc-kb-fulltext__head">
        <span className={`dshc-badge ${state.phase === 'ok' && !state.hasFullText ? 'dshc-badge--warn' : 'dshc-badge--ok'}`}>
          {badge ?? '读取中…'}
        </span>
        {state.phase === 'ok' ? (
          <span className="dshc-read__meta">
            全文 {formatCharCount(state.totalChars)}
            {searchMode ? ` · 关键词「${activeQuery}」` : ` · 已载入 ${formatCharCount(state.content.length)}`}
          </span>
        ) : null}
        <span className="dshc-kb-fulltext__spacer" />
        <Button size="sm" variant="ghost" onClick={onClose}>收起全文</Button>
      </div>

      <div className="dshc-kb-fulltext__search">
        <Input
          type="search"
          placeholder="在全文中检索关键词…"
          aria-label="在全文中检索关键词"
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') runSearch() }}
        />
        <Button size="sm" disabled={draft.trim() === '' || state.phase === 'loading'} onClick={runSearch}>查找</Button>
        <Button size="sm" variant="ghost" disabled={!searchMode && draft === ''} onClick={reset}>重置</Button>
      </div>

      {state.phase === 'error' ? (
        <Notice kind="danger">
          {state.message}{' '}
          <Button size="sm" variant="ghost" onClick={() => setAttempt((value) => value + 1)}>重试</Button>
        </Notice>
      ) : state.phase === 'loading' ? (
        <p className="dshc-read__meta" role="status">
          {state.appending ? '正在加载后续内容…' : searchMode ? '正在检索全文…' : '正在读取全文…'}
        </p>
      ) : state.phase === 'ok' ? (
        searchMode ? (
          excerpts === undefined || excerpts.length === 0 ? (
            <p className="dshc-read__meta" role="status">全文里没有找到「{activeQuery}」。</p>
          ) : (
            <>
              <p className="dshc-read__meta" role="status">命中 {String(excerpts.length)} 处片段（每段前后带上下文）。</p>
              <ol className="dshc-kb-fulltext__excerpts">
                {excerpts.map((excerpt, index) => (
                  <li key={`excerpt-${String(index)}`} className="dshc-kb-fulltext__excerpt">
                    <span className="dshc-kb-fulltext__no">片段 {String(index + 1)}</span>
                    <p className="dshc-kb-fulltext__body">{excerpt}</p>
                  </li>
                ))}
              </ol>
            </>
          )
        ) : state.content.trim() === '' ? (
          <p className="dshc-read__meta">这份资料没有可显示的正文。</p>
        ) : (
          <>
            <div className="dshc-kb-fulltext__body-wrap">
              <p className="dshc-kb-fulltext__body">{state.content}</p>
            </div>
            {state.truncated ? (
              <div className="dshc-kb-fulltext__foot">
                <span className="dshc-read__meta" role="status">
                  已载入 {formatCharCount(state.content.length)} / {formatCharCount(state.totalChars)}
                </span>
                <Button size="sm" variant="ghost" onClick={loadMore}>继续加载后续内容</Button>
              </div>
            ) : (
              <p className="dshc-read__meta" role="status">已到全文末尾（共 {formatCharCount(state.totalChars)}）。</p>
            )}
          </>
        )
      ) : null}
    </section>
  )
}

/* ── 相关记忆（B9 知识 → 记忆）──────────────────────────────────────────── */

function RelatedMemories({ memoryApi, doc, onOpenMemory }: {
  readonly memoryApi: MemoryApi
  readonly doc: KnowledgeDoc
  readonly onOpenMemory?: () => void
}) {
  const [items, setItems] = useState<readonly { memoryId: string; content: string; status?: string }[] | undefined>(undefined)

  /*
   * 只读联想：拿标题做一次 FTS。失败静默 —— 这个区块是"锦上添花"，
   * 拿不到记忆服务（老宿主/权限不足）不该在知识库里报错。
   */
  useEffect(() => {
    let cancelled = false
    const title = doc.title.trim()
    if (title.length === 0) {
      setItems([])
      return undefined
    }
    void memoryApi
      .list({ text: title }, { limit: 5 })
      .then((raw) => {
        if (cancelled) return
        const payload = raw as { items?: readonly unknown[] } | undefined
        setItems((payload?.items ?? []).flatMap((item) => {
          const record = typeof item === 'object' && item !== null ? (item as Record<string, unknown>) : {}
          const memoryId = typeof record['memoryId'] === 'string' ? record['memoryId'] : undefined
          const content = typeof record['content'] === 'string' ? record['content'] : undefined
          if (memoryId === undefined || content === undefined) return []
          return [{ memoryId, content, ...(typeof record['status'] === 'string' ? { status: record['status'] } : {}) }]
        }))
      })
      .catch(() => {
        if (!cancelled) setItems([])
      })
    return () => {
      cancelled = true
    }
  }, [memoryApi, doc.title])

  return (
    <Panel title="相关记忆" variant="plain" subtitle={items === undefined ? '查找中…' : items.length > 0 ? `${String(items.length)} 条` : '无'}>
      {items === undefined ? (
        <p className="dshc-read__meta" role="status">正在检索相关记忆…</p>
      ) : items.length === 0 ? (
        <p className="dshc-read__meta">没有与《{doc.title}》相关的记忆——她还没在对话里提起这份资料。</p>
      ) : (
        <ul className="dshc-kb-related">
          {items.map((item) => (
            <li key={item.memoryId} className="dshc-kb-related__item">
              {onOpenMemory === undefined ? (
                <span className="dshc-kb-related__link" aria-disabled="true">{item.content}</span>
              ) : (
                <button type="button" className="dshc-kb-related__link" onClick={onOpenMemory}>{item.content}</button>
              )}
            </li>
          ))}
          {onOpenMemory === undefined ? null : (
            <li className="dshc-kb-related__item">
              <button type="button" className="dshc-kb-related__link" onClick={onOpenMemory}>去记忆列表查看 →</button>
            </li>
          )}
        </ul>
      )}
    </Panel>
  )
}

/* ── 重新总结 / 升级（A6 → B2 ④）──────────────────────────────────────────── */

type ResummarizeState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'loading' }
  | { readonly phase: 'ok'; readonly modeLabel: string }
  | { readonly phase: 'error'; readonly message: string; readonly rateLimited?: boolean }

function ResummarizeAction({ api, doc, onDone }: {
  readonly api: KnowledgeApi
  readonly doc: KnowledgeDoc
  readonly onDone: (docId: string) => void
}) {
  const [state, setState] = useState<ResummarizeState>({ phase: 'idle' })

  /*
   * 只给**可升级的视频文档**渲染按钮（fallback 摘录 / 观看记录）；
   * 非视频文档完全不渲染 —— 不放一个永远 disabled 的按钮当噪声。
   */
  if (!isUpgradeableVideoDoc(doc)) return null

  const run = async (): Promise<void> => {
    if (state.phase === 'loading') return
    setState({ phase: 'loading' })
    try {
      const result = await api.resummarize(doc.docId)
      setState({ phase: 'ok', modeLabel: result.modeLabel ?? result.summaryQuality ?? '新版总结' })
      onDone(doc.docId)
    } catch (cause) {
      const rateLimited = cause instanceof PanelApiError && cause.code === 'RATE_LIMITED'
      setState({
        phase: 'error',
        message: cause instanceof PanelApiError ? cause.message : String(cause),
        ...(rateLimited ? { rateLimited: true } : {}),
      })
    }
  }

  return (
    <div className="dshc-stack">
      <div className="dshc-kb-document__actions">
        <Button variant="primary" size="sm" loading={state.phase === 'loading'} onClick={() => void run()}>
          重新总结 / 升级
        </Button>
        <span className="dshc-read__meta">
          {doc.summaryQuality === 'fallback' ? '当前是降级摘录' : '还没有完整总结'}
          {doc.bvid !== undefined ? ` · ${doc.bvid}` : ''} · 会重新取字幕并生成完整总结（最长约 3 分钟）
        </span>
      </div>
      {state.phase === 'ok' ? (
        <Notice kind="success" variant="inline" title="已升级">
          已升级为「{state.modeLabel}」——{doc.title}的总结质量与检索权重同步更新，召回热度保留。
        </Notice>
      ) : null}
      {state.phase === 'error' ? (
        <Notice kind={state.rateLimited === true ? 'warn' : 'danger'} variant="inline" title={state.rateLimited === true ? '稍后再试' : '升级失败'}>
          {state.rateLimited === true ? `${state.message}（刚失败过的文档有约 30 分钟冷却）` : state.message}
        </Notice>
      ) : null}
    </div>
  )
}

/* ── 文档详情 ─────────────────────────────────────────────────────────────── */

function DocumentDetails({ api, doc, busy, onToggle, onRemove, memoryApi, onOpenMemory, onResummarized }: {
  readonly api: KnowledgeApi
  readonly doc: KnowledgeDoc
  readonly busy: boolean
  readonly onToggle: LibraryProps['onToggle']
  readonly onRemove: LibraryProps['onRemove']
  readonly memoryApi?: MemoryApi
  readonly onOpenMemory?: () => void
  readonly onResummarized?: (docId: string) => void
}) {
  const [confirming, setConfirming] = useState(false)
  const [fullTextOpen, setFullTextOpen] = useState(false)
  const date = new Date(doc.addedAt)
  const quality = summaryBadgeOf(doc)
  const recallHot = doc.recallCount !== undefined && doc.recallCount > 0
  return (
    <Panel title={doc.title} variant="glass">
      {/*
        * 详情栏分三段，段内紧凑、段间留白（`.dshc-kb-document__block`）：
        *   ① 身份：状态 / 类别徽章一行 + 记忆强度
        *   ② 事实：来源、分段、导入时间等键值网格
        *   ③ 内容：重新总结、全文阅读器、分段浏览、相关记忆、操作按钮
        * 原来七块平铺、同一间距，标题和正文看着一样重；现在靠段间距拉开层级。
        */}
      <div className="dshc-kb-document">
        <section className="dshc-kb-document__block">
          <div className="dshc-kb-document__tags">
            <span className="dshc-kb-status" data-enabled={doc.enabled}>{doc.enabled ? '已启用' : '已停用'}</span>
            {/* tier 颜色编码（B2 ②）：world 描边强档 / skill 红系弱档 / misc 静音 */}
            <span className={`dshc-badge dshc-kb-tier--${doc.tier ?? 'misc'}`}>{TIER[doc.tier ?? 'misc']}</span>
            <span className="dshc-badge dshc-badge--empty">{categoryLabelOf(doc)}</span>
            {quality === undefined ? null : <span className={`dshc-badge dshc-badge--${quality.tone}`}>{quality.text}</span>}
            {recallHot ? <span className="dshc-badge dshc-badge--ok">召回 {String(doc.recallCount)} 次</span> : null}
            {doc.addedBy === undefined ? null : <span className="dshc-badge dshc-badge--muted">{ADDED_BY_LABEL[doc.addedBy]}</span>}
            <FullTextBadge doc={doc} />
          </div>
          <div className="dshc-kb-strength-row">
            <MemoryStrengthBar doc={doc} />
          </div>
        </section>
        <section className="dshc-kb-document__block">
          <dl className="dshc-kb-document__facts">
            <div><dt>来源</dt><dd>{doc.source}</dd></div>
            <div><dt>分段</dt><dd>{String(doc.chunkCount)} 段 · {doc.charCount.toLocaleString('zh-CN')} 字</dd></div>
            {Number.isNaN(date.getTime()) ? null : <div><dt>导入时间</dt><dd><time dateTime={doc.addedAt}>{date.toLocaleString('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })}</time></dd></div>}
            {doc.bvid === undefined ? null : <div><dt>视频号</dt><dd>{doc.bvid}</dd></div>}
            {doc.summaryMode === undefined ? null : <div><dt>总结方式</dt><dd>{doc.summaryMode}</dd></div>}
            {doc.lastRecalledAt === undefined ? null : <div><dt>最近召回</dt><dd>{formatMoment(doc.lastRecalledAt)}</dd></div>}
            {doc.note ? <div><dt>备注</dt><dd>{doc.note}</dd></div> : null}
          </dl>
        </section>
        <section className="dshc-kb-document__block">
          <ResummarizeAction api={api} doc={doc} onDone={(docId) => onResummarized?.(docId)} />
          {fullTextOpen ? <FullTextViewer api={api} doc={doc} onClose={() => setFullTextOpen(false)} /> : null}
          <ChunkBrowser api={api} docId={doc.docId} fullTextOpen={fullTextOpen} onToggleFullText={() => setFullTextOpen((open) => !open)} />
          {memoryApi === undefined ? null : (
            <RelatedMemories memoryApi={memoryApi} doc={doc} onOpenMemory={onOpenMemory} />
          )}
          <div className="dshc-kb-document__actions">
            <Button size="sm" disabled={busy} onClick={() => void onToggle(doc)}>{doc.enabled ? '停用文档' : '启用文档'}</Button>
            {!confirming ? <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(true)}>移除文档</Button> : null}
          </div>
          {confirming ? (
            <Notice title="移除这份文档？" kind="warn">
              <p className="dshc-read__body">文档及分段会从当前知识库移除。</p>
              <div className="dshc-kb-document__actions">
                <Button size="sm" variant="danger" loading={busy} onClick={() => void onRemove(doc)}>确认移除</Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirming(false)}>取消</Button>
              </div>
            </Notice>
          ) : null}
        </section>
      </div>
    </Panel>
  )
}

/* ── 文档库主列表 ─────────────────────────────────────────────────────────── */

export function KnowledgeLibrary({
  api, docs, loading, loadFailed, busy, selectedId,
  onSelect, onImport, onToggle, onRemove,
  initialCategory, categoryNonce, memoryApi, onOpenMemory, onResummarized,
}: LibraryProps) {
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [category, setCategory] = useState<KnowledgeFilterKey>(initialCategory ?? 'all')
  /** 父页驱动（统计条「待升级」格点跳）时同步预选；nonce 让同值重复请求也生效。 */
  useEffect(() => {
    if (initialCategory !== undefined) setCategory(initialCategory)
  }, [initialCategory, categoryNonce])

  const needle = query.trim().toLocaleLowerCase()
  /** 文本 + 启用状态过滤后的基底（类别 chip 的计数就在它上面算）。 */
  const base = useMemo(() => docs.filter((doc) =>
    (status === 'all' || doc.enabled === (status === 'enabled')) &&
    (!needle || [doc.title, doc.source, doc.note].some((value) => value?.toLocaleLowerCase().includes(needle))),
  ), [docs, status, needle])

  const counts = useMemo(() => {
    const byKey = new Map<string, number>()
    for (const doc of base) {
      if (isUpgradeableVideoDoc(doc)) byKey.set('upgradeable', (byKey.get('upgradeable') ?? 0) + 1)
      const key = effectiveCategory(doc) ?? 'manual'
      byKey.set(key, (byKey.get(key) ?? 0) + 1)
    }
    return byKey
  }, [base])

  const filtered = useMemo(() => base.filter((doc) => {
    if (category === 'all') return true
    if (category === 'upgradeable') return isUpgradeableVideoDoc(doc)
    return (effectiveCategory(doc) ?? 'manual') === category
  }), [base, category])

  const selected = filtered.find((doc) => doc.docId === selectedId) ?? filtered[0]
  const noteCount = counts.get('note') ?? 0

  const chips: readonly { key: KnowledgeFilterKey; label: string; pressed: boolean; count?: number }[] = [
    { key: 'all', label: '全部', pressed: category === 'all', count: base.length },
    ...CATEGORY_CHIP_ORDER.flatMap((key) => {
      const rows: readonly KnowledgeFilterKey[] = key === 'manual' && noteCount > 0 ? ['note', key] : [key]
      return rows.map((row) => ({
        key: row,
        label: KNOWLEDGE_CATEGORY_LABEL[row] ?? String(row),
        pressed: category === row,
        count: counts.get(row) ?? 0,
      }))
    }),
    { key: 'upgradeable', label: '待升级', pressed: category === 'upgradeable', count: counts.get('upgradeable') ?? 0 },
  ]

  return (
    <>
      {/*
        * 概览数字**只有一份**：本页顶部页级 KPI 条（KnowledgePage 的 `.dshc-kb-kpi`）。
        * 这里原来还挂着一条 `dl.dshc-kb-overview`（文档 / 已启用 / 分段 / 待升级），
        * 和页头 KPI 重复且两套版式不一样宽 —— 看着像"没对齐的两排数字"，已删除。
      */}
      <div className="dshc-kb-library">
        <Panel title="文档库" variant="glass">
          {docs.length === 0 ? (
            <div className="dshc-kb-empty" role="status">
              {loading ? <p role="status">正在读取文档…</p> : loadFailed ? null : (
                <>
                  <EmptyArt id="knowledge" />
                  <p className="dshc-read__body">导入第一份资料，建立可检索的文档库。</p>
                  <Button variant="primary" size="sm" onClick={onImport}>导入文档</Button>
                </>
              )}
            </div>
          ) : (
            <>
              {/*
                * 筛选行：搜索框与状态下拉**同一基线**（不各带说明行），chip 单独一行。
                * chip 直接内联渲染而不是走 `FilterBar` —— 那个组件的选中态会给每颗
                * chip 前塞 `✓ `/`＋ ` 字形，一横排看过去像在念符号表；这里用
                * `aria-pressed` + `is-active` 的海蓝强调色表达状态（非颜色线索：
                * 选中态同时加粗 + 描边加深）。
                */}
              <div className="dshc-kb-filters">
                <label className="dshc-kb-filter">
                  <span className="dshc-sr-only">查找文档</span>
                  <Input type="search" placeholder="查找文档：标题、文件名或备注" value={query} onChange={(event) => setQuery(event.target.value)} />
                </label>
                <label className="dshc-kb-filter">
                  <span className="dshc-sr-only">文档状态</span>
                  <select className="dshc-input" value={status} onChange={(event) => setStatus(event.target.value)}>
                    <option value="all">全部文档</option>
                    <option value="enabled">已启用</option>
                    <option value="disabled">已停用</option>
                  </select>
                </label>
              </div>
              <div className="dshc-kb-chips" role="group" aria-label="按类别筛选文档">
                {chips.map((chip) => (
                  <button
                    key={chip.key}
                    type="button"
                    className={`dshc-kb-chip dshc-interactive${chip.pressed ? ' is-active' : ''}`}
                    aria-pressed={chip.pressed}
                    onClick={() => setCategory(chip.key)}
                  >
                    {chip.label}
                    {typeof chip.count === 'number' ? <span className="dshc-kb-chip__count">{String(chip.count)}</span> : null}
                  </button>
                ))}
              </div>
              {filtered.length === 0 ? (
                <div className="dshc-kb-empty" role="status">
                  <EmptyArt id="knowledge" />
                  <p className="dshc-read__body">{CATEGORY_EMPTY_HINT[category]}</p>
                  {category === 'upgradeable' ? null : (
                    <Button variant="ghost" size="sm" onClick={() => setCategory('all')}>看全部文档</Button>
                  )}
                </div>
              ) : (
                <ul className="dshc-kb-document-list">
                  {filtered.map((doc) => {
                    const quality = summaryBadgeOf(doc)
                    const recallHot = doc.recallCount !== undefined && doc.recallCount > 0
                    return (
                      <li key={doc.docId}>
                        <button
                          className="dshc-kb-document-row dshc-interactive"
                          type="button"
                          aria-pressed={selected?.docId === doc.docId}
                          onClick={() => onSelect(doc.docId)}
                        >
                          <span className="dshc-kb-document-row__icon" aria-hidden="true"><Icon name="knowledge" /></span>
                          <span className="dshc-kb-document-row__label">
                            <strong>{doc.title}</strong>
                            <span className="dshc-kb-tags">
                              <span className="dshc-badge dshc-badge--empty">{categoryLabelOf(doc)}</span>
                              {quality === undefined ? null : <span className={`dshc-badge dshc-badge--${quality.tone}`}>{quality.text}</span>}
                              {recallHot ? <span className="dshc-badge dshc-badge--ok">召回 {String(doc.recallCount)} 次</span> : null}
                              {doc.addedBy === undefined ? null : <span className="dshc-badge dshc-badge--muted">{ADDED_BY_LABEL[doc.addedBy]}</span>}
                              <span className={`dshc-badge dshc-kb-tier--${doc.tier ?? 'misc'}`}>{TIER[doc.tier ?? 'misc']}</span>
                              <FullTextBadge doc={doc} />
                            </span>
                          </span>
                          <MemoryStrengthBar doc={doc} />
                          <span className="dshc-kb-status" data-enabled={doc.enabled}>{doc.enabled ? '已启用' : '已停用'}</span>
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </>
          )}
        </Panel>
        {selected === undefined ? null : (
          <DocumentDetails
            key={selected.docId}
            api={api}
            doc={selected}
            busy={busy}
            onToggle={onToggle}
            onRemove={onRemove}
            memoryApi={memoryApi}
            onOpenMemory={onOpenMemory}
            onResummarized={onResummarized}
          />
        )}
      </div>
    </>
  )
}
