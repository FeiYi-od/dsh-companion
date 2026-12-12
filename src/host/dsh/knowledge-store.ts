/**
 * 知识库 · 持久化（**唯一碰盘的地方**）。
 *
 * 布局：
 * ```
 * <dataDir>/knowledge/
 *   ├─ docs.json               文档清单（标题/来源/开关/时间）
 *   ├─ chunks/<docId>.json     该文档切好的段
 *   ├─ fulltext/<docId>.txt    该文档的全文
 *   └─ receipts.jsonl          检索回执（追加写，一行一条）
 * ```
 *
 * ## 为什么段单独一个文件
 *
 * 一个中型文档能切出几百段、几百 KB。全塞进 `docs.json` 的话：
 * ```
 * ① 改一个文档的启用开关，要把整个几百 KB 重写一遍
 * ② 读文档列表必须解析全部段，面板打开会卡
 * ```
 * 分开之后 `docs.json` 只有几 KB，段按需读，开关切换只碰小文件。
 *
 * ## 原子写
 *
 * 和 `appearance-store` 同一套：先写 `<file>.<uuid>.tmp` 再 `rename`。
 * 半截 JSON 会让下次启动直接读崩，而 `rename` 在同一文件系统上是原子的。
 *
 * ## 回执用 JSONL 不是 JSON
 *
 * 回执是只追加的流水，从不修改历史。JSONL 追加一行就够，
 * 不用像 JSON 那样"读全部 → 改 → 写全部"。而且天然可以按行截断（保留最近 N 条）。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { computeMemoryRetention } from '../../core/knowledge/memory-retention.ts'

import type { KnowledgeChunk } from '../../core/knowledge/knowledge-chunk.ts'

export { computeMemoryRetention }

/**
 * 文档内容分类（2026-12 · 知识库 A1a）。
 *
 * `video/article/research/novel/note` 是「她经历过的事」——归档/学习来的，
 * 允许随时间淡忘；`manual` 是用户自己挂的手册，永远当参考资料。
 */
export const KNOWLEDGE_DOC_CATEGORIES = ['video', 'article', 'research', 'novel', 'novel_reading', 'note', 'manual'] as const
export type KnowledgeDocCategory = (typeof KNOWLEDGE_DOC_CATEGORIES)[number]

/** 总结质量：`fallback` 是不完整的降级结果，值得稍后重试升级。 */
export const KNOWLEDGE_SUMMARY_QUALITIES = ['high', 'medium', 'fallback'] as const
export type KnowledgeSummaryQuality = (typeof KNOWLEDGE_SUMMARY_QUALITIES)[number]

/** 一份已挂载的文档。 */
export interface KnowledgeDocRecord {
  readonly docId: string
  /** 显示名，默认取文件名（去扩展名）。 */
  readonly title: string
  /** 原始文件名。 */
  readonly source: string
  readonly kind: 'text' | 'markdown' | 'json'
  readonly chunkCount: number
  readonly charCount: number
  readonly addedAt: string
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly hasFullText?: boolean
  readonly fullTextChars?: number
  readonly memoryStrength?: number
  /** 停用后不参与检索，但不清除数据。 */
  readonly enabled: boolean
  /**
   * 知识等级（2026-11-09）。
   *
   * ```
   * world  黑  世界观常识   不可弃用、不可删除，随世界观整批替换
   * skill  红  人物知识     不可单独弃用，随人设变更调整
   * misc   绿  闲杂知识     可弃用、可删除
   * ```
   * 老数据没有这个字段，读的时候按 `misc` 处理（最低权重，但至少还在）。
   */
  readonly tier?: 'world' | 'skill' | 'misc'
  /** 可选的说明（用户自己写的，方便记这是哪来的）。 */
  readonly note?: string
  /**
   * 谁加进来的（2026-11-09）。
   *
   * `user` 用户手动上传 · `system` 按世界观/人设自动挂 · `bot` 她自己学的。
   * 用来看住「Bot 只能加红绿、不能删任何东西」这条规则 —— 删之前要查这个字段。
   */
  readonly addedBy?: 'user' | 'system' | 'bot'
  /* ── v2 归档字段（全部可选；老数据没有这些字段照常可读） ─────────────── */
  /** 内容分类（推断自来源或归档时显式给出）。 */
  readonly category?: KnowledgeDocCategory
  /** 总结质量；缺省视为未知（不降权）。 */
  readonly summaryQuality?: KnowledgeSummaryQuality
  /** 生成这份总结的方式（`VideoUnderstandingMode` 等）。 */
  readonly summaryMode?: string
  /** 降级结果的下次重试时间（毫秒时间戳），由归档方写入。 */
  readonly retryAfterMs?: number
  /** 被检索命中的累计次数。 */
  readonly recallCount?: number
  /** 最近一次被检索命中的时间。 */
  readonly lastRecalledAt?: string
  /** 归档进库的时间（用于新鲜度衰减）。 */
  readonly archivedAt?: string
  /** B 站视频号（B 站归档用，便于二次理解升级时反查）。 */
  readonly bvid?: string
}

