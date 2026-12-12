/**
 * 知识库面板的 API 客户端。
 *
 * 单独一个文件而不是塞进 `companion.ts`：知识库有自己的一套类型
 * （文档 / 段 / 触发判定 / 检索回执），和 `companion.ts` 里那些人设、平台
 * 类型没有交集。混在一起会让那个已经有 24 KB 的文件更难读。
 */

import { call, type AnyTransport } from './transport.ts'

/*
 * 类型与后端唯一真源对齐（2026-12 · A1a）：`src/host/dsh/knowledge-store.ts` 已经
 * 把类别/质量档定稿。**type-only 引用**（运行时零依赖，esbuild 会整句擦掉），
 * 这样后端枚举一变，客户端这里 typecheck 立刻红，而不是等到面板上显示错。
 */
import type { KnowledgeDocCategory, KnowledgeSummaryQuality } from '../../src/host/dsh/knowledge-store.ts'

export type { KnowledgeDocCategory, KnowledgeSummaryQuality }

/* ── 类型 ───────────────────────────────────────────────────────────────── */

/** 一份已挂载的文档。 */
export interface KnowledgeDoc {
  readonly docId: string
  readonly title: string
  /** 原始文件名。 */
  readonly source: string
  readonly kind: 'text' | 'markdown' | 'json'
  readonly chunkCount: number
  readonly charCount: number
  readonly addedAt: string
  readonly enabled: boolean
  /**
   * 知识等级（2026-11-09）。
   *
   * ```
   * world  黑  世界观常识   不可弃用、不可删除
   * skill  红  人物知识     不可单独弃用
   * misc   绿  闲杂知识     可弃用、可删除
   * ```
   * 老数据没有这个字段，面板按 `misc` 显示（最弱但至少可见）。
   */
  readonly tier?: 'world' | 'skill' | 'misc'
  readonly addedBy?: 'user' | 'system' | 'bot'
  readonly note?: string
  /* ── v2 归档字段（2026-12 · A1a，全部可选；老数据没有这些字段照常可读） ── */
  /** 内容分类；后端缺省时由 `effectiveCategory()` 按来源推断（只读推断，不回写）。 */
  readonly category?: KnowledgeDocCategory
  /** 总结质量档（手动上传/常识包为 undefined）。 */
  readonly summaryQuality?: KnowledgeSummaryQuality
  /** 生成这份总结的方式（`VideoUnderstandingMode` 等），徽章 tooltip 用。 */
  readonly summaryMode?: string
  /** 降级结果的下次重试时间（epoch ms），resummarize 节流用。 */
  readonly retryAfterMs?: number
  /** 被检索命中的累计次数（语义对齐记忆侧 recall_count）。 */
  readonly recallCount?: number
  /** 最近一次被检索命中的时间（ISO）。 */
  readonly lastRecalledAt?: string
  /** 归档进库的时间（ISO）；`addedAt` 保留首见时间。 */
  readonly archivedAt?: string
  /** B 站视频号（视频归档用，重总结直取，免正则）。 */
  readonly bvid?: string
  /* ── m115 全文与记忆热度（全部可选；老后端没有这些字段 → 「仅分块摘要」） ── */
  /** 是否存了**完整原文**（`fullTextFileOf` 落盘）；false/缺省 = 只能拿分段拼回去。 */
  readonly hasFullText?: boolean
  /** 完整原文字数（`hasFullText` 为真时才有意义）。 */
  readonly fullTextChars?: number
  /** 记忆强度 0–100（`computeMemoryRetention` 的强度，随时间衰减、被召回后回升）。 */
  readonly memoryStrength?: number
}

/** 命中热度最高的文档（`knowledge/list` 的 stats 汇总，top 5）。 */
export interface KnowledgeTopRecalled {
  readonly docId: string
  readonly title: string
  readonly recallCount: number
  readonly lastRecalledAt?: string
}

/** 面板侧的类别筛选键（`all/upgradeable` 是面板态，其余六类对齐后端枚举）。 */
export type KnowledgeFilterKey =
  | 'all'
  | 'video'
  | 'article'
  | 'research'
  | 'novel'
  | 'note'
  | 'manual'
  | 'upgradeable'

/** 类别中文文案（chips / 徽章 / 统计条共用一份，避免各处自己翻译）。 */
export const KNOWLEDGE_CATEGORY_LABEL: Readonly<Record<string, string>> = {
  video: '视频总结',
  article: '浏览笔记',
  research: '搜集知识',
  novel: '小说阅读',
  note: '学习笔记',
  manual: '手动文档',
}

/** 文档的有效类别徽章文案：认不出的来源按「手动文档」口径显示（对齐 store 语义）。 */
export function categoryLabelOf(doc: Pick<KnowledgeDoc, 'category' | 'source'>): string {
  return KNOWLEDGE_CATEGORY_LABEL[effectiveCategory(doc) ?? 'manual'] ?? '手动文档'
}

