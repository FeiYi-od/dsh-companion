/**
 * 知乎 / 抖音 / 小黑盒 / 贴吧日程浏览执行器。
 *
 * 各平台都按同一优先级工作：
 * 1. 先读本机真实通道（`dsh-channel-*`）的只读接口；
 * 2. 通道离线、无内容或接口失败时，才退回公开搜索；
 * 3. 搜索也只保留合法公开链接，仍拿不到就返回 `[]` —— 不编造标题、摘要或链接。
 */
import { isIP } from 'node:net'
import { hostname, publicAddress, targetUrl } from './public-web.ts'

export interface PlatformBrowseItem {
  readonly title: string
  readonly url: string
  readonly summary: string
  readonly source: string
}

export interface PlatformBrowseInput {
  readonly seen?: ReadonlySet<string>
  readonly topic?: string
  readonly topics?: readonly string[]
  readonly signal?: AbortSignal
}

export interface PlatformSearchHit {
  readonly url: string
  readonly title: string
  readonly snippet: string
}

export interface PlatformBrowseDeps {
  /** Select only public forum names. Private conversation text never forms a URL. */
  readonly publicForum?: (topics:readonly string[])=>string|undefined
  readonly port?: number
  readonly token?: string
  readonly fetch?: typeof fetch
  readonly search?: (query: string, signal: AbortSignal) => Promise<readonly PlatformSearchHit[]>
}

export type PlatformBrowse = (input: PlatformBrowseInput) => Promise<readonly PlatformBrowseItem[]>

const DEFAULT_ZHIHU_PORT = 6731
export const DEFAULT_DOUYIN_PORT = 6732
const DEFAULT_XIAOHEIHE_PORT = 6741
export const DEFAULT_TIEBA_PORT = 6742
const CHANNEL_TIMEOUT_MS = 3_500
const SEARCH_TIMEOUT_MS = 10_000
const MAX_CHANNEL_ITEMS = 8
const MAX_SEARCH_ITEMS = 3

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function clean(value: unknown, max: number): string {
  if (typeof value !== 'string') return ''
  return value.replace(/\p{C}+/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

function pick(record: Record<string, unknown> | undefined, keys: readonly string[]): string {
  if (record === undefined) return ''
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim() !== '') return value
  }
  return ''
}

function itemsOf(payload: unknown): readonly unknown[] {
  if (Array.isArray(payload)) return payload
  const record = asRecord(payload)
  if (record === undefined) return []
  for (const key of ['items', 'list', 'links']) {
    const value = record[key]
    if (Array.isArray(value)) return value
  }
  for (const key of ['data', 'result']) {
    const nested = record[key]
    if (Array.isArray(nested)) return nested
    const nestedRecord = asRecord(nested)
    if (nestedRecord === undefined) continue
    for (const childKey of ['items', 'list', 'links']) {
      const value = nestedRecord[childKey]
      if (Array.isArray(value)) return value
    }
  }
  return []
}

function safePublicUrl(value: string, schemes: readonly string[]): string | undefined {
  try {
    const url = targetUrl(value)
    if (!schemes.includes(url.protocol)) return undefined
    const domain = hostname(url)
    if (isIP(domain) !== 0 && !publicAddress(domain)) return undefined
    if (/\.(?:localhost|local|lan|home|internal|test|invalid|onion)$/iu.test(domain)) return undefined
    return url.href
  } catch {
    return undefined
  }
}

function safePublicHttpsUrl(value: string): string | undefined {
  return safePublicUrl(value, ['https:'])
}

function zhihuChannelUrl(value: string): string | undefined {
  const safe = safePublicUrl(value, ['https:'])
  if (safe === undefined) return undefined
  try {
    const url = new URL(safe)
    if (url.hostname === 'www.zhihu.com' || url.hostname === 'zhihu.com') {
      if (!/^\/question\/\d+(?:\/answer\/\d+)?\/?$/u.test(url.pathname)) return undefined
      return 'https://www.zhihu.com' + url.pathname
    }
    if (url.hostname === 'zhuanlan.zhihu.com') {
      if (!/^\/p\/\d+\/?$/u.test(url.pathname)) return undefined
      return 'https://zhuanlan.zhihu.com' + url.pathname
    }
    return undefined
  } catch {
    return undefined
  }
}

