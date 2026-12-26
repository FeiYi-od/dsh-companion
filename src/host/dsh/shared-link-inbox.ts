import { randomUUID } from 'node:crypto'
import { bilibiliPage, extractBvids } from '../../core/media/bilibili-video.ts'
import { douyinVideoTarget } from './douyin-video.ts'
import { isIP } from 'node:net'
import type { DatabaseSync } from 'node:sqlite'
import { hostname, publicAddress, targetUrl } from './public-web.ts'

export type SharedLinkPlatform = 'bilibili' | 'douyin' | 'zhihu' | 'web'
export type SharedLinkSource = 'chat' | 'panel-drop' | 'schedule'
export type WatchQueueStatus = 'queued' | 'scheduled' | 'watching' | 'watched' | 'failed'

export interface ExtractedSharedLink {
  readonly url: string
  readonly platform: SharedLinkPlatform
  readonly canonicalKey: string
  readonly titleHint?: string
}

export interface WatchQueueItem {
  readonly queueId: string
  readonly identity: string
  readonly platform: SharedLinkPlatform
  readonly url: string
  readonly canonicalKey: string
  readonly titleHint?: string
  readonly senderNote?: string
  readonly source: SharedLinkSource
  readonly status: WatchQueueStatus
  readonly scheduledBlockId?: string
  readonly scheduledForIso?: string
  readonly createdAt: string
  readonly updatedAt: string
  readonly watchedAt?: string
  readonly resolvedTitle?: string
  readonly summary?: string
  readonly errorReason?: string
}

export interface WatchQueueStats {
  readonly queued: number
  readonly scheduled: number
  readonly watching: number
  readonly watched: number
  readonly failed: number
}

/** Match the actual player key (queue URLs may omit the slash or carry tracking parameters). */
export function videoPlaybackUrl(item:Pick<WatchQueueItem,'url'|'platform'>):string{
  if(item.platform==='douyin')return douyinVideoTarget(item.url)??item.url
  const bvid=item.platform==='bilibili' && extractBvids(item.url)[0]
  const page=bilibiliPage(item.url)
  return bvid?'https://www.bilibili.com/video/'+bvid+'/'+(page>1?'?p='+page:''):item.url
}

/** An automatically queued successor is already the next episode. Never skip a gap on "续看". */
export function resumeCurrentEpisode(item:WatchQueueItem,query:string){
  return !(item.status==='watched' && item.summary?.startsWith('【全程分段分析')) &&
    (/(?:续看|接着看|继续看)$/u.test(query.trim()) || !!item.senderNote?.startsWith('续看 · '))
}

export interface EnqueueInput {
  readonly identity: string
  readonly rawText?: string
  readonly url?: string
  readonly senderNote?: string
  readonly source: SharedLinkSource
  readonly nowMs?: number
}

export interface MarkWatchedInput {
  readonly title?: string
  readonly summary?: string
  readonly watchedAt?: string | number
}

/** Status priority used by the panel list: live work first, history last. */
const STATUS_RANK: Readonly<Record<WatchQueueStatus, number>> = {
  watching: 0, scheduled: 1, queued: 2, watched: 3, failed: 4,
}

/** Query parameters that never identify a destination and only carry share/tracking noise. */
const TRACKING_KEYS: ReadonlySet<string> = new Set([
  'spm_id_from', 'spm', 'vd_source', 'share_source', 'share_source_type', 'share_medium', 'share_plat',
  'share_session_id', 'share_tag', 'share_times', 'from_spmid', 'from_source', 'unique_k', 'bbid',
  'seid', 'sidx', 'broadcast_type', 'is_room', 'timestamp', 'divid',
])

const MAX_LINKS = 5
const MAX_TITLE_HINT = 120

