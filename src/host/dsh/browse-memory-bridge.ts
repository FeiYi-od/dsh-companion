/**
 * 浏览 / 观看记忆沉淀桥。
 *
 * 把「自主浏览读到的高质量公开内容」与「完整观看（或只看过片段）的视频总结」，
 * 沉淀为可以写入长期记忆 / 生活回响的结构化候选条目：
 * - 过滤风控文案、过短文本、无效链接，避免噪声刷屏；
 * - 清理裸链接与平台标签噪声，生成自然第一人称简体中文记忆正文；
 * - 附带确定性去重键，配合 SQLite 去重表保证同一篇内容 14 天内不重复灌记忆。
 */
import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

/** 同一篇内容 / 视频在长时间内不重复沉淀的窗口（14 天）。 */
export const BROWSE_MEMORY_DEDUPE_WINDOW_MS = 14 * 86400_000
/** 去重日志表名。 */
export const BROWSE_MEMORY_TABLE = 'companion_browse_memory_log'

export interface BrowseMemoryCandidate {
  readonly kind: 'browse' | 'watched-video'
  readonly platform: string
  readonly platformLabel: string
  readonly title: string
  readonly url: string
  /** 自然第一人称简体中文记忆正文。 */
  readonly text: string
  /** 记忆权重：0.35-0.75（视频完整观看为 0.72，只看片段为 0.48）。 */
  readonly importance: number
  readonly tags: readonly string[]
  readonly dedupeKey: string
  readonly observedAtIso: string
  /** 仅视频条目：是否完整看过（片段永不冒充看完）。 */
  readonly completeWatch?: boolean
}

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  zhihu: '知乎', tieba: '贴吧', xiaoheihe: '小黑盒', douyin: '抖音',
  bilibili: 'B站', web: '网页', news: '新闻', weibo: '微博', xiaohongshu: '小红书',
}
const SITE_LABEL = '(?:知乎|贴吧|小黑盒|抖音|哔哩哔哩|B站|微博|小红书)'
const LEADING_LABEL = new RegExp('^\\s*(?:[【\\[（(]\\s*' + SITE_LABEL + '\\s*[】\\]）)]|' + SITE_LABEL + '\\s*[-_|｜—:：]\\s*)', 'iu')
const TRAILING_LABEL = new RegExp('(?:\\s*[-_|｜—]\\s*' + SITE_LABEL + '\\s*$|\\s*[（(【\\[]\\s*' + SITE_LABEL + '\\s*[）)】\\]]\\s*$)', 'iu')
const EDGE_PUNCTUATION = /^[\s\-_|｜—:：·,，。]+|[\s\-_|｜—:：·,，]+$/gu

const RISK_TEXT = /访问受限|安全验证|请完成验证|登录后查看全文|人机验证|操作过于频繁|访问异常|验证码|登录后查看|请先登录|立即登录/iu
const BARE_URL = /(?:https?:\/\/|www\.)[^\s，。；、）)】」]+/giu
const TRACKING_PARAM = /^(?:utm_[a-z]+|spm|spm_id_from|from|src|ref|refer|referer|track|track_id|s_cid|scene|vd_source|share_source|share_medium|share_token|share_from|is_story_h5|apptime|timestamp|tt_from|wechat|clicktime|h_src|h_cid)$/iu

function platformLabel(platform: string): string {
  const key = platform.trim().toLowerCase()
  const known = PLATFORM_LABELS[key]
  if (known !== undefined) return known
  const cleaned = platform.trim()
  return cleaned.length > 0 ? cleaned.slice(0, 12) : '网上'
}

/** 清洗正文文本：去控制字符、剥裸链接、压空白、限长。 */
function cleanText(value: string, maxLength: number): string {
  return value
    .replace(/[\p{Cc}\p{Cf}]+/gu, ' ')
    .replace(BARE_URL, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, maxLength)
    .trim()
}

/** 清洗标题：额外剥掉「【知乎】…」「… - 知乎」这类平台标签噪声。 */
function cleanTitle(value: string): string {
  let title = cleanText(value, 160)
  for (let round = 0; round < 3; round += 1) {
    const next = title.replace(LEADING_LABEL, '').replace(TRAILING_LABEL, '').replace(EDGE_PUNCTUATION, '').trim()
    if (next === title) break
    title = next
  }
  return title.replace(EDGE_PUNCTUATION, '').trim()
}

/** 规范链接：只接受 http(s)，剥掉跟踪参数与锚点，稳定排序查询串。 */
function canonicalUrl(value: string): string | undefined {
  try {
    const url = new URL(value.trim())
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username.length > 0 || url.password.length > 0) return undefined
    url.protocol = 'https:'
    url.hostname = url.hostname.toLowerCase()
    url.hash = ''
    const kept = [...url.searchParams]
      .filter(([key]) => key.length <= 32 && !TRACKING_PARAM.test(key))
      .sort(([left], [right]) => left.localeCompare(right))
    url.search = ''
    for (const [key, item] of kept) url.searchParams.append(key, item)
    const trimmed = url.pathname.replace(/\/+$/u, '')
    url.pathname = trimmed.length > 0 ? trimmed : '/'
    return url.toString().replace(/\/$/u, '')
  } catch {
    return undefined
  }
}