function zhihuQuestionUrl(value: string): string | undefined {
  const safe = safePublicHttpsUrl(value)
  if (safe === undefined) return undefined
  try {
    const url = new URL(safe)
    if (url.hostname !== 'www.zhihu.com' && url.hostname !== 'zhihu.com') return undefined
    if (!/^\/question\/\d+(?:\/answer\/\d+)?\/?$/u.test(url.pathname)) return undefined
    return 'https://www.zhihu.com' + url.pathname
  } catch {
    return undefined
  }
}

function douyinPublicUrl(value: string, schemes: readonly string[] = ['https:']): string | undefined {
  const safe = safePublicUrl(value, schemes)
  if (safe === undefined) return undefined
  try {
    const url = new URL(safe)
    const host = url.hostname.toLowerCase()
    if (host === 'douyin.com' || host.endsWith('.douyin.com')) {
      return url.href
    }
    return undefined
  } catch {
    return undefined
  }
}

function tiebaPublicUrl(value: string, schemes: readonly string[] = ['https:']): string | undefined {
  const safe = safePublicUrl(value, schemes)
  if (safe === undefined) return undefined
  try {
    const url = new URL(safe)
    return url.hostname.toLowerCase() === 'tieba.baidu.com' ? url.href : undefined
  } catch {
    return undefined
  }
}

function fallbackTopic(input: PlatformBrowseInput): string {
  const cleanTopic = (raw: string): string => raw
    .replace(/[（(][^）)]*[）)]/gu, ' ')
    .replace(/[/|｜·、，,]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
  if (typeof input.topic === 'string' && input.topic.trim() !== '') {
    return cleanTopic(input.topic).slice(0, 24)
  }
  const list = (input.topics ?? []).map(cleanTopic).filter((value) => value.length >= 2)
  // 优先选较短的兴趣词（跳过过长的复合职业描述），提高公开搜索命中率
  const concise = list.slice(1).find((value) => value.length <= 16)
    ?? list.find((value) => value.length <= 16)
    ?? list[0]
    ?? ''
  return concise.slice(0, 24)
}

function searchSignal(input: PlatformBrowseInput): AbortSignal {
  const deadline = AbortSignal.timeout(SEARCH_TIMEOUT_MS)
  return input.signal === undefined ? deadline : AbortSignal.any([input.signal, deadline])
}

async function channelPayload(
  url: string,
  headers: Record<string, string>,
  doFetch: typeof fetch,
  signal: AbortSignal,
  timeout = CHANNEL_TIMEOUT_MS,
): Promise<readonly unknown[]> {
  const deadline = AbortSignal.timeout(timeout)
  const combined = AbortSignal.any([signal, deadline])
  const response = await doFetch(url, {
    method: 'GET',
    redirect: 'error',
    credentials: 'omit',
    headers,
    signal: combined,
  })
  if (!response.ok) {
    await response.body?.cancel()
    return []
  }
  const payload: unknown = await response.json()
  return itemsOf(payload)
}

