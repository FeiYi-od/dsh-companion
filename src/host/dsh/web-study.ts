import type { BrowsePages, BrowsedPage } from './daily-study.ts'
import {githubBookmarks,type createGithubReader} from './github-discovery.ts'
import type { createPublicWeb } from './public-web.ts'
import type { SearchConfig, SearchHit } from './search-config.ts'

const TOPICS = [
  { match: /纸|档案|文物|博物馆|装裱|修复|图书馆|conserv|library|archives/i,
    query: '纸质档案 文物 保存', fallback: 'https://www.loc.gov/preservation/care/paper.html' },
  { match: /天文|地理|月球|地球|雨|天气|气象|astronomy|weather/i,
    query: '地球 大气 气候', fallback: 'https://science.nasa.gov/earth/facts/' },
  { match: /工程|量具|计量|摄影|科学|engineering|measurement/i,
    query: '科学计量 测量', fallback: 'https://www.nist.gov/how-do-you-measure-it' },
  { match: /口味|烘焙|面食|发酵|food|baking|fermentation/i,
    query: '食品发酵 原理', fallback: 'https://en.wikipedia.org/wiki/Fermentation_in_food_processing' },
  { match: /人工智能|机器学习|machine learning|\bAI\b/iu,
    query: '机器学习 模型训练与推理', fallback: 'https://en.wikipedia.org/wiki/Machine_learning' },
  { match: /机器人|robotics|robot/iu,
    query: '机器人 传感器与控制', fallback: 'https://en.wikipedia.org/wiki/Robotics' },
  { match: /太空|望远镜|航天|space|telescope/iu,
    query: '韦布空间望远镜 红外天文学', fallback: 'https://science.nasa.gov/mission/webb/' },
  { match: /气候|能源|光伏|energy|climate/iu,
    query: '太阳能电池 光伏发电原理', fallback: 'https://en.wikipedia.org/wiki/Photovoltaics' },
  { match: /游戏|文化|设计|游戏设计|game|culture|design/iu,
    query: '游戏设计 程序化生成', fallback: 'https://en.wikipedia.org/wiki/Procedural_generation' },
  { match: /生活|睡眠|昼夜|sleep|circadian/iu,
    query: '昼夜节律 光照与睡眠', fallback: 'https://en.wikipedia.org/wiki/Circadian_rhythm' },
  { match: /编程|代码|软件|调试|bug|防御性|程序|terminal|code|debug|software/iu,
    query: '防御性编程 软件可靠性工程', fallback: 'https://en.wikipedia.org/wiki/Defensive_programming' },
  { match: /鲸|海洋|深海|水族|海洋生物|whale|ocean|marine/iu,
    query: '蓝鲸 声呐交流 深海生态', fallback: 'https://en.wikipedia.org/wiki/Blue_whale' },
  { match: /写作|夜刊|随笔|小说|文学|叙事|writing|essay|story/iu,
    query: '叙事结构 短篇小说写作技巧', fallback: 'https://en.wikipedia.org/wiki/Short_story' },
  { match: /计算|系统|网络|架构|算法|赛博|cyber|network|system|algorithm/iu,
    query: '分布式系统 容错设计原理', fallback: 'https://en.wikipedia.org/wiki/Fault_tolerance' },
  { match: /数学|形式化|证明|定理|前沿数学|黎曼|莱文特|lean|mathlib|riemann|levent|克劳德|claude|\bgpt\b|github/iu,
    query: 'site:github.com leanprover-community mathlib4 formal mathematics theorem proving', fallback: 'https://github.com/leanprover-community/mathlib4' },
  { match: /开源|模型权重|千问|qwen|gemini|哈基米|llm|transformer/iu,
    query: 'site:github.com open source LLM architecture README', fallback: 'https://github.com/deepseek-ai/DeepSeek-V3' },
] as const

const GENERIC = /^(?:今日新闻|最新消息|科技资讯|热点新闻|热点话题|今日热搜|热搜|新闻|资讯|科技|推荐|视频|游戏|随便看看|每日一读|大家快来看这个视频|(?:daily|latest|tech|breaking|top)\s+(?:news|headlines|stories)|news|video|trending|update)(?:\s*\d+)?$/iu