/** 总结方式 → 面板短文案（六档理解方式的徽章口径，`video-understanding.ts` 同源）。 */
const SUMMARY_MODE_LABEL: Readonly<Record<string, string>> = {
  'subtitle-llm': '完整字幕总结',
  'subtitle-extract': '字幕摘录',
  'vision-storyboard': '视觉关键帧',
  'metadata-llm': '简介与弹幕总结',
  'vision-cover': '封面视觉总结',
  'metadata-fallback': '视频资料摘录',
}

/** 总结质量/方式徽章：`tone` 对应 `.dshc-badge--ok/--info/--warn`。 */
export interface SummaryBadge {
  readonly text: string
  readonly tone: 'ok' | 'info' | 'warn'
}

/**
 * 质量/方式徽章（B2 ②）。
 *
 * - `high` → ok 绿（完整字幕总结）；
 * - `medium` → info（视觉关键帧 / 字幕摘录 / 简介总结）；
 * - `fallback` 与**可升级的观看记录**（无总结）→ warn 黄「待重试升级」；
 * - 手动上传/常识包（非视频且无质量档）→ undefined（不渲染，避免徽章噪音）。
 */
export function summaryBadgeOf(doc: Pick<KnowledgeDoc, 'category' | 'source' | 'summaryQuality' | 'summaryMode'>): SummaryBadge | undefined {
  if (doc.summaryQuality === 'high') return { text: SUMMARY_MODE_LABEL[doc.summaryMode ?? ''] ?? '完整字幕总结', tone: 'ok' }
  if (doc.summaryQuality === 'medium') {
    if (doc.summaryMode !== undefined && SUMMARY_MODE_LABEL[doc.summaryMode] !== undefined) {
      return { text: SUMMARY_MODE_LABEL[doc.summaryMode] ?? '中等总结', tone: 'info' }
    }
    return { text: '中等总结', tone: 'info' }
  }
  if (doc.summaryQuality === 'fallback') return { text: '待重试升级', tone: 'warn' }
  if (isUpgradeableVideoDoc(doc)) return { text: '待重试升级', tone: 'warn' }
  return undefined
}

/** 来源徽章（B2 ②）：她记下的 / 手动上传 / 系统挂载。 */
export const ADDED_BY_LABEL: Readonly<Record<string, string>> = {
  bot: '她记下的',
  user: '手动上传',
  system: '系统挂载',
}

/**
 * 知识库统计汇总（A5，服务端 `knowledge/list` 响应的**加法**字段）。
 *
 * 旧后端不带 `stats`：`KnowledgeListModel.stats` 为 `undefined`，
 * 界面按"未知"降级（不许拿 0 冒充"空库"）。
 */
export interface KnowledgeDocStats {
  readonly byCategory: Readonly<Record<string, number>>
  readonly enabledCount: number
  readonly totalDocs: number
  readonly totalChunks: number
  /** 视频文档里总结为降级/缺失、值得重新总结的条数。 */
  readonly upgradeableCount: number
  /** Σ recallCount。 */
  readonly recallTotal: number
  readonly topRecalled: readonly KnowledgeTopRecalled[]
  readonly lastReceiptAt?: string
}

export interface KnowledgeListModel {
  readonly docs: readonly KnowledgeDoc[]
  readonly totalChunks: number
  readonly enabledCount: number
  /** 数据目录（排障用，面板上折叠显示）。 */
  readonly root: string
  /** v2 统计汇总（A5）：旧后端省略时为 undefined。 */
  readonly stats?: KnowledgeDocStats
}

export interface KnowledgeChunkPage {
  readonly chunks: readonly {
    readonly chunkId: string
    readonly headingPath: readonly string[]
    readonly text: string
    readonly ordinal: number
    readonly charCount: number
  }[]
  readonly total: number
}

/**
 * 一份资料的全文读取结果（m115，`knowledge/fulltext`）。
 *
 * 两种模式共用这一个形状：
 *   · 连续读 —— `content` 是从 `offset` 起的 `limit` 字切片，`truncated` 表示后面还有；
 *   · 关键词查 —— 传了 `query` 时 `matchedExcerpts` 有值、`content` 是它的拼接，
 *     此时 `truncated` **不**代表"还没读完"，界面不该出「继续加载」。
 */
export interface KnowledgeFullTextPage {
  readonly docId: string
  /** 真 = 读到的是落盘原文；假 = 旧库没有原文，内容由分段拼回（提示会失真）。 */
  readonly hasFullText: boolean
  /** 整份原文总字数（不是本次切片的长度）。 */
  readonly totalChars: number
  /** 本次切片的起点（服务端夹过的值）。 */
  readonly offset: number
  readonly content: string
  /** 后面还有没读完的内容（关键词模式下恒为 false）。 */
  readonly truncated: boolean
  /** 关键词命中的片段（传了 `query` 才有；可能为空数组 = 没命中）。 */
  readonly matchedExcerpts?: readonly string[]
  readonly recallCount: number
  readonly lastRecalledAt?: string
  readonly memoryStrength: number
}