function zhihuItem(entry: unknown): PlatformBrowseItem | undefined {
  const record = asRecord(entry)
  if (record === undefined) return undefined
  const text = pick(record, ['text', 'content', 'summary', 'description', 'excerpt'])
  const question = asRecord(record['question'])
  const content = asRecord(record['content'])
  const rawUrl = pick(record, ['url', 'link', 'share_url', 'shareUrl'])
  const extracted = /https:\/\/(?:www\.)?zhihu\.com\/question\/\d+(?:\/answer\/\d+)?|https:\/\/zhuanlan\.zhihu\.com\/p\/\d+/u.exec(text)?.[0] ?? ''
  const url = zhihuChannelUrl(rawUrl) ?? zhihuChannelUrl(extracted)
  if (url === undefined) return undefined
  const title = clean(
    pick(record, ['title', 'question_title', 'questionTitle'])
      || pick(question, ['title'])
      || pick(content, ['title'])
      || text,
    160,
  )
  if (title === '' || /^https?:\/\//iu.test(title)) return undefined
  const summary = clean(
    pick(record, ['summary', 'description', 'excerpt', 'text', 'content']) || title,
    240,
  )
  return { title, url, summary, source: 'zhihu-channel' }
}

function xiaoheiheItem(entry: unknown): PlatformBrowseItem | undefined {
  const record = asRecord(entry)
  if (record === undefined) return undefined
  const url = safePublicUrl(pick(record, ['url', 'share_url', 'shareUrl', 'link']), ['https:', 'http:'])
  if (url === undefined) return undefined
  const title = clean(pick(record, ['title', 'name']), 160)
  const summary = clean(pick(record, ['summary', 'description', 'content', 'text']), 240)
  if (title === '' && summary === '') return undefined
  return {
    title: title === '' ? summary.slice(0, 80) : title,
    url,
    summary: summary === '' ? title : summary,
    source: 'xiaoheihe-channel',
  }
}

function douyinItem(entry: unknown): PlatformBrowseItem | undefined {
  const record = asRecord(entry)
  if (record === undefined) return undefined
  const text = pick(record, ['text', 'content', 'summary', 'description', 'desc', 'caption'])
  const rawUrl = pick(record, ['url', 'share_url', 'shareUrl', 'link'])
  const extracted = /https?:\/\/(?:[\w-]+\.)?douyin\.com\/[^\s"'<>]+/iu.exec(text)?.[0] ?? ''
  const awemeId = pick(record, ['aweme_id', 'awemeId', 'video_id', 'videoId'])
  const url = douyinPublicUrl(rawUrl, ['https:', 'http:'])
    ?? douyinPublicUrl(extracted, ['https:', 'http:'])
    ?? (/^\d{6,}$/u.test(awemeId) ? 'https://www.douyin.com/video/' + awemeId : undefined)
  if (url === undefined) return undefined
  const rawTitle = clean(pick(record, ['title', 'desc', 'caption', 'name']) || text, 160)
  const rawSummary = clean(pick(record, ['summary', 'description', 'desc', 'content', 'text', 'caption']) || rawTitle, 240)
  const title = /^https?:\/\//iu.test(rawTitle) ? '' : rawTitle
  const summary = /^https?:\/\//iu.test(rawSummary) ? '' : rawSummary
  if (title === '' && summary === '') return undefined
  return {
    title: title === '' ? summary.slice(0, 80) : title,
    url,
    summary: summary === '' ? title : summary,
    source: 'douyin-channel',
  }
}

function tiebaItem(entry: unknown): PlatformBrowseItem | undefined {
  const record = asRecord(entry)
  if (record === undefined) return undefined
  const text = pick(record, ['text', 'content', 'summary', 'description', 'excerpt'])
  const rawUrl = pick(record, ['url', 'share_url', 'shareUrl', 'link'])
  const extracted = /https?:\/\/tieba\.baidu\.com\/[^\s"'<>]+/iu.exec(text)?.[0] ?? ''
  const tid = pick(record, ['tid', 'thread_id', 'threadId', 'post_id', 'postId'])
  const url = tiebaPublicUrl(rawUrl, ['https:', 'http:'])
    ?? tiebaPublicUrl(extracted, ['https:', 'http:'])
    ?? (/^\d{5,}$/u.test(tid) ? 'https://tieba.baidu.com/p/' + tid : undefined)
  if (url === undefined) return undefined
  const rawTitle = clean(pick(record, ['title', 'thread_title', 'threadTitle', 'subject', 'name']) || text, 160)
  const rawSummary = clean(pick(record, ['summary', 'description', 'excerpt', 'content', 'text']) || rawTitle, 240)
  const title = /^https?:\/\//iu.test(rawTitle) ? '' : rawTitle
  const summary = /^https?:\/\//iu.test(rawSummary) ? '' : rawSummary
  if (title === '' && summary === '') return undefined
  return {
    title: title === '' ? summary.slice(0, 80) : title,
    url,
    summary: summary === '' ? title : summary,
    source: 'tieba-channel',
  }
}

function mapSearchHits(
  hits: readonly PlatformSearchHit[],
  validateUrl: (raw: string) => string | undefined,
  source: string,
): readonly PlatformBrowseItem[] {
  const found: PlatformBrowseItem[] = []
  for (const hit of hits) {
    const url = validateUrl(hit.url)
    if (url === undefined) continue
    const title = clean(hit.title, 160) || clean(hit.snippet, 120)
    if (title === '') continue
    found.push({
      title,
      url,
      summary: clean(hit.snippet, 240) || title,
      source,
    })
    if (found.length >= MAX_SEARCH_ITEMS) break
  }
  return dedupe(found, MAX_SEARCH_ITEMS)
}

function dedupe(items: readonly PlatformBrowseItem[], limit: number): readonly PlatformBrowseItem[] {
  const seen = new Set<string>()
  const out: PlatformBrowseItem[] = []
  for (const item of items) {
    if (seen.has(item.url)) continue
    seen.add(item.url)
    out.push(item)
    if (out.length >= limit) break
  }
  return out
}

export function createZhihuBrowse(deps: PlatformBrowseDeps = {}): PlatformBrowse {
  const port = deps.port ?? DEFAULT_ZHIHU_PORT
  const doFetch = deps.fetch ?? fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined || deps.token === '' ? {} : { 'x-zhihu-token': deps.token }),
  }
  return async (input) => {
    const signal = input.signal ?? new AbortController().signal
    if (signal.aborted) return []
    const items: PlatformBrowseItem[] = []
    try {
      const entries = await channelPayload(
        `http://127.0.0.1:${String(port)}/recent`,
        headers,
        doFetch,
        signal,
      )
      for (const entry of entries) {
        const item = zhihuItem(entry)
        if (item !== undefined) items.push(item)
        if (items.length >= MAX_CHANNEL_ITEMS) break
      }
    } catch {
      /* 通道离线时继续走公开搜索。 */
    }
    const channelItems = dedupe(items, MAX_CHANNEL_ITEMS)
    if (channelItems.length > 0) return channelItems

    const topic = fallbackTopic(input)
    if (deps.search === undefined || topic === '') return []
    const hits = await deps.search('site:www.zhihu.com/question ' + topic, searchSignal(input)).catch(() => [])
    const found: PlatformBrowseItem[] = []
    for (const hit of hits) {
      const url = zhihuQuestionUrl(hit.url)
      if (url === undefined) continue
      const title = clean(hit.title, 160) || clean(hit.snippet, 120)
      if (title === '') continue
      found.push({
        title,
        url,
        summary: clean(hit.snippet, 240) || title,
        source: 'zhihu-search',
      })
      if (found.length >= MAX_SEARCH_ITEMS) break
    }
    return dedupe(found, MAX_SEARCH_ITEMS)
  }
}

export function createXiaoheiheBrowse(deps: PlatformBrowseDeps = {}): PlatformBrowse {
  const port = deps.port ?? DEFAULT_XIAOHEIHE_PORT
  const doFetch = deps.fetch ?? fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined || deps.token === '' ? {} : {
      'x-channel-token': deps.token,
      authorization: `Bearer ${deps.token}`,
    }),
  }
  return async (input) => {
    const signal = input.signal ?? new AbortController().signal
    if (signal.aborted) return []
    const items: PlatformBrowseItem[] = []
    try {
      const entries = await channelPayload(
        `http://127.0.0.1:${String(port)}/feed?limit=8`,
        headers,
        doFetch,
        signal,
      )
      for (const entry of entries) {
        const item = xiaoheiheItem(entry)
        if (item !== undefined) items.push(item)
        if (items.length >= MAX_CHANNEL_ITEMS) break
      }
    } catch {
      /* 通道离线时继续走公开搜索。 */
    }
    const channelItems = dedupe(items, MAX_CHANNEL_ITEMS)
    if (channelItems.length > 0) return channelItems

    const topic = fallbackTopic(input)
    if (deps.search === undefined) return []
    const primaryQuery = topic === '' ? '小黑盒 单机游戏 评测 资讯' : '小黑盒 游戏 资讯 ' + topic
    let hits = await deps.search(primaryQuery, searchSignal(input)).catch(() => [])
    if (hits.length === 0 && topic !== '') {
      hits = await deps.search('小黑盒 热门游戏 资讯 评测', searchSignal(input)).catch(() => [])
    }
    const found: PlatformBrowseItem[] = []
    for (const hit of hits) {
      const url = safePublicHttpsUrl(hit.url)
      if (url === undefined) continue
      if (!/^(?:www\.)?xiaoheihe\.cn$/u.test(new URL(url).hostname)) continue
      const title = clean(hit.title, 160) || clean(hit.snippet, 120)
      if (title === '') continue
      found.push({
        title,
        url,
        summary: clean(hit.snippet, 240) || title,
        source: 'xiaoheihe-search',
      })
      if (found.length >= MAX_SEARCH_ITEMS) break
    }
    return dedupe(found, MAX_SEARCH_ITEMS)
  }
}