/** Absolute http(s) links, stopping at whitespace and at CJK/full-width punctuation. */
const ABSOLUTE_LINK = /https?:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+/giu
/** Share copy sometimes drops the scheme; only well-known public hosts are accepted then. */
const BARE_LINK = /(?<![\w./:%@-])(?:[a-z0-9-]+\.)*(?:bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com|zhihu\.com)\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]*/giu
const TRAILING_NOISE = /[.,;:!?'")\]]+$/u

const PLATFORM_SUFFIXES: readonly (readonly [SharedLinkPlatform, readonly string[]])[] = [
  ['bilibili', ['bilibili.com', 'b23.tv', 'bili2233.cn']],
  ['douyin', ['douyin.com', 'iesdouyin.com']],
  ['zhihu', ['zhihu.com']],
]

function hostSuffix(domain: string, base: string): boolean {
  return domain === base || domain.endsWith('.' + base)
}

export function platformOfUrl(url: URL): SharedLinkPlatform {
  const domain = hostname(url).toLowerCase()
  for (const [platform, bases] of PLATFORM_SUFFIXES) {
    if (bases.some((base) => hostSuffix(domain, base))) return platform
  }
  return 'web'
}

function isTrackingKey(key: string): boolean {
  const lowered = key.toLowerCase()
  return lowered.startsWith('utm_') || TRACKING_KEYS.has(lowered)
}

/**
 * Validate and canonicalize a shared link. Returns `undefined` for anything that is not a
 * plain public HTTP(S) page: private networks, loopback, custom ports, credentials or hash.
 */
export function normalizeSharedUrl(value: string): string | undefined {
  let url: URL
  try {
    url = targetUrl(value.trim())
  } catch {
    return undefined
  }
  const domain = hostname(url)
  if (isIP(domain) !== 0 && !publicAddress(domain)) return undefined
  const kept = [...url.searchParams.entries()].filter(([key]) => !isTrackingKey(key))
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  url.search = ''
  for (const [key, entry] of kept) url.searchParams.append(key, entry)
  const trimmed = url.pathname.replace(/\/+$/u, '')
  url.pathname = trimmed === '' ? '/' : trimmed
  url.hash = ''
  return url.href
}

function bilibiliKey(url: URL): string | undefined {
  const video = /\/video\/(BV[0-9A-Za-z]+|av\d+)/iu.exec(url.pathname)?.[1]
  if (video === undefined) return undefined
  const page=bilibiliPage(url.href)
  return 'bilibili:video:' + (/^bv/iu.test(video) ? 'BV' + video.slice(2) : 'av' + video.slice(2))+(page>1?':p'+page:'')
}

function douyinKey(url: URL): string | undefined {
  const path = /^\/(?:video|note|slides)\/(\d{6,})/u.exec(url.pathname)?.[1]
  const modal = url.searchParams.get('modal_id') ?? ''
  const id = path ?? (/^\d{6,}$/u.test(modal) ? modal : undefined)
  return id === undefined ? undefined : 'douyin:' + id
}

function zhihuKey(url: URL): string | undefined {
  const question = /\/question\/(\d+)(?:\/answer\/(\d+))?/u.exec(url.pathname)
  if (question?.[1] !== undefined) {
    return question[2] === undefined
      ? 'zhihu:question:' + question[1]
      : 'zhihu:question:' + question[1] + ':answer:' + question[2]
  }
  const article = /\/p\/(\d+)/u.exec(url.pathname)?.[1]
  if (article !== undefined && hostSuffix(hostname(url).toLowerCase(), 'zhuanlan.zhihu.com')) {
    return 'zhihu:article:' + article
  }
  const answer = /\/answer\/(\d+)/u.exec(url.pathname)?.[1]
  return answer === undefined ? undefined : 'zhihu:answer:' + answer
}

/** Stable de-duplication key: platform plus the strongest identity the URL exposes. */
export function canonicalKeyOf(platform: SharedLinkPlatform, normalizedUrl: string): string {
  let url: URL
  try {
    url = new URL(normalizedUrl)
  } catch {
    return platform + ':' + normalizedUrl
  }
  const specific = platform === 'bilibili' ? bilibiliKey(url)
    : platform === 'douyin' ? douyinKey(url)
      : platform === 'zhihu' ? zhihuKey(url) : undefined
  return specific ?? platform + ':' + normalizedUrl
}

const TITLE_HINT_PATTERNS: readonly RegExp[] = [/【([^【】\n\r]{1,120})】/u, /《([^《》\n\r]{1,120})》/u]
const TITLE_HINT_NOISE = /(?:[-_—|]\s*(?:哔哩哔哩|bilibili|抖音|知乎|微博))+$/iu

/** Pull an optional human title hint out of `【...】` or `《...》` share copy. */
export function titleHintOf(rawText: string): string | undefined {
  let best: { index: number; hint: string } | undefined
  for (const pattern of TITLE_HINT_PATTERNS) {
    const match = pattern.exec(rawText)
    const value = match?.[1]?.replace(/\[[^\]]*\]/gu, ' ').replace(/\s+/gu, ' ').trim() ?? ''
    if (match?.index === undefined || value === '') continue
    if (best === undefined || match.index < best.index) best = { index: match.index, hint: value }
  }
  const hint = best?.hint.replace(TITLE_HINT_NOISE, '').trim() ?? ''
  return hint === '' ? undefined : hint.slice(0, MAX_TITLE_HINT)
}

