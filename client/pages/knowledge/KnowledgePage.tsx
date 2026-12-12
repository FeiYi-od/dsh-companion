import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react'

import { PageShell } from '../PageShell.tsx'
import { Button, Field, Input, Notice, Panel, Segmented, Textarea } from '../../design-system/components/index.ts'
import { KnowledgeLibrary } from './KnowledgeLibrary.tsx'
import { KnowledgeScopes } from './KnowledgeScopes.tsx'
import { SearchSettings } from './SearchSettings.tsx'
import { VectorSettings } from './VectorSettings.tsx'
import { useMemoryStatsBarData } from '../../components/MemoryStatsBar.tsx'
import type { KnowledgeFilterKey } from '../../components/memory-stats-model.ts'
import { PanelApiError } from '../../api/transport.ts'
import type { MemoryApi } from '../../api/memory.ts'
import type {
  KnowledgeApi,
  KnowledgeDiagnoseModel,
  KnowledgeDoc,
  KnowledgeDocStats,
  KnowledgeProbeModel,
  KnowledgeReceipt,
  KnowledgeScopeOption,
} from '../../api/knowledge.ts'
import {
  buildPersonaExtractionPrompt,
  buildWorldbookExtractionPrompt,
  parsePersonaExtraction,
  parseWorldbookExtraction,
} from '../../../src/core/persona/novel-extract.ts'
import { patchFields, toPersonaPatch, touchesStableLayer } from '../../../src/core/persona/novel-to-patch.ts'
import { extractDocxText } from '../../../src/core/format/docx.ts'

type Tab = 'docs' | 'scopes' | 'probe' | 'receipts' | 'extract'

const TRIGGER_LABEL: Record<string, string> = {
  'explicit-reference': '明确指代',
  'trigger-word': '命中关键词',
  recall: '回忆式提问',
  'persona-gap': '人设知识缺口',
  manual: '手动',
}

const SKIP_LABEL: Record<string, string> = {
  casual: '纯寒暄',
  emotion: '纯情绪',
  'current-state': '当下状态',
  'too-short': '太短',
  'same-topic': '同一话题（沿用上次）',
  'no-signal': '没有信号',
  disabled: '已关闭',
}

/**
 * 读一个本地文件的文本内容。
 *
 * 只认 `.md` / `.markdown` / `.txt` / `.json` —— 其它类型（`.docx` / `.pdf`）
 * 需要专门解析器，硬读出来是乱码。**宁可明说"不支持"，也不要塞一段乱码进去**。
 */
const TEXT_EXTENSIONS = ['.md', '.markdown', '.txt', '.json']
/*
 * `.docx` 也支持（走自己写的解析器，见 `src/core/format/docx.ts`）。
 * `.doc` 是另一个格式（OLE 复合文档），不支持 —— 那种要先另存为 .docx。
 * `.pdf` 不做：抽文字要靠专用解析器，代价和收益不成比例。
 */
const DOCX_EXTENSIONS = ['.docx']

async function readTextFile(
  file: File,
): Promise<{ ok: true; text: string; warnings?: readonly string[] } | { ok: false; reason: string }> {
  const lower = file.name.toLowerCase()

  if (DOCX_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    try {
      const result = await extractDocxText(await file.arrayBuffer())
      if (!result.ok) return { ok: false, reason: result.error ?? '解不出正文' }
      return { ok: true, text: result.text ?? '', ...(result.warnings === undefined ? {} : { warnings: result.warnings }) }
    } catch (cause) {
      return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
    }
  }

  if (!TEXT_EXTENSIONS.some((ext) => lower.endsWith(ext))) {
    const ext = lower.slice(lower.lastIndexOf('.'))
    return {
      ok: false,
      reason: `只支持 ${[...TEXT_EXTENSIONS, ...DOCX_EXTENSIONS].join(' / ')}。${ext} 请先转成纯文本或 .docx。`,
    }
  }

  try {
    return { ok: true, text: await file.text() }
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) }
  }
}

const fmtBytes = (chars: number): string => (chars >= 1000 ? `${(chars / 1000).toFixed(1)} 千字` : `${String(chars)} 字`)

