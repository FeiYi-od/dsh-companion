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
import { computeChaptersPerSession, novelSessionPace } from '../../core/life/novel-pace.ts'
import type { WorkspaceFsGuard } from './workspace-fs-guard.ts'

export { computeChaptersPerSession }

export interface NovelChapter {
  readonly index: number
  readonly title: string
  readonly content: string
  readonly charCount: number
}

export type NovelShelfStatus = 'reading' | 'finished' | 'waiting'

export interface NovelShelfEntry {
  readonly identity: string
  readonly bookId: string
  readonly title: string
  readonly sourceUrl?: string
  readonly localPath?: string
  readonly genre?: string
  readonly totalChapters: number
  /** 对外为下一章编号（从 1 开始），数据库 next_chapter 保留旧版已读章数。 */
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
  /** 旧记录未保存字数和提要，不按抽样摘录反推。 */
  readonly charsRead?: number
  readonly summary?: string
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
  readonly fetchText?: (url: string, signal: AbortSignal) => Promise<NovelDownload | undefined>
  readonly now?: () => number
}

interface NovelDownload { readonly url: string; readonly bytes: Uint8Array; readonly contentType?: string }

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

const NOT_A_BOOK = /购物车|加入购物袋|商品详情|商品目录|商品编号|图书商城|在线商城|当当网|京东商城|淘宝网|立即购买|领券|优惠券|图书批发|二手书|小说排行榜|小说推荐榜|小说书单|读后感|书评|百科词条|百度百科|新闻报道|新闻资讯|用户协议|隐私政策|产品说明|操作手册|使用教程|access denied|captcha|shopping cart|add to cart/iu
const PROMOTION = /扫码(?:下载|关注|阅读)|下载.{0,8}(?:客户端|APP)|打开.{0,8}(?:客户端|APP)|请收藏|加入书架|推荐票|求月票|打赏作者|投月票|广告位|点击下载|^广告[：:\s]|^推广[：:\s]|^(?:上一[章页]|下一[章页]|章节目录|返回目录|本章完|手机阅读|最新网址|记住本站)/iu
const PAYWALL = /付费解锁|本章为?VIP|订阅本章|购买本章|(?:请先)?登录后(?:才能|可)?(?:继续)?阅读|解锁(?:本章|后续)|验证码验证|请完成安全验证/iu
const NONFICTION = /新华社|中新网|本报讯|责任编辑[:：]|记者[：:]|来源[:：].{0,12}新闻|课后习题|本章学习目标|技术文档|安装指南|软件教程|学术论文|研究报告|常见问题解答|图书参数|作者简介[\s\S]{0,60}出版信息/u

function unescapeHtml(value: string): string {
  return value
    .replace(/&#(x[\da-f]{1,6}|\d{1,7});/giu, (_, n: string) => {
      const code = Number.parseInt(n.replace(/^x/iu, ''), /^x/iu.test(n) ? 16 : 10)
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&nbsp;/giu, ' ')
    .replace(/&(?:emsp|ensp);/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&lt;/giu, '<')
    .replace(/&gt;/giu, '>')
    .replace(/&quot;/giu, '"')
    .replace(/&apos;/giu, "'")
}

