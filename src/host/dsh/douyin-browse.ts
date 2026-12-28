import type { createAgentBrowser } from './agent-browser.ts'
import { douyinBrowseTarget, type DouyinCaption } from './douyin-video.ts'
import { douyinInterestQuery, type PlatformBrowse, type PlatformBrowseDeps, type PlatformBrowseItem } from './platform-browse.ts'
import { readPublicLeisureWithDiag, type PublicLeisureOutcome } from './public-leisure.ts'
import { canonicalKeyOf, type SharedLinkInbox } from './shared-link-inbox.ts'
import { terminalVideoFailure, videoExceptionDenial } from './video-failure.ts'
import type { createVideoUnderstanding, UnderstoodVideo } from './video-understanding.ts'

const FALLBACK_QUERY = '抖音视频 site:douyin.com/video/'

interface Options {
  browser: Pick<ReturnType<typeof createAgentBrowser>, 'execute' | 'closeSession' | 'douyinDirectory' | 'readDouyin'>
  queue: Pick<SharedLinkInbox, 'recentDouyin' | 'activeOf'>
  search: NonNullable<PlatformBrowseDeps['search']>
  understandFrames: ReturnType<typeof createVideoUnderstanding>['understandDouyinFrames']
  archiveFrames?: (video: UnderstoodVideo) => Promise<unknown>
  closing?: AbortSignal
  identity: () => string
  now?: () => number
  enabled: () => boolean
  canRead: () => boolean
  canSearch?: () => boolean
  feed: (outcome: PublicLeisureOutcome) => void
  log: (message: string) => void
}

function matchesDetail(target: string, url: string) {
  return /^https:\/\/www\.douyin\.com\/video\/\d{6,24}$/u.test(url) &&
    (target === url || target.startsWith('https://v.douyin.com/'))
}

