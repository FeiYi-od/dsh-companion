/**
 * 网页搜索实现（2026-11-09）。
 *
 * 五个渠道，全部返回统一的 `SearchHit` —— 上层（工具、自学习）不关心
 * 底层用的哪家。
 *
 * ## 为什么 DuckDuckGo 用 HTML 接口而不是官方 API
 *
 * DDG 的官方 Instant Answer API **不返回网页搜索结果**（只有百科摘要），
 * 真正能搜网页的是它的 html/lite 端点。这是公开可用的，但没有正式文档，
 * 所以解析要写得宽容：拿不到就返回空，不抛错。
 *
 * ## 为什么每个渠道都单独写解析
 *
 * 五家的响应结构完全不同。硬凑一个通用解析器只会让五种情况都出 bug。
 * 各写各的、各测各的，代价是多几十行，收益是每一条都能单独定位问题。
 */

import {
  CHANNEL_META,
  type SearchChannel,
  type SearchConfig,
  type SearchHit,
  missingFor,
} from './search-config.ts'

/** 搜索失败的可读原因。 */
export class SearchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SearchError'
  }
}

/** 带超时的 fetch。 */
async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`搜索超时（${String(timeoutMs)}ms）`))
  }, timeoutMs)
  try {
    return await fetch(url, { ...init, signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 把网络层异常翻译成人话。 */
function describe(error: unknown, channel: string): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/abort|timeout/i.test(message)) return `${channel} 搜索超时 —— 网络不通或对方太慢`
  if (/fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)) return `${channel} 连不上 —— 检查网络或代理`
  return `${channel} 搜索失败：${message.slice(0, 160)}`
}

/* ── Bing（HTML 端点，无需 key，国内可用） ──────────────────────────────── */

async function searchBing(query: string, max: number, timeoutMs: number): Promise<readonly SearchHit[]> {
  /*
   * 用 `cn.bing.com` 而不是 `www.bing.com` —— 前者国内直连稳定，
   * 后者会跳转到 consent 页。
   *
   * 加上 `setlang=zh-CN` 让中文结果排在前面。
   */
  const url = `https://cn.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN&count=${String(max)}`
  const response = await fetchWithTimeout(
    url,
    {
      method: 'GET',
      headers: {
        /* 不带 UA 会被当成爬虫挡掉 */
        'user-agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'accept-language': 'zh-CN,zh;q=0.9',
      },
    },
    timeoutMs,
  )
  if (!response.ok) throw new SearchError(`Bing 返回 ${String(response.status)}`)
  return parseBing(await response.text(), max)
}

/**
 * 解析 Bing 的结果页。
 *
 * 结构是 `<li class="b_algo">` 里套一个 `<h2><a href="...">标题</a></h2>`
 * 和一段 `<p>` 摘要。Bing 的 HTML 经常微调，所以解析写得宽一点：
 * 找不到摘要就留空，不因为少一个字段就整条丢掉。
 */
export function parseBing(html: string, max: number): readonly SearchHit[] {
  const hits: SearchHit[] = []
  /* 按 b_algo 切块，每块是一條结果 */
  const blocks = html.split(/<li[^>]+class="[^"]*b_algo[^"]*"/i).slice(1)

  for (const block of blocks) {
    if (hits.length >= max) break
    const linkMatch = /<h2[^>]*>\s*<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block)
    if (linkMatch === null) continue
    const url = linkMatch[1] ?? ''
    const title = stripTags(linkMatch[2] ?? '')
    if (title.length === 0 || !/^https?:/i.test(url)) continue

    /* 摘要：抓第一个 <p>，没有就空着 */
    const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
    const snippet = snippetMatch === null ? '' : stripTags(snippetMatch[1] ?? '')

    hits.push({ title, url: url.replace(/&amp;/g, '&'), snippet })
  }

  return hits
}

/* ── DeepSeek 官方搜索 ──────────────────────────────────────────────────── */

/**
 * DeepSeek 的搜索工具。
 *
 * 端点是 `POST /v1/tools/search`（DSH 自己的引擎描述里写的就是这个）。
 * 实测无 key 时返回 **401 而不是 404**，说明端点存在。
 *
 * ## 为什么响应解析写得这么宽
 *
 * 这个端点的响应结构没有公开文档。所以不假设某一种形状，而是**遍历所有
 * 可能的结果数组**（`results` / `data` / `web_pages` / `items` / `choices`），
 * 找到哪个用哪个。
 *
 * 宁可多写二十行，也不要因为对方调整了字段名就整个功能失效。
 */