export function deriveCuriosityQueries(observations: readonly string[], limit = 2): readonly string[] {
  if (!Number.isFinite(limit) || limit < 1) return []
  const queries: string[] = []
  const seen = new Set<string>()
  for (const observation of observations) {
    if (queries.length >= Math.floor(limit)) break
    const query = observation.replace(/(?:\b(?:https?:\/\/|www\.)|(?<!:)\/\/)[^\s<>"',，。！？；、)\]】》]+/giu, ' ')
      .normalize('NFKC')
      .replace(/^(?:\s*[\[【(]\s*(?:快讯|科普|独家|转载|视频|中英字幕|中文字幕|完结|高清|\d+[kK]|B\s*站|知乎|小黑盒|news|video|breaking|exclusive)\s*[\]】)]\s*)+/iu, '')
      .replace(/^(?:\s*(?:今日(?:新闻|头条)|新闻|快讯|热点|转载|转发|独家|科普|视频|B\s*站|哔哩哔哩|知乎|小黑盒|中国新闻网|中新网|36氪|少数派|IT之家|breaking(?: news)?|news|video)\s*[:|：·–-]\s*)+/iu, '')
      .replace(/\s*[-_|·]\s*(?:哔哩哔哩|B\s*站|知乎|小黑盒|中国新闻网|中新网|36氪|少数派|IT之家)\s*$/iu, '')
      .replace(/[^\p{L}\p{N}+#'’-]+/gu, ' ').trim()
    const letters = query.match(/\p{L}/gu)?.length ?? 0
    const han = query.match(/\p{Script=Han}/gu)?.length ?? 0
    if (GENERIC.test(query) || (han < 5 && (letters < 8 || !query.includes(' ')))) continue
    const clipped = [...query].slice(0, 96).join('').trim()
    const key = clipped.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
    if (seen.has(key)) continue
    seen.add(key)
    queries.push(clipped)
  }
  return queries
}

export function createWebStudy(options: {
  readonly github?:ReturnType<typeof createGithubReader>
  readonly config: () => SearchConfig
  readonly web: Pick<ReturnType<typeof createPublicWeb>, 'open' | 'encyclopedia'>
  readonly search: (query: string, config: SearchConfig) => Promise<readonly SearchHit[]>
  readonly proxy?: (config: SearchConfig) => string | Promise<string>
  readonly environmentProxy?: () => string | undefined | Promise<string | undefined>
}): BrowsePages {
  return async ({ dateKey, topics, observations = [] }) => {
    const config = options.config()
    if (config.onlineStudyEnabled === false || config.webReadEnabled === false) return []
    const dayNumber = Math.floor(Date.parse(dateKey + 'T00:00:00Z') / 86_400_000)
    if (!Number.isFinite(dayNumber)) return []
    const proxy = async () => options.proxy
      ? options.proxy(config)
      : config.webProxy || await options.environmentProxy?.() || ''
    const signal = AbortSignal.timeout(35_000)
    const attempted = new Set<string>()
    const seen = new Set<string>()
    const pages: BrowsedPage[] = []
    // 只使用完成的学习活动对应的公开书签，不向外部服务发送日程或人设原文。
    const peerTopic=topics.find(topic=>topic.startsWith('GitHub · '))
    if(options.github&&peerTopic){
      for(const repo of githubBookmarks(peerTopic).slice(0,2)){
        const result=await options.github({action:'readme',repo},signal)
        if(result.ok&&result.action==='readme'&&result.text.length>=120){
          return [{title:repo+' · README',url:'https://github.com/'+repo,text:result.text,topic:peerTopic}]
        }
        if(signal.aborted||!result.ok&&result.code==='RATE_LIMITED')break
      }
    }
    const collect = async (urls: readonly string[], topic: string, limit: number, fromObservation = false) => {
      for (const url of urls) {
        if (signal.aborted || pages.length >= limit) break
        if (attempted.has(url)) continue
        attempted.add(url)
        const page = await options.web.open(url, await proxy(), signal).catch(() => undefined)
        if (!page || page.text.length < 120 || seen.has(page.url)) continue
        seen.add(page.url)
        pages.push({ ...page, topic, ...(fromObservation ? { observationQuery: topic } : {}) })
      }
    }
    const searchTimeout = Math.min(Math.max(config.timeoutMs || 10_000, 6_000), 12_000)
    const search = (query: string) => options.search(query, { ...config, maxResults: 3, timeoutMs: searchTimeout }).catch(() => [])
    const encyclopedia = async (query: string) => options.web.encyclopedia(query, await proxy(), signal).catch(() => [])
    const curiosity = config.enabled ? deriveCuriosityQueries(observations) : []
    if (curiosity.length > 0) {
      const hits = await Promise.all(curiosity.map(search))
      const readCounts: number[] = []
      for (const [index, query] of curiosity.entries()) {
        const before = pages.length
        await collect((hits[index] ?? []).slice(0, curiosity.length === 1 ? 3 : 2).map(({ url }) => url),
          query, 5, true)
        readCounts.push(pages.length - before)
      }
      for (const [index, query] of curiosity.entries()) {
        if (signal.aborted || pages.length >= 5) break
        if ((readCounts[index] ?? 0) >= 2) continue
        const references = await encyclopedia(query)
        await collect(references.slice(0, 2).map(({ url }) => url), query, 5, true)
      }
      if (pages.length > 0 || signal.aborted) return pages
    }

    const rotated = <T,>(entries: readonly T[]): T => entries[((dayNumber % entries.length) + entries.length) % entries.length]!
    const matched = TOPICS.filter(({ match }) => topics.some((topic) => match.test(topic)))
    const primary = rotated(matched.length > 0 ? matched : TOPICS)
    const secondary = rotated(TOPICS.filter((entry) => entry !== primary))
    const hits = config.enabled ? await search(primary.query) : []
    await collect([...hits.slice(0, 3).map(({ url }) => url), primary.fallback], primary.query, 4)
    await collect([secondary.fallback], secondary.query, 4)
    if (pages.length <= 1 && !signal.aborted) {
      const references = await encyclopedia(primary.query)
      await collect(references.slice(0, 2).map(({ url }) => url), primary.query, 4)
    }
    return pages
  }
}