/** 触发判定结果。 */
export type TriggerVerdict =
  | {
      readonly kind: 'retrieve'
      readonly trigger: 'explicit-reference' | 'trigger-word' | 'recall' | 'persona-gap' | 'manual'
      readonly query: string
      readonly because: string
    }
  | { readonly kind: 'skip'; readonly reason: string; readonly because: string }

/** 一条命中。 */
export interface KnowledgeHit {
  readonly chunkId: string
  readonly docTitle: string
  readonly headingPath: readonly string[]
  readonly text: string
  readonly charCount: number
  readonly score: number
  readonly ranks: {
    readonly keyword?: number
    readonly vector?: number
    readonly title?: number
  }
}

/**
 * 检索测试的完整结果。
 *
 * **每一项都要展示给用户**：这套调用逻辑对用户来说必须可验证，
 * 少了「为什么没查」「为什么少了一段」任何一项，它就是个黑盒。
 */
export interface KnowledgeProbeModel {
  readonly verdict: TriggerVerdict
  readonly hits: readonly KnowledgeHit[]
  readonly injected: string
  readonly injectedIds: readonly string[]
  readonly routes: { readonly keyword: boolean; readonly vector: boolean; readonly title: boolean }
  readonly totalChars: number
  readonly truncated: boolean
  readonly skipped: readonly { readonly chunkId: string; readonly why: string }[]
  readonly vocabularySize: number
  readonly docCount: number
  readonly chunkCount: number
  readonly latencyMs: number
}

/** 一条检索回执。 */
export interface KnowledgeReceipt {
  readonly atIso: string
  readonly origin?: 'dialogue' | 'probe'
  readonly trigger: string
  readonly query: string
  readonly hits: readonly { readonly chunkId: string; readonly score: number; readonly chars: number; readonly injected: boolean }[]
  readonly truncated: boolean
  readonly totalChars: number
  readonly latencyMs: number
  readonly skipped: readonly { readonly chunkId: string; readonly why: string }[]
}

/** 诊断快照（接线状态）。 */
export interface KnowledgeDiagnoseModel {
  readonly chunks: number
  readonly docs: number
  readonly vocabulary: number
  readonly sessions: readonly {
    readonly sessionId: string
    readonly hasMessage: boolean
    readonly messagePreview: string
    readonly ageMs: number
    readonly lastQuery: string
  }[]
}

export interface KnowledgeScopeOption {
  readonly scopeKey: string
  readonly label: string
  readonly mode: 'all' | 'selected' | 'off'
  readonly docIds: readonly string[]
}

/** 只读联想检索的一条命中（B8：doc 级，不带段正文）。 */
export interface KnowledgeSearchHit {
  readonly docId: string
  readonly title: string
  readonly category?: KnowledgeDocCategory
  readonly summaryQuality?: KnowledgeSummaryQuality
  readonly hitScore: number
}

export interface KnowledgeSearchResult {
  readonly docs: readonly KnowledgeSearchHit[]
}

/** `resummarize` 的返回（A6）：新总结的方式与质量档 + 更新后的文档。 */
export interface KnowledgeResummarizeResult {
  readonly docId: string
  readonly mode?: string
  readonly modeLabel?: string
  readonly summaryQuality?: KnowledgeSummaryQuality
  readonly doc?: KnowledgeDoc
}

export interface KnowledgeApi {
  readonly list: () => Promise<KnowledgeListModel>
  readonly scopes?: () => Promise<readonly KnowledgeScopeOption[]>
  readonly saveScope?: (rule: Omit<KnowledgeScopeOption, 'label'>) => Promise<void>
  readonly chunks: (docId: string, offset: number, limit: number) => Promise<KnowledgeChunkPage>
  /**
   * 读资料全文（m115）：连续切片 + 可选关键词检索。
   *
   * 服务端约束（`client-routes.ts` 已校验，超了直接 400）：`limit` 1–24000；`query` 截到 256 字。
   */
  readonly fulltext: (docId: string, options?: { readonly offset?: number; readonly limit?: number; readonly query?: string }) => Promise<KnowledgeFullTextPage>
  readonly mount: (input: {
    source: string
    title?: string
    kind?: string
    text: string
    note?: string
    /** 等级（2026-11-09）：world / skill / misc。 */
    tier?: string
  }) => Promise<KnowledgeDoc>
  readonly toggle: (docId: string, enabled: boolean) => Promise<void>
  readonly remove: (docId: string) => Promise<void>
  readonly probe: (message: string, options?: { budgetChars?: number; topK?: number; mode?: 'auto' | 'direct'; scopeKey?: string }) => Promise<KnowledgeProbeModel>
  readonly receipts: (limit?: number) => Promise<readonly KnowledgeReceipt[]>
  /** 诊断：缓存状态 + 各会话快照（接线通没通看这里）。 */
  readonly diagnose: (limit?: number) => Promise<KnowledgeDiagnoseModel>
  readonly clear: () => Promise<void>
  /**
   * 重新总结 / 升级一份 B 站视频文档（A6，写操作 · 180s 超时）。
   *
   * 失败语义：`INVALID_ARGUMENT`（不是视频文档）/ `RATE_LIMITED`（刚失败过，retryAfterMs 未到）/
   * `BACKEND_ERROR`（暂时取不到字幕或简介，服务端已排好重试时间）。
   */
  readonly resummarize: (docId: string) => Promise<KnowledgeResummarizeResult>
  /**
   * 只读联想检索（B8）：不做触发判定、**不追加回执**。
   * 记忆抽屉 / 星图节点面板的"相关知识"用它自动联想，不会污染 receipts.jsonl。
   */
  readonly search: (q: string, opts?: { readonly topK?: number; readonly budgetChars?: number }) => Promise<KnowledgeSearchResult>
}