async function searchDeepSeek(query: string, config: SearchConfig): Promise<readonly SearchHit[]> {
  const response = await fetchWithTimeout(
    'https://api.deepseek.com/v1/tools/search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${config.apiKey}`,
      },
      body: JSON.stringify({ query }),
    },
    config.timeoutMs,
  )
  if (response.status === 401) throw new SearchError('DeepSeek 密钥无效 —— 去 platform.deepseek.com 检查一下')
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new SearchError(`DeepSeek 搜索返回 ${String(response.status)}${detail.length > 0 ? `：${detail.slice(0, 120)}` : ''}`)
  }
  return parseDeepSeek(await response.json(), config.maxResults)
}

/**
 * 宽容解析 DeepSeek 的搜索结果。
 *
 * 试这几个容器（按可能性排序）：`results` → `web_pages` → `data` → `items` → `choices`。
 * 每个候选里再按 `title/url` 或 `name/link` 取值 —— 不同版本字段名不一样。
 */
export function parseDeepSeek(payload: unknown, max: number): readonly SearchHit[] {
  const containers = ['results', 'web_pages', 'data', 'items', 'choices', 'search_results']

  const pickArray = (value: unknown): readonly unknown[] | undefined => {
    if (Array.isArray(value)) return value
    if (typeof value !== 'object' || value === null) return undefined
    const record = value as Record<string, unknown>
    for (const key of containers) {
      const candidate = record[key]
      if (Array.isArray(candidate)) return candidate
    }
    /* 再深一层：有些响应把结果包在 `data.results` 里 */
    for (const key of containers) {
      const nested = record[key]
      if (typeof nested === 'object' && nested !== null) {
        const inner = pickArray(nested)
        if (inner !== undefined) return inner
      }
    }
    return undefined
  }

  const rows = pickArray(payload)
  if (rows === undefined) return []

  const hits: SearchHit[] = []
  for (const row of rows) {
    if (hits.length >= max) break
    if (typeof row !== 'object' || row === null) continue
    const record = row as Record<string, unknown>

    /* 标题可能是 title / name / heading */
    const rawTitle = record['title'] ?? record['name'] ?? record['heading']
    /* URL 可能是 url / link / href */
    const rawUrl = record['url'] ?? record['link'] ?? record['href']
    if (typeof rawTitle !== 'string' || typeof rawUrl !== 'string') continue
    if (rawTitle.trim().length === 0 || !/^https?:/i.test(rawUrl)) continue

    /* 摘要可能是 snippet / description / content / summary / text */
    const rawSnippet =
      record['snippet'] ?? record['description'] ?? record['content'] ?? record['summary'] ?? record['text']
    const snippet = typeof rawSnippet === 'string' ? rawSnippet.slice(0, 400) : ''

    hits.push({ title: rawTitle.trim(), url: rawUrl, snippet })
  }

  return hits
}

/* ── DuckDuckGo（HTML 端点，无需 key） ──────────────────────────────────── */

async function searchDuckDuckGo(query: string, max: number, timeoutMs: number): Promise<readonly SearchHit[]> {
  const response = await fetchWithTimeout(
    'https://html.duckduckgo.com/html/',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        /* 不带 UA 会被拒 */
        'user-agent': 'Mozilla/5.0 (compatible; dsh-companion/1.0)',
      },
      body: new URLSearchParams({ q: query }).toString(),
    },
    timeoutMs,
  )
  if (!response.ok) throw new SearchError(`DuckDuckGo 返回 ${String(response.status)}`)

  const html = await response.text()
  return parseDuckDuckGo(html, max)
}

/**
 * 解析 DDG 的 HTML 结果。
 *
 * 结构大致是：
 * ```html
 * <a class="result__a" href="//duckduckgo.com/l/?uddg=<urlencoded>">标题</a>
 * <a class="result__snippet">摘要</a>
 * ```
 * URL 是重定向形式的，要解出 `uddg` 参数才是真实地址。
 */
