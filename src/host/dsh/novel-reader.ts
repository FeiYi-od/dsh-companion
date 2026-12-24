/**
 * 上网看小说 · 找 TXT、一次连看几集、追更书架。
 *
 * 安全边界：
 * - 本地文件只从 `storageGuard` 的 `download` / `work/novels` 与显式注入的 `extraDirs` 读取；
 * - 在线 TXT 先过 `targetUrl` + `publicAddress`（默认 GET 还会逐个解析 DNS 并限制 8 MiB / 20s）；
 * - 下载落盘必须走 `storageGuard.writeFile`，因此受 GB 配额、路径穿越与符号链接防线约束；
 * - 搜索/抓取失败就返回 `undefined`，不补编书名、章节或正文。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { lookup } from 'node:dns/promises'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { isIP } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { hostname, publicAddress, targetUrl } from './public-web.ts'
import type { WorkspaceRootKind } from '../../contracts/workspace-storage.ts'
import { MAX_INPUT_BYTES } from '../../core/format/chat-document.ts'
import type { WorkspaceFsGuard } from './workspace-fs-guard.ts'

export interface NovelChapter {
  readonly index: number
  readonly title: string
  readonly content: string
  readonly charCount: number
}

export type NovelShelfStatus = 'reading' | 'finished'

export interface NovelShelfEntry {
  readonly identity: string
  readonly bookId: string
  readonly title: string
  readonly sourceUrl?: string
  readonly localPath?: string
  readonly genre?: string
  readonly totalChapters: number
  readonly nextChapter: number
  readonly status: NovelShelfStatus
  readonly updatedAt: string
}

export interface NovelReadingRun {
  readonly identity: string
  readonly day: string
  readonly blockId: string
  readonly atIso: string
  readonly bookId: string
  readonly bookTitle: string
  readonly fromChapter: number
  readonly toChapter: number
  readonly chaptersRead: number
  readonly chapterTitles: readonly string[]
  readonly excerptNotes: readonly string[]
  readonly sourceLabel: string
  readonly sourceUrl?: string
}

export interface NovelSearchHit {
  readonly url: string
  readonly title: string
  readonly snippet: string
}

export interface NovelReaderDeps {
  readonly onReading?: () => (run: NovelReadingRun, chapters: readonly NovelChapter[], last: boolean) => void
  readonly db: DatabaseSync
  readonly storageGuard?: WorkspaceFsGuard
  readonly extraDirs?: readonly string[]
  readonly search?: (query: string, signal: AbortSignal) => Promise<readonly NovelSearchHit[]>
  readonly fetchText?: (url: string, signal: AbortSignal) => Promise<{ url: string; bytes: Uint8Array } | undefined>
  readonly now?: () => number
}

const MAX_NOVEL_BYTES = MAX_INPUT_BYTES
const MIN_NOVEL_BYTES = 300
const MAX_DOWNLOAD_BYTES = 8 * 1024 * 1024
const MIN_ONLINE_CHARS = 500
const MIN_EPISODE_CHARS = 2400
const MAX_EPISODE_CHARS = 3200
const DEFAULT_DISCOVERY_TOPICS: readonly string[] = [
  '科幻 完本',
  '悬疑 推理 完本',
  '赛博 都市 完本',
  '奇幻 冒险 完本',
  '轻松 日常 完本',
]

/**
 * 按「约 1 个月（30 天）看完一本长篇网络小说」动态计算每次追更章数：
 * - 短篇/测试文本（≤12 章）默认每次 3 章，保持节奏自然；
 * - 中长篇网文（>12 章）按 totalChapters / 30 动态取 [10, 45] 章（约 5–10 万字/天）。
 */
export function computeChaptersPerSession(totalChapters: number, explicit?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit)) {
    return Math.max(1, Math.min(50, Math.trunc(explicit)))
  }
  if (totalChapters <= 12) return 3
  return Math.max(10, Math.min(45, Math.ceil(totalChapters / 30)))
}

/** 从公开网页 HTML 中清洗并提取纯文本小说正文（去除脚本、样式、导航与标签）。 */
function extractProseFromHtml(html: string): string {
  const withoutBlocks = html
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/giu, '\n')
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/giu, '\n')
    .replace(/<(?:nav|header|footer|aside|noscript)\b[^>]*>[\s\S]*?<\/(?:nav|header|footer|aside|noscript)>/giu, '\n')
    .replace(/<(?:br|\/p|\/div|\/li|\/h[1-6]|\/section|\/article)\b[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, '')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&#39;/giu, "'")
  const lines = cleanText(withoutBlocks)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length >= 6 || HEADER_PATTERN.test(line))
  return lines.join('\n\n')
}