/** 一次检索的回执。 */
export interface KnowledgeReceiptRecord {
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

export interface FullTextOptions {
  readonly offset?: number
  readonly limit?: number
  readonly query?: string
}

export type FullTextResult =
  | { readonly ok: true; readonly docId: string; readonly hasFullText: boolean; readonly totalChars: number
      readonly offset: number; readonly content: string; readonly truncated: boolean
      readonly matchedExcerpts?: readonly string[]; readonly recallCount: number
      readonly lastRecalledAt?: string; readonly memoryStrength: number }
  | { readonly ok: false; readonly reason: string }

export function knowledgeMemorySummary(doc: KnowledgeDocRecord, nowMs = Date.now()) {
  return {
    hasFullText: doc.hasFullText ?? false,
    fullTextChars: doc.fullTextChars ?? 0,
    recallCount: doc.recallCount ?? 0,
    ...(doc.lastRecalledAt === undefined ? {} : { lastRecalledAt: doc.lastRecalledAt }),
    memoryStrength: computeMemoryRetention({ ...doc, createdAt: doc.createdAt ?? doc.addedAt }, nowMs).strength,
  }
}

export interface KnowledgeStore {
  readFullText(docId: string, options?: FullTextOptions): Promise<FullTextResult>
  recordRecall(docId: string, mode?: 'associative' | 'deep', nowMs?: number): Promise<void>
  /** 文档清单。 */
  listDocs(): Promise<readonly KnowledgeDocRecord[]>
  /** 写入/更新一份文档的元数据（不动它的段）。 */
  upsertDoc(record: KnowledgeDocRecord): Promise<void>
  /** 一次提交段与清单，避免并行导入或移除造成两者不一致。 */
  saveDocument(record: KnowledgeDocRecord, chunks: readonly KnowledgeChunk[], fullText?: string): Promise<void>
  /** 在存储串行队列内原子校验目标文档仍存在后写入段与清单，防止删除/清空后被复活，并保留最新用户状态。 */
  saveDocumentIfExists?(
    record: KnowledgeDocRecord,
    chunks: readonly KnowledgeChunk[],
    targetIds: readonly string[],
    fullText?: string,
  ): Promise<boolean>
  setDocEnabled(docId: string, enabled: boolean): Promise<boolean>
  /**
   * 只改文档元数据的几个字段（2026-12 · 重审修复）。
   *
   * ## 为什么不是 `upsertDoc({ ...旧快照, 字段 })`
   *
   * 调用方手里那份文档常常是**几秒前读的**。把整份旧快照写回去等于：
   * ```
   * ① 期间被删掉的文档被"复活"（总结失败的文档又回来了）
   * ② 期间用户手动停用/改写的内容被旧值覆盖
   * ```
   * 所以这里在同一个 `enqueue` 里读-改-写：文档已不存在就返回 `false`（不新建），
   * 其余字段一律保留当前值。
   */
  patchDocMeta(
    docId: string,
    patch: Partial<Pick<KnowledgeDocRecord,
      'retryAfterMs' | 'summaryQuality' | 'summaryMode' | 'category' | 'bvid' | 'archivedAt'>>,
  ): Promise<boolean>
  /**
   * 记一次召回（2026-12 · A1a）。
   *
   * 单次 `enqueue` 读-改-写：增量累计 `recallCount`、刷新 `lastRecalledAt`。
   * 不存在的 docId 静默跳过（幂等）—— 召回统计不该因为文档刚被删就报错。
   */
  bumpDocStats(docIds: readonly string[], atIso: string): Promise<void>
  /** 删文档、检索段和全文。 */
  removeDoc(docId: string): Promise<void>
  /** 读某文档的段。文档不存在返回空数组。 */
  readChunks(docId: string): Promise<readonly KnowledgeChunk[]>
  /** 写某文档的段（整体替换）。 */
  writeChunks(docId: string, chunks: readonly KnowledgeChunk[]): Promise<void>
  /** 读全部启用文档的段（检索用）。 */
  readAllChunks(includeDisabled?: boolean): Promise<readonly KnowledgeChunk[]>
  readSnapshot(includeDisabled?: boolean): Promise<{
    readonly docs: readonly KnowledgeDocRecord[]
    readonly chunks: readonly KnowledgeChunk[]
  }>
  /** 追加一条检索回执。 */
  appendReceipt(receipt: KnowledgeReceiptRecord): Promise<void>
  /** 读最近 N 条回执（新的在前）。 */
  recentReceipts(limit?: number): Promise<readonly KnowledgeReceiptRecord[]>
  /** 清空全部知识库数据（面板上的"清空"按钮）。 */
  clear(): Promise<void>
  /** 知识库根目录（排障用）。 */
  root(): string
}

export interface KnowledgeStoreOptions {
  readonly dataDir: string
  readonly log?: (level: 'info' | 'warn', message: string) => void
  readonly now?: () => number
}

/** 回执最多保留多少条（超了按行截断，只留最近的）。 */
const MAX_RECEIPTS = 500
const MAX_FULL_TEXT_BYTES = 5 * 1024 * 1024

function fullTextFields(text: string) {
  if (Buffer.byteLength(text, 'utf8') > MAX_FULL_TEXT_BYTES) throw new Error('资料全文超过 5 MiB')
  return { hasFullText: true, fullTextChars: text.length } as const
}

function findExcerpts(text: string, query: string, offset: number, limit: number): readonly string[] {
  const escapePattern = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const exact = new RegExp(escapePattern(query), 'giu')
  exact.lastIndex = offset
  const terms = [...new Set((query.match(/[\p{L}\p{N}]+/gu) ?? []).filter((term) => term.length >= 2))].slice(0, 20)
  const pattern = exact.test(text) || terms.length === 0
    ? exact : new RegExp(terms.map(escapePattern).join('|'), 'giu')
  pattern.lastIndex = offset
  const excerpts: string[] = []
  let remaining = limit
  let previousEnd = offset
  let match: RegExpExecArray | null
  while (excerpts.length < 6 && remaining > 0 && (match = pattern.exec(text)) !== null) {
    const width = Math.min(remaining, Math.max(400, match[0].length))
    const start = Math.max(previousEnd, match.index - Math.min(100, Math.max(0, width - match[0].length)))
    const end = Math.min(text.length, start + width)
    excerpts.push(text.slice(start, end))
    remaining -= end - start + 2
    previousEnd = end
    pattern.lastIndex = Math.max(pattern.lastIndex, end)
  }
  return excerpts
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const bool = (value: unknown): boolean => value === true

const categoryOf = (value: unknown): KnowledgeDocCategory | undefined =>
  (KNOWLEDGE_DOC_CATEGORIES as readonly unknown[]).includes(value) ? (value as KnowledgeDocCategory) : undefined
const qualityOf = (value: unknown): KnowledgeSummaryQuality | undefined =>
  (KNOWLEDGE_SUMMARY_QUALITIES as readonly unknown[]).includes(value) ? (value as KnowledgeSummaryQuality) : undefined

/**
 * 从来源串推断内容分类（2026-12 · A1a）。
 *
 * 归档方写入的 `source` 形如 `视频总结 · …`、`阅读记录 · 小说 · …`、`主动检索 · …`，
 * 老数据没有 `category` 字段，靠这个推断兜底。认不出返回 `undefined`（= 用户手册类）。
 */
export function inferCategory(source: string): KnowledgeDocCategory | undefined {
  const text = typeof source === 'string' ? source : ''
  if (text.includes('视频总结') || text.includes('观看记录')) return 'video'
  if (text.startsWith('local:download/novels/')) return 'novel_reading'
  if (text.includes('阅读记录 · 小说')) return 'novel'
  if (text.includes('主动检索')) return 'research'
  if (text.includes('学习笔记')) return 'note'
  if (/^(?:阅读记录|资讯记录|主动查阅)/u.test(text.trim())) return 'article'
  return undefined
}

/** 「她经历过的事」：她自己归档/学来的、且不是世界观或人物知识。 */
export function isExperientialDoc(
  doc: Pick<KnowledgeDocRecord, 'category' | 'source' | 'addedBy' | 'tier'>,
): boolean {
  if (doc.addedBy !== 'bot') return false
  if (doc.tier === 'world' || doc.tier === 'skill') return false
  const category = doc.category ?? inferCategory(doc.source)
  return category === 'video' || category === 'article' || category === 'research' || category === 'novel' || category === 'note'
}

/**
 * 视频归档且总结是降级结果（值得稍后升级重做）。
 *
 * 必须同时是**启用**状态：用户把一份资料停用，意思就是"别再拿它当资料"，
 * 那也不该再为它花一次字幕抓取 + 模型调用去重录总结。
 * 面板概览的「可以重录」数量（`stats.upgradeableCount`）和后台自动升级都走这一个判定，
 * 三个地方必须同义，否则会出现"面板说有 3 份可重录，实际只升了 2 份"这种对不上的情况。
 */
export function isUpgradeableVideoDoc(doc: KnowledgeDocRecord): boolean {
  if (doc.enabled === false) return false
  const category = doc.category ?? inferCategory(doc.source)
  return category === 'video' && (doc.summaryQuality === 'fallback' || doc.summaryQuality === undefined)
}

/** docId 白名单：只许字母数字下划线横线，挡住路径穿越。 */
const DOC_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

export function createKnowledgeStore(options: KnowledgeStoreOptions): KnowledgeStore {
  const root = join(options.dataDir, 'knowledge')
  const docsFile = join(root, 'docs.json')
  const chunksDir = join(root, 'chunks')
  const fullTextDir = join(root, 'fulltext')
  const receiptsFile = join(root, 'receipts.jsonl')
  const now = options.now ?? Date.now
  const log = options.log ?? (() => undefined)
  let pending = Promise.resolve()
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = pending.then(operation)
    pending = result.then(() => undefined, () => undefined)
    return result
  }

  /** 原子写：先写临时文件再 rename。 */
  const writeAtomic = async (file: string, content: string): Promise<void> => {
    await mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      await writeFile(temp, content, 'utf8')
      await rename(temp, file)
    } finally {
      await unlink(temp).catch(() => undefined)
    }
  }

