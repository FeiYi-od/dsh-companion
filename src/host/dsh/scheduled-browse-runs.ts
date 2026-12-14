import type { DatabaseSync } from 'node:sqlite'

export type ScheduledBrowseKind = 'bilibili' | 'news' | 'zhihu' | 'douyin' | 'xiaoheihe' | 'tieba'

const TABLES: Readonly<Record<ScheduledBrowseKind, string>> = {
  bilibili: 'companion_bilibili_browse',
  news: 'companion_news_browse',
  zhihu: 'companion_zhihu_browse',
  douyin: 'companion_douyin_browse',
  xiaoheihe: 'companion_xiaoheihe_browse',
  tieba: 'companion_tieba_browse',
}

export function createScheduledBrowseRuns<Item extends { readonly title: string; readonly url: string }>(
  db: DatabaseSync,
  kind: ScheduledBrowseKind,
  browse: (input: { dateKey: string; topics: readonly string[]; signal: AbortSignal }) => Promise<readonly Item[]>,
  onSaved?: (items: readonly Item[], meta: { readonly identity: string; readonly dateKey: string; readonly blockId: string; readonly atIso: string }) => void | Promise<void>,
) {
  const table = TABLES[kind]
  if (table === undefined) throw new Error('未知的日程浏览类型：' + String(kind))
  db.exec('CREATE TABLE IF NOT EXISTS ' + table + ' ('
    + 'identity TEXT NOT NULL, day TEXT NOT NULL, block_id TEXT NOT NULL, attempts INTEGER NOT NULL, '
    + 'retry_at INTEGER NOT NULL, at_iso TEXT NOT NULL, videos TEXT, PRIMARY KEY(identity, day, block_id)) WITHOUT ROWID')
  const claim = db.prepare('INSERT INTO ' + table + ' VALUES (?, ?, ?, 1, ?, ?, NULL) '
    + 'ON CONFLICT(identity, day, block_id) DO UPDATE SET attempts = attempts + 1, '
    + 'retry_at = excluded.retry_at, at_iso = excluded.at_iso '
    + 'WHERE videos IS NULL AND attempts < 2 AND retry_at <= ? RETURNING attempts')
  const settle = db.prepare('UPDATE ' + table + ' SET retry_at = ?, videos = ? '
    + 'WHERE identity = ? AND day = ? AND block_id = ? AND attempts = ?')
  const recent = db.prepare('SELECT day AS dateKey, block_id AS blockId, at_iso AS atIso, videos '
    + 'FROM ' + table + ' WHERE identity = ? AND day BETWEEN ? AND ? ORDER BY at_iso')
  const closing = new AbortController()

  return {
    dispose: () => closing.abort(),
    async run(input: { identity: string; dateKey: string; blockId: string; nowMs: number; topics: readonly string[] }) {
      if (closing.signal.aborted) return
      const key = [input.identity, input.dateKey, input.blockId] as const
      const holdUntil = input.nowMs + 120_000
      const atIso = new Date(input.nowMs).toISOString()
      const row = claim.get(...key, holdUntil, atIso, input.nowMs)
      if (typeof row?.attempts !== 'number') return
      const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(35_000)])
      const found = await browse({ dateKey: input.dateKey, topics: input.topics, signal }).catch(() => [])
      if (closing.signal.aborted) return
      const videos = found.slice(0, 5)
      const saved = settle.run(holdUntil, videos.length > 0 ? JSON.stringify(videos) : null, ...key, row.attempts)
      if (saved.changes === 0) return
      if (videos.length > 0 && onSaved !== undefined) {
        await Promise.resolve(onSaved(videos, { identity: input.identity, dateKey: input.dateKey, blockId: input.blockId, atIso })).catch(() => undefined)
      }
      return videos.length
    },
    forDateRange(identity: string, start: string, end: string) {
      return recent.all(identity, start, end).map((row) => ({
        dateKey: String(row.dateKey), blockId: String(row.blockId), atIso: String(row.atIso),
        items: (typeof row.videos === 'string' ? JSON.parse(row.videos) : []) as readonly Item[],
      }))
    },
  }
}