function sampleRepresentativeChapters(selected: readonly NovelChapter[], maxNotes = 6): readonly NovelChapter[] {
  if (selected.length <= maxNotes) return selected
  const picked: NovelChapter[] = []
  const lastIndex = selected.length - 1
  for (let i = 0; i < maxNotes; i += 1) {
    const idx = Math.round((i * lastIndex) / (maxNotes - 1))
    const ch = selected[idx]
    if (ch && !picked.includes(ch)) picked.push(ch)
  }
  return picked
}
const MAX_EXCERPT_CHARS = 140
const HEADER_PATTERN =
  /^[ \t\u3000]*(?:第[零一二三四五六七八九十百千万两0-9０-９]{1,9}[章回节集卷部话][^\n]{0,40}|(?:序章|楔子|尾声|番外)[^\n]{0,30}|Chapter\s+\d+[^\n]{0,40})$/gimu

const ENSURE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS companion_novel_shelf (
  identity TEXT NOT NULL, book_id TEXT NOT NULL, title TEXT NOT NULL, source_url TEXT,
  local_path TEXT, genre TEXT, total_chapters INTEGER NOT NULL, next_chapter INTEGER NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(identity, book_id)
);
CREATE TABLE IF NOT EXISTS companion_novel_runs (
  identity TEXT NOT NULL, day TEXT NOT NULL, block_id TEXT NOT NULL, at_iso TEXT NOT NULL,
  book_id TEXT NOT NULL, book_title TEXT NOT NULL, from_chapter INTEGER NOT NULL,
  to_chapter INTEGER NOT NULL, chapters_read INTEGER NOT NULL, chapter_titles TEXT NOT NULL,
  excerpt_notes TEXT NOT NULL, source_label TEXT NOT NULL, source_url TEXT,
  PRIMARY KEY(identity, day, block_id)
);
`

function cleanText(value: string): string {
  return value
    .replace(/\r\n?/gu, '\n')
    .replace(/\uFEFF/gu, '')
    .replace(/\t/gu, ' ')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/gu, '')
}

function readable(value: string, max: number): string {
  return cleanText(value).replace(/\s+/gu, ' ').trim().slice(0, max)
}

function cleanTitle(value: string, max = 120): string {
  return readable(value.replace(/\.txt$/iu, ''), max)
}

function clipExcerpt(value: string, max: number): string {
  if (value.length <= max) return value
  return value.slice(0, Math.max(0, max - 1)).replace(/[\uD800-\uDBFF]$/u, '') + '…'
}

function textBuffer(bytes: Uint8Array): Buffer {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** 严格 UTF-8；失败回退 GB18030，覆盖中文网络小说 TXT 常见编码。 */
export function decodeNovelBuffer(bytes: Uint8Array): { readonly text: string; readonly encoding: 'utf-8' | 'gb18030' } {
  const buffer = textBuffer(bytes)
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(buffer.subarray(3)), encoding: 'utf-8' }
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf-8' }
  } catch {
    return { text: new TextDecoder('gb18030').decode(buffer), encoding: 'gb18030' }
  }
}

/** 元数据提取只扫描真实章回标题，保留原文供全文归档。 */
export function describeNovelText(rawText: string) {
  const text = cleanText(rawText).trim()
  const chapterHeadings: string[] = []
  let chapterCount = 0
  for (const match of text.matchAll(HEADER_PATTERN)) {
    chapterCount += 1
    if (chapterHeadings.length < 20) chapterHeadings.push(readable(match[0], 80))
  }
  return { chapterCount, chapterHeadings, opening: clipExcerpt(text, 1200).replace(/\n{3,}/gu, '\n\n') }
}

function chooseEpisodeCut(text: string, start: number): number {
  const remaining = text.length - start
  if (remaining <= MAX_EPISODE_CHARS) return text.length
  // 按剩余篇幅均分，避免最后一集只剩几十字。
  const episodesLeft = Math.ceil(remaining / MAX_EPISODE_CHARS)
  const target = Math.min(MAX_EPISODE_CHARS, Math.max(MIN_EPISODE_CHARS, Math.ceil(remaining / episodesLeft)))
  const absoluteTarget = start + target
  const minimum = start + MIN_EPISODE_CHARS
  const maximum = Math.min(text.length, start + MAX_EPISODE_CHARS)
  let paragraphCut = -1
  // 优先在自然段之间切，保持「一次看几集」的阅读手感。
  for (let index = minimum; index <= maximum; index += 1) {
    if (!text.startsWith('\n\n', index)) continue
    if (paragraphCut < 0 || Math.abs(index - absoluteTarget) < Math.abs(paragraphCut - absoluteTarget)) {
      paragraphCut = index
    }
  }
  if (paragraphCut >= 0) return paragraphCut
  let sentenceCut = -1
  for (let index = minimum; index <= maximum; index += 1) {
    const char = text[index]
    if (char === undefined || !/[。！？!?…；;]/u.test(char)) continue
    const point = index + 1
    if (sentenceCut < 0 || Math.abs(point - absoluteTarget) < Math.abs(sentenceCut - absoluteTarget)) {
      sentenceCut = point
    }
  }
  if (sentenceCut >= 0) return sentenceCut
  return Math.min(text.length, absoluteTarget)
}

function splitIntoEpisodes(text: string): readonly NovelChapter[] {
  // 单换行多为 TXT 的硬换行；空行才是自然段边界。
  const paragraphs = text
    .split(/\n{2,}/u)
    .map((block) => block.replace(/\n/gu, ' ').replace(/[ \u3000]+/gu, ' ').trim())
    .filter((block) => block.length > 0)
  if (paragraphs.length === 0) return []
  const joined = paragraphs.join('\n\n')
  const chapters: NovelChapter[] = []
  let start = 0
  while (start < joined.length) {
    const end = chooseEpisodeCut(joined, start)
    const content = joined.slice(start, end).trim()
    if (content.length > 0) {
      chapters.push({ index: chapters.length + 1, title: `第 ${String(chapters.length + 1)} 集`, content, charCount: content.length })
    }
    if (end <= start) break
    start = end
    while (joined[start] === '\n') start += 1
  }
  return chapters
}

/** 标准中文/英文章回标题优先，识别不足 2 章时按自然段切分为固定字数分集。 */
export function splitNovelChapters(rawText: string): readonly NovelChapter[] {
  const text = cleanText(rawText).trim()
  if (text === '') return []
  const headers: { readonly at: number; readonly title: string; readonly lineLength: number }[] = []
  for (const match of text.matchAll(HEADER_PATTERN)) {
    if (match.index === undefined) continue
    const rawTitle = match[0]
    const title = rawTitle.trim()
    if (title.length === 0) continue
    headers.push({ at: match.index, title, lineLength: rawTitle.length })
  }

  if (headers.length >= 2) {
    const chapters: NovelChapter[] = []
    for (let index = 0; index < headers.length; index += 1) {
      const header = headers[index]
      if (header === undefined) continue
      const next = headers[index + 1]
      const start = header.at + header.lineLength
      const end = next?.at ?? text.length
      const content = text.slice(start, end).trim()
      if (content.length === 0) continue
      chapters.push({ index: chapters.length + 1, title: readable(header.title, 80), content, charCount: content.length })
    }
    if (chapters.length >= 2) return chapters
  }
  return splitIntoEpisodes(text)
}

/** 取开篇与转折处的一小段，绝不把整章原文塞进入库记录。 */
export function summarizeChapterExcerpt(chapter: NovelChapter): string {
  const text = chapter.content.replace(/\s+/gu, ' ').replace(/[\u0000-\u001F\u007F]/gu, '').trim()
  if (text === '') return ''
  const sentences = text.split(/(?<=[。！？!?…；;])/u).map((sentence) => sentence.trim()).filter(Boolean)
  let opening = ''
  for (const sentence of sentences.length > 0 ? sentences : [text]) {
    if (opening.length > 0 && opening.length + sentence.length > 76) break
    opening += sentence
    if (opening.length >= 56) break
  }
  if (opening === '') opening = text.slice(0, 76)
  opening = clipExcerpt(opening, 76)

  const turning = /[^。！？!?…\n]{0,56}(?:忽然|突然|可是|然而|但是|却|没想到|就在这时|直到|原来|结果|不料|谁知|终于|于是|只见|竟然)[^。！？!?…\n]{0,56}[。！？!?…]?/u.exec(text)
  const turn = turning?.[0]?.trim()
  const combined = turn === undefined || turn === '' || opening.includes(turn)
    ? opening
    : opening + '…' + turn
  return clipExcerpt(combined.replace(/\s+/gu, ' ').trim(), MAX_EXCERPT_CHARS)
}

function safeJsonStrings(value: unknown): readonly string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : []
  } catch {
    return []
  }
}

function asNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : Number(value) || 0
}

function shelfFromRow(row: Record<string, unknown>): NovelShelfEntry {
  const sourceUrl = typeof row.source_url === 'string' ? row.source_url : undefined
  const localPath = typeof row.local_path === 'string' ? row.local_path : undefined
  const genre = typeof row.genre === 'string' ? row.genre : undefined
  return {
    identity: String(row.identity),
    bookId: String(row.book_id),
    title: String(row.title),
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
    ...(localPath === undefined ? {} : { localPath }),
    ...(genre === undefined ? {} : { genre }),
    totalChapters: asNumber(row.total_chapters),
    nextChapter: asNumber(row.next_chapter),
    status: row.status === 'finished' ? 'finished' : 'reading',
    updatedAt: String(row.updated_at),
  }
}

function runFromRow(row: Record<string, unknown>): NovelReadingRun {
  const sourceUrl = typeof row.source_url === 'string' ? row.source_url : undefined
  return {
    identity: String(row.identity),
    day: String(row.day),
    blockId: String(row.block_id),
    atIso: String(row.at_iso),
    bookId: String(row.book_id),
    bookTitle: String(row.book_title),
    fromChapter: asNumber(row.from_chapter),
    toChapter: asNumber(row.to_chapter),
    chaptersRead: asNumber(row.chapters_read),
    chapterTitles: safeJsonStrings(row.chapter_titles),
    excerptNotes: safeJsonStrings(row.excerpt_notes),
    sourceLabel: String(row.source_label),
    ...(sourceUrl === undefined ? {} : { sourceUrl }),
  }
}

function isInside(root: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? root.toLowerCase() : root
  const normCandidate = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCandidate)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

function isTxtPath(path: string): boolean {
  return /\.txt$/iu.test(path)
}

function fileSize(path: string): number | undefined {
  try {
    const stat = statSync(path)
    return stat.isFile() ? stat.size : undefined
  } catch {
    return undefined
  }
}

function titleFromPath(path: string): string {
  const base = path.replace(/\\/gu, '/').split('/').pop() ?? '小说.txt'
  return cleanTitle(base, 120) || '网络小说'
}

function bookIdFor(prefix: 'local' | 'web', key: string): string {
  return prefix + '-' + createHash('sha1').update(key).digest('hex').slice(0, 16)
}

function slugFor(title: string, url: string): string {
  const base = title
    .replace(/[<>:"/\\|?*\u0000-\u001F]/gu, ' ')
    .replace(/\s+/gu, '-')
    .replace(/^[.\-]+|[.\-]+$/gu, '')
    .slice(0, 48)
  const suffix = createHash('sha1').update(url).digest('hex').slice(0, 8)
  return (base === '' ? 'novel' : base) + '-' + suffix
}

function publicNovelUrl(value: string): string | undefined {
  try {
    const url = targetUrl(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    const domain = hostname(url)
    if (isIP(domain) !== 0 && !publicAddress(domain)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

async function defaultFetchText(value: string, callerSignal: AbortSignal): Promise<{ url: string; bytes: Uint8Array } | undefined> {
  const deadline = AbortSignal.timeout(20_000)
  const signal = AbortSignal.any([callerSignal, deadline])
  try {
    let url = targetUrl(value)
    for (let redirects = 0; redirects <= 3; redirects += 1) {
      signal.throwIfAborted()
      const domain = hostname(url)
      const literal = isIP(domain)
      if (literal !== 0) {
        if (!publicAddress(domain)) return undefined
      } else {
        const addresses = await lookup(domain, { all: true })
        if (addresses.length === 0 || addresses.some((address) => !publicAddress(address.address))) return undefined
      }
      const response = await globalThis.fetch(url.href, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        signal,
        headers: {
          accept: 'text/plain, application/octet-stream, application/xml, text/xml, */*;q=0.5',
          'accept-encoding': 'identity',
          'user-agent': 'DSH-Companion/0.1 (novel txt reader)',
        },
      })
      const location = response.headers.get('location')
      if ([301, 302, 303, 307, 308].includes(response.status) && location !== null && redirects < 3) {
        await response.body?.cancel()
        const next = targetUrl(new URL(location, url).href)
        if (url.protocol === 'https:' && next.protocol !== 'https:') return undefined
        url = next
        continue
      }
      if (!response.ok || response.body === null) {
        await response.body?.cancel()
        return undefined
      }
      const type = (response.headers.get('content-type') ?? '').toLowerCase()
      if (type.includes('text/html') || type.includes('application/xhtml+xml')) {
        await response.body.cancel()
        return undefined
      }
      if (Number(response.headers.get('content-length')) > MAX_DOWNLOAD_BYTES) {
        await response.body.cancel()
        return undefined
      }
      const reader = response.body.getReader()
      const chunks: Buffer[] = []
      let total = 0
      try {
        for (;;) {
          const chunk = await reader.read()
          if (chunk.done) break
          total += chunk.value.byteLength
          if (total > MAX_DOWNLOAD_BYTES) {
            await reader.cancel()
            return undefined
          }
          chunks.push(Buffer.from(chunk.value))
        }
      } finally {
        reader.releaseLock()
      }
      if (total === 0) return undefined
      return { url: url.href, bytes: Buffer.concat(chunks, total) }
    }
    return undefined
  } catch {
    return undefined
  }
}

export function createNovelReader(deps: NovelReaderDeps) {
  const db = deps.db
  const guard = deps.storageGuard
  const now = deps.now ?? Date.now
  const extraDirs = (deps.extraDirs ?? []).map((dir) => resolve(dir))
  const closing = new AbortController()
  let disposed = false

  db.exec(ENSURE_TABLES_SQL)

  const insertShelf = db.prepare(
    `INSERT INTO companion_novel_shelf
       (identity, book_id, title, source_url, local_path, genre, total_chapters, next_chapter, status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(identity, book_id) DO UPDATE SET
       title = excluded.title,
       source_url = COALESCE(excluded.source_url, companion_novel_shelf.source_url),
       local_path = COALESCE(excluded.local_path, companion_novel_shelf.local_path),
       genre = COALESCE(excluded.genre, companion_novel_shelf.genre),
       total_chapters = excluded.total_chapters,
       updated_at = excluded.updated_at`,
  )
  const listAll = db.prepare('SELECT * FROM companion_novel_shelf WHERE identity = ? ORDER BY updated_at DESC, title')
  const findOne = db.prepare('SELECT * FROM companion_novel_shelf WHERE identity = ? AND book_id = ?')
  const findCurrent = db.prepare(
    "SELECT * FROM companion_novel_shelf WHERE identity = ? AND status = 'reading' ORDER BY updated_at DESC LIMIT 1",
  )
  const findByPath = db.prepare('SELECT 1 FROM companion_novel_shelf WHERE identity = ? AND local_path = ? LIMIT 1')
  const updateProgress = db.prepare(
    'UPDATE companion_novel_shelf SET total_chapters = ?, next_chapter = ?, status = ?, updated_at = ? '
      + 'WHERE identity = ? AND book_id = ?',
  )
  const findRun = db.prepare('SELECT * FROM companion_novel_runs WHERE identity = ? AND day = ? AND block_id = ?')
  const insertRun = db.prepare(
    `INSERT INTO companion_novel_runs
       (identity, day, block_id, at_iso, book_id, book_title, from_chapter, to_chapter,
        chapters_read, chapter_titles, excerpt_notes, source_label, source_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(identity, day, block_id) DO NOTHING`,
  )
  const listRuns = db.prepare(
    'SELECT * FROM companion_novel_runs WHERE identity = ? AND day BETWEEN ? AND ? ORDER BY day, at_iso',
  )

  function shelf(identity: string, bookId: string): NovelShelfEntry | undefined {
    const row = findOne.get(identity, bookId)
    return row === undefined ? undefined : shelfFromRow(row)
  }

  function currentReading(identity: string): NovelShelfEntry | undefined {
    const row = findCurrent.get(identity)
    return row === undefined ? undefined : shelfFromRow(row)
  }

  function listShelf(identity: string): readonly NovelShelfEntry[] {
    return listAll.all(identity).map(shelfFromRow)
  }

  function allowedRoots(): readonly string[] {
    const roots: string[] = []
    if (guard !== undefined) {
      for (const root of ['download', 'work'] as const) {
        const resolved = guard.resolveSafePath(root, '')
        if (resolved.ok) roots.push(canonical(resolved.fullPath))
      }
    }
    for (const dir of extraDirs) roots.push(canonical(dir))
    return roots
  }

  function readAllowedFile(fullPath: string): { readonly bytes: Uint8Array; readonly realPath: string } | undefined {
    try {
      const realPath = realpathSync(fullPath)
      const stat = lstatSync(realPath)
      if (!stat.isFile() || stat.size < MIN_NOVEL_BYTES || stat.size > MAX_NOVEL_BYTES) return undefined
      if (!allowedRoots().some((root) => isInside(root, realPath))) return undefined
      return { bytes: readFileSync(realPath), realPath }
    } catch {
      return undefined
    }
  }

  function addLocalBook(identity: string, fullPath: string, relativePath: string): void {
    const normalized = process.platform === 'win32' ? canonical(fullPath).toLowerCase() : canonical(fullPath)
    if (findByPath.get(identity, fullPath) !== undefined) return
    const existingBook = bookIdFor('local', normalized)
    if (findOne.get(identity, existingBook) !== undefined) {
      // 已入架：只刷新元数据，绝不把 next_chapter 推回 0。
      const existing = findOne.get(identity, existingBook)
      if (existing !== undefined && typeof existing.local_path === 'string' && existing.local_path !== fullPath) {
        insertShelf.run(identity, existingBook, String(existing.title), null, fullPath, null,
          asNumber(existing.total_chapters), asNumber(existing.next_chapter), String(existing.status), new Date(now()).toISOString())
      }
      return
    }
    const read = readAllowedFile(fullPath)
    if (read === undefined) return
    const decoded = decodeNovelBuffer(read.bytes)
    if (decoded.text.trim() === '') return
    const chapters = splitNovelChapters(decoded.text)
    if (chapters.length === 0) return
    const updatedAt = new Date(now()).toISOString()
    const title = titleFromPath(relativePath)
    insertShelf.run(identity, existingBook, title, null, fullPath, null, chapters.length, 0, 'reading', updatedAt)
  }

  function scanGuardRoot(identity: string, root: WorkspaceRootKind, prefix: string, depth: number): void {
    if (guard === undefined || depth > 8) return
    const listed = guard.list(root, prefix, 500)
    if (!listed.ok) return
    for (const entry of listed.entries) {
      if (entry.kind === 'dir') {
        // QQ's other storage folders can contain long TXT documents or media with a .txt filename.
        if (root === 'download' && /^(?:inbox|documents|images|audio|video|files)$/u.test(entry.relativePath)) continue
        scanGuardRoot(identity, root, entry.relativePath, depth + 1)
        continue
      }
      if (!isTxtPath(entry.relativePath) || entry.bytes < MIN_NOVEL_BYTES || entry.bytes > MAX_NOVEL_BYTES) continue
      const resolved = guard.resolveSafePath(root, entry.relativePath)
      if (!resolved.ok) continue
      addLocalBook(identity, resolved.fullPath, entry.relativePath)
    }
  }

  function scanExtraDir(identity: string, directory: string): void {
    if (!existsSync(directory)) return
    let root: string
    try {
      root = realpathSync(directory)
      if (!lstatSync(root).isDirectory()) return
    } catch {
      return
    }
    const stack: Array<{ readonly dir: string; readonly depth: number }> = [{ dir: root, depth: 0 }]
    while (stack.length > 0) {
      const current = stack.pop()
      if (current === undefined || current.depth > 8) continue
      let entries
      try {
        entries = readdirSync(current.dir, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (entry.isSymbolicLink()) continue
        const full = join(current.dir, entry.name)
        if (entry.isDirectory()) {
          stack.push({ dir: full, depth: current.depth + 1 })
          continue
        }
        if (!entry.isFile() || !isTxtPath(entry.name)) continue
        const size = fileSize(full)
        if (size === undefined || size < MIN_NOVEL_BYTES || size > MAX_NOVEL_BYTES) continue
        addLocalBook(identity, full, entry.name)
      }
    }
  }

  function scanLocalNovels(identity: string): readonly NovelShelfEntry[] {
    if (guard !== undefined) {
      scanGuardRoot(identity, 'work', 'novels', 0)
      scanGuardRoot(identity, 'download', '', 0)
    }
    for (const directory of extraDirs) scanExtraDir(identity, directory)
    return listShelf(identity)
  }

  async function downloadCandidate(
    identity: string,
    candidateUrl: string,
    titleHint: string,
    callerSignal: AbortSignal,
  ): Promise<NovelShelfEntry | undefined> {
    if (guard === undefined) return undefined
    const url = publicNovelUrl(candidateUrl)
    if (url === undefined) return undefined
    const signal = AbortSignal.any([closing.signal, callerSignal, AbortSignal.timeout(20_000)])
    const fetched = await (deps.fetchText ?? defaultFetchText)(url, signal).catch(() => undefined)
    if (fetched === undefined || fetched.bytes.byteLength === 0 || fetched.bytes.byteLength > MAX_DOWNLOAD_BYTES) return undefined
    const decoded = decodeNovelBuffer(fetched.bytes)
    let text = decoded.text.trim()
    const isHtml = /^(?:<!doctype\s+html|<html\b)/iu.test(text)
    if (isHtml) {
      // 支持从公开免费小说阅读页/开源书页清洗提取正文（要求至少 1800 字有效中文内容）
      const extracted = extractProseFromHtml(text)
      if (extracted.length < 1800) return undefined
      text = extracted
    } else if (text.length < MIN_ONLINE_CHARS) {
      return undefined
    }
    const chapters = splitNovelChapters(text)
    if (chapters.length === 0) return undefined
    const finalUrl = publicNovelUrl(fetched.url) ?? url
    const title = cleanTitle(titleHint, 120) || titleFromPath(new URL(finalUrl).pathname)
    const relativePath = 'novels/' + slugFor(title, finalUrl) + '.txt'
    const payloadBytes = isHtml ? new TextEncoder().encode(text) : fetched.bytes
    const written = guard.writeFile({
      root: 'work',
      relativePath,
      content: payloadBytes,
      purpose: 'workspace_temp',
      sourceUrl: finalUrl,
      note: isHtml ? '自主寻书网页正文提取 TXT' : '上网看小说 TXT',
    })
    if (!written.ok) return undefined
    const bookId = bookIdFor('web', finalUrl)
    const updatedAt = new Date(now()).toISOString()
    insertShelf.run(identity, bookId, title, finalUrl, written.fullPath, null, chapters.length, 0, 'reading', updatedAt)
    return shelf(identity, bookId)
  }

  async function findAndAddOnlineNovel(input: {
    readonly identity: string
    readonly query?: string
    readonly topics?: readonly string[]
    readonly directUrl?: string
    readonly signal?: AbortSignal
  }): Promise<NovelShelfEntry | undefined> {
    if (disposed) return undefined
    const signal = input.signal ?? new AbortController().signal
    if (input.directUrl !== undefined && input.directUrl.trim() !== '') {
      return downloadCandidate(input.identity, input.directUrl.trim(), '', signal)
    }
    if (deps.search === undefined) return undefined

    const queries: string[] = []
    const query = input.query?.trim()
    if (query !== undefined && query !== '') {
      queries.push(query.slice(0, 80) + ' 小说 txt', query.slice(0, 80) + ' 小说 全文阅读')
    }
    const effectiveTopics = (input.topics ?? []).map((entry) => entry.trim()).filter(Boolean)
    const chosenTopics = effectiveTopics.length > 0
      ? effectiveTopics.slice(0, 2)
      : [DEFAULT_DISCOVERY_TOPICS[Math.abs(Math.floor(now() / 86_400_000)) % DEFAULT_DISCOVERY_TOPICS.length]!]
    for (const topic of chosenTopics) {
      queries.push(topic.slice(0, 60) + ' 小说 txt', topic.slice(0, 60) + ' 免费小说 全文')
    }
    const uniqueQueries = [...new Set(queries)].slice(0, 4)
    if (uniqueQueries.length === 0) return undefined

    const txtCandidates: { readonly url: string; readonly title: string }[] = []
    const webCandidates: { readonly url: string; readonly title: string }[] = []
    const seen = new Set<string>()
    for (const searchQuery of uniqueQueries) {
      if (closing.signal.aborted || signal.aborted) return undefined
      const searchSignal = AbortSignal.any([closing.signal, signal, AbortSignal.timeout(15_000)])
      const hits = await deps.search(searchQuery, searchSignal).catch(() => [])
      for (const hit of hits.slice(0, 12)) {
        if (txtCandidates.length + webCandidates.length >= 14) break
        const url = publicNovelUrl(hit.url)
        if (url === undefined || seen.has(url)) continue
        seen.add(url)
        const item = { url, title: typeof hit.title === 'string' ? hit.title : '' }
        try {
          const parsed = new URL(url)
          if (/\.txt$/iu.test(parsed.pathname) || parsed.hostname === 'raw.githubusercontent.com') {
            txtCandidates.push(item)
          } else {
            webCandidates.push(item)
          }
        } catch {
          continue
        }
      }
      if (txtCandidates.length >= 6) break
    }

    // 优先直链 TXT / 开源文本库，再回退公开小说网页正文提取
    for (const candidate of [...txtCandidates, ...webCandidates]) {
      if (closing.signal.aborted || signal.aborted) return undefined
      const added = await downloadCandidate(input.identity, candidate.url, candidate.title, signal).catch(() => undefined)
      if (added !== undefined) return added
    }
    return undefined
  }

  async function readNextEpisodes(input: {
    readonly identity: string
    readonly bookId?: string
    readonly chaptersPerSession?: number
    readonly day: string
    readonly blockId: string
    readonly nowMs?: number
    readonly topics?: readonly string[]
    readonly allowOnlineSearch?: boolean
    readonly signal?: AbortSignal
  }): Promise<NovelReadingRun | undefined> {
    if (disposed) return undefined
    const prior = findRun.get(input.identity, input.day, input.blockId)
    if (prior !== undefined) return runFromRow(prior)

    const notify = deps.onReading?.()
    const signal = input.signal ?? new AbortController().signal
    let book = input.bookId === undefined ? currentReading(input.identity) : shelf(input.identity, input.bookId)
    if (book === undefined && input.bookId === undefined) {
      scanLocalNovels(input.identity)
      book = currentReading(input.identity)
      if (book === undefined && input.allowOnlineSearch !== false) {
        const added = await findAndAddOnlineNovel({
          identity: input.identity,
          ...(input.topics === undefined ? {} : { topics: input.topics }),
          signal,
        })
        if (added !== undefined) book = added
      }
    }
    if (book === undefined || book.localPath === undefined) return undefined
    if (book.status === 'finished') return undefined

    const read = readAllowedFile(book.localPath)
    if (read === undefined) return undefined
    const decoded = decodeNovelBuffer(read.bytes)
    const chapters = splitNovelChapters(decoded.text)
    if (chapters.length === 0) return undefined
    const wanted = computeChaptersPerSession(chapters.length, input.chaptersPerSession)
    const start = Math.max(0, Math.min(Math.trunc(book.nextChapter), chapters.length))
    if (start >= chapters.length) {
      const at = new Date(input.nowMs ?? now()).toISOString()
      updateProgress.run(chapters.length, chapters.length, 'finished', at, input.identity, book.bookId)
      return undefined
    }
    const selected = chapters.slice(start, start + wanted)
    if (selected.length === 0) return undefined
    const first = selected[0]
    const last = selected[selected.length - 1]
    if (first === undefined || last === undefined) return undefined

    const atIso = new Date(input.nowMs ?? now()).toISOString()
    const nextChapter = start + selected.length
    const finished = nextChapter >= chapters.length
    const sampled = sampleRepresentativeChapters(selected, 6)
    const run: NovelReadingRun = {
      identity: input.identity,
      day: input.day,
      blockId: input.blockId,
      atIso,
      bookId: book.bookId,
      bookTitle: book.title,
      fromChapter: first.index,
      toChapter: last.index,
      chaptersRead: selected.length,
      chapterTitles: sampled.map((chapter) => chapter.title),
      excerptNotes: sampled.map((chapter) => summarizeChapterExcerpt(chapter)),
      sourceLabel: book.sourceUrl === undefined ? '本地 TXT' : '自主寻书 · 网络',
      ...(book.sourceUrl === undefined ? {} : { sourceUrl: book.sourceUrl }),
    }

    const savepoint = 'companion_novel_run'
    db.exec('SAVEPOINT ' + savepoint)
    try {
      // 并发调用在同一 savepoint 内再查一次，保证同一 block 不重复扣进度。
      const raced = findRun.get(input.identity, input.day, input.blockId)
      if (raced !== undefined) {
        db.exec('RELEASE ' + savepoint)
        return runFromRow(raced)
      }
      updateProgress.run(
        chapters.length,
        nextChapter,
        finished ? 'finished' : 'reading',
        atIso,
        input.identity,
        book.bookId,
      )
      insertRun.run(
        run.identity,
        run.day,
        run.blockId,
        run.atIso,
        run.bookId,
        run.bookTitle,
        run.fromChapter,
        run.toChapter,
        run.chaptersRead,
        JSON.stringify(run.chapterTitles),
        JSON.stringify(run.excerptNotes),
        run.sourceLabel,
        book.sourceUrl ?? null,
      )
      db.exec('RELEASE ' + savepoint)
    } catch {
      try { db.exec('ROLLBACK TO ' + savepoint) } catch { /* 保存点已失效 */ }
      try { db.exec('RELEASE ' + savepoint) } catch { /* 已回滚 */ }
      return undefined
    }
    if (!signal.aborted && !disposed) {
      try { notify?.(run, selected, finished) } catch { /* optional learning must not invalidate a committed reading */ }
    }
    return run
  }

  return {
    scanLocalNovels,
    findAndAddOnlineNovel,
    readNextEpisodes,
    listShelf,
    forDateRange(identity: string, start: string, end: string): readonly NovelReadingRun[] {
      return listRuns.all(identity, start, end).map(runFromRow)
    },
    dispose(): void {
      disposed = true
      closing.abort()
    },
  }
}