export function createDouyinBrowse(deps: PlatformBrowseDeps = {}): PlatformBrowse {
  const port = deps.port ?? DEFAULT_DOUYIN_PORT
  const doFetch = deps.fetch ?? fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined || deps.token === '' ? {} : { 'x-douyin-token': deps.token }),
  }
  return async (input) => {
    const signal = input.signal ?? new AbortController().signal
    if (signal.aborted) return []
    const items: PlatformBrowseItem[] = []
    try {
      const entries = await channelPayload(
        `http://127.0.0.1:${String(port)}/recent?limit=8`,
        headers,
        doFetch,
        signal,
      )
      for (const entry of entries) {
        const item = douyinItem(entry)
        if (item !== undefined) items.push(item)
        if (items.length >= MAX_CHANNEL_ITEMS) break
      }
    } catch {
      /* 通道离线时继续走公开搜索。 */
    }
    const channelItems = dedupe(items, MAX_CHANNEL_ITEMS)
    if (channelItems.length > 0) return channelItems

    const topic = fallbackTopic(input)
    if (deps.search === undefined || topic === '') return []
    const hits = await deps.search('site:www.douyin.com/video ' + topic, searchSignal(input)).catch(() => [])
    return mapSearchHits(hits, (url) => douyinPublicUrl(url, ['https:']), 'douyin-search')
  }
}