/**
 * Extract at most five public links from any share copy: a bare URL, drag-and-drop text,
 * a Bilibili share card, a Douyin passphrase (`复制打开抖音… https://v.douyin.com/…`) or a
 * Zhihu question/column link. Unsafe or unparsable candidates are dropped silently.
 */
export function extractSharedLinks(rawText: string): readonly ExtractedSharedLink[] {
  const text = typeof rawText === 'string' ? rawText : ''
  if (text.trim() === '') return []
  const titleHint = titleHintOf(text)
  const candidates: { index: number; url: string }[] = []
  const covered: [number, number][] = []
  for (const match of text.matchAll(ABSOLUTE_LINK)) {
    const index = match.index ?? 0
    const found = match[0].replace(TRAILING_NOISE, '')
    covered.push([index, index + match[0].length])
    if (found.length > 'https://'.length) candidates.push({ index, url: found })
  }
  for (const match of text.matchAll(BARE_LINK)) {
    const index = match.index ?? 0
    if (covered.some(([start, end]) => index >= start && index <= end)) continue
    const found = match[0].replace(TRAILING_NOISE, '')
    if (found.includes('/')) candidates.push({ index, url: 'https://' + found })
  }
  candidates.sort((left, right) => left.index - right.index)
  const seen = new Set<string>()
  const links: ExtractedSharedLink[] = []
  for (const candidate of candidates) {
    if (links.length >= MAX_LINKS) break
    const url = normalizeSharedUrl(candidate.url)
    if (url === undefined) continue
    let parsed: URL
    try {
      parsed = new URL(url)
    } catch {
      continue
    }
    const platform = platformOfUrl(parsed)
    const canonicalKey = canonicalKeyOf(platform, url)
    if (seen.has(canonicalKey)) continue
    seen.add(canonicalKey)
    links.push({ url, platform, canonicalKey, ...(titleHint === undefined ? {} : { titleHint }) })
  }
  return links
}

const TABLE = 'companion_watch_queue'
const RESUMING = '上次播放中断，已安排一次断点恢复'
const ACTIVE_STATUSES = "('queued', 'scheduled', 'watching')"
const STATUS_ORDER = "CASE status WHEN 'watching' THEN 0 WHEN 'scheduled' THEN 1 WHEN 'queued' THEN 2 " +
  "WHEN 'watched' THEN 3 ELSE 4 END"

type Row = Record<string, unknown>