export function parseDuckDuckGo(html: string, max: number): readonly SearchHit[] {
  const hits: SearchHit[] = []
  const linkPattern = /<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi

  let match: RegExpExecArray | null
  while ((match = linkPattern.exec(html)) !== null && hits.length < max) {
    const rawHref = match[1] ?? ''
    const title = stripTags(match[2] ?? '')
    if (title.length === 0) continue

    const url = resolveDuckDuckGoUrl(rawHref)
    if (url === undefined) continue

    hits.push({ title, url, snippet: '' })
  }

  /* 摘要单独扫一遍（它们和链接不在同一个元素里） */
  const snippetPattern = /<a[^>]+class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/gi
  let index = 0
  while ((match = snippetPattern.exec(html)) !== null && index < hits.length) {
    const text = stripTags(match[1] ?? '')
    const hit = hits[index]
    if (hit !== undefined && text.length > 0) {
      hits[index] = { ...hit, snippet: text }
    }
    index += 1
  }

  return hits
}

/** DDG 的结果链接是重定向，解出 `uddg` 参数。 */
function resolveDuckDuckGoUrl(href: string): string | undefined {
  const normalized = href.startsWith('//') ? `https:${href}` : href
  try {
    const url = new URL(normalized)
    const target = url.searchParams.get('uddg')
    if (target !== null && target.length > 0) return target
    return url.toString()
  } catch {
    return undefined
  }
}

/** 粗暴去标签（够用 —— 我们只要文本）。 */
function stripTags(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/* ── Tavily ─────────────────────────────────────────────────────────────── */

async function searchTavily(
  query: string,
  config: SearchConfig,
): Promise<readonly SearchHit[]> {
  const response = await fetchWithTimeout(
    'https://api.tavily.com/search',
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        api_key: config.apiKey,
        query,
        max_results: config.maxResults,
        include_answer: false,
      }),
    },
    config.timeoutMs,
  )
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new SearchError(`Tavily 返回 ${String(response.status)}${detail.length > 0 ? `：${detail.slice(0, 120)}` : ''}`)
  }
  const payload = (await response.json()) as unknown
  const results =
    typeof payload === 'object' && payload !== null && Array.isArray((payload as { results?: unknown }).results)
      ? (payload as { results: unknown[] }).results
      : []
  return results.slice(0, config.maxResults).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    const title = typeof record['title'] === 'string' ? record['title'] : ''
    const url = typeof record['url'] === 'string' ? record['url'] : ''
    if (title.length === 0 || url.length === 0) return []
    return [{ title, url, snippet: typeof record['content'] === 'string' ? record['content'].slice(0, 400) : '' }]
  })
}

/* ── Exa ────────────────────────────────────────────────────────────────── */

async function searchExa(query: string, config: SearchConfig): Promise<readonly SearchHit[]> {
  /*
   * 允许自建 baseUrl（2026-11-09）。
   *
   * 有些人用中转站或 one-api 转发 Exa —— 那种情况下官方域名填不通。
   * 不填就用官方地址。
   */
  const base = (config.baseUrl.length > 0 ? config.baseUrl : 'https://api.exa.ai').replace(/\/+$/, '')
  const response = await fetchWithTimeout(
    `${base}/search`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
      },
      body: JSON.stringify({
        query,
        numResults: config.maxResults,
        contents: { text: { maxCharacters: 400 } },
      }),
    },
    config.timeoutMs,
  )
  if (response.status === 403) throw new SearchError('Exa 返回 403，搜索服务拒绝了本次请求。可在设置中检查搜索渠道。指定公开链接和 GitHub 仓库可单独读取。')
  if (!response.ok) throw new SearchError(`Exa 返回 ${String(response.status)}`)
  const payload = (await response.json()) as unknown
  const results =
    typeof payload === 'object' && payload !== null && Array.isArray((payload as { results?: unknown }).results)
      ? (payload as { results: unknown[] }).results
      : []
  return results.slice(0, config.maxResults).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    const title = typeof record['title'] === 'string' ? record['title'] : ''
    const url = typeof record['url'] === 'string' ? record['url'] : ''
    if (title.length === 0 || url.length === 0) return []
    const text = typeof record['text'] === 'string' ? record['text'].slice(0, 400) : ''
    return [{ title, url, snippet: text }]
  })
}

/* ── Serper（Google） ───────────────────────────────────────────────────── */