/* ── 解析辅助（与 companion.ts 同风格，容忍脏数据） ─────────────────────── */

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const str = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
const num = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const bool = (value: unknown): boolean => value === true

const CATEGORIES: readonly KnowledgeDocCategory[] = ['video', 'article', 'research', 'novel', 'note', 'manual']
const QUALITIES: readonly KnowledgeSummaryQuality[] = ['high', 'medium', 'fallback']

const categoryOf = (value: unknown): KnowledgeDocCategory | undefined =>
  typeof value === 'string' && (CATEGORIES as readonly string[]).includes(value)
    ? (value as KnowledgeDocCategory)
    : undefined

const qualityOf = (value: unknown): KnowledgeSummaryQuality | undefined =>
  typeof value === 'string' && (QUALITIES as readonly string[]).includes(value)
    ? (value as KnowledgeSummaryQuality)
    : undefined

/*
 * 从来源串推断内容分类（2026-12 · A1a，`knowledge-store.ts inferCategory` 的面板侧镜像）。
 *
 * 归档方写入的 `source` 形如 `视频总结 · …`、`阅读记录 · 小说 · …`；老数据没有
 * `category` 字段，服务端会把推断值带在 list 响应里 —— 但**更老的后端**连这步都没有，
 * 所以面板自己留一份同规则推断（只读，不回写盘）。两边规则必须逐字对齐。
 */
export function inferCategoryFromSource(source: string): KnowledgeDocCategory | undefined {
  const text = typeof source === 'string' ? source : ''
  if (text.includes('视频总结') || text.includes('观看记录')) return 'video'
  if (text.includes('阅读记录 · 小说')) return 'novel'
  if (text.includes('主动检索')) return 'research'
  if (text.includes('学习笔记')) return 'note'
  if (/^(?:阅读记录|资讯记录|主动查阅)/u.test(text.trim())) return 'article'
  return undefined
}

/** 文档的有效分类：显式 `category` 优先，老数据按来源前缀推断。 */
export function effectiveCategory(doc: Pick<KnowledgeDoc, 'category' | 'source'>): KnowledgeDocCategory | undefined {
  return doc.category ?? inferCategoryFromSource(doc.source)
}

/** 视频归档且总结是降级/缺失（值得重新总结升级）—— `isUpgradeableVideoDoc` 的面板侧口径。 */
export function isUpgradeableVideoDoc(doc: Pick<KnowledgeDoc, 'category' | 'source' | 'summaryQuality'>): boolean {
  return effectiveCategory(doc) === 'video' && doc.summaryQuality !== 'high' && doc.summaryQuality !== 'medium'
}

/* ── 全文与记忆热度的展示口径（m115，纯函数；界面与测试共用一份） ─────────── */

/**
 * 字数的中文写法：过万压成「1.2万字」，万以内加千分位「3,450 字」。
 *
 * `4.0万字` 读起来像机器输出，所以 `%` 之后取整时扣掉多余的 `.0`；
 * 负数/非有限值一律当 0 —— 这三个字段都来自磁盘，脏值不配显示成「NaN 字」。
 */
export function formatCharCount(chars: number | undefined): string {
  const value = typeof chars === 'number' && Number.isFinite(chars) ? Math.max(0, Math.trunc(chars)) : 0
  if (value >= 10_000) {
    const wan = Math.round((value / 10_000) * 10) / 10
    return `${wan.toFixed(1).replace(/\.0$/u, '')}万字`
  }
  return `${value.toLocaleString('zh-CN')} 字`
}

/** 记忆强度的三档（阈值与 CSS 的 `[data-tone]` 一一对应）。 */
export type MemoryStrengthTone = 'high' | 'medium' | 'low'

