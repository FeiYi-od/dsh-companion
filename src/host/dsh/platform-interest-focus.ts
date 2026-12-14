import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { BROWSE_PLATFORM_KEYS, type BrowsePlatformKey } from '../../core/life/generation-settings.ts'
import type { PlatformAffinityBoost } from '../../core/life/rotating-schedule.ts'

const DAY_MS = 86_400_000
const TABLE = 'companion_platform_focus'
const MAX_TOPIC_LENGTH = 28
const MAX_AFFINITY_BOOST = 10
const MAX_QUEUE_BOOST = 6
const QUEUE_ITEM_BOOST = 3
const OPEN_LOOP_BOOST = 3
const SERIALIZED_TARGET_RUNS = 3
const SERIALIZED_BOOST = 5
const SERIALIZED_TTL_MS = 7 * DAY_MS
const DEFAULT_TARGET_RUNS = 1
const DEFAULT_BOOST = 3
const DEFAULT_TTL_MS = 3 * DAY_MS

const BROWSE_PLATFORM_SET: ReadonlySet<string> = new Set(BROWSE_PLATFORM_KEYS)

const PLATFORM_PATTERNS: readonly (readonly [BrowsePlatformKey, RegExp])[] = [
  ['bilibili', /B站|哔哩哔哩|bilibili/iu],
  ['zhihu', /知乎/u],
  ['douyin', /抖音/u],
  ['xiaoheihe', /小黑盒/u],
  ['tieba', /百度贴吧|贴吧/u],
]

const SERIALIZED_RE = /短剧|连载|追剧|系列|番剧|纪录片|合集|全集|好几集|几集|长篇|剧集|专栏/u
const COMPLETION_RE = /看完了|追完了|刷完了|不用再看|别追了|弃剧/u
const QUOTED_TOPIC_RE = /《([^《》\n]{1,40})》|「([^「」\n]{1,40})」|“([^“”\n]{1,40})”|"([^"\n]{1,40})"/u
const GENERIC_TOPICS: ReadonlySet<string> = new Set([
  '短剧', '连载', '视频', '短视频', '帖子', '讨论', '问答', '文章', '动态', '资讯', '推荐',
])

export interface PlatformMention {
  readonly platform: BrowsePlatformKey
  readonly topic: string
  readonly serialized: boolean
}

export interface PlatformFocusRecord {
  readonly focusId: string
  readonly identity: string
  readonly platform: BrowsePlatformKey
  readonly topic: string
  readonly source: string
  readonly boost: number
  readonly progressRuns: number
  readonly targetRuns: number
  readonly status: 'active' | 'completed'
  readonly createdAt: number
  readonly updatedAt: number
  readonly expiresAt: number
}

export interface ComputeAffinityInput {
  readonly identity: string
  readonly nowMs: number
  readonly watchQueueItems?: readonly {
    readonly platform: string
    readonly status: string
    readonly titleHint?: string
    readonly note?: string
  }[]
  readonly openLoopStatements?: readonly string[]
}

interface FocusRow {
  readonly focus_id: string
  readonly identity: string
  readonly platform: string
  readonly topic: string
  readonly source: string
  readonly boost: number
  readonly progress_runs: number
  readonly target_runs: number
  readonly status: string
  readonly created_at: number
  readonly updated_at: number
  readonly expires_at: number
}

function asBrowsePlatform(value: string): BrowsePlatformKey | undefined {
  return BROWSE_PLATFORM_SET.has(value) ? (value as BrowsePlatformKey) : undefined
}

function cleanTopic(raw: string): string {
  return raw
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\p{C}+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, MAX_TOPIC_LENGTH)
}

function stripLeadingFiller(raw: string): string {
  return raw
    .replace(/^(?:最近|平时|刚刚|刚才|经常|喜欢|总是|可以|想要|想去|去|在|到|从|把|上|里|的|有|看|刷|逛|追|看下|看看|刷刷|逛逛|找找|追追|聊|关于|一个|有个|那个|这部|这个)+/u, '')
    .replace(/^(?:上|里|的|的那个|里面的|上的)+/u, '')
    .replace(/[。！？，、；：.!?,;:\s]+$/u, '')
    .replace(/(?:挺好看的|很好看|挺火的|超好看|挺有意思的|很有意思|不错|看完了|追完了|刷完了|不用再看了|别追了|弃剧了?)$/u, '')
    .replace(/[。！？，、；：.!?,;:\s]+$/u, '')
    .trim()
}

