import type { DatabaseSync } from 'node:sqlite'
import { normalizeSharedUrl, platformOfUrl } from './shared-link-inbox.ts'

type Site = 'zhihu' | 'douyin' | 'bilibili' | 'xiaoheihe' | 'tieba'
export type ActivitySite = Site
export type ActivityMarkKind = 'like' | 'save' | 'comment'
export interface ViewedItem { at: string; url: string; title: string; summary?: string | undefined; source: string }
export interface RecordMarkInput {
  url: string
  title: string
  kind: ActivityMarkKind
  actor?: 'agent' | 'owner'
  at?: string
}
/** 站点 → 域名后缀（`shared-link-inbox` 只认 B 站/抖音/知乎，另两个在这里补）。 */
const SITE_HOSTS: Readonly<Record<Site, readonly string[]>> = {
  zhihu: ['zhihu.com'],
  douyin: ['douyin.com', 'iesdouyin.com'],
  bilibili: ['bilibili.com', 'b23.tv', 'bili2233.cn'],
  xiaoheihe: ['xiaoheihe.cn'],
  tieba: ['tieba.baidu.com'],
}
function hostSuffix(domain: string, base: string): boolean {
  return domain === base || domain.endsWith('.' + base)
}
function siteOfHost(domain: string): Site | undefined {
  const lowered = domain.toLowerCase()
  for (const site of Object.keys(SITE_HOSTS) as Site[]) {
    if (SITE_HOSTS[site].some(base => hostSuffix(lowered, base))) return site
  }
  return undefined
}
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
  function belongsToSite(site: Site, u: URL): boolean {
    const platform = platformOfUrl(u)
    if (platform !== 'web') return platform === site
    return siteOfHost(u.hostname) === site
  }
  function link(site: Site, value: string) {
    const normalized = normalizeSharedUrl(value)
    if (!normalized) return undefined
    const u = new URL(normalized)
    if (!belongsToSite(site, u)) return undefined
    const modal = u.searchParams.get('modal_id')
    if (site === 'douyin' && modal && /^\d{6,}$/u.test(modal)) return 'https://www.douyin.com/video/' + modal
    u.search = ''
    return u.href
  }
  const MARK_KINDS: readonly ActivityMarkKind[] = ['like', 'save', 'comment']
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
    // 自主互动引擎直接写入 like/save/comment 标记（纯本地台账，永不触碰平台账号）。
    recordMark(id: string, site: Site, input: RecordMarkInput): boolean {
      if (typeof id !== 'string' || id === '') return false
      if (!MARK_KINDS.includes(input.kind)) return false
      const url = link(site, input.url)
      if (!url) return false
      const title = typeof input.title === 'string' ? input.title.slice(0, 200) : ''
      const at = typeof input.at === 'string' && input.at.trim() !== ''
        ? input.at
        : new Date(deps.now()).toISOString()
      const actor = input.actor === 'owner' ? 'owner' : 'agent'
      const result = insert.run(id, site, url, input.kind, actor, title, at)
      return Number(result.changes ?? 0) > 0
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
