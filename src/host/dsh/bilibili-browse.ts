import { fetchVideoBrief, type VideoBrief } from '../../core/media/bilibili-video.ts'
import type { SearchHit } from './search-config.ts'

const TOPICS = [
  { match: /纸|档案|文物|博物馆|装裱|修复|图书馆|conserv|library|archives/iu, label: '文物与纸艺', query: '纸质文物 修复 装裱' },
  { match: /天文|地图|地理|月球|海洋|雨|天气|气象|astronomy|weather/iu, label: '自然与天文', query: '自然科普 天文 地球' },
  { match: /工程|机械|量具|计量|科学|engineering|measurement/iu, label: '工程与科学', query: '科学实验 工程科普' },
  { match: /口味|烘焙|面食|发酵|美食|做饭|food|baking|fermentation/iu, label: '家常饮食', query: '家常美食 烘焙 发酵' },
  { match: /摄影|散步|旅行|hiking|photography/iu, label: '城市与摄影', query: '城市漫步 摄影' },
  { match: /阅读|写作|文学|书|reading|literature/iu, label: '阅读与写作', query: '读书分享 文学写作' },
  {
    match: /代码|编程|开发|bug|开源|AI|模型|算法|科技|铁盆|终端|programming|coding|tech/iu,
    label: '编程与科技',
    query: '编程 开源 AI 科技',
  },
  {
    match: /游戏|小黑盒|steam|主机|独立游戏|game|gaming/iu,
    label: '游戏与主机',
    query: '游戏 独立游戏 Steam',
  },
  {
    match: /二次元|动漫|梗|表情包|赛博|B站|b站|鲸鱼|anime|meme/iu,
    label: '二次元与社区',
    query: '二次元 动漫 玩梗',
  },
  {
    match: /小说|轻小说|科幻|奇幻|悬疑|novel|fiction/iu,
    label: '小说与网文',
    query: '小说 网文 轻小说',
  },
] as const

const VIDEO_PATH = /^\/video\/(BV[1-9A-HJ-NP-Za-km-z]{10})\/?$/u
const POPULAR_URL = 'https://api.bilibili.com/x/web-interface/popular?ps=12&pn=1'
const MAX_LIST_BYTES = 512 * 1024
const MAX_ITEMS = 2
const MAX_CANDIDATES = 6

export interface BilibiliBrowseItem {
  readonly bvid: string
  readonly url: string
  readonly title: string
  readonly author: string
  readonly duration: string
  readonly summary: string
  readonly topic: string
  readonly evidence: 'metadata'
  readonly disclosure: string
}

function bvidOf(value: string): string | undefined {
  if (value.length > 2048) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || (url.hostname !== 'www.bilibili.com' && url.hostname !== 'bilibili.com') ||
      url.port !== '' || url.username !== '' || url.password !== '') return undefined
    return VIDEO_PATH.exec(url.pathname)?.[1]
  } catch {
    return undefined
  }
}

function readable(value: string, max: number): string {
  return value.replace(/[\u0000-\u001f\u007f]/gu, ' ').replace(/\s+/gu, ' ').trim().slice(0, max)
}

async function bounded<T>(job: (signal: AbortSignal) => Promise<T>, signal: AbortSignal, milliseconds: number): Promise<T | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(milliseconds)])
  if (deadline.aborted) return undefined
  let stopped = () => {}
  const abort = new Promise<undefined>((resolve) => { stopped = () => resolve(undefined) })
  deadline.addEventListener('abort', stopped, { once: true })
  try {
    return await Promise.race([abort, job(deadline)])
  } catch {
    return undefined
  } finally {
    deadline.removeEventListener('abort', stopped)
  }
}

function readVideo(bvid: string, signal: AbortSignal): Promise<VideoBrief | undefined> {
  return fetchVideoBrief(bvid, {
    timeoutMs: 4000,
    fetchImpl: (request, init) => fetch(request, { ...init, signal, redirect: 'error' }),
  })
}