  const readDocs = async (): Promise<readonly KnowledgeDocRecord[]> => {
    try {
      const raw = JSON.parse(await readFile(docsFile, 'utf8')) as unknown
      const list = Array.isArray(raw) ? raw : asRecord(raw)['docs']
      if (!Array.isArray(list)) return []
      return list.map((item) => {
        const record = asRecord(item)
        return {
          docId: str(record['docId']),
          title: str(record['title']),
          source: str(record['source']),
          kind: (str(record['kind']) === 'markdown' || str(record['kind']) === 'json' ? str(record['kind']) : 'text') as KnowledgeDocRecord['kind'],
          chunkCount: num(record['chunkCount']),
          charCount: num(record['charCount']),
          addedAt: str(record['addedAt']),
          ...(typeof record['createdAt'] === 'string' ? { createdAt: record['createdAt'] } : {}),
          ...(typeof record['updatedAt'] === 'string' ? { updatedAt: record['updatedAt'] } : {}),
          ...(typeof record['hasFullText'] === 'boolean' ? { hasFullText: record['hasFullText'] } : {}),
          ...(typeof record['fullTextChars'] === 'number' ? { fullTextChars: num(record['fullTextChars']) } : {}),
          ...(typeof record['memoryStrength'] === 'number' ? { memoryStrength: num(record['memoryStrength']) } : {}),
          enabled: record['enabled'] !== false,
          /*
           * 等级与来源（2026-11-09）。
           *
           * 这里是逐字段重建对象的，**新字段必须显式搬过来** ——
           * 第一版加了 `tier` 但忘了这一步，结果面板上四本书全是绿的
           * （`normalizeTier(undefined)` 落到 misc）。这类"加了字段却读不出来"
           * 的 bug 只有真的跑起来看界面才发现。
           */
          tier:
            str(record['tier']) === 'world' || str(record['tier']) === 'skill' || str(record['tier']) === 'misc'
              ? (str(record['tier']) as KnowledgeDocRecord['tier'])
              : 'misc',
          ...(str(record['addedBy']) === 'user' || str(record['addedBy']) === 'system' || str(record['addedBy']) === 'bot'
            ? { addedBy: str(record['addedBy']) as KnowledgeDocRecord['addedBy'] }
            : {}),
          ...(str(record['note']).length > 0 ? { note: str(record['note']) } : {}),
          /*
           * v2 归档字段（2026-12 · A1a）。同样必须显式搬过来 ——
           * 漏一个，面板和检索里看到的就是"这字段没写进去"。
           */
          ...(categoryOf(record['category']) === undefined ? {} : { category: categoryOf(record['category']) as KnowledgeDocCategory }),
          ...(qualityOf(record['summaryQuality']) === undefined
            ? {}
            : { summaryQuality: qualityOf(record['summaryQuality']) as KnowledgeSummaryQuality }),
          ...(str(record['summaryMode']).length > 0 ? { summaryMode: str(record['summaryMode']) } : {}),
          ...(typeof record['retryAfterMs'] === 'number' && Number.isFinite(record['retryAfterMs'])
            ? { retryAfterMs: record['retryAfterMs'] }
            : {}),
          ...(typeof record['recallCount'] === 'number' && Number.isFinite(record['recallCount'])
            ? { recallCount: record['recallCount'] }
            : {}),
          ...(str(record['lastRecalledAt']).length > 0 ? { lastRecalledAt: str(record['lastRecalledAt']) } : {}),
          ...(str(record['archivedAt']).length > 0 ? { archivedAt: str(record['archivedAt']) } : {}),
          ...(str(record['bvid']).length > 0 ? { bvid: str(record['bvid']) } : {}),
        }
      }).filter((doc) => doc.docId.length > 0)
    } catch {
      return []
    }
  }