async function searchSerper(query: string, config: SearchConfig): Promise<readonly SearchHit[]> {
  const response = await fetchWithTimeout(
    'https://google.serper.dev/search',
    {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.apiKey,
      },
      body: JSON.stringify({ q: query, num: config.maxResults }),
    },
    config.timeoutMs,
  )
  if (!response.ok) throw new SearchError(`Serper 返回 ${String(response.status)}`)
  const payload = (await response.json()) as unknown
  const organic =
    typeof payload === 'object' && payload !== null && Array.isArray((payload as { organic?: unknown }).organic)
      ? (payload as { organic: unknown[] }).organic
      : []
  return organic.slice(0, config.maxResults).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    const title = typeof record['title'] === 'string' ? record['title'] : ''
    const url = typeof record['link'] === 'string' ? record['link'] : ''
    if (title.length === 0 || url.length === 0) return []
    return [{ title, url, snippet: typeof record['snippet'] === 'string' ? record['snippet'] : '' }]
  })
}

/* ── SearXNG（自建） ────────────────────────────────────────────────────── */

async function searchSearxng(query: string, config: SearchConfig): Promise<readonly SearchHit[]> {
  const base = config.baseUrl.replace(/\/+$/, '')
  if (base.length === 0) throw new SearchError('SearXNG 需要填自建地址')
  const url = new URL(`${base}/search`)
  url.searchParams.set('q', query)
  url.searchParams.set('format', 'json')

  const response = await fetchWithTimeout(url.toString(), { method: 'GET' }, config.timeoutMs)
  if (!response.ok) throw new SearchError(`SearXNG 返回 ${String(response.status)}`)
  const payload = (await response.json()) as unknown
  const results =
    typeof payload === 'object' && payload !== null && Array.isArray((payload as { results?: unknown }).results)
      ? (payload as { results: unknown[] }).results
      : []
  return results.slice(0, config.maxResults).flatMap((item) => {
    if (typeof item !== 'object' || item === null) return []
    const record = item as Record<string, unknown>
    const title = typeof record['title'] === 'string' ? record['title'] : ''
    const link = typeof record['url'] === 'string' ? record['url'] : ''
    if (title.length === 0 || link.length === 0) return []
    return [{ title, url: link, snippet: typeof record['content'] === 'string' ? record['content'].slice(0, 400) : '' }]
  })
}

/* ── 统一入口 ───────────────────────────────────────────────────────────── */

/**
 * 按配置执行一次搜索。
 *
 * 抛 `SearchError` 时消息已经是人话 —— 工具层直接把它回给模型即可，
 * 模型看到「Tavily 返回 401」会知道该去检查 key。
 */
export async function runSearch(query: string, config: SearchConfig): Promise<readonly SearchHit[]> {
  if (!config.enabled) {
    throw new SearchError('搜索功能已关闭（在「知识库 → 网页搜索」里开启）')
  }
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new SearchError('搜索词不能为空')
  }

  const missing = missingFor(config)
  if (missing !== undefined) throw new SearchError(missing)

  const channel: SearchChannel = config.channel
  try {
    switch (channel) {
      case 'bing':
        return await searchBing(query.trim(), config.maxResults, config.timeoutMs)
      case 'deepseek':
        return await searchDeepSeek(query.trim(), config)
      case 'duckduckgo':
        return await searchDuckDuckGo(query.trim(), config.maxResults, config.timeoutMs)
      case 'tavily':
        return await searchTavily(query.trim(), config)
      case 'exa':
        return await searchExa(query.trim(), config)
      case 'serper':
        return await searchSerper(query.trim(), config)
      case 'searxng':
        return await searchSearxng(query.trim(), config)
      default:
        throw new SearchError(`未知渠道：${String(channel)}`)
    }
  } catch (error: unknown) {
    if (error instanceof SearchError) throw error
    throw new SearchError(describe(error, CHANNEL_META[channel].label))
  }
}

/**
 * 探活：用一个短词搜一次，看通不通。
 *
 * 面板上的「测试搜索」按钮用它。
 */
export async function probeSearch(
  config: SearchConfig,
): Promise<{ readonly ok: boolean; readonly hits?: number; readonly reason?: string }> {
  try {
    const hits = await runSearch('测试', { ...config, maxResults: 2 })
    if (hits.length === 0) {
      return { ok: true, hits: 0, reason: '连上了，但没搜到结果 —— 可能被限流或关键词太泛' }
    }
    return { ok: true, hits: hits.length }
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message : '搜索失败' }
  }
}