function captionReceipt(target: string, caption?: DouyinCaption): PlatformBrowseItem | undefined {
  if (!caption || !matchesDetail(target, caption.url)) return
  const url = caption.url
  const text = caption.text.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim().slice(0, 480)
  if (!text ||
      /验证码|登录|验证|访问受限|频繁|打开抖音|下载抖音|内容不可用|已删除|仅自己可见|https?:\/\//iu.test(text)) return
  const prose = text.replace(/[#@＃]\S+/gu, '').replace(/[^\p{L}\p{N}]/gu, '')
  if (prose.length < 30 || new Set(prose).size < 12) return
  return { url, title: '【仅阅读文案】' + text.slice(0, 80), summary: '【公开作品文案，未观看视频】' + text, source: 'douyin-caption' }
}

/** Public discovery returns candidates only. Receipts require a separate, verified read. */
export function createDouyinLeisure(options: Options): { discover: PlatformBrowse; browse: PlatformBrowse } {
  // Keep attempted candidates out of the four-minute retry without inserting failed watch tasks.
  const attempted = new Map<string, { identity: string; until: number }>()
  const clock = options.now ?? Date.now
  const signalFor = (input?: AbortSignal) => AbortSignal.any([input, options.closing].filter((s): s is AbortSignal => !!s))
  const discover: PlatformBrowse = async input => {
    const identity = options.identity()
    const signal = AbortSignal.any([signalFor(input.signal), AbortSignal.timeout(60_000)])
    const active = () => !signal.aborted && options.identity() === identity && options.enabled()
    if (!active()) return []
    if (!options.canRead()) {
      options.log('公开浏览冷却中，本次停止')
      return []
    }
    const rows = options.queue.recentDouyin(identity)
    const seen = new Set<string>()
    const now = clock()
    for (const [url, entry] of attempted) {
      if (entry.until <= now || entry.identity !== identity) attempted.delete(url)
      else seen.add(url)
    }
    for (const value of [...(input.seen ?? []), ...rows.map(row => row.url)]) {
      const url = douyinBrowseTarget(value)
      if (url) seen.add(url.replace(/\/$/u, ''))
    }
    const fresh = (items: readonly { url: string; title: string }[], source: string) => {
      const picked: PlatformBrowseItem[] = []
      for (const item of items) {
        const url = douyinBrowseTarget(item.url)?.replace(/\/$/u, '')
        if (!url || seen.has(url)) continue
        seen.add(url)
        picked.push({ url, title: item.title.trim().slice(0, 160), source, summary: '' })
        if (picked.length === 2) break
      }
      return picked
    }
    const seed = rows.find(row => row.status === 'watched' && row.summary?.startsWith('【全程分段分析'))
    if (seed) {
      let blocked = false
      const dir = await options.browser.douyinDirectory(seed.url, signal, () => { blocked = true })
      if (!active()) return []
      if (blocked) {
        options.feed('challenge')
        options.log('关联目录要求登录、验证或限制访问，停止读取')
        return []
      }
      const choices = fresh(dir?.related ?? [], 'douyin-directory')
      if (choices.length) return choices
      options.log(dir ? '关联目录无新作品，关联数=' + dir.related.length : '关联目录未取得有效页面')
    }
    for (const query of [douyinInterestQuery(input), FALLBACK_QUERY]) {
      if (!query) continue
      if (!active() || !options.canRead()) return []
      if (options.canSearch?.() === false) break
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
      const hits = await options.search(query, deadline).catch(() => undefined)
      // Only an exhausted search permits the second query. Errors and limits are not empty results.
      if (!hits || deadline.aborted) {
        if (active()) options.log('搜索失败或超时，停止追加查询')
        break
      }
      if (!active() || !options.canRead()) return []
      const videos = hits.map(hit => douyinBrowseTarget(hit.url)).filter(url => !!url)
      options.log((query === FALLBACK_QUERY ? '备用' : '兴趣') + '搜索结果=' + hits.length + '，作品链接=' + videos.length +
        '，已见=' + videos.filter(url => url && seen.has(url.replace(/\/$/u, ''))).length)
      const choices = fresh(hits, 'douyin-search')
      if (choices.length) return choices
    }
    if (!active() || !options.canRead()) return []
    const diag = await readPublicLeisureWithDiag(options.browser, 'douyin', signal, input.topics ?? [], seen)
    if (!active()) return []
    options.feed(diag.outcome)
    const links = diag.douyinLinks
    if (!diag.items.length) options.log('公开栏目无新视频，结果=' + diag.outcome + '，入口数=' + diag.attempts +
      (links ? '，链接=' + links.total + '，作品链接=' + links.videos + '，已见=' + links.seen : ''))
    return fresh(diag.items, 'douyin-directory')
  }

  const browse: PlatformBrowse = async input => {
    const identity = options.identity()
    const signal = signalFor(input.signal)
    const active = () => !signal.aborted && options.identity() === identity && options.enabled()
    const items = await discover(input)
    const read: PlatformBrowseItem[] = []
    for (const { url, source } of items) {
      if (!active() || !options.canRead()) break
      if (attempted.has(url) || options.queue.activeOf(identity, canonicalKeyOf('douyin', url))) continue
      attempted.set(url, { identity, until: clock() + 10 * 60_000 })
      const result = await options.browser.readDouyin(url, signal, true).catch(error =>
        ({ ok: false as const, reason: videoExceptionDenial(error, '抖音公开页') ?? '读取异常', caption: undefined }))
      if (!active()) return []
      if (!result.ok && terminalVideoFailure(result.reason)) {
        if (/登录|验证|限流|拒绝访问|401|403|412|429/u.test(result.reason)) options.feed('challenge')
        options.log(source + ' 访问受限或页面变更，停止本轮')
        break
      }
      let item = captionReceipt(url, result.caption)
      if (result.ok) {
        const frames = result.frames
        if (!matchesDetail(url, frames.url) || (item && item.url !== frames.url)) continue
        // Leave room for the configured fallback after a 15 s primary timeout.
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(32_000)])
        let denied = false
        const video = await options.understandFrames(frames, deadline, reason => {
          if (terminalVideoFailure(reason)) denied = true
        }).catch(error => {
          if (videoExceptionDenial(error, '视频模型')) denied = true
          return undefined
        })
        if (!active()) return []
        if (denied) {
          options.log(source + ' 视频模型拒绝或限流，停止本轮')
          break
        }
        if (!deadline.aborted && video?.platform === 'douyin' && video.mode === 'vision-storyboard' &&
            video.url === frames.url && video.title.trim() && video.summary.trim() &&
            !/UNREADABLE|无法(?:查看|读取|识别)(?:该|所给|这张|这些)?(?:视频|图片|画面)|未(?:收到|提供)(?:视频|图片|画面)/iu.test(video.summary)) {
          const summary = '【' + video.modeLabel + '，未看完】' + video.summary
          item = { url: video.url, title: '【仅看关键帧】' + video.title, summary, source: 'douyin-frames' }
          await options.archiveFrames?.({ ...video, summary }).catch(() => undefined)
        } else options.log(deadline.aborted ? '关键帧模型超时' : '关键帧未得到有效摘要')
      }
      if (!active()) return []
      if (item && !read.some(previous => previous.url === item.url)) read.push(item)
      options.log(source + (item ? ' 读取成功，依据=' + item.source : ' 未取得可核实的画面或文案'))
    }
    return read
  }
  return { discover, browse }
}