export const MEMORY_STRENGTH_THRESHOLDS = { high: 70, medium: 35 } as const

/** 强度 → 档位：≥70 高、35–69 中、<35 低。缺省按 0 处理（老数据没算过强度）。 */
export function memoryStrengthTone(strength: number | undefined): MemoryStrengthTone {
  const value = typeof strength === 'number' && Number.isFinite(strength) ? Math.min(100, Math.max(0, strength)) : 0
  if (value >= MEMORY_STRENGTH_THRESHOLDS.high) return 'high'
  if (value >= MEMORY_STRENGTH_THRESHOLDS.medium) return 'medium'
  return 'low'
}

/** 夹到 0–100 的整数百分比（进度条 `inline-size` 直接用）。 */
export function clampPercent(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(100, Math.max(0, Math.round(value))) : 0
}

/**
 * 「最近回想」的相对时间：只给粗粒度（刚刚 / N 分钟前 / N 小时前 / N 天前 / N 个月前）。
 *
 * 卡片上要的是「她还记得吗」而不是精确到秒，绝对时间已经在详情页的 `最近召回` 里。
 * 时间解析失败或未来时间（时钟漂移）返回 undefined —— 宁可不出这一句。
 */
export function formatRecallAgo(lastRecalledAt: string | undefined, nowMs: number = Date.now()): string | undefined {
  if (typeof lastRecalledAt !== 'string' || lastRecalledAt.trim() === '') return undefined
  const at = Date.parse(lastRecalledAt)
  if (!Number.isFinite(at)) return undefined
  const minutes = Math.floor((nowMs - at) / 60_000)
  if (minutes < 0) return undefined
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${String(minutes)} 分钟前`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${String(hours)} 小时前`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${String(days)} 天前`
  const months = Math.floor(days / 30)
  return months < 12 ? `${String(months)} 个月前` : `${String(Math.floor(days / 365))} 年前`
}

/**
 * 绝对时刻 → 本地「YYYY-MM-DD HH:mm」。
 *
 * 详情栏里原来直接铺 ISO 原文（`2026-12-06T06:24:23.279Z`）：一行放不下、换行后
 * 把事实网格撑开，而且 UTC 的 `Z` 会让人读成本地时间。这里只给到分钟 ——
 * 召回时间不需要毫秒，精确到秒反而占宽度。
 *
 * 解析失败返回 `—`：宁可显式地说"没有"，也不回显一串看不懂的原文。
 */
export function formatMoment(iso: string | undefined): string {
  if (typeof iso !== 'string' || iso.trim() === '') return '—'
  const at = new Date(iso)
  if (Number.isNaN(at.getTime())) return '—'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${String(at.getFullYear())}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`
}

function parseDoc(raw: unknown): KnowledgeDoc {
  const record = asRecord(raw)
  const kindRaw = str(record['kind'])
  return {
    docId: str(record['docId']) ?? '',
    title: str(record['title']) ?? '（未命名）',
    source: str(record['source']) ?? '',
    kind: kindRaw === 'markdown' || kindRaw === 'json' ? kindRaw : 'text',
    chunkCount: num(record['chunkCount']) ?? 0,
    charCount: num(record['charCount']) ?? 0,
    addedAt: str(record['addedAt']) ?? '',
    // 缺省当启用：后端明确写了 false 才停用
    enabled: record['enabled'] !== false,
    /*
     * 等级与来源（2026-11-09）。
     *
     * 这里也是逐字段重建 —— 和 `knowledge-store.ts` 的 `readDocs`、
     * `index.ts` 的 `mount` 一样，**新字段必须显式搬**。
     * 这条链上已经踩了三次同一个坑（写进去、传过去、读出来各丢一次），
     * 所以这里宁可写长一点也要把它列全。
     */
    ...(str(record['tier']) === 'world' || str(record['tier']) === 'skill' || str(record['tier']) === 'misc'
      ? { tier: str(record['tier']) as 'world' | 'skill' | 'misc' }
      : {}),
    ...(str(record['addedBy']) === 'user' || str(record['addedBy']) === 'system' || str(record['addedBy']) === 'bot'
      ? { addedBy: str(record['addedBy']) as 'user' | 'system' | 'bot' }
      : {}),
    ...(str(record['note']) === undefined ? {} : { note: str(record['note']) ?? '' }),
    /*
     * v2 归档字段（2026-12 · A1a）——第 4 个"逐字段搬运点"。
     * 全部严格校验：类别/质量不在枚举里就当 undefined（老数据语义），
     * 数字非有限值同样丢弃，宁可少显示也不显示脏值。
     */
    ...(categoryOf(record['category']) === undefined ? {} : { category: categoryOf(record['category']) }),
    ...(qualityOf(record['summaryQuality']) === undefined ? {} : { summaryQuality: qualityOf(record['summaryQuality']) }),
    ...(str(record['summaryMode']) === undefined ? {} : { summaryMode: str(record['summaryMode']) }),
    ...(num(record['retryAfterMs']) === undefined ? {} : { retryAfterMs: num(record['retryAfterMs']) }),
    ...(num(record['recallCount']) === undefined ? {} : { recallCount: num(record['recallCount']) }),
    ...(str(record['lastRecalledAt']) === undefined ? {} : { lastRecalledAt: str(record['lastRecalledAt']) }),
    ...(str(record['archivedAt']) === undefined ? {} : { archivedAt: str(record['archivedAt']) }),
    ...(str(record['bvid']) === undefined ? {} : { bvid: str(record['bvid']) }),
    /*
     * m115 全文字段 —— 第 5 个"逐字段搬运点"，同一个坑不再踩第 4 次。
     * `hasFullText` 严格按 `=== true`：老后端不发这个键，缺省必须是「没有全文」，
     * 不能靠真值判断把字符串 `'false'` 或者 1 当成有原文。
     */
    ...(record['hasFullText'] === true ? { hasFullText: true } : {}),
    ...(num(record['fullTextChars']) === undefined ? {} : { fullTextChars: num(record['fullTextChars']) }),
    ...(num(record['memoryStrength']) === undefined
      ? {}
      : { memoryStrength: Math.min(100, Math.max(0, Math.round(num(record['memoryStrength']) ?? 0))) }),
  }
}