function extractClauseTopic(clause: string, pattern: RegExp): string {
  const quoted = QUOTED_TOPIC_RE.exec(clause)
  const quotedText = quoted?.[1] ?? quoted?.[2] ?? quoted?.[3] ?? quoted?.[4] ?? ''
  if (quotedText.trim() !== '') {
    return cleanTopic(quotedText)
  }

  const match = pattern.exec(clause)
  if (match === null) return ''
  const after = stripLeadingFiller(clause.slice(match.index + match[0].length))
  if (after.length >= 2) return cleanTopic(after)

  const before = stripLeadingFiller(clause.slice(0, match.index))
  if (before.length >= 2) return cleanTopic(before)

  return ''
}

export function isCompletionNotice(text: string): boolean {
  return COMPLETION_RE.test(text)
}

export function detectPlatformMentionsInText(text: string): readonly PlatformMention[] {
  const stripped = text.replace(/https?:\/\/\S+/giu, ' ').replace(/\s+/gu, ' ').trim()
  if (stripped === '') return []

  const matched = PLATFORM_PATTERNS
    .map(([platform, pattern]) => {
      const hit = pattern.exec(stripped)
      return hit === null ? undefined : { platform, pattern, index: hit.index }
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    .sort((a, b) => a.index - b.index)

  if (matched.length === 0) return []

  const clauses = stripped.split(/[。！？；;\n,，]+/u).map((c) => c.trim()).filter((c) => c !== '')
  const singlePlatform = matched.length === 1

  return matched.map(({ platform, pattern }) => {
    const matchingClauses = clauses.filter((clause) => pattern.test(clause))
    let topic = ''
    for (const clause of matchingClauses) {
      const candidate = extractClauseTopic(clause, pattern)
      if (candidate !== '') {
        topic = candidate
        break
      }
    }
    if (topic === '' && singlePlatform) {
      topic = extractClauseTopic(stripped, pattern)
    }

    const serializedScope = singlePlatform
      ? stripped
      : (matchingClauses.length > 0 ? matchingClauses.join(' ') : stripped)
    const serialized = SERIALIZED_RE.test(serializedScope)

    return { platform, topic, serialized }
  })
}

function rowToRecord(row: FocusRow): PlatformFocusRecord {
  const platform = asBrowsePlatform(row.platform) ?? 'bilibili'
  const status = row.status === 'completed' ? 'completed' : 'active'
  return {
    focusId: row.focus_id,
    identity: row.identity,
    platform,
    topic: row.topic,
    source: row.source,
    boost: row.boost,
    progressRuns: row.progress_runs,
    targetRuns: row.target_runs,
    status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at,
  }
}

function matchesTopic(rowTopic: string, matchedTopics: readonly string[]): boolean {
  const target = rowTopic.trim().toLowerCase()
  if (target === '') return true
  return matchedTopics.some((candidate) => {
    const clean = candidate.trim().toLowerCase()
    return clean !== '' && (clean.includes(target) || target.includes(clean))
  })
}

interface TopicCandidate {
  readonly topic: string
  readonly score: number
}

function pickBestTopic(candidates: readonly TopicCandidate[]): string | undefined {
  let best: TopicCandidate | undefined
  for (const candidate of candidates) {
    const clean = cleanTopic(candidate.topic)
    if (clean === '') continue
    const specificityBonus = GENERIC_TOPICS.has(clean) ? -30 : Math.min(20, clean.length)
    const totalScore = candidate.score + specificityBonus
    if (best === undefined || totalScore > best.score) {
      best = { topic: clean, score: totalScore }
    }
  }
  return best?.topic
}

export function createPlatformInterestFocusStore(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS ${TABLE} (
  focus_id TEXT PRIMARY KEY,
  identity TEXT NOT NULL,
  platform TEXT NOT NULL,
  topic TEXT NOT NULL,
  source TEXT NOT NULL,
  boost INTEGER NOT NULL,
  progress_runs INTEGER NOT NULL DEFAULT 0,
  target_runs INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'active',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
)`)
  db.exec(`CREATE INDEX IF NOT EXISTS ${TABLE}_identity_status
  ON ${TABLE} (identity, status, expires_at)`)

  const selectById = db.prepare(`SELECT * FROM ${TABLE} WHERE focus_id = ?`)
  const selectActive = db.prepare(`SELECT * FROM ${TABLE}
    WHERE identity = ? AND status = 'active' AND expires_at > ?
    ORDER BY boost DESC, updated_at DESC`)
  const selectExistingActive = db.prepare(`SELECT * FROM ${TABLE}
    WHERE identity = ? AND platform = ? AND topic = ? AND status = 'active' AND expires_at > ?
    ORDER BY updated_at DESC LIMIT 1`)
  const selectActiveByPlatform = db.prepare(`SELECT * FROM ${TABLE}
    WHERE identity = ? AND platform = ? AND status = 'active' AND expires_at > ?
    ORDER BY boost DESC, updated_at DESC`)
  const completeByPlatform = db.prepare(`UPDATE ${TABLE}
    SET status = 'completed', updated_at = ?
    WHERE identity = ? AND platform = ? AND status = 'active'`)
  const insertFocus = db.prepare(`INSERT INTO ${TABLE} (
    focus_id, identity, platform, topic, source, boost, progress_runs, target_runs, status, created_at, updated_at, expires_at
  ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?)`)
  const refreshFocus = db.prepare(`UPDATE ${TABLE}
    SET boost = ?, target_runs = ?, updated_at = ?, expires_at = ?
    WHERE focus_id = ?`)
  const updateProgress = db.prepare(`UPDATE ${TABLE}
    SET progress_runs = ?, status = ?, updated_at = ?
    WHERE focus_id = ?`)

  const listActive = (identity: string, nowMs: number): readonly PlatformFocusRecord[] => {
    const cleanId = identity.trim()
    if (cleanId === '') return []
    const rows = selectActive.all(cleanId, nowMs) as unknown as FocusRow[]
    return rows.map(rowToRecord)
  }

  return {
    recordFromOwnerText(identity: string, text: string, nowMs: number): readonly PlatformFocusRecord[] {
      const cleanId = identity.trim()
      if (cleanId === '' || text.trim() === '') return []
      const mentions = detectPlatformMentionsInText(text)
      if (mentions.length === 0) return []

      if (isCompletionNotice(text)) {
        for (const mention of mentions) {
          completeByPlatform.run(nowMs, cleanId, mention.platform)
        }
        return []
      }

      const out: PlatformFocusRecord[] = []
      for (const mention of mentions) {
        const boost = mention.serialized ? SERIALIZED_BOOST : DEFAULT_BOOST
        const targetRuns = mention.serialized ? SERIALIZED_TARGET_RUNS : DEFAULT_TARGET_RUNS
        const ttlMs = mention.serialized ? SERIALIZED_TTL_MS : DEFAULT_TTL_MS
        const expiresAt = nowMs + ttlMs

        const existing = selectExistingActive.get(
          cleanId,
          mention.platform,
          mention.topic,
          nowMs,
        ) as unknown as FocusRow | undefined

        if (existing !== undefined) {
          const nextBoost = Math.max(existing.boost, boost)
          const nextTargetRuns = Math.max(existing.target_runs, targetRuns)
          const nextExpiresAt = Math.max(existing.expires_at, expiresAt)
          refreshFocus.run(nextBoost, nextTargetRuns, nowMs, nextExpiresAt, existing.focus_id)
          const updated = selectById.get(existing.focus_id) as unknown as FocusRow | undefined
          if (updated !== undefined) out.push(rowToRecord(updated))
          continue
        }

        const focusId = 'pf_' + randomUUID()
        insertFocus.run(
          focusId,
          cleanId,
          mention.platform,
          mention.topic,
          'owner-chat',
          boost,
          targetRuns,
          nowMs,
          nowMs,
          expiresAt,
        )
        const created = selectById.get(focusId) as unknown as FocusRow | undefined
        if (created !== undefined) out.push(rowToRecord(created))
      }
      return out
    },

    recordProgress(
      identity: string,
      platform: BrowsePlatformKey,
      nowMs: number,
      matchedTopics?: readonly string[],
    ): readonly PlatformFocusRecord[] {
      const cleanId = identity.trim()
      if (cleanId === '') return []
      const rows = selectActiveByPlatform.all(cleanId, platform, nowMs) as unknown as FocusRow[]
      const updated: PlatformFocusRecord[] = []

      for (const row of rows) {
        if (matchedTopics !== undefined && matchedTopics.length > 0 && !matchesTopic(row.topic, matchedTopics)) {
          continue
        }
        const nextRuns = row.progress_runs + 1
        const nextStatus = nextRuns >= row.target_runs ? 'completed' : 'active'
        updateProgress.run(nextRuns, nextStatus, nowMs, row.focus_id)
        const refreshed = selectById.get(row.focus_id) as unknown as FocusRow | undefined
        if (refreshed !== undefined) updated.push(rowToRecord(refreshed))
      }
      return updated
    },

    listActive,

    activeTopicsFor(identity: string, platform: BrowsePlatformKey, nowMs: number): readonly string[] {
      const cleanId = identity.trim()
      if (cleanId === '') return []
      const rows = selectActiveByPlatform.all(cleanId, platform, nowMs) as unknown as FocusRow[]
      const seen = new Set<string>()
      const topics: string[] = []
      for (const row of rows) {
        const topic = row.topic.trim()
        if (topic === '' || seen.has(topic)) continue
        seen.add(topic)
        topics.push(topic)
      }
      return topics
    },

    computeAffinity(input: ComputeAffinityInput): Partial<Record<BrowsePlatformKey, PlatformAffinityBoost>> {
      const acc = new Map<BrowsePlatformKey, {
        focusBoost: number
        queueBoost: number
        loopBoost: number
        topics: TopicCandidate[]
        reasons: Set<string>
      }>()

      const ensure = (platform: BrowsePlatformKey) => {
        let entry = acc.get(platform)
        if (entry === undefined) {
          entry = { focusBoost: 0, queueBoost: 0, loopBoost: 0, topics: [], reasons: new Set() }
          acc.set(platform, entry)
        }
        return entry
      }

      for (const row of listActive(input.identity, input.nowMs)) {
        const entry = ensure(row.platform)
        entry.focusBoost += row.boost
        entry.reasons.add('owner-focus')
        if (row.topic.trim() !== '') {
          const serializedBonus = row.targetRuns > 1 ? 10 : 0
          entry.topics.push({ topic: row.topic, score: 100 + row.boost * 5 + serializedBonus })
        }
      }

      for (const item of input.watchQueueItems ?? []) {
        if (item.status !== 'queued' && item.status !== 'scheduled') continue
        const platform = asBrowsePlatform(item.platform)
        if (platform === undefined) continue
        const entry = ensure(platform)
        entry.queueBoost = Math.min(MAX_QUEUE_BOOST, entry.queueBoost + QUEUE_ITEM_BOOST)
        entry.reasons.add('watch-queue')
        if (typeof item.titleHint === 'string' && item.titleHint.trim() !== '') {
          entry.topics.push({ topic: item.titleHint, score: 90 })
        } else if (typeof item.note === 'string' && item.note.trim() !== '') {
          entry.topics.push({ topic: item.note, score: 50 })
        }
      }

      for (const statement of input.openLoopStatements ?? []) {
        for (const mention of detectPlatformMentionsInText(statement)) {
          const entry = ensure(mention.platform)
          entry.loopBoost += OPEN_LOOP_BOOST
          entry.reasons.add('open-loop')
          if (mention.topic.trim() !== '') {
            entry.topics.push({ topic: mention.topic, score: 70 })
          }
        }
      }

      const result: Partial<Record<BrowsePlatformKey, PlatformAffinityBoost>> = {}
      for (const platform of BROWSE_PLATFORM_KEYS) {
        const entry = acc.get(platform)
        if (entry === undefined) continue
        const boost = Math.min(MAX_AFFINITY_BOOST, entry.focusBoost + entry.queueBoost + entry.loopBoost)
        if (boost <= 0) continue
        const focusTopic = pickBestTopic(entry.topics)
        const reason = [...entry.reasons].join('+')
        result[platform] = {
          boost,
          ...(focusTopic === undefined ? {} : { focusTopic }),
          ...(reason === '' ? {} : { reason }),
        }
      }
      return result
    },
  }
}