function optional(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/** Spread helper: keeps optional columns out of the object instead of storing `undefined`. */
function opt(key: string, value: unknown): Record<string, string> {
  const found = optional(value)
  return found === undefined ? {} : { [key]: found }
}

function rowToItem(row: Row): WatchQueueItem {
  const status = String(row.status) as WatchQueueStatus
  return {
    queueId: String(row.queue_id),
    identity: String(row.identity),
    platform: String(row.platform) as SharedLinkPlatform,
    url: String(row.url),
    canonicalKey: String(row.canonical_key),
    ...opt('titleHint', row.title_hint),
    ...opt('senderNote', row.sender_note),
    source: String(row.source) as SharedLinkSource,
    status: STATUS_RANK[status] === undefined ? 'queued' : status,
    ...opt('scheduledBlockId', row.scheduled_block_id),
    ...opt('scheduledForIso', row.scheduled_for_iso),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...opt('watchedAt', row.watched_at),
    ...opt('resolvedTitle', row.resolved_title),
    ...opt('summary', row.summary),
    ...opt('errorReason', row.error_reason),
  }
}

const iso = (ms: number): string => new Date(Number.isFinite(ms) ? ms : Date.now()).toISOString()

/**
 * Durable "watch later" list for links the owner dropped into the panel or pasted in chat.
 * Rows are keyed by `(identity, canonical_key)` so an unread link is never queued twice.
 */
export function createSharedLinkInbox(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
  queue_id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  platform TEXT NOT NULL,
  url TEXT NOT NULL,
  canonical_key TEXT NOT NULL,
  title_hint TEXT,
  sender_note TEXT,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  scheduled_block_id TEXT,
  scheduled_for_iso TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  watched_at TEXT,
  resolved_title TEXT,
  summary TEXT,
  error_reason TEXT
)`)
  // Partial unique index: the same link may be queued again once the previous pass finished.
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS ${TABLE}_active_key
  ON ${TABLE} (identity, canonical_key) WHERE status IN ${ACTIVE_STATUSES}`)
  db.exec(`CREATE INDEX IF NOT EXISTS ${TABLE}_identity_status
  ON ${TABLE} (identity, status, created_at)`)

  const get = (queueId: string): WatchQueueItem | undefined => {
    const row = db.prepare(`SELECT * FROM ${TABLE} WHERE queue_id = ?`).get(queueId) as Row | undefined
    return row === undefined ? undefined : rowToItem(row)
  }

  const activeOf = (identity: string, canonicalKey: string): WatchQueueItem | undefined => {
    const row = db.prepare(`SELECT * FROM ${TABLE} WHERE identity = ? AND canonical_key = ?
      AND status IN ${ACTIVE_STATUSES} LIMIT 1`).get(identity, canonicalKey) as Row | undefined
    return row === undefined ? undefined : rowToItem(row)
  }

  const noteOf = (input: EnqueueInput): string | undefined => {
    const note = input.senderNote?.replace(/\s+/gu, ' ').trim() ?? ''
    return note === '' ? undefined : note.slice(0, 500)
  }

  /** Links to queue for one call: an explicit URL wins over the raw share copy. */
  const candidates = (input: EnqueueInput): readonly ExtractedSharedLink[] => {
    const explicit = input.url?.trim() ?? ''
    const links = extractSharedLinks(explicit === '' ? input.rawText ?? '' : explicit)
    const hint = input.rawText === undefined ? undefined : titleHintOf(input.rawText)
    return hint === undefined ? links : links.map((link) => ({ ...link, titleHint: link.titleHint ?? hint }))
  }

  const insert = (link: ExtractedSharedLink, input: EnqueueInput, atIso: string): WatchQueueItem | undefined => {
    const queueId = 'wq_' + randomUUID()
    db.prepare(`INSERT INTO ${TABLE} (queue_id, identity, platform, url, canonical_key, title_hint,
      sender_note, source, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?)`).run(queueId, input.identity, link.platform, link.url,
      link.canonicalKey, link.titleHint ?? null, noteOf(input) ?? null, input.source, atIso, atIso)
    return get(queueId)
  }

  const enqueueOne = (link: ExtractedSharedLink, input: EnqueueInput, atIso: string): WatchQueueItem | undefined => {
    const existing = activeOf(input.identity, link.canonicalKey)
    if (existing !== undefined) {
      const note = noteOf(input)
      const hint = link.titleHint ?? existing.titleHint
      if ((note !== undefined && note !== existing.senderNote) || hint !== existing.titleHint) {
        db.prepare(`UPDATE ${TABLE} SET sender_note = ?, title_hint = ?, updated_at = ? WHERE queue_id = ?`)
          .run(note ?? existing.senderNote ?? null, hint ?? null, atIso, existing.queueId)
        return get(existing.queueId) ?? existing
      }
      return existing
    }
    try {
      return insert(link, input, atIso)
    } catch {
      // A concurrent insert won the unique index; reuse the row it created.
      return activeOf(input.identity, link.canonicalKey)
    }
  }

  return {
    /** Only at service startup. Resume a matching checkpoint once, never replay old failures. */
    recoverInterruptedDouyin(canResume?:(item:WatchQueueItem)=>boolean): void {
      const rows=db.prepare(`SELECT * FROM ${TABLE} WHERE platform IN ('douyin','bilibili') AND status='watching'`).all()
      const update=db.prepare(`UPDATE ${TABLE} SET status=?, error_reason=?, updated_at=?
        WHERE queue_id=? AND status='watching'`)
      for(const row of rows){
        const item=rowToItem(row)
        const retry=!item.errorReason && canResume?.(item)
        update.run(retry?'queued':'failed',retry?RESUMING:'上次视频分析中断，可手动续看',iso(Date.now()),item.queueId)
      }
    },

    /** Queue every link carried by the message; returns the first (de-duplicated) item. */
    enqueue(input: EnqueueInput): WatchQueueItem | undefined {
      const identity = input.identity.trim()
      if (identity === '') return undefined
      const atIso = iso(input.nowMs ?? Date.now())
      let first: WatchQueueItem | undefined
      for (const link of candidates({ ...input, identity })) {
        const item = enqueueOne(link, { ...input, identity }, atIso)
        first ??= item
      }
      return first
    },

    enqueueAll(input: EnqueueInput): readonly WatchQueueItem[] {
      const identity = input.identity.trim()
      if (identity === '') return []
      const atIso = iso(input.nowMs ?? Date.now())
      const items: WatchQueueItem[] = []
      for (const link of candidates({ ...input, identity })) {
        const item = enqueueOne(link, { ...input, identity }, atIso)
        if (item !== undefined) items.push(item)
      }
      return items
    },

    get,
    activeOf,

    latestVideo(identity:string,canonicalKey:string):WatchQueueItem|undefined{
      const row=db.prepare(`SELECT * FROM ${TABLE} WHERE identity=? AND canonical_key=? AND platform IN ('douyin','bilibili')
        ORDER BY status IN ${ACTIVE_STATUSES} DESC, created_at DESC, rowid DESC LIMIT 1`).get(identity,canonicalKey)
      return row && rowToItem(row)
    },

    recentVideos(identity:string,platform:SharedLinkPlatform):readonly WatchQueueItem[]{
      const rows=db.prepare('SELECT * FROM companion_watch_queue WHERE identity=? AND platform=? ORDER BY created_at DESC LIMIT 100')
        .all(identity,platform) as Row[]
      return rows.map(rowToItem)
    },

    recentDouyin(identity: string): readonly WatchQueueItem[] {
      const rows = db.prepare(`SELECT * FROM ${TABLE} WHERE identity = ? AND platform = 'douyin'
        ORDER BY created_at DESC LIMIT 100`).all(identity) as Row[]
      return rows.map(rowToItem)
    },

    list(identity: string, limit = 50): readonly WatchQueueItem[] {
      const capped = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50
      const rows = db.prepare(`SELECT * FROM ${TABLE} WHERE identity = ?
        ORDER BY ${STATUS_ORDER}, created_at DESC LIMIT ?`).all(identity, capped) as Row[]
      return rows.map(rowToItem)
    },

    remove(identity: string, queueId: string): boolean {
      const result = db.prepare(`DELETE FROM ${TABLE} WHERE identity = ? AND queue_id = ?`).run(identity, queueId)
      return Number(result.changes) > 0
    },

    stats(identity: string): WatchQueueStats {
      const rows = db.prepare(`SELECT status, COUNT(*) AS total FROM ${TABLE} WHERE identity = ? GROUP BY status`)
        .all(identity) as Row[]
      const counts: Record<WatchQueueStatus, number> = { queued: 0, scheduled: 0, watching: 0, watched: 0, failed: 0 }
      for (const row of rows) {
        const status = String(row.status) as WatchQueueStatus
        if (STATUS_RANK[status] !== undefined) counts[status] = Number(row.total) || 0
      }
      return { ...counts }
    },

    /**
     * One item to consume now: the platform the current schedule block is about first
     * (e.g. `bilibili` during `bilibili-browse`), then oldest-first among `queued`/`scheduled`.
     */
    pickNextDue(identity: string, nowMs: number, preferredPlatform?: SharedLinkPlatform): WatchQueueItem | undefined {
      const nowIso = iso(nowMs)
      const order = `ORDER BY CASE WHEN scheduled_for_iso IS NULL OR scheduled_for_iso <= ? THEN 0 ELSE 1 END,
        created_at ASC LIMIT 1`
      if (preferredPlatform !== undefined) {
        const preferred = db.prepare(`SELECT * FROM ${TABLE} WHERE identity = ?
          AND status IN ('queued', 'scheduled') AND platform = ? ${order}`)
          .get(identity, preferredPlatform, nowIso) as Row | undefined
        if (preferred !== undefined) return rowToItem(preferred)
      }
      const row = db.prepare(`SELECT * FROM ${TABLE} WHERE identity = ?
        AND status IN ('queued', 'scheduled') ${order}`).get(identity, nowIso) as Row | undefined
      return row === undefined ? undefined : rowToItem(row)
    },

    markScheduled(queueId: string, blockId: string, scheduledForIso: string): WatchQueueItem | undefined {
      db.prepare(`UPDATE ${TABLE} SET status = 'scheduled', scheduled_block_id = ?, scheduled_for_iso = ?,
        updated_at = ? WHERE queue_id = ?`).run(blockId, scheduledForIso, iso(Date.now()), queueId)
      return get(queueId)
    },

    markWatching(queueId: string): WatchQueueItem | undefined {
      const result=db.prepare(`UPDATE OR IGNORE ${TABLE} SET status = 'watching',
        error_reason = CASE WHEN error_reason=? THEN error_reason ELSE NULL END, updated_at = ?
        WHERE queue_id = ? AND status <> 'watching'`).run(RESUMING,iso(Date.now()),queueId)
      return result.changes ? get(queueId) : undefined
    },

    markWatched(queueId: string, input: MarkWatchedInput = {}): WatchQueueItem | undefined {
      const at = typeof input.watchedAt === 'number' ? iso(input.watchedAt)
        : typeof input.watchedAt === 'string' && input.watchedAt !== '' ? input.watchedAt : iso(Date.now())
      db.prepare(`UPDATE ${TABLE} SET status = 'watched', watched_at = ?, resolved_title = COALESCE(?, resolved_title),
        summary = COALESCE(?, summary), error_reason = NULL, updated_at = ? WHERE queue_id = ?`)
        .run(at, input.title ?? null, input.summary ?? null, iso(Date.now()), queueId)
      return get(queueId)
    },

    markFailed(queueId: string, reason: string): WatchQueueItem | undefined {
      db.prepare(`UPDATE ${TABLE} SET status = 'failed', error_reason = ?, updated_at = ? WHERE queue_id = ?`)
        .run(reason.slice(0, 500), iso(Date.now()), queueId)
      return get(queueId)
    },
  }
}

export type SharedLinkInbox = ReturnType<typeof createSharedLinkInbox>