  const writeDocs = async (docs: readonly KnowledgeDocRecord[]): Promise<void> => {
    await writeAtomic(docsFile, JSON.stringify({ version: 1, docs }, null, 2))
  }

  const fullTextFileOf = (docId: string): string => join(fullTextDir, `${docId}.txt`)
  const readOptional = async (file: string): Promise<string | undefined> => {
    try { return await readFile(file, 'utf8') }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return undefined
    }
  }

  const chunkFileOf = (docId: string): string => join(chunksDir, `${docId}.json`)
  const writeChunksOf = async (docId: string, chunks: readonly KnowledgeChunk[]): Promise<void> => {
    if (!DOC_ID_PATTERN.test(docId)) throw new Error(`docId 不合法：${docId}`)
    await writeAtomic(chunkFileOf(docId), JSON.stringify({ version: 1, docId, chunks }, null, 2))
  }
  const upsertDocOf = async (record: KnowledgeDocRecord): Promise<void> => {
    if (!DOC_ID_PATTERN.test(record.docId)) throw new Error(`docId 不合法：${record.docId}`)
    await writeDocs([...(await readDocs()).filter((doc) => doc.docId !== record.docId), record])
  }

  /**
   * 读某文档的段。
   *
   * **必须提成独立函数，不能写成 `this.readChunks`**：对象字面量里用 `this`，
   * 一旦被解构（`const { readChunks } = store`）就丢绑定，
   * 而 `readAllChunks` 恰恰要复用这段逻辑。
   */
  const readChunksOf = async (docId: string): Promise<readonly KnowledgeChunk[]> => {
    if (!DOC_ID_PATTERN.test(docId)) return []
    try {
      const raw = JSON.parse(await readFile(chunkFileOf(docId), 'utf8')) as unknown
      const list = asRecord(raw)['chunks']
      if (!Array.isArray(list)) return []
      return list
        .map((item) => {
          const record = asRecord(item)
          return {
            chunkId: str(record['chunkId']),
            docId: str(record['docId']),
            headingPath: (Array.isArray(record['headingPath']) ? record['headingPath'] : []).map((part) => str(part)),
            text: str(record['text']),
            charCount: num(record['charCount']),
            triggers: (Array.isArray(record['triggers']) ? record['triggers'] : []).map((word) => str(word)),
            ordinal: num(record['ordinal']),
          }
        })
        .filter((chunk) => chunk.chunkId.length > 0)
    } catch {
      return []
    }
  }

  const readSnapshot = (includeDisabled = false) => enqueue(async () => {
    const docs = await readDocs()
    const chunks: KnowledgeChunk[] = []
    for (const doc of docs) {
      if (includeDisabled || doc.enabled) chunks.push(...await readChunksOf(doc.docId))
    }
    return { docs, chunks }
  })

  const save = async (record: KnowledgeDocRecord, chunks: readonly KnowledgeChunk[], fullText?: string, targetIds?: ReadonlySet<string>) => {
    if (!DOC_ID_PATTERN.test(record.docId)) throw new Error('资料 ID 无效')
    const docs = await readDocs()
    if (targetIds !== undefined && !docs.some((doc) => targetIds.has(doc.docId))) return false
    const current = docs.find((doc) => doc.docId === record.docId)
    const next = {
      ...record,
      ...(current === undefined ? {} : {
        addedAt: current.addedAt,
        enabled: targetIds === undefined ? record.enabled : current.enabled,
        ...(current.recallCount === undefined ? {} : { recallCount: Math.max(current.recallCount, record.recallCount ?? 0) }),
        ...(current.lastRecalledAt === undefined ? {} : { lastRecalledAt: current.lastRecalledAt }),
        ...(current.memoryStrength === undefined ? {} : { memoryStrength: current.memoryStrength }),
        ...(current.hasFullText === undefined ? {} : { hasFullText: current.hasFullText }),
        ...(current.fullTextChars === undefined ? {} : { fullTextChars: current.fullTextChars }),
      }),
      ...(fullText === undefined ? {} : fullTextFields(fullText)),
    }
    const files = [
      { path: chunkFileOf(record.docId), write: () => writeChunksOf(record.docId, chunks) },
    ]
    if (fullText !== undefined) {
      const path = fullTextFileOf(record.docId)
      files.push({ path, write: () => writeAtomic(path, fullText) })
    }
    const previous = await Promise.all(files.map(({ path }) => readOptional(path)))
    let written = 0
    try {
      for (const file of files) {
        await file.write()
        written += 1
      }
      await writeDocs([...docs.filter((doc) => doc.docId !== record.docId), next])
    } catch (error) {
      for (const [index, { path }] of files.slice(0, written).entries()) {
        const original = previous[index]
        if (original === undefined) await rm(path, { force: true })
        else await writeAtomic(path, original)
      }
      throw error
    }
    return true
  }

  const recordRecalls = (docIds: readonly string[], atIso: string, increment: number): Promise<void> => {
    const wanted = new Set(docIds.filter((docId) => DOC_ID_PATTERN.test(docId)))
    if (wanted.size === 0) return Promise.resolve()
    return enqueue(async () => {
      const docs = await readDocs()
      if (!docs.some((doc) => wanted.has(doc.docId))) return
      await writeDocs(docs.map((doc) => {
        if (!wanted.has(doc.docId)) return doc
        const recallCount = (doc.recallCount ?? 0) + increment
        const lastRecalledAt = doc.lastRecalledAt && Date.parse(doc.lastRecalledAt) > Date.parse(atIso) ? doc.lastRecalledAt : atIso
        const next = { ...doc, recallCount, lastRecalledAt }
        return { ...next, memoryStrength: knowledgeMemorySummary(next, Date.parse(atIso)).memoryStrength }
      }))
    })
  }

  return {
    readFullText(docId, options = {}) {
      return enqueue(async () => {
        if (!DOC_ID_PATTERN.test(docId)) return { ok: false, reason: '资料 ID 无效' }
        const doc = (await readDocs()).find((item) => item.docId === docId)
        if (doc === undefined) return { ok: false, reason: '未找到这份资料' }
        const archived = await readOptional(fullTextFileOf(docId))
        const text = archived ?? [...await readChunksOf(docId)].sort((a, b) => a.ordinal - b.ordinal)
          .map((chunk) => chunk.text).join('\n\n')
        const offset = Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.trunc(num(options.offset))))
        const limit = Math.min(24_000, Math.max(1, Math.trunc(options.limit === undefined ? 6000 : num(options.limit))))
        const query = options.query?.trim().slice(0, 256)
        const matchedExcerpts = query ? findExcerpts(text, query, offset, limit) : undefined
        const content = matchedExcerpts?.join('\n\n') ?? text.slice(offset, offset + limit)
        const { recallCount, lastRecalledAt, memoryStrength } = knowledgeMemorySummary(doc, now())
        return {
          ok: true, docId, hasFullText: archived !== undefined, totalChars: text.length, offset, content,
          truncated: offset + content.length < text.length,
          ...(matchedExcerpts === undefined ? {} : { matchedExcerpts }),
          recallCount, ...(lastRecalledAt === undefined ? {} : { lastRecalledAt }), memoryStrength,
        }
      })
    },

    recordRecall(docId, mode = 'associative', nowMs = now()) {
      return recordRecalls([docId], new Date(nowMs).toISOString(), mode === 'deep' ? 2 : 1)
    },

    listDocs() {
      return enqueue(readDocs)
    },

    upsertDoc(record) {
      return enqueue(() => upsertDocOf(record))
    },

    saveDocument(record, chunks, fullText) {
      return enqueue(async () => { await save(record, chunks, fullText) })
    },

    saveDocumentIfExists(record, chunks, targetIds, fullText) {
      return enqueue(() => save(record, chunks, fullText, new Set(targetIds)))
    },

    setDocEnabled(docId, enabled) {
      return enqueue(async () => {
        const docs = await readDocs()
        const target = docs.find((doc) => doc.docId === docId)
        if (target === undefined) return false
        await writeDocs(docs.map((doc) => doc.docId === docId ? { ...doc, enabled } : doc))
        return true
      })
    },

    patchDocMeta(docId, patch) {
      if (!DOC_ID_PATTERN.test(docId)) return Promise.resolve(false)
      /* 只认白名单字段：`enabled` / `recallCount` 这些绝对不能从这个口子改。 */
      const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
      if (entries.length === 0) return Promise.resolve(false)
      return enqueue(async () => {
        const docs = await readDocs()
        const target = docs.find((doc) => doc.docId === docId)
        if (target === undefined) return false
        const next = { ...target } as Record<string, unknown>
        for (const [key, value] of entries) next[key] = value
        await writeDocs(docs.map((doc) => doc.docId === docId ? next as unknown as KnowledgeDocRecord : doc))
        return true
      })
    },

    bumpDocStats(docIds, atIso) {
      return recordRecalls(docIds, atIso, 1)
    },

    removeDoc(docId) {
      return enqueue(async () => {
        if (!DOC_ID_PATTERN.test(docId)) return
        const docs = await readDocs()
        await writeDocs(docs.filter((doc) => doc.docId !== docId))
        // 清单先提交，段文件即使清理失败也不会被检索。
        await unlink(chunkFileOf(docId)).catch(() => undefined)
        await rm(fullTextFileOf(docId), { force: true })
      })
    },

    readChunks(docId) {
      return readChunksOf(docId)
    },

    writeChunks(docId, chunks) {
      return enqueue(() => writeChunksOf(docId, chunks))
    },

    async readAllChunks(includeDisabled = false) {
      return (await readSnapshot(includeDisabled)).chunks
    },

    readSnapshot,

    appendReceipt(receipt) {
      return enqueue(async () => {
        let lines: string[] = []
        try {
          const text = await readFile(receiptsFile, 'utf8')
          lines = text.split('\n').filter((line) => line.trim().length > 0)
        } catch {
          lines = []
        }
        lines.push(JSON.stringify(receipt))
        await writeAtomic(receiptsFile, `${lines.slice(-MAX_RECEIPTS).join('\n')}\n`)
      })
    },

    async recentReceipts(limit = 50) {
      try {
        const text = await readFile(receiptsFile, 'utf8')
        const lines = text.split('\n').filter((line) => line.trim().length > 0)
        const tail = lines.slice(Math.max(0, lines.length - limit))
        const out: KnowledgeReceiptRecord[] = []
        for (const line of tail.reverse()) {
          try {
            const record = asRecord(JSON.parse(line) as unknown)
            out.push({
              atIso: str(record['atIso']),
              ...(record['origin'] === 'dialogue' || record['origin'] === 'probe' ? { origin: record['origin'] } : {}),
              trigger: str(record['trigger']),
              query: str(record['query']),
              hits: (Array.isArray(record['hits']) ? record['hits'] : []).map((item) => {
                const hit = asRecord(item)
                return {
                  chunkId: str(hit['chunkId']),
                  score: num(hit['score']),
                  chars: num(hit['chars']),
                  injected: bool(hit['injected']),
                }
              }),
              truncated: bool(record['truncated']),
              totalChars: num(record['totalChars']),
              latencyMs: num(record['latencyMs']),
              skipped: (Array.isArray(record['skipped']) ? record['skipped'] : []).map((item) => {
                const skip = asRecord(item)
                return { chunkId: str(skip['chunkId']), why: str(skip['why']) }
              }),
            })
          } catch {
            // 单行坏了不影响其它行
          }
        }
        return out
      } catch {
        return []
      }
    },

    clear() {
      return enqueue(async () => {
        await rm(root, { recursive: true, force: true })
        log('info', '[knowledge] 已清空知识库数据')
      })
    },

    root() {
      return root
    },
  }
}