/** 只读可见的静态文字。保留短对话，跳过链接目录、评论、推广及脚本中的伪正文。 */
function extractProseFromHtml(html: string) {
  const title = unescapeHtml(/<title\b[^>]*>([^<]{1,300})</iu.exec(html)?.[1] ?? '').trim()
  const novelMarkup = /\bog:novel:|(?:class|id)\s*=\s*["'][^"']{0,80}(?:chapter|novel|read)[-_]?(?:content|text|body)/iu.test(html)
  const markup = html.replace(/<!--[\s\S]*?-->/gu, '')
    .replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/giu, '')
  const parts: string[] = []
  let blocked = ''
  let depth = 0
  for (const match of markup.matchAll(/<(\/?)([\w-]+)\b([^<>]*)>|<![^<>]*>|[^<]+/gu)) {
    const tag = match[2]?.toLowerCase()
    if (!tag) {
      if (!blocked && !match[0].startsWith('<')) parts.push(match[0])
      continue
    }
    const attrs = (match[3] ?? '').replaceAll('_', '-')
    if (blocked) {
      if (tag === blocked) {
        depth += match[1] ? -1 : 1
        if (depth === 0) blocked = ''
      }
      continue
    }
    if (!match[1] && !/^(?:br|hr|img|input|meta|link|source|wbr)$/u.test(tag) && !attrs.endsWith('/') &&
      (/^(?:head|title|script|style|noscript|template|nav|header|footer|aside|form|select|button|svg|iframe|table|a|ul|ol)$/u.test(tag) ||
        /\b(?:class|id)\s*=\s*["']?[^"'>]*\b(?:ad|ads|advert\w*|banner|catalog|toc|comment\w*|recommend\w*|sidebar|toolbar|copyright|promotion|pagination|footer|menu)\b|(?:^|\s)hidden\b|display:\s*none/iu.test(attrs))) {
      blocked = tag
      depth = 1
      parts.push('\n')
      continue
    }
    if (/^(?:br|p|div|h[1-6]|section|article|main|pre)$/u.test(tag)) parts.push('\n')
  }
  const text = cleanText(unescapeHtml(parts.join(''))).split('\n').map(line => line.trim())
    .filter(line => line && !PROMOTION.test(line)).join('\n\n')
  return { title, text, novelMarkup }
}

/** TXT 和网页共用正文门槛，避免把长目录、新闻、商品介绍或下载提示分集入架。 */
function isNovelProse(text: string, title: string, plainTextOrReader: boolean): boolean {
  if (text.length < MIN_ONLINE_CHARS || NOT_A_BOOK.test(title) || PAYWALL.test(text)) return false
  const sample = text.slice(0, 16000)
  if (NOT_A_BOOK.test(sample.slice(0, 500)) || NONFICTION.test(title + '\n' + sample)) return false
  if ((sample.match(/ISBN|出版社[：:]|定价[：:]|售价|京东价|会员价|包邮|折扣价|￥\s*\d|加入购物车|立即购买|商品参数|限时抢购|扫码下载|点击下载|广告推广|https?:\/\//giu) ?? []).length >= 3) return false
  const body = sample.replace(HEADER_PATTERN, '').replace(/\s+/gu, '')
  if (body.length < 360 || body.length < sample.length * 0.35 || (body.match(/[。！？!?….]/gu) ?? []).length < 4) return false
  if ((body.match(/\p{L}/gu) ?? []).length < body.length * 0.55) return false
  const chapter = new RegExp(HEADER_PATTERN.source, 'imu').test(sample)
  const story = /小说|言情|武侠|科幻|短篇|连载|第[零一二三四五六七八九十百千万\d]+[章回节]|chapter\s+\d|fiction|novel/iu.test(title)
  const narrative = /[“「『].{1,80}[”」』]|说道|问道|答道|低声|转身|抬头|回头|望着|看着|忽然|突然|只见|不由得|他[们的走说想看听]|她[们的走说想看听]|(?:he|she) (?:said|asked|looked)/iu.test(sample)
  return chapter || (plainTextOrReader && story) || (narrative && (story || plainTextOrReader || /《[^》]+》/u.test(title)))
}

/** 大批量阅读按连续区间记提要，标出摘录的真实来源，全文覆盖另计。 */
function readingNotes(selected: readonly NovelChapter[]) {
  const chapterTitles: string[] = []
  const excerptNotes: string[] = []
  const count = Math.min(6, selected.length)
  for (let i = 0; i < count; i++) {
    const first = selected[Math.floor(i * selected.length / count)]!
    const last = selected[Math.floor((i + 1) * selected.length / count) - 1]!
    if (first === last) {
      chapterTitles.push(first.title)
      excerptNotes.push(summarizeChapterExcerpt(first))
    } else {
      chapterTitles.push(`第 ${first.index}–${last.index} 章 · ${first.title} 至 ${last.title}`)
      excerptNotes.push([first, last].map(ch => `第 ${ch.index} 章「${clipExcerpt(summarizeChapterExcerpt(ch), 58)}」`).join(' … '))
    }
  }
  const charsRead = selected.reduce((sum, ch) => sum + ch.charCount, 0)
  const summary = `第 ${selected[0]!.index}–${selected.at(-1)!.index} 章，共 ${selected.length} 章，${charsRead} 字。`
    + excerptNotes.map(note => clipExcerpt(note, 52)).join(' … ')
  return { chapterTitles, excerptNotes, charsRead, summary }
}

function endStatus(title: string, tail: string): NovelShelfStatus {
  if (/全文完|全书完|正文完结|大结局|全文结束/u.test(tail.slice(-100))) return 'finished'
  return /连载|待续|更新中|to be continued/iu.test(title + tail.slice(-100)) ? 'waiting' : 'finished'
}

const MAX_EXCERPT_CHARS = 140
const HEADER_PATTERN =
  /^[ \t\u3000]*(?:第[ \t\u3000]*[零一二三四五六七八九十百千万两0-9０-９]{1,9}[ \t\u3000]*[章回节集卷部话][^\n]{0,40}|(?:序章|楔子|尾声|番外)[^\n]{0,30}|Chapter[ \t]+\d+[^\n]{0,40})$/gimu

const ENSURE_TABLES_SQL = `
CREATE TABLE IF NOT EXISTS companion_novel_shelf (
  identity TEXT NOT NULL, book_id TEXT NOT NULL, title TEXT NOT NULL, source_url TEXT,
  local_path TEXT, genre TEXT, total_chapters INTEGER NOT NULL, next_chapter INTEGER NOT NULL,
  status TEXT NOT NULL, updated_at TEXT NOT NULL, content_hash TEXT, file_bytes INTEGER,
  PRIMARY KEY(identity, book_id)
);
CREATE TABLE IF NOT EXISTS companion_novel_runs (
  identity TEXT NOT NULL, day TEXT NOT NULL, block_id TEXT NOT NULL, at_iso TEXT NOT NULL,
  book_id TEXT NOT NULL, book_title TEXT NOT NULL, from_chapter INTEGER NOT NULL,
  to_chapter INTEGER NOT NULL, chapters_read INTEGER NOT NULL, chapter_titles TEXT NOT NULL,
  excerpt_notes TEXT NOT NULL, source_label TEXT NOT NULL, source_url TEXT,
  chars_read INTEGER, summary TEXT, PRIMARY KEY(identity, day, block_id)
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

/** 单章连载也保留章名。没有有效正文标题时才按自然段分集。 */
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

  if (headers.length > 0) {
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
    if (chapters.length > 0) return chapters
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
    nextChapter: asNumber(row.next_chapter) + 1,
    status: row.status === 'finished' || row.status === 'waiting' ? row.status : 'reading',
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
    ...(typeof row.chars_read === 'number' ? { charsRead: row.chars_read } : {}),
    ...(typeof row.summary === 'string' ? { summary: row.summary } : {}),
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

/** 跨链接和编码比较正文，忽略排版与可变的连载尾标。 */
function contentHash(chapters: readonly NovelChapter[], count = chapters.length): string {
  const hash = createHash('sha256')
  for (let i = 0; i < count; i++) {
    hash.update(chapters[i]!.content.replace(/\s+/gu, '')
      .replace(/[（(【\[]?(?:未完待续|待续|连载中|更新中)[。…）)】\]]*$/u, ''))
  }
  return hash.digest('hex')
}

function urlKey(value: string): string {
  if (!URL.canParse(value)) return value
  const url = new URL(value)
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|from|spm|ref|source|fbclid|gclid)$/iu.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return url.href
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

async function defaultFetchText(value: string, callerSignal: AbortSignal): Promise<NovelDownload | undefined> {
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
          accept: 'text/plain, text/html, application/xhtml+xml, application/octet-stream;q=0.8',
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
      const type = (response.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase()
      if (type && !['text/plain', 'text/html', 'application/xhtml+xml', 'application/octet-stream'].includes(type)) {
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
      return { url: url.href, bytes: Buffer.concat(chunks, total), contentType: type }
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
  // 存量书架保留原主键和进度。缺少元数据的旧记录在下次扫描时补齐。
  for (const [table, fields] of [
    ['companion_novel_shelf', ['content_hash TEXT', 'file_bytes INTEGER']],
    ['companion_novel_runs', ['chars_read INTEGER', 'summary TEXT']],
  ] as const) {
    const existing = db.prepare('PRAGMA table_info(' + table + ')').all()
    for (const field of fields) {
      if (!existing.some(row => row.name === field.split(' ')[0])) db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + field)
    }
  }

  const insertShelf = db.prepare(
    `INSERT INTO companion_novel_shelf
       (identity, book_id, title, source_url, local_path, total_chapters, next_chapter, status, updated_at, content_hash, file_bytes)
     VALUES (?, ?, ?, ?, ?, ?, 0, 'reading', ?, ?, ?)
     ON CONFLICT(identity, book_id) DO UPDATE SET
       local_path = excluded.local_path,
       content_hash = excluded.content_hash,
       file_bytes = excluded.file_bytes,
       status = CASE WHEN excluded.total_chapters > companion_novel_shelf.total_chapters
                     THEN 'reading' ELSE companion_novel_shelf.status END,
       total_chapters = excluded.total_chapters,
       updated_at = CASE WHEN excluded.total_chapters > companion_novel_shelf.total_chapters
                         THEN excluded.updated_at ELSE companion_novel_shelf.updated_at END`,
  )
  const listAll = db.prepare('SELECT * FROM companion_novel_shelf WHERE identity = ? ORDER BY updated_at DESC, title')
  const findOne = db.prepare('SELECT * FROM companion_novel_shelf WHERE identity = ? AND book_id = ?')
  const findCurrent = db.prepare(
    "SELECT * FROM companion_novel_shelf WHERE identity = ? AND status = 'reading' ORDER BY updated_at DESC, title",
  )
  const findByPath = db.prepare('SELECT * FROM companion_novel_shelf WHERE identity = ? AND local_path = ? LIMIT 1')
  const findByContent = db.prepare('SELECT 1 FROM companion_novel_shelf WHERE identity = ? AND content_hash = ? LIMIT 1')
  const updateProgress = db.prepare(
    'UPDATE companion_novel_shelf SET total_chapters = ?, next_chapter = ?, status = ?, updated_at = ?, '
      + 'file_bytes = ?, content_hash = COALESCE(?, content_hash) '
      + 'WHERE identity = ? AND book_id = ?',
  )
  const findRun = db.prepare('SELECT * FROM companion_novel_runs WHERE identity = ? AND day = ? AND block_id = ?')
  const insertRun = db.prepare(
    `INSERT INTO companion_novel_runs
       (identity, day, block_id, at_iso, book_id, book_title, from_chapter, to_chapter,
        chapters_read, chapter_titles, excerpt_notes, source_label, source_url, chars_read, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
    for (const row of findCurrent.iterate(identity)) {
      if (typeof row.local_path !== 'string') continue
      const size = fileSize(row.local_path)
      if (size !== undefined && size >= MIN_NOVEL_BYTES && size <= MAX_NOVEL_BYTES) return shelfFromRow(row)
    }
    return undefined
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

  function addLocalBook(identity: string, fullPath: string, relativePath: string, bytes: number): void {
    const normalized = process.platform === 'win32' ? canonical(fullPath).toLowerCase() : canonical(fullPath)
    const localId = bookIdFor('local', normalized)
    const existing = findByPath.get(identity, fullPath) ?? findOne.get(identity, localId)
    if (existing?.file_bytes === bytes && existing.local_path === fullPath) return
    const read = readAllowedFile(fullPath)
    if (read === undefined) return
    const decoded = decodeNovelBuffer(read.bytes)
    if (decoded.text.trim() === '') return
    const chapters = splitNovelChapters(decoded.text)
    if (chapters.length === 0) return
    const hash = contentHash(chapters)
    if (!existing && findByContent.get(identity, hash)) return
    if (existing) {
      const previous = asNumber(existing.total_chapters)
      if (chapters.length < previous || (existing.content_hash && contentHash(chapters, previous) !== existing.content_hash)) return
    }
    insertShelf.run(identity, existing?.book_id ?? localId, titleFromPath(relativePath), null, fullPath,
      chapters.length, new Date(now()).toISOString(), hash, read.bytes.byteLength)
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
      addLocalBook(identity, resolved.fullPath, entry.relativePath, entry.bytes)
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
        addLocalBook(identity, full, entry.name, size)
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
    if (guard === undefined || disposed || callerSignal.aborted || NOT_A_BOOK.test(titleHint)) return undefined
    const url = publicNovelUrl(candidateUrl)
    if (url === undefined) return undefined
    const signal = AbortSignal.any([closing.signal, callerSignal, AbortSignal.timeout(20_000)])
    const fetched = await (deps.fetchText ?? defaultFetchText)(url, signal).catch(() => undefined)
    if (signal.aborted || !fetched || !fetched.bytes.byteLength || fetched.bytes.byteLength > MAX_DOWNLOAD_BYTES) return undefined
    const finalUrl = publicNovelUrl(fetched.url)
    if (!finalUrl || (url.startsWith('https:') && !finalUrl.startsWith('https:'))) return undefined
    const raw = decodeNovelBuffer(fetched.bytes).text.trim()
    if (/[\u0000\uFFFD]/u.test(raw.slice(0, 4096))) return undefined
    const isHtml = /html/iu.test(fetched.contentType ?? '') ||
      /<(?:!doctype\s+html|html|body|head|article|main|h[1-6]|div|p|script|br)\b/iu.test(raw.slice(0, 4096))
    const page = isHtml ? extractProseFromHtml(raw) : undefined
    const text = page?.text ?? raw
    const title = cleanTitle(page?.title || titleHint) || titleFromPath(new URL(finalUrl).pathname)
    if (!isNovelProse(text, title + ' ' + titleHint, !page || page.novelMarkup)) return undefined
    const chapters = splitNovelChapters(text)
    if (chapters.length === 0) return undefined
    const hash = contentHash(chapters)
    if (findByContent.get(identity, hash)) return undefined
    const key = urlKey(finalUrl)
    const books = listShelf(identity)
    const existing = books.find(book => book.sourceUrl && urlKey(book.sourceUrl) === key)
    const namedWork = /《([^》]+)》/u.exec(title)?.[1]
    if (!existing && namedWork && books.some(book => book.status === 'finished' &&
      (book.title === namedWork || book.title.includes('《' + namedWork + '》')))) return undefined
    // 同一来源只接受保留全部旧章的增量，不能让广告、修订或另一本书覆盖已读内容。
    if (existing) {
      if (!existing.localPath || chapters.length <= existing.totalChapters) return undefined
      const prior = readAllowedFile(existing.localPath)
      if (!prior) return undefined
      const old = splitNovelChapters(decodeNovelBuffer(prior.bytes).text)
      if (old.length !== existing.totalChapters || contentHash(old) !== contentHash(chapters, old.length)) return undefined
    }
    const bookId = existing?.bookId ?? bookIdFor('web', key)
    const relativePath = 'novels/' + slugFor(existing?.title ?? title, existing?.sourceUrl ?? finalUrl) + '.txt'
    const target = guard.resolveSafePath('work', relativePath)
    if (!target.ok || (existing ? existing.localPath !== target.fullPath : existsSync(target.fullPath))) return undefined
    const payloadBytes = isHtml ? new TextEncoder().encode(text) : fetched.bytes
    if (payloadBytes.byteLength > MAX_DOWNLOAD_BYTES || signal.aborted) return undefined
    const written = guard.writeFile({
      root: 'work',
      relativePath,
      content: payloadBytes,
      purpose: 'workspace_temp',
      sourceUrl: finalUrl,
      note: isHtml ? '自主寻书网页正文提取 TXT' : '上网看小说 TXT',
    })
    if (!written.ok) return undefined
    const updatedAt = new Date(now()).toISOString()
    insertShelf.run(identity, bookId, title, finalUrl, written.fullPath, chapters.length, updatedAt, hash, payloadBytes.byteLength)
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
      queries.push(query.slice(0, 80) + ' 小说 正版免费阅读 正文', query.slice(0, 80) + ' 小说 公开 TXT')
    }
    const effectiveTopics = (input.topics ?? []).map((entry) => entry.trim()).filter(Boolean)
    const chosenTopics = effectiveTopics.length > 0
      ? effectiveTopics.slice(0, 2)
      : [DEFAULT_DISCOVERY_TOPICS[Math.abs(Math.floor(now() / 86_400_000)) % DEFAULT_DISCOVERY_TOPICS.length]!]
    for (const topic of chosenTopics) {
      queries.push(topic.slice(0, 60) + ' 小说 正版免费阅读 正文', topic.slice(0, 60) + ' 小说 公开 TXT')
    }
    const uniqueQueries = [...new Set(queries)].slice(0, 4)
    if (uniqueQueries.length === 0) return undefined

    const txtCandidates: { readonly url: string; readonly title: string }[] = []
    const webCandidates: { readonly url: string; readonly title: string }[] = []
    const seen = new Set(listShelf(input.identity).flatMap(book => book.sourceUrl ? [urlKey(book.sourceUrl)] : []))
    for (const searchQuery of uniqueQueries) {
      if (closing.signal.aborted || signal.aborted) return undefined
      const searchSignal = AbortSignal.any([closing.signal, signal, AbortSignal.timeout(15_000)])
      const hits = await deps.search(searchQuery, searchSignal).catch(() => [])
      for (const hit of hits.slice(0, 12)) {
        if (txtCandidates.length + webCandidates.length >= 14) break
        const url = publicNovelUrl(hit.url)
        if (url === undefined || seen.has(urlKey(url)) || NOT_A_BOOK.test(hit.title + ' ' + hit.snippet) ||
          /(?:^|\.)(?:jd\.com|dangdang\.com|taobao\.com|tmall\.com|kongfz\.com)$/iu.test(new URL(url).hostname)) continue
        seen.add(urlKey(url))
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

  // 同一时段的重复 tick 在寻书完成前也只发起一次搜索。
  const pending = new Map<string, Promise<NovelReadingRun | undefined>>()
  function readNextEpisodes(input: Parameters<typeof readBatch>[0]) {
    const key = JSON.stringify([input.identity, input.day, input.blockId])
    const running = pending.get(key)
    if (running) return running
    const task = readBatch(input).finally(() => pending.delete(key))
    pending.set(key, task)
    return task
  }

  async function readBatch(input: {
    readonly identity: string
    readonly bookId?: string
    readonly chaptersPerSession?: number
    readonly sessionsPerWeek?: number
    readonly day: string
    readonly blockId: string
    readonly nowMs?: number
    readonly topics?: readonly string[]
    readonly allowOnlineSearch?: boolean
    readonly signal?: AbortSignal
  }): Promise<NovelReadingRun | undefined> {
    if (disposed || input.signal?.aborted) return undefined
    const prior = findRun.get(input.identity, input.day, input.blockId)
    if (prior !== undefined) return runFromRow(prior)

    const notify = deps.onReading?.()
    const signal = input.signal ?? new AbortController().signal
    let book = input.bookId === undefined ? currentReading(input.identity) : shelf(input.identity, input.bookId)
    if (book?.status !== 'reading') {
      const books = scanLocalNovels(input.identity)
      book = input.bookId === undefined ? currentReading(input.identity) : shelf(input.identity, input.bookId)
      if (input.allowOnlineSearch !== false && book?.status !== 'reading') {
        const waiting = books.filter(b => b.status === 'waiting' && b.sourceUrl && (!input.bookId || input.bookId === b.bookId))
        const check = waiting.length ? waiting[Math.floor(now() / 86_400_000) % waiting.length] : undefined
        if (check?.sourceUrl) book = await downloadCandidate(input.identity, check.sourceUrl, check.title, signal)
      }
      if (book === undefined && input.bookId === undefined && input.allowOnlineSearch !== false) {
        const added = await findAndAddOnlineNovel({
          identity: input.identity,
          ...(input.topics === undefined ? {} : { topics: input.topics }),
          signal,
        })
        if (added !== undefined) book = added
      }
    }
    if (disposed || signal.aborted || book?.status !== 'reading' || !book.localPath) return undefined

    const read = readAllowedFile(book.localPath)
    if (read === undefined) return undefined
    const decoded = decodeNovelBuffer(read.bytes)
    const chapters = splitNovelChapters(decoded.text)
    if (chapters.length === 0) return undefined
    // 连载在阅读过程中也可能追加，校验原有正文后再连同书签刷新指纹。
    const stored = findOne.get(input.identity, book.bookId)
    const changed = stored?.file_bytes !== read.bytes.byteLength || chapters.length !== book.totalChapters
    if (chapters.length < book.totalChapters || (changed && stored?.content_hash &&
      contentHash(chapters, book.totalChapters) !== stored.content_hash)) return undefined
    const hash = changed ? contentHash(chapters) : null
    const wanted = computeChaptersPerSession(chapters.length, input.chaptersPerSession, input.sessionsPerWeek)
    const start = Math.max(0, Math.min(book.nextChapter - 1, chapters.length))
    if (start >= chapters.length) {
      const at = new Date(input.nowMs ?? now()).toISOString()
      updateProgress.run(chapters.length, chapters.length, endStatus(book.title, decoded.text), at,
        read.bytes.byteLength, hash, input.identity, book.bookId)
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
    const notes = readingNotes(selected)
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
      ...notes,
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
        finished ? endStatus(book.title, last.content) : 'reading',
        atIso,
        read.bytes.byteLength,
        hash,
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
        notes.charsRead,
        notes.summary,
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
    sessionPace: novelSessionPace,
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