const fmtTime = (iso: string): string => {
  if (iso.length === 0) return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 错误信息统一成一句话（PanelApiError 带 code，其它错误退化成 message）。 */
function describeError(error: unknown): string {
  if (error instanceof PanelApiError) return `${error.code}：${error.message}`
  return error instanceof Error ? error.message : String(error)
}

export interface KnowledgePageProps {
  readonly api: KnowledgeApi
  /**
   * 保存人设补丁（小说提取 → 一键填充用）。
   *
   * 由 `panel.tsx` 传入 `panelApi.personaSave`。做成可选是为了让这个页面
   * 能单独渲染（测试 / 文档截图）而不必构造整套 panel api。
   *
   * **稳定层会二次确认**：`touchesStableLayer()` 判断补丁是否动到
   * `displayName / identity / values / …`，动到就要求人先勾确认 ——
   * 那改的是「她是谁」，不该由一次点击决定。
   */
  readonly onSavePersona?: (patch: Record<string, unknown>) => Promise<void>
  /** 现有 identity / interests（填进补丁时用来保留提取不出的字段）。 */
  readonly existingPersona?: {
    readonly identity?: Record<string, unknown>
    readonly interests?: readonly Record<string, unknown>[]
  }
  /* ── v2（B1/B2/B9，2026-12）新增，全部可选 ── */
  /** 预选类别 chip（统计条「待升级」格点跳时由 panel.tsx 传入）。 */
  readonly initialCategory?: KnowledgeFilterKey
  /** 预选文档（记忆页「相关知识」命中行点跳时传入）。 */
  readonly initialDocId?: string
  /** 记忆 API（只读）：传了才在文档详情里渲染「相关记忆」联想。 */
  readonly memoryApi?: MemoryApi
  /** 相关记忆行点击跳记忆列表（panel.tsx 的导航回调）。 */
  readonly onOpenMemory?: () => void
}

export function KnowledgePage({ api, onSavePersona, existingPersona, initialCategory, initialDocId, memoryApi, onOpenMemory }: KnowledgePageProps): JSX.Element {
  const [tab, setTab] = useState<Tab>('docs')

  /* ── 文档 ─────────────────────────────────────────────────────────────── */
  const [docs, setDocs] = useState<readonly KnowledgeDoc[]>([])
  const [root, setRoot] = useState('')
  /** v2 统计汇总（A5）：旧后端不带 → undefined（KPI 条按「—」降级）。 */
  const [kbStats, setKbStats] = useState<KnowledgeDocStats | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const [busyDocId, setBusyDocId] = useState<string | null>(null)
  const [selectedDocId, setSelectedDocId] = useState<string | null>(initialDocId ?? null)
  const [scopeChoices, setScopeChoices] = useState<readonly KnowledgeScopeOption[]>([])
  const [scopesLoading, setScopesLoading] = useState(false)
  const [scopesError, setScopesError] = useState<string | null>(null)
  /** 文档库的类别 chip 预选（统计条「待升级」格在本页点跳时驱动；nonce 让重复点击也生效）。 */
  const [libraryFilterRequest, setLibraryFilterRequest] = useState<{ readonly key: KnowledgeFilterKey; readonly nonce: number }>({
    key: initialCategory ?? 'all',
    nonce: 0,
  })

  /* ── 挂载表单 ─────────────────────────────────────────────────────────── */
  const [showImport, setShowImport] = useState(false)
  const [readingFile, setReadingFile] = useState(false)
  const [fileWarnings, setFileWarnings] = useState<readonly string[]>([])
  const fileReadId = useRef(0)
  const [source, setSource] = useState('')
  const [text, setText] = useState('')
  const [note, setNote] = useState('')
  const [mounting, setMounting] = useState(false)
  const [mountNotice, setMountNotice] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  /* ── 检索测试 ─────────────────────────────────────────────────────────── */
  const [probeMode, setProbeMode] = useState<'direct' | 'auto'>('direct')
  const [message, setMessage] = useState('')
  const [probing, setProbing] = useState(false)
  const [probe, setProbe] = useState<KnowledgeProbeModel | null>(null)
  const [probeError, setProbeError] = useState<string | null>(null)
  const [probeScope, setProbeScope] = useState('')

  /* ── 回执 ─────────────────────────────────────────────────────────────── */
  const [receipts, setReceipts] = useState<readonly KnowledgeReceipt[]>([])
  const [receiptsLoading, setReceiptsLoading] = useState(false)
  const [receiptsError, setReceiptsError] = useState<string | null>(null)

  /* ── 接线状态（诊断） ──────────────────────────────────────────────────── */
  const [diagnose, setDiagnose] = useState<KnowledgeDiagnoseModel | undefined>(undefined)
  const [diagnoseLoading, setDiagnoseLoading] = useState(false)

  /* ── 小说提取 ──────────────────────────────────────────────────────────── */
  const [extractName, setExtractName] = useState('')
  const [extractNovel, setExtractNovel] = useState('')
  const [extractMode, setExtractMode] = useState<'persona' | 'worldbook'>('persona')
  const [extractPrompt, setExtractPrompt] = useState('')
  const [extractRaw, setExtractRaw] = useState('')
  const [copied, setCopied] = useState(false)
  /*
   * 解析结果只**显示**，不自动落盘。
   *
   * 人设的稳定层改动要二次确认（`persona/save` 的 stable 分支），
   * 而"从小说提取"出来的东西一定需要人先看一遍 —— 自动写进去等于让模型
   * 直接改她是谁。这里给出结构化结果 + 可复制的 JSON，人自己决定怎么用。
   */
  /* 一键填充的状态 */
  const [patchPreview, setPatchPreview] = useState<Record<string, unknown> | undefined>(undefined)
  const [confirmStable, setConfirmStable] = useState(false)
  const [savingPersona, setSavingPersona] = useState(false)
  const [saveResult, setSaveResult] = useState<{ kind: 'ok' | 'error'; text: string } | undefined>(undefined)

  const parsedExtract = useMemo(() => {
    if (extractRaw.trim().length === 0) return undefined
    return extractMode === 'persona' ? parsePersonaExtraction(extractRaw) : parseWorldbookExtraction(extractRaw)
  }, [extractRaw, extractMode])

  const reload = useCallback(async (): Promise<void> => {
    setLoading(true)
    setError(null)
    try {
      const result = await api.list()
      setDocs(result.docs)
      setRoot(result.root)
      setKbStats(result.stats)
    } catch (cause) {
      setError(describeError(cause))
    } finally {
      setLoading(false)
    }
  }, [api])

  const reloadReceipts = useCallback(async (): Promise<void> => {
    setReceiptsLoading(true)
    setReceiptsError(null)
    try {
      setReceipts(await api.receipts(30))
    } catch (cause) {
      setReceiptsError(describeError(cause))
    } finally {
      setReceiptsLoading(false)
    }
  }, [api])

  const reloadScopes = useCallback(async (): Promise<void> => {
    if (api.scopes === undefined) return
    setScopesLoading(true)
    setScopesError(null)
    try {
      const choices = await api.scopes()
      setScopeChoices(choices)
      setProbeScope((key) => choices.some((choice) => choice.scopeKey === key) ? key : '')
    } catch (cause) {
      setScopesError(describeError(cause))
    } finally {
      setScopesLoading(false)
    }
  }, [api])

  useEffect(() => {
    void reload()
  }, [reload])

  useEffect(() => {
    if (tab === 'receipts') void reloadReceipts()
  }, [tab, reloadReceipts])

  useEffect(() => {
    if (tab === 'scopes' || tab === 'probe') void reloadScopes()
  }, [tab, reloadScopes])

  /*
   * 诊断只在「检索测试」页加载 —— 它是排障视图，不是主视图。
   * 失败静默：这个卡片缺席不该让整个页面报错。
   */
  useEffect(() => {
    if (tab !== 'probe') return
    let cancelled = false
    setDiagnoseLoading(true)
    void api
      .diagnose(10)
      .then((result) => {
        if (!cancelled) setDiagnose(result)
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setDiagnoseLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [tab, api])

  /*
   * 上传时选等级（2026-11-09）。
   *
   * 用户之前只能靠"内置常识包走 lore-mount 那条路"来产生 world 档 ——
   * 手动挂的资料永远是 misc。现在给下拉，他能自己定。
   */
  const [tier, setTier] = useState<'world' | 'skill' | 'misc'>('misc')

  const loadFile = async (file: File): Promise<void> => {
    const request = ++fileReadId.current
    setReadingFile(true)
    setMountNotice(null)
    setFileWarnings([])
    const result = await readTextFile(file)
    if (request !== fileReadId.current) return
    setReadingFile(false)
    if (!result.ok) {
      setMountNotice({ kind: 'error', text: result.reason })
      return
    }
    setSource(file.name)
    setText(result.text)
    setFileWarnings(result.warnings ?? [])
  }

  const onMount = useCallback(async (): Promise<void> => {
    if (text.trim().length === 0) {
      setMountNotice({ kind: 'error', text: '正文是空的，粘贴点内容再挂载。' })
      return
    }
    setMounting(true)
    setMountNotice(null)
    try {
      const doc = await api.mount({
        source: source.trim().length > 0 ? source.trim() : '未命名.txt',
        text,
        ...(note.trim().length > 0 ? { note: note.trim() } : {}),
        tier,
      })
      setMountNotice({
        kind: 'ok',
        text: `已挂载《${doc.title}》：${String(doc.chunkCount)} 段，${fmtBytes(doc.charCount)}。`,
      })
      setSource('')
      setText('')
      setNote('')
      setFileWarnings([])
      setSelectedDocId(doc.docId)
      setShowImport(false)
      await reload()
    } catch (cause) {
      setMountNotice({ kind: 'error', text: describeError(cause) })
    } finally {
      setMounting(false)
    }
  }, [api, note, reload, source, text, tier])

  const onToggle = useCallback(
    async (doc: KnowledgeDoc): Promise<void> => {
      setBusyDocId(doc.docId)
      try {
        await api.toggle(doc.docId, !doc.enabled)
        await reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusyDocId(null)
      }
    },
    [api, reload],
  )

  const onRemove = useCallback(
    async (doc: KnowledgeDoc): Promise<void> => {
      setBusyDocId(doc.docId)
      try {
        await api.remove(doc.docId)
        await reload()
      } catch (cause) {
        setError(describeError(cause))
      } finally {
        setBusyDocId(null)
      }
    },
    [api, reload],
  )

  const onProbe = useCallback(async (): Promise<void> => {
    if (message.trim().length === 0) {
      setProbeError('先打一句要说的话。')
      return
    }
    setProbing(true)
    setProbeError(null)
    setProbe(null)
    try {
      setProbe(await api.probe(message.trim(), { mode: probeMode, ...(probeScope === '' ? {} : { scopeKey: probeScope }) }))
    } catch (cause) {
      setProbeError(describeError(cause))
      setProbe(null)
    } finally {
      setProbing(false)
    }
  }, [api, message, probeMode, probeScope])

  const dataState: 'loading' | 'ready' | 'empty' | 'error' =
    loading ? 'loading' : error !== null ? 'error' : docs.length === 0 ? 'empty' : 'ready'

  /*
   * 统计头条（B1）：kbStats 用本页 `list()` 已拿到的汇总 —— **不再把 knowledgeApi 递给
   * 统计钩子**（m108 / GLM #10）：本页 reload() 本来就要拉一次 knowledge/list，
   * 再递进去等于首渲染重复打一发；toggle / 删除 / 重新总结后的新 stats 也全靠这份
   * 页面 state 供给，钩子会跟着 props 镜像（useMemoryStatsBarData 的 useEffect）。
   * 记忆侧仍只补拉 memory.stats()，失败静默降级 —— 统计条是观测视图，
   * 不该把知识库页拖红。
   */
  const statsBar = useMemoryStatsBarData({ memoryApi, kbStats })

  const tabOptions = useMemo(
    () => [
      { value: 'docs', label: '文档' },
      ...(api.scopes === undefined || api.saveScope === undefined ? [] : [{ value: 'scopes', label: '会话范围' }]),
      { value: 'probe', label: '检索测试' },
      { value: 'receipts', label: '检索回执' },
      { value: 'extract', label: '小说提取' },
    ],
    [api.scopes, api.saveScope],
  )

  /*
   * 页级 KPI 条（m116）：**一条四格**，等宽等高，取代原来「五格统计头条 + 文档库
   * 概览 dl」两排数字并存的局面 —— 那两排列宽、圆角、底色都不同，一眼就是没对齐。
   *
   * 约定沿用 `buildMemoryStatsTiles`：**未知显示「—」而不是 0**
   * （老后端不带 stats 时，"不知道"和"没有"必须分得清）。
   * 全文份数没有汇总字段，从本页已拿到的 docs 现算（`hasFullText` 缺省按"没存"处理）。
   */
  const memoryTotal = Object.values(statsBar.memStats?.byStatus ?? {}).reduce((sum, count) => sum + count, 0)
  const activeMemory = statsBar.memStats?.byStatus['active'] ?? 0
  const fullTextCount = docs.filter((doc) => doc.hasFullText === true).length
  const upgradeCount = kbStats?.upgradeableCount
  const recallKnown = statsBar.memStats?.recallTotal !== undefined || kbStats?.recallTotal !== undefined
  const kpiCells: readonly {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly meta: string
    readonly onClick?: () => void
  }[] = [
    {
      key: 'docs',
      label: '知识文档',
      value: kbStats === undefined ? '—' : `${String(kbStats.totalDocs)} 份`,
      meta: kbStats === undefined ? '等待统计…' : `${String(kbStats.enabledCount)} 已启用 · ${String(kbStats.totalChunks)} 分段`,
    },
    {
      key: 'fulltext',
      label: '全文归档',
      value: `${String(fullTextCount)} 份`,
      meta: '视频字幕与完整原文',
    },
    {
      key: 'memory',
      label: '记忆与召回',
      value: recallKnown ? `${String((statsBar.memStats?.recallTotal ?? 0) + (kbStats?.recallTotal ?? 0))} 次` : '—',
      meta: statsBar.memStats === undefined
        ? '召回命中合计'
        : `记忆 ${String(memoryTotal)} 条 · 活跃 ${String(activeMemory)} 条`,
    },
    {
      key: 'upgradeable',
      label: '待升级总结',
      value: upgradeCount === undefined ? '—' : `${String(upgradeCount)} 份`,
      // 有待升级才给成可点：没有时藏掉交互，不给一个"点了个寂寞"的格子
      meta: upgradeCount === undefined ? '等待统计…' : upgradeCount > 0 ? '可一键升级总结' : '全部已达高质量',
      ...(upgradeCount === undefined || upgradeCount === 0 ? {} : {
        onClick: () => {
          // 同值重复点击也要重新预选（用户可能手动关掉了 chip）→ 用 nonce 打破 bail-out
          setLibraryFilterRequest((current) => ({ key: 'upgradeable', nonce: current.nonce + 1 }))
        },
      }),
    },
  ]

  return (
    <PageShell
      title="知识库"
      purpose="她读过、听过与记下的资料都在这里。"
      dataSource=""
      dataState={dataState}
      blockedReason={error ?? undefined}
      actions={
        <div className="dshc-kb-page-actions">
          <Button variant="ghost" size="sm" loading={loading || scopesLoading} onClick={() => {
            void reload()
            if (tab === 'scopes' || tab === 'probe') void reloadScopes()
          }}>刷新</Button>
          {tab === 'docs' ? (
            <Button variant="primary" size="sm" aria-expanded={showImport} onClick={() => setShowImport((open) => !open)}>
              {showImport ? '收起导入' : '导入文档'}
            </Button>
          ) : null}
        </div>
      }
    >
      <div className="dshc-kb-subtabs">
        <Segmented
          label="知识库分区"
          options={tabOptions}
          value={tab}
          onChange={(key) => setTab(key as Tab)}
        />
      </div>

      {/*
        * 页级统计只有这一条。四格同高同宽：标签行 → 大号数字 → 单行淡注解，
        * 玻璃卡面（不是彩色图标块），和下面文档库 / 详情卡同一族材质。
        * 文档库侧的 `dl.dshc-kb-overview` 已删除，避免第二排数字。
        */}
      <dl className="dshc-kb-kpi" data-dshc-state={statsBar.loading ? 'loading' : undefined} aria-label="知识库概览">
        {kpiCells.map((cell) => {
          const body = (
            <>
              <dt className="dshc-kb-kpi__label">{cell.label}</dt>
              <dd className="dshc-kb-kpi__value">{cell.value}</dd>
              <dd className="dshc-kb-kpi__meta">{cell.meta}</dd>
            </>
          )
          return (
            <div className="dshc-kb-kpi__cell" key={cell.key}>
              {cell.onClick === undefined ? (
                <div className="dshc-kb-kpi__body dshc-kb-kpi__body--static">{body}</div>
              ) : (
                <button
                  type="button"
                  className="dshc-kb-kpi__body dshc-kb-kpi__body--action dshc-interactive"
                  onClick={cell.onClick}
                  title="跳到文档库的「待升级」筛选"
                >
                  {body}
                </button>
              )}
            </div>
          )
        })}
      </dl>

      {error !== null ? (
        <Notice kind="danger" title="知识库操作失败">
          {error}
        </Notice>
      ) : null}

      {tab === 'docs' ? (
        <div className="dshc-kb-workspace">
          {mountNotice === null ? null : (
            <Notice kind={mountNotice.kind === 'ok' ? 'success' : 'danger'}>{mountNotice.text}</Notice>
          )}
          {!showImport ? null : (
            <Panel title="导入文档" variant="glass">
              <form className="dshc-kb-form" onSubmit={(event) => {
                event.preventDefault()
                if (!mounting && !readingFile) void onMount()
              }}>
                <div className="dshc-kb-file" onDragOver={(event) => event.preventDefault()} onDrop={(event) => {
                  event.preventDefault()
                  const file = event.dataTransfer?.files[0]
                  if (file !== undefined && !mounting) void loadFile(file)
                }}>
                  <Field label="选择或拖入文件" hint="支持 Markdown、TXT、JSON 和 DOCX。也可直接粘贴正文。">
                    {({ inputId, describedBy }) => (
                      <input
                        id={inputId}
                        aria-describedby={describedBy}
                        className="dshc-input"
                        type="file"
                        disabled={mounting}
                        accept=".md,.markdown,.txt,.json,.docx,text/plain,text/markdown,application/json,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                        onChange={(event) => {
                          const file = event.currentTarget.files?.[0]
                          event.currentTarget.value = ''
                          if (file !== undefined) void loadFile(file)
                        }}
                      />
                    )}
                  </Field>
                  {readingFile ? <p className="dshc-read__meta" role="status">正在读取文件…</p> : null}
                  {fileWarnings.length === 0 ? null : <Notice kind="warn">{fileWarnings.join('。')}</Notice>}
                </div>
                <div className="dshc-kb-import-fields">
                  <Field label="文件名" hint="用于显示文档来源。">
                    {({ inputId, describedBy }) => (
                      <Input id={inputId} aria-describedby={describedBy} value={source} placeholder="例如 古籍修复手册.md" onChange={(event) => setSource(event.target.value)} />
                    )}
                  </Field>
                  <Field label="资料类别" hint="类别会影响检索排序。">
                    {({ inputId, describedBy }) => (
                      <select id={inputId} aria-describedby={describedBy} className="dshc-input" value={tier} onChange={(event) => {
                        const next = event.target.value
                        setTier(next === 'world' || next === 'skill' ? next : 'misc')
                      }}>
                        <option value="world">世界常识</option>
                        <option value="skill">手艺知识</option>
                        <option value="misc">参考资料</option>
                      </select>
                    )}
                  </Field>
                  <Field label="备注">
                    {({ inputId }) => <Input id={inputId} value={note} placeholder="可选" onChange={(event) => setNote(event.target.value)} />}
                  </Field>
                </div>
                <Field label="正文" hint="通常按 Markdown 标题或中文章节切分。">
                  {({ inputId, describedBy }) => (
                    <Textarea id={inputId} aria-describedby={describedBy} value={text} rows={7} placeholder="确认文件正文，或在此粘贴资料" onChange={(event) => setText(event.target.value)} />
                  )}
                </Field>
                <div className="dshc-kb-form__foot">
                  <Button variant="primary" type="submit" loading={mounting} disabled={readingFile || text.trim().length === 0}>导入并建立索引</Button>
                  <span className="dshc-read__meta">{fmtBytes(text.length)}</span>
                </div>
              </form>
            </Panel>
          )}
          <KnowledgeLibrary
            api={api}
            docs={docs}
            loading={loading}
            loadFailed={error !== null}
            busy={busyDocId !== null}
            selectedId={selectedDocId}
            onImport={() => setShowImport(true)}
            onSelect={setSelectedDocId}
            onToggle={onToggle}
            onRemove={onRemove}
            initialCategory={libraryFilterRequest.key}
            categoryNonce={libraryFilterRequest.nonce}
            memoryApi={memoryApi}
            onOpenMemory={onOpenMemory}
            onResummarized={() => void reload()}
          />
          {/*
            * 清空知识库（B2 ⑥）：危险操作走确认词输入（对齐 MutationPanel 的
            * confirm-word 模式），不做成"一键清空"。
            */}
          {docs.length === 0 ? null : (
            <Panel title="危险区" variant="glass">
              <ClearKnowledgeBase api={api} onCleared={() => void reload()} />
            </Panel>
          )}
          {root.length === 0 ? null : (
            <details className="dshc-kb-advanced">
              <summary>数据目录</summary>
              <p className="dshc-read__body"><code>{root}</code></p>
            </details>
          )}
        </div>
      ) : null}
      {/* ── 检索测试 ──────────────────────────────────────────────────── */}
      {tab === 'scopes' && api.saveScope !== undefined ? (
        <KnowledgeScopes choices={scopeChoices} docs={docs} save={api.saveScope} loading={scopesLoading} error={scopesError}
          onSaved={(rule) => setScopeChoices((choices) => choices.map((choice) => choice.scopeKey === rule.scopeKey ? rule : choice))}
        />
      ) : null}

      {tab === 'probe' ? (
        <>
          <Panel title="检索测试" variant="glass">
            <form className="dshc-kb-form" onSubmit={(event) => {
              event.preventDefault()
              if (!probing) void onProbe()
            }}>
              <Segmented label="检索方式" options={[
                { value: 'direct', label: '直接检索' },
                { value: 'auto', label: '模拟对话' },
              ]} value={probeMode} onChange={(value) => {
                if (probing) return
                setProbeMode(value === 'auto' ? 'auto' : 'direct')
                setProbe(null)
                setProbeError(null)
              }} />
              {scopeChoices.length === 0 ? null : (
                <Field label="检索范围">
                  {({ inputId }) => (
                    <select id={inputId} className="dshc-input" value={probeScope} disabled={probing} onChange={(event) => {
                      setProbeScope(event.target.value)
                      setProbe(null)
                      setProbeError(null)
                    }}>
                      <option value="">全库检索</option>
                      {scopeChoices
                        .filter((choice, index, all) => all.findIndex((other) => other.scopeKey === choice.scopeKey) === index)
                        .map((choice) => <option value={choice.scopeKey} key={choice.scopeKey}>{choice.label}</option>)}
                    </select>
                  )}
                </Field>
              )}
              <Field
                label={probeMode === 'direct' ? '检索问题' : '模拟消息'}
                hint={probeMode === 'direct' ? '在已启用文档中按标题和关键词寻找分段。' : '沿用正常对话的触发判定，查看当前消息是否会查资料。'}
              >
                {({ inputId, describedBy }) => (
                  <Input
                    id={inputId}
                    aria-describedby={describedBy}
                    value={message}
                    placeholder="例如 补纸应该怎么选"
                    onChange={(event) => setMessage(event.target.value)}
                  />
                )}
              </Field>
              <div className="dshc-kb-form__foot">
                <Button variant="primary" type="submit" loading={probing} disabled={message.trim().length === 0}>
                  {probeMode === 'direct' ? '检索资料' : '测试触发'}
                </Button>
              </div>
              {probeError === null ? null : <Notice kind="danger">{probeError}</Notice>}
            </form>
          </Panel>
          {probe === null ? null : (
            <div className="dshc-kb-probe-results">
              <Panel title="检索结果" subtitle={`耗时 ${String(probe.latencyMs)} ms`}>
                <div className="dshc-kb-verdict" data-kind={probe.verdict.kind}>
                  <span className="dshc-kb-verdict__badge">
                    {probe.verdict.kind === 'retrieve' ? '去查' : '不查'}
                  </span>
                  <span className="dshc-kb-verdict__why">
                    {probe.verdict.kind === 'retrieve'
                      ? `${TRIGGER_LABEL[probe.verdict.trigger] ?? probe.verdict.trigger} — ${probe.verdict.because}`
                      : `${SKIP_LABEL[probe.verdict.reason] ?? probe.verdict.reason} — ${probe.verdict.because}`}
                  </span>
                </div>
                <dl className="dshc-kb-facts">
                  <div>
                    <dt>词表</dt>
                    <dd>{String(probe.vocabularySize)} 个</dd>
                  </div>
                  <div>
                    <dt>文档</dt>
                    <dd>{String(probe.docCount)} 份</dd>
                  </div>
                  <div>
                    <dt>可检索段</dt>
                    <dd>{String(probe.chunkCount)} 段</dd>
                  </div>
                  <div>
                      <dt>检索方式</dt>
                    <dd>
                      {[
                        probe.routes.keyword ? '关键词' : null,
                        probe.routes.title ? '标题' : null,
                        probe.routes.vector ? '向量' : null,
                      ]
                        .filter((item): item is string => item !== null)
                        .join(' / ') || '未执行'}
                    </dd>
                  </div>
                </dl>
              </Panel>

              <Panel
                title="命中分段"
                subtitle={`${String(probe.hits.length)} 段 · ${fmtBytes(probe.totalChars)}${probe.truncated ? ' · 已截断' : ''}`}
                state={probe.hits.length === 0 ? 'empty' : 'default'}
                emptyText={probe.verdict.kind === 'skip' ? '本轮未触发检索。' : '没有命中已启用的文档分段。'}
              >
                {probe.hits.length === 0 ? null : (
                  <ul className="dshc-kb-hits">
                    {probe.hits.map((hit, index) => (
                      <li key={hit.chunkId} className="dshc-kb-hit">
                        <div className="dshc-kb-hit__head">
                          <span className="dshc-kb-hit__no">{index + 1}</span>
                          <span className="dshc-kb-hit__where">
                            《{hit.docTitle}》{hit.headingPath.length > 0 ? ` · ${hit.headingPath.join(' · ')}` : ''}
                          </span>
                          <span className="dshc-kb-hit__score">{hit.score.toFixed(4)}</span>
                        </div>
                        <p className="dshc-kb-hit__text">{hit.text}</p>
                        <div className="dshc-kb-hit__ranks">
                          {hit.ranks.keyword === undefined ? null : <span>关键词 #{hit.ranks.keyword}</span>}
                          {hit.ranks.title === undefined ? null : <span>标题 #{hit.ranks.title}</span>}
                          {hit.ranks.vector === undefined ? null : <span>向量 #{hit.ranks.vector}</span>}
                          <span>{fmtBytes(hit.charCount)}</span>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>

              <Panel
                title="上下文预览"
                subtitle={probe.injected.length === 0 ? '没有可用的上下文' : `${String(probe.injectedIds.length)} 条 · ${fmtBytes(probe.injected.length)}`}
              >
                {probe.injected.length === 0 ? (
                  <p className="dshc-read__body">本次测试没有选出可作为对话上下文的内容。</p>
                ) : (
                  <pre className="dshc-kb-pre">{probe.injected}</pre>
                )}
              </Panel>

              {probe.skipped.length === 0 ? null : (
                <Panel title="未纳入上下文的分段">
                  <ul className="dshc-kb-skipped">
                    {probe.skipped.map((item) => (
                      <li key={item.chunkId}>
                        <code>{item.chunkId}</code> — {item.why}
                      </li>
                    ))}
                  </ul>
                </Panel>
              )}
            </div>
          )}
          <details className="dshc-kb-advanced">
            <summary>对话诊断与搜索设置</summary>
          <Panel
            title="接线状态"
            subtitle={
              diagnoseLoading
                ? '读取中…'
                : diagnose === undefined
                  ? '拿不到诊断'
                  : diagnose.sessions.length === 0
                    ? '还没有真实对话经过'
                    : `${String(diagnose.sessions.length)} 个会话有记录`
            }
            actions={<span className="dshc-read__meta">只读</span>}
          >
            {diagnose === undefined ? (
              <p className="dshc-read__body">
                读不到诊断信息（后端可能是旧版本）。这不影响「检索测试」——
                它走的是另一条路。
              </p>
            ) : (
              <>
                <dl className="dshc-kb-facts">
                  <div>
                    <dt>缓存段</dt>
                    <dd>{String(diagnose.chunks)}</dd>
                  </div>
                  <div>
                    <dt>文档</dt>
                    <dd>{String(diagnose.docs)}</dd>
                  </div>
                  <div>
                    <dt>触发词</dt>
                    <dd>{String(diagnose.vocabulary)}</dd>
                  </div>
                  <div>
                    <dt>会话快照</dt>
                    <dd>{String(diagnose.sessions.length)}</dd>
                  </div>
                </dl>
                {diagnose.sessions.length === 0 ? (
                  <p className="dshc-read__body">
                    缓存已就绪，但还没收到过真人消息 —— 所以真实对话里暂时不会注入。
                    去主界面聊一句就会出现在这里。
                  </p>
                ) : (
                  <ul className="dshc-kb-receipts">
                    {diagnose.sessions.map((session) => (
                      <li key={session.sessionId} className="dshc-kb-receipt">
                        <div className="dshc-kb-receipt__head">
                          <span className="dshc-kb-receipt__time">{session.sessionId.slice(0, 12)}</span>
                          <span className="dshc-kb-receipt__stat">
                            {Math.round(session.ageMs / 1000)} 秒前
                          </span>
                        </div>
                        <p className="dshc-kb-receipt__query">「{session.messagePreview}」</p>
                        {session.lastQuery.length === 0 ? null : (
                          <p className="dshc-kb-receipt__skipped">上次查询：{session.lastQuery}</p>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </Panel>

            <VectorSettings />
            <SearchSettings />
          </details>
        </>
      ) : null}

      {/* ── 回执 ──────────────────────────────────────────────────────── */}
      {tab === 'receipts' ? (
        <>
          <Panel
            title="检索回执"
            subtitle="最多 30 条，新的在前"
            actions={
              <Button variant="ghost" size="sm" loading={receiptsLoading} onClick={() => void reloadReceipts()}>
                刷新
              </Button>
            }
          >
            {receiptsError === null ? null : <Notice kind="danger" title="读取检索回执失败">{receiptsError}</Notice>}
            {receipts.length === 0 ? (
              receiptsError === null
                ? <p className="dshc-read__meta" role="status">{receiptsLoading ? '正在读取回执…' : '还没有检索记录。'}</p>
                : null
            ) : (
              <ul className="dshc-kb-receipts">
                {receipts.map((item, index) => (
                  <li key={`${item.atIso}-${String(index)}`} className="dshc-kb-receipt">
                    <div className="dshc-kb-receipt__head">
                      <span className="dshc-kb-receipt__time">{fmtTime(item.atIso)}</span>
                      <span className="dshc-badge dshc-badge--empty">
                        {item.origin === 'dialogue' ? '对话' : item.origin === 'probe' ? '检索测试' : '旧记录'}
                      </span>
                      <span className="dshc-kb-receipt__trigger">
                        {TRIGGER_LABEL[item.trigger] ?? item.trigger}
                      </span>
                      <span className="dshc-kb-receipt__stat">
                        {String(item.hits.length)} 段 / {fmtBytes(item.totalChars)} / {String(item.latencyMs)} ms
                      </span>
                    </div>
                    <p className="dshc-kb-receipt__query">「{item.query}」</p>
                    {item.skipped.length === 0 ? null : (
                      <p className="dshc-kb-receipt__skipped">{item.skipped.length} 段被跳过</p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </Panel>
          {/*
            * 按文档聚合（B3）：从回执 hits 的 chunkId 前缀归并 docId —— 纯前端
            * 统计，回执一行动都不改。哪些资料最常被用到，这里一眼看出。
            */}
          <ReceiptsDocSummary receipts={receipts} docs={docs} />
        </>
      ) : null}

      {/* ── 小说提取 ──────────────────────────────────────────────────── */}
      {tab === 'extract' ? (
        <>
          <Notice kind="info" title="这一步不是全自动">
            插件不直接调模型 —— 它会给你一段<strong>精心设计的提取提示词</strong>，你拿去任意模型跑一次，
            把输出贴回来。这样做的好处：模型你自己选（本地/GPT/Claude 都行），
            而且结果<strong>必须先被人看一眼</strong>才会写进人设。
          </Notice>

          <Panel
            title="① 喂料"
            subtitle="填角色名，粘小说片段（不填也能生成模板）"
            actions={<span className="dshc-read__meta">不写盘</span>}
          >
            <div className="dshc-kb-form">
              <Field label="角色名" hint="小说里怎么称呼就怎么写。">
                {({ inputId, describedBy }) => (
                  <Input
                    id={inputId}
                    aria-describedby={describedBy}
                    value={extractName}
                    placeholder="例如：林栖"
                    onChange={(event) => setExtractName(event.target.value)}
                  />
                )}
              </Field>
              <Field
                label="小说片段"
                hint="与这个角色相关的章节最有用。超过 12000 字会截断（提示词里会写明）。"
              >
                {({ inputId, describedBy }) => (
                  <Textarea
                    id={inputId}
                    aria-describedby={describedBy}
                    value={extractNovel}
                    rows={6}
                    placeholder="把与角色相关的段落粘进来……留空则只生成提示词模板。"
                    onChange={(event) => setExtractNovel(event.target.value)}
                  />
                )}
              </Field>
              <div className="dshc-kb-form__foot">
                <Button
                  variant="primary"
                  onClick={() => {
                    const options = {
                      characterName: extractName.trim().length > 0 ? extractName.trim() : '（角色名）',
                      ...(extractNovel.trim().length > 0 ? { novelText: extractNovel } : {}),
                    }
                    setExtractPrompt(
                      extractMode === 'persona'
                        ? buildPersonaExtractionPrompt(options)
                        : buildWorldbookExtractionPrompt(options),
                    )
                    setCopied(false)
                  }}
                >
                  生成提示词
                </Button>
                <Segmented
                  label="提取目标"
                  options={[
                    { value: 'persona', label: '人设' },
                    { value: 'worldbook', label: '世界观' },
                  ]}
                  value={extractMode}
                  onChange={(value) => setExtractMode(value === 'worldbook' ? 'worldbook' : 'persona')}
                />
                <span className="dshc-read__meta">{fmtBytes(extractNovel.length)}</span>
              </div>
            </div>
          </Panel>

          {extractPrompt.length === 0 ? null : (
            <Panel
              title="② 提示词（复制这段去问模型）"
              subtitle={fmtBytes(extractPrompt.length)}
              actions={
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    void navigator.clipboard
                      .writeText(extractPrompt)
                      .then(() => setCopied(true))
                      .catch(() => setCopied(false))
                  }}
                >
                  {copied ? '已复制' : '复制'}
                </Button>
              }
            >
              <pre className="dshc-kb-pre">{extractPrompt}</pre>
            </Panel>
          )}

          <Panel
            title="③ 把模型的输出贴回来"
            subtitle="会先解析给你看，不会直接写进人设"
            actions={<span className="dshc-read__meta">不写盘</span>}
          >
            <div className="dshc-kb-form">
              <Field
                label="模型输出"
                hint="带 ```json 代码块也行，裸 JSON 也行，前后有解释文字也行 —— 会自动抠出来。"
              >
                {({ inputId, describedBy }) => (
                  <Textarea
                    id={inputId}
                    aria-describedby={describedBy}
                    value={extractRaw}
                    rows={8}
                    placeholder="把模型吐出来的 JSON 粘到这里……"
                    onChange={(event) => setExtractRaw(event.target.value)}
                  />
                )}
              </Field>
            </div>
          </Panel>

          {parsedExtract === undefined ? null : (
            <Panel
              title="④ 解析结果"
              subtitle={
                parsedExtract.ok
                  ? `解析成功${parsedExtract.warnings.length > 0 ? ` · ${String(parsedExtract.warnings.length)} 条提醒` : ''}`
                  : '解析失败'
              }
              actions={<span className="dshc-read__meta">只显示，未写入</span>}
            >
              {parsedExtract.ok ? (
                <>
                  {parsedExtract.warnings.length === 0 ? null : (
                    <Notice kind="warn" title="这些地方需要你看一眼">
                      <ul className="dshc-kb-skipped">
                        {parsedExtract.warnings.map((warning, index) => (
                          <li key={`${String(index)}-${warning.slice(0, 12)}`}>{warning}</li>
                        ))}
                      </ul>
                    </Notice>
                  )}
                  <pre className="dshc-kb-pre">{JSON.stringify(parsedExtract.value, null, 2)}</pre>

                  {/*
                    * 一键填充（2026-11-09）。
                    *
                    * 只在「人设」模式下出现 —— 世界观要做成补丁得连 `worldbook`
                    * 整棵树一起合并，字段级冲突比人设多得多，先不做
                    * （面板的世界观编辑器已经能改，那边有完整的校验）。
                    */}
                  {extractMode !== 'persona' || onSavePersona === undefined ? (
                    <p className="dshc-read__meta">
                      确认无误后，把上面的内容按字段填进对应的页面。
                    </p>
                  ) : (
                    <div className="dshc-kb-form">
                      <div className="dshc-kb-form__foot">
                        <Button
                          variant="secondary"
                          onClick={() => {
                            setPatchPreview(
                              toPersonaPatch(parsedExtract.value as never, {
                                ...(existingPersona?.identity === undefined
                                  ? {}
                                  : { existingIdentity: existingPersona.identity }),
                                ...(existingPersona?.interests === undefined
                                  ? {}
                                  : { existingInterests: existingPersona.interests }),
                              }),
                            )
                            setConfirmStable(false)
                            setSaveResult(undefined)
                          }}
                        >
                          生成补丁预览
                        </Button>
                        <span className="dshc-read__meta">先看会改什么，再决定存不存</span>
                      </div>

                      {patchPreview === undefined ? null : (
                        <>
                          <Notice
                            kind={touchesStableLayer(patchPreview) ? 'warn' : 'info'}
                            title={
                              touchesStableLayer(patchPreview)
                                ? '这个补丁会改到「她是谁」'
                                : '只改成长层，不需要二次确认'
                            }
                          >
                            将被修改的字段：{patchFields(patchPreview).join(' / ')}
                          </Notice>
                          <pre className="dshc-kb-pre">{JSON.stringify(patchPreview, null, 2)}</pre>

                          {touchesStableLayer(patchPreview) ? (
                            <label className="dshc-kb-confirm">
                              <input
                                type="checkbox"
                                checked={confirmStable}
                                onChange={(event) => setConfirmStable(event.target.checked)}
                              />
                              <span>
                                我知道这会改掉她的核心设定（称呼 / 身份 / 价值观 / 性格 / 矛盾 / 来历）。
                                没提取到的字段会保留原值，不会被清空。
                              </span>
                            </label>
                          ) : null}

                          <div className="dshc-kb-form__foot">
                            <Button
                              variant="primary"
                              loading={savingPersona}
                              disabled={touchesStableLayer(patchPreview) && !confirmStable}
                              onClick={() => {
                                if (onSavePersona === undefined) return
                                setSavingPersona(true)
                                setSaveResult(undefined)
                                void onSavePersona(patchPreview)
                                  .then(() => {
                                    setSaveResult({ kind: 'ok', text: '已保存。切到「人设」页可以看到改动。' })
                                    setPatchPreview(undefined)
                                    setConfirmStable(false)
                                  })
                                  .catch((cause: unknown) => {
                                    setSaveResult({
                                      kind: 'error',
                                      text: cause instanceof Error ? cause.message : String(cause),
                                    })
                                  })
                                  .finally(() => setSavingPersona(false))
                              }}
                            >
                              写入人设
                            </Button>
                            <span className="dshc-read__meta">写操作 · 会归档旧版本</span>
                          </div>

                          {saveResult === undefined ? null : (
                            <Notice kind={saveResult.kind === 'ok' ? 'success' : 'danger'}>
                              {saveResult.text}
                            </Notice>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </>
              ) : (
                <Notice kind="danger" title="没解析出来">
                  {parsedExtract.error}
                </Notice>
              )}
            </Panel>
          )}
        </>
      ) : null}
    </PageShell>
  )
}

/* ── 清空知识库（B2 ⑥）：确认词模式，不做「一键清空」──────────────────── */

const CLEAR_CONFIRM_WORD = '清空'

function ClearKnowledgeBase({ api, onCleared }: {
  readonly api: KnowledgeApi
  readonly onCleared: () => void
}) {
  const [arming, setArming] = useState(false)
  const [confirmText, setConfirmText] = useState('')
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ kind: 'ok' | 'error'; text: string } | null>(null)

  const run = async (): Promise<void> => {
    if (busy || confirmText.trim() !== CLEAR_CONFIRM_WORD) return
    setBusy(true)
    setResult(null)
    try {
      await api.clear()
      setResult({ kind: 'ok', text: '知识库已清空（文档 / 分段 / 回执一并移除）。' })
      setArming(false)
      setConfirmText('')
      onCleared()
    } catch (cause) {
      setResult({ kind: 'error', text: describeError(cause) })
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="dshc-stack">
      <p className="dshc-read__body">
        移除全部文档、分段与检索回执，<strong>不可恢复</strong>。日常想停用某份资料，用文档详情里的「停用文档」就够了——不必清空整个库。
      </p>
      {!arming ? (
        <Button variant="danger" size="sm" disabled={busy} onClick={() => { setArming(true); setConfirmText('') }}>
          清空知识库…
        </Button>
      ) : (
        <div className="dshc-stack">
          <label className="dshc-read__meta">
            输入「{CLEAR_CONFIRM_WORD}」以继续：
            <input
              className="dshc-input"
              value={confirmText}
              onChange={(event) => setConfirmText(event.target.value)}
              aria-label="清空确认词"
              disabled={busy}
            />
          </label>
          <div className="dshc-kb-page-actions">
            <Button variant="danger" size="sm" loading={busy} disabled={confirmText.trim() !== CLEAR_CONFIRM_WORD} onClick={() => void run()}>
              确认清空
            </Button>
            <Button variant="ghost" size="sm" disabled={busy} onClick={() => setArming(false)}>
              取消
            </Button>
          </div>
        </div>
      )}
      {result === null ? null : (
        <Notice kind={result.kind === 'ok' ? 'success' : 'danger'} variant="inline">{result.text}</Notice>
      )}
    </div>
  )
}

/* ── 回执按文档聚合（B3）：纯前端统计，回执数据一行动都不改 ─────────────── */

interface DocHitSummary {
  readonly docId: string
  readonly title: string
  readonly hits: number
  readonly injected: number
  readonly lastAt: string
}

/**
 * chunkId 形如 `<docId>-c<N>`（`knowledge-chunk.ts` 的固定格式），
 * 剥掉 `-c\d+` 尾巴就是 docId —— 回执不改格式，聚合永远在前端做。
 */
function aggregateReceiptHits(
  receipts: readonly KnowledgeReceipt[],
  titleOf: (docId: string) => string | undefined,
): readonly DocHitSummary[] {
  const map = new Map<string, { docId: string; hits: number; injected: number; lastAt: string }>()
  for (const receipt of receipts) {
    for (const hit of receipt.hits) {
      const docId = hit.chunkId.replace(/-c\d+$/u, '')
      const entry = map.get(docId) ?? { docId, hits: 0, injected: 0, lastAt: receipt.atIso }
      entry.hits += 1
      if (hit.injected) entry.injected += 1
      if (receipt.atIso > entry.lastAt) entry.lastAt = receipt.atIso
      map.set(docId, entry)
    }
  }
  return [...map.values()]
    .sort((a, b) => b.hits - a.hits || (a.docId < b.docId ? -1 : 1))
    .slice(0, 8)
    .map((entry) => ({ ...entry, title: titleOf(entry.docId) ?? entry.docId }))
}

function ReceiptsDocSummary({ receipts, docs }: {
  readonly receipts: readonly KnowledgeReceipt[]
  readonly docs: readonly KnowledgeDoc[]
}) {
  const titleOf = useMemo(() => {
    const byId = new Map(docs.map((doc) => [doc.docId, doc.title]))
    return (docId: string): string | undefined => byId.get(docId)
  }, [docs])
  const summary = useMemo(() => aggregateReceiptHits(receipts, titleOf), [receipts, titleOf])
  if (summary.length === 0) return null
  return (
    <Panel title="按文档聚合的命中" subtitle={`top ${String(summary.length)}`} variant="glass">
      <dl className="dshc-kb-docstats">
        {summary.map((row) => (
          <div key={row.docId} className="dshc-kb-docstats__row">
            <dt className="dshc-kb-docstats__title">{row.title}</dt>
            <dd className="dshc-kb-docstats__count">命中 {String(row.hits)} 次 · 注入 {String(row.injected)} 次</dd>
            <dd className="dshc-kb-docstats__when">{fmtTime(row.lastAt)}</dd>
          </div>
        ))}
      </dl>
    </Panel>
  )
}