/**
 * 把原始文本挂载成一份文档（切段 + 落盘）。
 *
 * 单独抽出来是因为「挂载」这个动作在三个地方都要用：
 * 面板上传、文档导入、小说提取。放一起避免三处各写一遍切段逻辑。
 */
export async function mountDocument(
  store: KnowledgeStore,
  input: {
    readonly docId: string
    readonly title?: string
    readonly source: string
    readonly kind?: KnowledgeDocRecord['kind']
    readonly text: string
    readonly fullText?: string
    readonly note?: string
    /** 知识等级（2026-11-09）。缺省 `misc` —— 老调用点不传也不会坏。 */
    readonly tier?: KnowledgeDocRecord['tier']
    /** 谁加的（2026-11-09）。缺省 `user`。 */
    readonly addedBy?: KnowledgeDocRecord['addedBy']
    /** 内容分类（2026-12 · A1a）。缺省不写 —— 由来源推断或算作手册。 */
    readonly category?: KnowledgeDocRecord['category']
  },
  chunk: (input: { docId: string; text: string }) => readonly KnowledgeChunk[],
): Promise<KnowledgeDocRecord> {
  const fullText = input.fullText ?? input.text
  const fields = fullTextFields(fullText)
  const text = input.tier === 'world' || input.tier === 'skill' ? input.text : input.text.slice(0, 6000)
  const chunks = chunk({ docId: input.docId, text })
  const at = new Date().toISOString()
  const record: KnowledgeDocRecord = {
    ...fields,
    docId: input.docId,
    title: input.title ?? input.source.replace(/\.[^.]+$/, ''),
    source: input.source,
    kind: input.kind ?? 'text',
    chunkCount: chunks.length,
    charCount: chunks.reduce((sum, item) => sum + item.charCount, 0),
    addedAt: at,
    updatedAt: at,
    enabled: true,
    /*
     * 等级与来源（2026-11-09）。
     *
     * 缺省 `misc` / `user`：老调用点不传这两项时，落到"最弱、用户加的"
     * 是安全的 —— misc 可弃用可删除，不会被误当成不可改的基座。
     */
    tier: input.tier ?? 'misc',
    addedBy: input.addedBy ?? 'user',
    ...(input.note === undefined ? {} : { note: input.note }),
    ...(input.category === undefined ? {} : { category: input.category }),
  }
  await store.saveDocument(record, chunks, fullText)
  return record
}
