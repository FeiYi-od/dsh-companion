import type { DatabaseSync } from 'node:sqlite'
import { normalizeSharedUrl, platformOfUrl } from './shared-link-inbox.ts'

type Site = 'zhihu' | 'douyin'
export interface ViewedItem { at: string; url: string; title: string; summary?: string | undefined; source: string }
export function createPlatformActivity(db: DatabaseSync, deps: {
  identity: () => string
  history: (site: Site) => readonly ViewedItem[]
  now: () => number
}) {
  db.exec('CREATE TABLE IF NOT EXISTS companion_activity_marks (' +
    'identity TEXT NOT NULL, site TEXT NOT NULL, url TEXT NOT NULL, kind TEXT NOT NULL, ' +
    'actor TEXT NOT NULL, title TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(identity,site,url,kind))')
  const recent = db.prepare('SELECT url,kind,actor,title,at FROM companion_activity_marks WHERE identity=? AND site=? ORDER BY at DESC LIMIT 500')
  const insert = db.prepare('INSERT OR IGNORE INTO companion_activity_marks (identity,site,url,kind,actor,title,at) VALUES (?,?,?,?,?,?,?)')
  const remove = db.prepare('DELETE FROM companion_activity_marks WHERE identity=? AND site=? AND url=? AND kind=?')
  const enabled = (id: string, site: Site) => !!db.prepare("SELECT 1 FROM companion_activity_marks WHERE identity=? AND site=? AND kind='auto'").get(id, site)
  function link(site: Site, value: string) {
    const normalized = normalizeSharedUrl(value)
    if (!normalized) return undefined
    const u = new URL(normalized)
    if (platformOfUrl(u) !== site) return undefined
    const modal = u.searchParams.get('modal_id')
    if (site === 'douyin' && modal && /^\d{6,}$/u.test(modal)) return 'https://www.douyin.com/video/' + modal
    u.search = ''
    return u.href
  }
  return {
    // Local preferences are created only on a completed read. Never touch a platform account.
    observed(id: string, site: Site, item: ViewedItem, topics: readonly string[]) {
      if (id !== deps.identity() || !enabled(id, site)) return
      const url = link(site, item.url)
      const text = (item.title + ' ' + (item.summary ?? '')).toLowerCase()
      if (!url || !topics.some(t => t.trim().length >= 2 && text.includes(t.trim().toLowerCase()))) return
      insert.run(id, site, url, 'like', 'agent', item.title.slice(0, 200), item.at)
      if ((item.summary?.trim().length ?? 0) >= 80) insert.run(id, site, url, 'save', 'agent', item.title.slice(0, 200), item.at)
    },
    query(site: Site, change?: unknown) {
      const id = deps.identity()
      const history = new Map<string, ViewedItem>()
      for (const item of [...deps.history(site)].sort((a,b) => b.at.localeCompare(a.at))) {
        const url = link(site, item.url)
        if (!url || history.has(url)) continue
        history.set(url, { at: item.at, source: item.source, url, title: item.title.slice(0, 200) })
        if (history.size >= 150) break
      }
      if (change !== undefined) {
        const input = change as { kind?: string; url?: string; enabled?: boolean }
        if (!input || typeof input.enabled !== 'boolean' || !['auto','like','save'].includes(input.kind ?? '')) return undefined
        const kind = input.kind!
        const url = kind === 'auto' ? '' : input.url
        if (typeof url !== 'string' || url.length > 4096) return undefined
        if (!input.enabled) remove.run(id, site, url, kind)
        else {
          const item = history.get(url)
          if (!item && kind !== 'auto') return undefined
          insert.run(id, site, url, kind, 'owner', item?.title ?? '', new Date(deps.now()).toISOString())
        }
      }
      const marks = recent.all(id, site).filter(m => m.kind !== 'auto')
      return { auto: enabled(id, site), history: [...history.values()], marks }
    },
  }
}