export function createTiebaBrowse(deps: PlatformBrowseDeps = {}): PlatformBrowse {
  const port = deps.port ?? DEFAULT_TIEBA_PORT
  const doFetch = deps.fetch ?? fetch
  const headers: Record<string, string> = {
    accept: 'application/json',
    ...(deps.token === undefined || deps.token === '' ? {} : {
      'x-channel-token': deps.token,
      'x-tieba-token': deps.token,
      authorization: `Bearer ${deps.token}`,
    }),
  }
  return async (input) => {
    const signal = input.signal ?? new AbortController().signal
    if (signal.aborted) return []
    const items: PlatformBrowseItem[] = []
    try {
      const entries = await channelPayload(
        `http://127.0.0.1:${String(port)}/recent`,
        headers,
        doFetch,
        signal,
      )
      for (const entry of entries) {
        const item = tiebaItem(entry)
        if (item !== undefined) items.push(item)
        if (items.length >= MAX_CHANNEL_ITEMS) break
      }
    } catch {
      /* 通道离线时继续走公开搜索。 */
    }
    const forum=deps.publicForum?.(input.topics??[])
    if(forum && !signal.aborted && !items.some(item=>!input.seen?.has(item.url))){
      const rows=await channelPayload('http://127.0.0.1:'+port+'/forum?forum='+encodeURIComponent(forum)+'&page=1',
        headers,doFetch,signal,15000).catch(()=>[])
      for(const entry of rows){
        const item=tiebaItem(entry)
        if(item&&!input.seen?.has(item.url))items.push(item)
      }
    }
    const channelItems = dedupe(items.filter(item=>!input.seen?.has(item.url)), MAX_CHANNEL_ITEMS)
    if (channelItems.length > 0) return channelItems

    const topic = fallbackTopic(input)
    if (deps.search === undefined || topic === '') return []
    const hits = await deps.search('site:tieba.baidu.com/p ' + topic, searchSignal(input)).catch(() => [])
    return mapSearchHits(hits, (url) => tiebaPublicUrl(url, ['https:']), 'tieba-search')
  }
}