const numericEntries = (value: unknown): Record<string, number> => {
  const record = asRecord(value)
  const out: Record<string, number> = {}
  for (const [key, count] of Object.entries(record)) {
    const parsed = num(count)
    if (parsed !== undefined) out[key] = parsed
  }
  return out
}

/** 解析 `knowledge/list` 的 `stats` 汇总（A5 加法字段）：缺失/为空时返回 undefined。 */
function parseDocStats(raw: unknown): KnowledgeDocStats | undefined {
  const record = asRecord(raw)
  // 旧后端不带 stats：空对象按"未知"处理，不拿 0 冒充"空库"
  if (Object.keys(record).length === 0) return undefined
  return {
    byCategory: numericEntries(record['byCategory']),
    enabledCount: num(record['enabledCount']) ?? 0,
    totalDocs: num(record['totalDocs']) ?? 0,
    totalChunks: num(record['totalChunks']) ?? 0,
    upgradeableCount: num(record['upgradeableCount']) ?? 0,
    recallTotal: num(record['recallTotal']) ?? 0,
    topRecalled: asArray(record['topRecalled']).flatMap((item) => {
      const entry = asRecord(item)
      const docId = str(entry['docId'])
      const recallCount = num(entry['recallCount'])
      if (docId === undefined || recallCount === undefined) return []
      return [{
        docId,
        title: str(entry['title']) ?? '（未命名）',
        recallCount,
        ...(str(entry['lastRecalledAt']) === undefined ? {} : { lastRecalledAt: str(entry['lastRecalledAt']) }),
      }]
    }),
    ...(str(record['lastReceiptAt']) === undefined ? {} : { lastReceiptAt: str(record['lastReceiptAt']) }),
  }
}

/** 解析 `resummarize` 响应（A6）：`{ docId, mode, modeLabel, summaryQuality, doc }`。 */
function parseResummarize(raw: unknown): KnowledgeResummarizeResult {
  const record = asRecord(raw)
  return {
    docId: str(record['docId']) ?? '',
    ...(str(record['mode']) === undefined ? {} : { mode: str(record['mode']) }),
    ...(str(record['modeLabel']) === undefined ? {} : { modeLabel: str(record['modeLabel']) }),
    ...(qualityOf(record['summaryQuality']) === undefined ? {} : { summaryQuality: qualityOf(record['summaryQuality']) }),
    ...(record['doc'] === undefined ? {} : { doc: parseDoc(record['doc']) }),
  }
}

/** 解析 `search` 响应（B8）：`{ docs: [{ docId, title, category, summaryQuality, hitScore }] }`。 */
function parseSearch(raw: unknown): KnowledgeSearchResult {
  const record = asRecord(raw)
  return {
    docs: asArray(record['docs']).flatMap((item) => {
      const entry = asRecord(item)
      const docId = str(entry['docId'])
      if (docId === undefined) return []
      return [{
        docId,
        title: str(entry['title']) ?? '（未命名）',
        ...(categoryOf(entry['category']) === undefined ? {} : { category: categoryOf(entry['category']) }),
        ...(qualityOf(entry['summaryQuality']) === undefined ? {} : { summaryQuality: qualityOf(entry['summaryQuality']) }),
        hitScore: num(entry['hitScore']) ?? 0,
      }]
    }),
  }
}