function shortHash(value: string): string {
  return createHash('sha1').update(value).digest('hex').slice(0, 16)
}

function dedupeKeyFor(prefix: string, platform: string, canonical: string | undefined, title: string): string {
  const basis = canonical !== undefined ? canonical : 'title:' + title.toLowerCase()
  return prefix + ':' + platform.trim().toLowerCase() + ':' + shortHash(basis)
}

function round2(value: number): number {
  return Math.round(value * 100) / 100
}

function clampImportance(value: number): number {
  return round2(Math.max(0.35, Math.min(0.75, value)))
}

/** 取正文里第一句当作「里面提到」的要点，过长时截断。 */
function gistOf(summary: string, maxLength: number): string {
  const first = summary.split(/(?<=[。！？!?；;])/u)[0] ?? summary
  let gist = first.trim()
  if (gist.length < Math.min(maxLength, 24)) gist = summary
  gist = gist.replace(/[。！？!?；;]+$/u, '').trim()
  if (gist.length > maxLength) {
    gist = gist.slice(0, maxLength).replace(/[，,、：:\s]+$/u, '') + '…'
  }
  return gist
}

function titleFocus(title: string): string {
  const cut = title.slice(0, 18).replace(/[，,、：:\s]+$/u, '')
  return cut.length < title.length ? cut + '…' : cut
}

function uniqueTags(values: readonly string[]): readonly string[] {
  const tags: string[] = []
  const seen = new Set<string>()
  for (const raw of values) {
    const tag = raw.trim()
    if (tag.length === 0) continue
    const key = tag.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    tags.push(tag)
  }
  return tags
}

/** 从标题里抽一两个短词当兴趣标签。 */
function keywordTags(title: string): readonly string[] {
  const tokens = title.split(/[\s，,。！？!?：:、/|｜—·（）()【】\[\]「」]+/u)
    .map(token => token.trim())
    .filter(token => token.length >= 2 && token.length <= 6)
  return uniqueTags(tokens).slice(0, 2)
}

/**
 * 把自主浏览读到的高质量内容沉淀为记忆候选条目。
 * 无效、过短、命中风控文案的条目一律跳过；同一批次内按 dedupeKey 再去一次重。
 */
export function buildBrowseMemoryCandidates(input: {
  platform: string
  items: readonly { title: string; url: string; summary?: string }[]
  topics?: readonly string[]
  observedAtIso: string
  maxItems?: number
}): readonly BrowseMemoryCandidate[] {
  const platform = input.platform.trim().toLowerCase()
  const label = platformLabel(input.platform)
  const topics = (input.topics ?? []).map(topic => topic.trim()).filter(topic => topic.length >= 2)
  const requested = input.maxItems
  const max = typeof requested === 'number' && Number.isFinite(requested)
    ? Math.max(1, Math.min(5, Math.floor(requested)))
    : 3
  const candidates: BrowseMemoryCandidate[] = []
  const keys = new Set<string>()
  for (const item of input.items) {
    if (candidates.length >= max) break
    const title = cleanTitle(item.title ?? '')
    if (title.length < 5) continue
    const summary = cleanText(item.summary ?? '', 600)
    if (summary.length < 15) continue
    if (RISK_TEXT.test(title) || RISK_TEXT.test(summary)) continue
    const url = canonicalUrl(item.url ?? '')
    if (url === undefined) continue
    const dedupeKey = dedupeKeyFor('browse', platform, url, title)
    if (keys.has(dedupeKey)) continue
    const matched = topics.filter(topic => title.includes(topic) || summary.includes(topic))
    const topicBonus = Math.min(0.24, matched.length * 0.08)
    const lengthBonus = summary.length >= 200 ? 0.10 : summary.length >= 90 ? 0.06 : 0.03
    const importance = clampImportance(0.35 + topicBonus + lengthBonus)
    const focus = matched[0] ?? titleFocus(title)
    const text = `逛${label}时看到一篇聊「${focus}」的内容，里面提到${gistOf(summary, 60)}。`
    keys.add(dedupeKey)
    candidates.push({
      kind: 'browse',
      platform,
      platformLabel: label,
      title,
      url,
      text,
      importance,
      tags: uniqueTags([...matched, label, '公开浏览']).slice(0, 5),
      dedupeKey,
      observedAtIso: input.observedAtIso,
    })
  }
  return candidates
}

function watchedPercent(input: { watchedSeconds?: number; durationSeconds?: number }): number | undefined {
  const watched = input.watchedSeconds
  const duration = input.durationSeconds
  if (typeof watched !== 'number' || typeof duration !== 'number') return undefined
  if (!Number.isFinite(watched) || !Number.isFinite(duration) || duration <= 0 || watched <= 0) return undefined
  // 没标记完整观看时最多说到 99%，绝不把片段说成看完。
  return Math.max(1, Math.min(99, Math.round(watched / duration * 100)))
}

