import type { createPublicWeb } from './public-web.ts'

export interface RestNewsItem {
  readonly title: string
  readonly url: string
  readonly summary: string
  readonly source?: string
  readonly fullText?: string
}

const SOURCES = [
  { name: '中国新闻网', feed: 'https://www.chinanews.com.cn/rss/scroll-news.xml', canonicalHost: 'www.chinanews.com.cn',
    hosts: ['chinanews.com.cn', 'www.chinanews.com.cn', 'chinanews.com', 'www.chinanews.com'],
    path: /^\/[a-z0-9-]+\/\d{4}\/\d{2}-\d{2}\/\d+\.shtml$/iu, allowUndated: true },
  { name: '36氪', feed: 'https://36kr.com/feed', canonicalHost: '36kr.com',
    hosts: ['36kr.com', 'www.36kr.com'], path: /^\/(?:p|newsflashes)\/\d+\/?$/u },
  { name: '少数派', feed: 'https://sspai.com/feed', canonicalHost: 'sspai.com',
    hosts: ['sspai.com', 'www.sspai.com'], path: /^\/post\/\d+\/?$/u },
  { name: 'IT之家', feed: 'https://www.ithome.com/rss/', canonicalHost: 'www.ithome.com',
    hosts: ['ithome.com', 'www.ithome.com'], path: /^\/0\/\d+\/\d+\.htm$/u },
] satisfies readonly {
  name: string
  feed: string
  canonicalHost: string
  hosts: readonly string[]
  path: RegExp
  allowUndated?: boolean
}[]

type NewsSource = (typeof SOURCES)[number]

function allowedHost(url: URL, source: NewsSource): boolean {
  return ['http:', 'https:'].includes(url.protocol) && source.hosts.includes(url.hostname) &&
    !url.port && !url.username && !url.password
}

function articleUrl(value: string, source: NewsSource): string | undefined {
  try {
    const url = new URL(value, source.feed)
    if (!allowedHost(url, source) || !source.path.test(url.pathname)) return undefined
    return 'https://' + source.canonicalHost + url.pathname.replace(/\/$/u, '')
  } catch { return undefined }
}

function titleKey(title: string): string {
  return title.normalize('NFKC').toLowerCase()
    .replace(/\s*[-_|·]\s*(?:中国新闻网|中新网|36氪|36kr|少数派|sspai|it之家)\s*$/iu, '')
    .replace(/[^\p{L}\p{N}]/gu, '')
}

const MAX_ARTICLES = 5
const MAX_AGE_MS = 3 * 86_400_000

export function createRestNews(
  web: Pick<ReturnType<typeof createPublicWeb>, 'rssLinks' | 'open'>,
  proxy: () => string | Promise<string>,
): (input: { signal: AbortSignal }) => Promise<readonly RestNewsItem[]> {
  return async ({ signal }) => {
    if (signal.aborted) return []
    const feedProxy = await proxy()
    if (signal.aborted) return []
    const freshSince = new Date().getTime() - MAX_AGE_MS
    const feeds = await Promise.allSettled(SOURCES.map(async (source) => {
      const feedPath = new URL(source.feed).pathname.replace(/\/$/u, '')
      const feedSignal = AbortSignal.any([signal, AbortSignal.timeout(9_000)])
      const links = await web.rssLinks(source.feed, feedProxy, feedSignal,
        (url) => allowedHost(url, source) && url.pathname.replace(/\/$/u, '') === feedPath)
      return links.flatMap(({ url, title, publishedAt }) => {
        if (Number.isFinite(publishedAt) ? publishedAt < freshSince : !source.allowUndated) return []
        const address = articleUrl(url, source)
        return address === undefined ? [] : [{ url: address, key: titleKey(title), source }]
      })
    }))
    if (signal.aborted) return []

    const bySource = feeds.flatMap((result) => result.status === 'fulfilled' ? [result.value] : [])
    const selected: (typeof bySource)[number][number][] = []
    const urls = new Set<string>()
    const titles = new Set<string>()
    // Take one from each publication before giving any publication another turn.
    while (selected.length < MAX_ARTICLES && bySource.some((items) => items.length > 0)) {
      for (const items of bySource) {
        if (selected.length >= MAX_ARTICLES) break
        let next = items.shift()
        while (next !== undefined && (urls.has(next.url) || (next.key !== '' && titles.has(next.key)))) next = items.shift()
        if (next === undefined) continue
        urls.add(next.url)
        titles.add(next.key)
        selected.push(next)
      }
    }

    if (!selected.length) return []
    // The route may have changed while the feeds were loading.
    const articleProxy = await proxy()
    if (signal.aborted) return []
    const opened = await Promise.allSettled(selected.map(async ({ url, source }) => {
      let fullText: string | undefined
      const page = await web.open(url, articleProxy, signal, (read) => { fullText = read.text },
        (address) => articleUrl(address.href, source) !== undefined)
      return { page, source, fullText: fullText ?? page.text }
    }))
    if (signal.aborted) return []
    urls.clear()
    titles.clear()
    return opened.flatMap((result) => {
      if (result.status !== 'fulfilled') return []
      const { page, source, fullText } = result.value
      const url = articleUrl(page.url, source)
      const key = titleKey(page.title)
      if (url === undefined || page.text.length < 100 || urls.has(url) || (key !== '' && titles.has(key))) return []
      urls.add(url)
      titles.add(key)
      return [{ title: page.title, url, summary: page.text.slice(0, 320), source: source.name, fullText }]
    })
  }
}