/**
 * 解析 `knowledge/fulltext`（m115）。
 *
 * `matchedExcerpts` 要区分「没传 query」和「传了但没命中」：
 * 前者允许缺省（服务端不发这个键），后者是空数组 —— 界面靠这个画出"没有找到"而不是"还没查"。
 * 只要服务端发了这个键就原样保留，哪怕它是空的。
 */
function parseFullText(raw: unknown): KnowledgeFullTextPage {
  const record = asRecord(raw)
  return {
    docId: str(record['docId']) ?? '',
    hasFullText: record['hasFullText'] === true,
    totalChars: num(record['totalChars']) ?? 0,
    offset: num(record['offset']) ?? 0,
    content: str(record['content']) ?? '',
    truncated: record['truncated'] === true,
    ...(record['matchedExcerpts'] === undefined
      ? {}
      : {
          matchedExcerpts: asArray(record['matchedExcerpts']).filter(
            (excerpt): excerpt is string => typeof excerpt === 'string',
          ),
        }),
    recallCount: num(record['recallCount']) ?? 0,
    ...(str(record['lastRecalledAt']) === undefined ? {} : { lastRecalledAt: str(record['lastRecalledAt']) }),
    memoryStrength: Math.min(100, Math.max(0, Math.round(num(record['memoryStrength']) ?? 0))),
  }
}

function parseVerdict(raw: unknown): TriggerVerdict {  const record = asRecord(raw)
  if (record['kind'] === 'retrieve') {
    const triggerRaw = str(record['trigger']) ?? 'manual'
    const trigger =
      triggerRaw === 'explicit-reference' ||
      triggerRaw === 'trigger-word' ||
      triggerRaw === 'recall' ||
      triggerRaw === 'persona-gap'
        ? triggerRaw
        : 'manual'
    return {
      kind: 'retrieve',
      trigger,
      query: str(record['query']) ?? '',
      because: str(record['because']) ?? '',
    }
  }
  return {
    kind: 'skip',
    reason: str(record['reason']) ?? 'no-signal',
    because: str(record['because']) ?? '',
  }
}

function parseHit(raw: unknown): KnowledgeHit {
  const record = asRecord(raw)
  const ranks = asRecord(record['ranks'])
  return {
    chunkId: str(record['chunkId']) ?? '',
    docTitle: str(record['docTitle']) ?? '',
    headingPath: asArray(record['headingPath']).map((part) => String(part)),
    text: str(record['text']) ?? '',
    charCount: num(record['charCount']) ?? 0,
    score: num(record['score']) ?? 0,
    ranks: {
      ...(num(ranks['keyword']) === undefined ? {} : { keyword: num(ranks['keyword']) }),
      ...(num(ranks['vector']) === undefined ? {} : { vector: num(ranks['vector']) }),
      ...(num(ranks['title']) === undefined ? {} : { title: num(ranks['title']) }),
    },
  }
}

function parseReceipt(raw: unknown): KnowledgeReceipt {
  const record = asRecord(raw)
  return {
    atIso: str(record['atIso']) ?? '',
    ...(record['origin'] === 'dialogue' || record['origin'] === 'probe' ? { origin: record['origin'] } : {}),
    trigger: str(record['trigger']) ?? '',
    query: str(record['query']) ?? '',
    hits: asArray(record['hits']).map((item) => {
      const hit = asRecord(item)
      return {
        chunkId: str(hit['chunkId']) ?? '',
        score: num(hit['score']) ?? 0,
        chars: num(hit['chars']) ?? 0,
        injected: bool(hit['injected']),
      }
    }),
    truncated: bool(record['truncated']),
    totalChars: num(record['totalChars']) ?? 0,
    latencyMs: num(record['latencyMs']) ?? 0,
    skipped: asArray(record['skipped']).map((item) => {
      const skip = asRecord(item)
      return { chunkId: str(skip['chunkId']) ?? '', why: str(skip['why']) ?? '' }
    }),
  }
}

/* ── 工厂 ───────────────────────────────────────────────────────────────── */