/**
 * 把视频观看总结沉淀为记忆候选条目。
 * 完整看完权重 0.72，只看过片段权重 0.48，口径严格区分、不夸大。
 */
export function buildWatchedVideoMemoryCandidate(input: {
  platform: 'bilibili' | 'douyin' | 'web'
  title: string
  url: string
  summary: string
  keyPoints?: readonly string[]
  completeWatch: boolean
  watchedSeconds?: number
  durationSeconds?: number
  observedAtIso: string
}): BrowseMemoryCandidate | undefined {
  const platform = input.platform.trim().toLowerCase()
  const label = platformLabel(input.platform)
  const title = cleanTitle(input.title ?? '')
  if (title.length < 5) return undefined
  const summary = cleanText(input.summary ?? '', 800)
  if (summary.length < 20) return undefined
  if (RISK_TEXT.test(title) || RISK_TEXT.test(summary)) return undefined
  const url = canonicalUrl(input.url ?? '')
  if (url === undefined) return undefined
  const points = uniqueTags((input.keyPoints ?? [])
    .map(point => cleanText(point, 80))
    .filter(point => point.length >= 6 && !RISK_TEXT.test(point)))
    .slice(0, 3)
  const gist = gistOf(summary, 70)
  const percent = watchedPercent(input)
  const opening = input.completeWatch
    ? `刚才在${label}完整看完了「${title}」，${gist}`
    : `刚才在${label}只看了「${title}」${percent === undefined ? '的其中一小段' : `的前 ${percent}%`}，还没看完，印象里${gist}`
  const parts = [opening]
  if (points.length > 0) parts.push(`印象比较深的是${points.join('；')}`)
  const text = parts.join('。') + '。'
  const tags = uniqueTags([
    ...(input.completeWatch ? ['完整观看'] : ['片段观看']),
    ...keywordTags(title),
    label,
  ]).slice(0, 5)
  return {
    kind: 'watched-video',
    platform,
    platformLabel: label,
    title,
    url,
    text,
    importance: round2(input.completeWatch ? 0.72 : 0.48),
    tags,
    dedupeKey: dedupeKeyFor('video', platform, url, title),
    observedAtIso: input.observedAtIso,
    completeWatch: input.completeWatch,
  }
}

export interface BrowseMemoryDedupeStore {
  /** 该身份下这条内容是否已经沉淀过；给出 `sinceMs` 时只认窗口内的记录。 */
  has(identity: string, dedupeKey: string, sinceMs?: number): boolean
  /** 记录一次沉淀（同一 key 只保留最近一次时间）。 */
  mark(identity: string, dedupeKey: string, nowMs: number): void
  /** 清理早于 `cutoffMs` 的记录，返回清理条数。 */
  pruneOlderThan(cutoffMs: number): number
}

/** 建表并返回 SQLite 去重日志存储（`companion_browse_memory_log`）。 */
export function createBrowseMemoryDedupeStore(db: DatabaseSync): BrowseMemoryDedupeStore {
  db.exec('CREATE TABLE IF NOT EXISTS ' + BROWSE_MEMORY_TABLE + ' ('
    + 'identity TEXT NOT NULL, dedupe_key TEXT NOT NULL, recorded_at INTEGER NOT NULL, '
    + 'PRIMARY KEY(identity, dedupe_key)) WITHOUT ROWID')
  const lookup = db.prepare('SELECT recorded_at AS recordedAt FROM ' + BROWSE_MEMORY_TABLE
    + ' WHERE identity = ? AND dedupe_key = ?')
  const touch = db.prepare('INSERT INTO ' + BROWSE_MEMORY_TABLE + ' (identity, dedupe_key, recorded_at) VALUES (?, ?, ?) '
    + 'ON CONFLICT(identity, dedupe_key) DO UPDATE SET recorded_at = excluded.recorded_at')
  const prune = db.prepare('DELETE FROM ' + BROWSE_MEMORY_TABLE + ' WHERE recorded_at < ?')
  return {
    has(identity, dedupeKey, sinceMs) {
      if (identity.length === 0 || dedupeKey.length === 0) return false
      const row = lookup.get(identity, dedupeKey)
      const recordedAt = row?.recordedAt
      if (typeof recordedAt !== 'number') return false
      return sinceMs === undefined ? true : recordedAt >= sinceMs
    },
    mark(identity, dedupeKey, nowMs) {
      if (identity.length === 0 || dedupeKey.length === 0) return
      if (!Number.isFinite(nowMs)) return
      touch.run(identity, dedupeKey, Math.trunc(nowMs))
    },
    pruneOlderThan(cutoffMs) {
      if (!Number.isFinite(cutoffMs)) return 0
      const result = prune.run(Math.trunc(cutoffMs))
      const changes = result.changes
      return typeof changes === 'number' ? changes : Number(changes ?? 0)
    },
  }
}