async function publicList(signal: AbortSignal): Promise<readonly SearchHit[]> {
  const response = await fetch(POPULAR_URL, {
    signal, credentials: 'omit', redirect: 'error',
    headers: {
      accept: 'application/json', referer: 'https://www.bilibili.com/',
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
    },
  })
  if (!response.ok || response.body === null || Number(response.headers.get('content-length')) > MAX_LIST_BYTES) {
    await response.body?.cancel()
    return []
  }
  const decoder = new TextDecoder()
  const reader = response.body.getReader()
  let bytes = 0
  let body = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > MAX_LIST_BYTES) {
        await reader.cancel()
        return []
      }
      body += decoder.decode(value, { stream: true })
    }
  } finally {
    reader.releaseLock()
  }
  const payload = JSON.parse(body + decoder.decode()) as { code?: unknown; data?: { list?: unknown } } | null
  if (payload?.code !== 0 || !Array.isArray(payload.data?.list)) return []
  return payload.data.list.slice(0, 12).flatMap((entry: unknown): SearchHit[] => {
    if (typeof entry !== 'object' || entry === null || !('bvid' in entry) || typeof entry.bvid !== 'string') return []
    const url = `https://www.bilibili.com/video/${entry.bvid}/`
    return bvidOf(url) === entry.bvid ? [{ url, title: '', snippet: '' }] : []
  })
}

/** Find public videos related to the character's interests and keep only verified metadata. */
export function createBilibiliBrowse(options: {
  readonly search: (query: string, signal: AbortSignal) => Promise<readonly SearchHit[]>
  readonly read?: (bvid: string, signal: AbortSignal) => Promise<VideoBrief | undefined>
  readonly list?: (signal: AbortSignal) => Promise<readonly SearchHit[]>
}) {
  const read = options.read ?? readVideo
  const list = options.list ?? publicList
  return async (input: { dateKey: string; topics: readonly string[]; signal?: AbortSignal }): Promise<readonly BilibiliBrowseItem[]> => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(input.dateKey)) return []
    const date = new Date(input.dateKey + 'T00:00:00Z')
    const epoch = date.getTime()
    if (!Number.isFinite(epoch) || !date.toISOString().startsWith(input.dateKey)) return []
    const rotate = <T>(values: readonly T[]): T | undefined => {
      const offset = Math.floor(epoch / 86_400_000) % values.length
      return values[(offset + values.length) % values.length]
    }
    const interests = input.topics.slice(0, 16).map((topic) => topic.slice(0, 200))
    const matches = TOPICS.filter(({ match }) => interests.some((interest) => match.test(interest)))
    const primary = rotate(matches) ?? rotate(TOPICS)!
    const secondary = rotate(TOPICS.filter((topic) => topic !== primary))!
    const deadline = AbortSignal.timeout(25_000)
    const signal = input.signal === undefined ? deadline : AbortSignal.any([input.signal, deadline])
    const selected = [primary, secondary]
    const hits = await Promise.all(selected.map(({ query }) =>
      bounded((budget) => options.search(`site:www.bilibili.com/video ${query}`, budget), signal, 6000)))
    const items: BilibiliBrowseItem[] = []
    const seen = new Set<string>()

    async function collect(results: readonly SearchHit[], topic: string, candidateLimit: number): Promise<void> {
      for (const { url } of results.slice(0, 12)) {
        if (signal.aborted || items.length >= MAX_ITEMS || seen.size >= candidateLimit) break
        const bvid = bvidOf(url)
        if (bvid === undefined || seen.has(bvid)) continue
        seen.add(bvid)
        const brief = await bounded((budget) => read(bvid, budget), signal, 6000)
        if (brief?.bvid !== bvid) continue
        const title = readable(brief.title, 160)
        if (title === '' || title === '(无标题)') continue
        items.push({
          bvid, url: `https://www.bilibili.com/video/${bvid}/`, title,
          author: readable(brief.owner, 80), duration: readable(brief.duration, 40),
          summary: readable(brief.summary, 300), topic, evidence: 'metadata',
          disclosure: '依据公开视频的标题、简介等页面资料。',
        })
      }
    }

    const searchLimit = MAX_CANDIDATES - 2
    await collect(hits[0] ?? [], primary.label, searchLimit - 2)
    await collect(hits[1] ?? [], secondary.label, searchLimit)
    if (items.length < MAX_ITEMS) {
      await collect(await bounded(list, signal, 6000) ?? [], '公开列表', MAX_CANDIDATES)
    }
    return items
  }
}