export function createKnowledgeApi(transport: AnyTransport): KnowledgeApi {
  return {
    list: async () => {
      const raw = asRecord(await call(transport, 'knowledgeList'))
      return {
        docs: asArray(raw['docs']).map(parseDoc),
        totalChunks: num(raw['totalChunks']) ?? 0,
        enabledCount: num(raw['enabledCount']) ?? 0,
        root: str(raw['root']) ?? '',
        // v2 统计汇总（A5 加法字段）：旧后端没有 → undefined，界面按"未知"降级
        ...(parseDocStats(raw['stats']) === undefined ? {} : { stats: parseDocStats(raw['stats']) }),
      }
    },

    scopes: async () => {
      const raw = asRecord(await call(transport, 'knowledgeScopes'))
      return asArray(raw['scopes']).flatMap((item) => {
        const scope = asRecord(item)
        const scopeKey = str(scope['scopeKey'])
        const mode = scope['mode']
        if (scopeKey === undefined || (mode !== 'all' && mode !== 'selected' && mode !== 'off')) return []
        return [{
          scopeKey,
          label: str(scope['label']) ?? scopeKey,
          mode,
          docIds: asArray(scope['docIds']).filter((id): id is string => typeof id === 'string'),
        }]
      })
    },

    saveScope: async (rule) => {
      await call(transport, 'knowledgeSetScope', rule)
    },

    chunks: async (docId, offset, limit) => {
      const raw = asRecord(await call(transport, 'knowledgeChunks', undefined, { docId, offset, limit }))
      return {
        chunks: asArray(raw['chunks']).map((item) => {
          const chunk = asRecord(item)
          return {
            chunkId: str(chunk['chunkId']) ?? '',
            headingPath: asArray(chunk['headingPath']).filter((heading): heading is string => typeof heading === 'string'),
            text: str(chunk['text']) ?? '',
            ordinal: num(chunk['ordinal']) ?? 0,
            charCount: num(chunk['charCount']) ?? 0,
          }
        }),
        total: num(raw['total']) ?? 0,
      }
    },

    fulltext: async (docId, options = {}) => {
      const { offset = 0, limit = 6000, query } = options
      const raw = await call(transport, 'knowledgeFulltext', undefined, {
        docId,
        offset,
        limit,
        // 空串不发：`routeUrl` 本来也会丢掉空值，这里显式化免得以后被改成"总是发"
        ...(query === undefined || query.trim() === '' ? {} : { query: query.trim() }),
      })
      return parseFullText(raw)
    },

    mount: async (input) => {
      const raw = asRecord(await call(transport, 'knowledgeMount', input))
      return parseDoc(raw['doc'])
    },

    toggle: async (docId, enabled) => {
      await call(transport, 'knowledgeToggle', { docId, enabled })
    },

    remove: async (docId) => {
      await call(transport, 'knowledgeRemove', { docId })
    },

    probe: async (message, options) => {
      const raw = asRecord(
        await call(transport, 'knowledgeProbe', {
          message,
          ...(options?.budgetChars === undefined ? {} : { budgetChars: options.budgetChars }),
          ...(options?.topK === undefined ? {} : { topK: options.topK }),
          ...(options?.mode === undefined ? {} : { mode: options.mode }),
          ...(options?.scopeKey === undefined ? {} : { scopeKey: options.scopeKey }),
        }),
      )
      const routes = asRecord(raw['routes'])
      return {
        verdict: parseVerdict(raw['verdict']),
        hits: asArray(raw['hits']).map(parseHit),
        injected: str(raw['injected']) ?? '',
        injectedIds: asArray(raw['injectedIds']).map((item) => String(item)),
        routes: {
          keyword: bool(routes['keyword']),
          vector: bool(routes['vector']),
          title: bool(routes['title']),
        },
        totalChars: num(raw['totalChars']) ?? 0,
        truncated: bool(raw['truncated']),
        skipped: asArray(raw['skipped']).map((item) => {
          const skip = asRecord(item)
          return { chunkId: str(skip['chunkId']) ?? '', why: str(skip['why']) ?? '' }
        }),
        vocabularySize: num(raw['vocabularySize']) ?? 0,
        docCount: num(raw['docCount']) ?? 0,
        chunkCount: num(raw['chunkCount']) ?? 0,
        latencyMs: num(raw['latencyMs']) ?? 0,
      }
    },

    receipts: async (limit) => {
      const raw = asRecord(
        await call(transport, 'knowledgeReceipts', undefined, limit === undefined ? undefined : { limit }),
      )
      return asArray(raw['receipts']).map(parseReceipt)
    },

    diagnose: async (limit) => {
      const raw = asRecord(
        await call(transport, 'knowledgeDiagnose', undefined, limit === undefined ? undefined : { limit }),
      )
      return {
        chunks: num(raw['chunks']) ?? 0,
        docs: num(raw['docs']) ?? 0,
        vocabulary: num(raw['vocabulary']) ?? 0,
        sessions: asArray(raw['sessions']).map((item) => {
          const record = asRecord(item)
          return {
            sessionId: str(record['sessionId']) ?? '',
            hasMessage: bool(record['hasMessage']),
            messagePreview: str(record['messagePreview']) ?? '',
            ageMs: num(record['ageMs']) ?? 0,
            lastQuery: str(record['lastQuery']) ?? '',
          }
        }),
      }
    },

    clear: async () => {
      await call(transport, 'knowledgeClear')
    },

    resummarize: async (docId) => parseResummarize(
      await call(transport, 'knowledgeResummarize', { docId }),
    ),

    search: async (q, opts) => parseSearch(
      await call(transport, 'knowledgeSearch', undefined, {
        q,
        ...(opts?.topK === undefined ? {} : { topK: opts.topK }),
        ...(opts?.budgetChars === undefined ? {} : { budgetChars: opts.budgetChars }),
      }),
    ),
  }
}
