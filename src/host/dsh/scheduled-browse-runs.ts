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
  browse: (input: { dateKey: string; topics: readonly string[]; signal: AbortSignal; seen: ReadonlySet<string> }) => Promise<readonly Item[]>,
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
  const recent = db.prepare('SELECT day AS dateKey, block_id AS blockId, at_iso AS atIso, attempts, videos '
    + 'FROM ' + table + ' WHERE identity = ? AND day BETWEEN ? AND ? ORDER BY at_iso')
  const closing = new AbortController()

  return {
    dispose: () => closing.abort(),
    async run(input: { identity: string; dateKey: string; blockId: string; nowMs: number; topics: readonly string[];
      exhausted?:()=>Promise<void> }) {
      if (closing.signal.aborted) return
      const key = [input.identity, input.dateKey, input.blockId] as const
      // Discovery (60 s) + two detail pages (45 s each) and their vision
      // budgets (32 s each). A crash must not hold a skim for three hours.
      const holdUntil = input.nowMs + (kind==='douyin'?240_000:120_000)
      const atIso = new Date(input.nowMs).toISOString()
      const row = claim.get(...key, holdUntil, atIso, input.nowMs)
      if (typeof row?.attempts !== 'number') return
      const signal = AbortSignal.any([closing.signal, AbortSignal.timeout(kind==='douyin'?225_000:45_000)])
      const seen = new Set<string>()
      const start = new Date(input.nowMs - 7 * 86400_000).toISOString().slice(0,10)
      for (const prior of recent.all(input.identity, start, input.dateKey)) {
        for (const item of parse(prior.videos)) seen.add(item.url)
      }
      let found:readonly Item[]=[]
      try { found = await browse({ dateKey: input.dateKey, topics: input.topics, signal, seen }) }
      catch { /* A failed read remains retryable. */ }
      if (closing.signal.aborted) return
      const videos = signal.aborted ? [] : found.slice(0, 5)
      const saved = settle.run(kind==='douyin'?input.nowMs+240000:holdUntil, videos.length > 0 ? JSON.stringify(videos) : null, ...key, row.attempts)
      if (saved.changes === 0) return
      if (!videos.length && row.attempts===2 && !closing.signal.aborted) await input.exhausted?.()
      if (videos.length > 0 && onSaved !== undefined) {
        await Promise.resolve(onSaved(videos, { identity: input.identity, dateKey: input.dateKey, blockId: input.blockId, atIso })).catch(() => undefined)
      }
      return videos.length
    },
    forDateRange(identity: string, start: string, end: string) {
      return recent.all(identity, start, end).map((row) => ({
        dateKey: String(row.dateKey), blockId: String(row.blockId), atIso: String(row.atIso),
        attempts: Number(row.attempts), items: parse(row.videos),
      }))
    },
  }
  function parse(value:unknown):readonly Item[]{
    if(typeof value!=='string')return []
    try{
      const items=JSON.parse(value)
      return Array.isArray(items)?items.filter(i=>typeof i?.url==='string'&&typeof i?.title==='string'):[]
    }catch{return []}
  }
}
