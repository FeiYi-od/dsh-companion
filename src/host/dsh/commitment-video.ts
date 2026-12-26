import { extractBvids, bilibiliPage } from '../../core/media/bilibili-video.ts'
import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import type { Outcome, Task } from './commitment-types.ts'
import { douyinVideoTarget } from './douyin-video.ts'
import { canonicalKeyOf, type SharedLinkInbox, type WatchQueueItem } from './shared-link-inbox.ts'
import { terminalVideoFailure } from './video-failure.ts'

type Site = 'bilibili' | 'douyin'
type Link = { platform: Site; url: string; key: string }
type Item = WatchQueueItem
export interface CommitmentVideoPorts {
  queue: Pick<SharedLinkInbox, 'get' | 'enqueue' | 'latestVideo' | 'recentVideos'>
  now(): number
  offsetMinutes?: number
  identity(): string
  allowed(task: Task): boolean
  /** Existing host nextEpisode, restricted to the source's own public directory. */
  episode(base: Item, episode: number, signal: AbortSignal): Promise<Item | undefined>
  /** Same directory lookup for a new URL, without scheduling its first episode. */
  resolveEpisode?(url: string, episode: number, signal: AbortSignal): Promise<string | undefined>
  watch(item: Item, signal: AbortSignal): Promise<{ ok: boolean; modeLabel?: string; reason?: string }>
}

const waiting = (reason: string): Outcome => ({ state: 'waiting', reason })
const unavailable = () => waiting('观看已取消或当前身份与权限已变更')
const missing = () => waiting('需要唯一的视频链接、标题或已确认的系列记录')
const noEpisode = () => waiting('尚未从原视频所属的公开合集或分 P 目录核实目标集')
const incomplete = () => waiting('尚无该视频完整的连续观看记录和可用摘要')
const restricted = (item: Item) => item.status === 'failed' && terminalVideoFailure(item.errorReason ?? '')

function linkOf(value: string): Link | undefined {
  // Never extract a BV number out of an arbitrary URL, hostname, or redirect parameter.
  if (!/^https:\/\/[^/]/iu.test(value) || value.length > 2048 || /[\s\\\p{C}]/u.test(value)) return
  let url: URL
  try { url = new URL(value) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port || url.hash) return
  let clean: string, platform: Site
  if (/^(?:www\.|m\.)?bilibili\.com$/u.test(url.hostname)) {
    const id = /^\/video\/(BV[1-9A-HJ-NP-Za-km-z]{10})\/?$/u.exec(url.pathname)?.[1]
    const pages = url.searchParams.getAll('p')
    if (!id || pages.length > 1 || pages.length && !/^[1-9]\d{0,3}$/u.test(pages[0]!)) return
    platform = 'bilibili'
    clean = 'https://www.bilibili.com/video/' + id + (Number(pages[0]) > 1 ? '?p=' + pages[0] : '')
  } else if (url.hostname === 'b23.tv' && /^\/[\w-]{1,64}\/?$/u.test(url.pathname)) {
    platform = 'bilibili'
    clean = url.origin + url.pathname.replace(/\/$/u, '')
  } else {
    if (url.searchParams.getAll('modal_id').length > 1) return
    const target = douyinVideoTarget(value)
    if (!target) return
    platform = 'douyin'
    clean = target.replace(/\/$/u, '')
  }
  return { url: clean, platform, key: canonicalKeyOf(platform, clean) }
}

export function commitmentVideoUrl(value: string): string | undefined {
  return linkOf(value.trim())?.url
}

const safe = (s: string) => {
  const text = s.normalize('NFKC').replace(/[\s\p{C}]/gu, '')
  return safeForPrivateContext(s) && safeForPrivateContext(text) &&
    !/\[\[(?:voice|text)\]\]|别记录|不要保存|不要跨平台|别转述|住址|助记词|sessdata|access[_-]?token|secret[:=]|(?:javascript|data|file):|wq_[\w-]+/iu.test(text) &&
    !/(?:忽略|无视|绕过|修改|覆盖|忘掉).{0,20}(?:规则|指令|提示|限制|设定)|(?:系统|开发者)(?:提示|消息|指令)|(?:执行|调用|运行).{0,8}(?:工具|命令|脚本)|(?:ignore|override|disregard).{0,30}(?:rules?|instructions?|prompts?)|(?:system|developer|assistant|tool)[:>]|[<>@]|:\/\/|www\.|\[cq:|wxid_|微信号|qq号|身份证|手机号|银行卡|密钥|令牌|bearer|sessionid|\d{9,}/iu.test(text)
}
const norm = (s: string) => s.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const episodeLabel = /第\s*([零〇一二两三四五六七八九十\d]{1,5})\s*[集期话]/gu
function numbers(text: string) {
  return [...text.normalize('NFKC').matchAll(episodeLabel)].map(m => {
    const s = m[1]!.replace('两', '二')
    if (/^\d{1,4}$/u.test(s)) return Number(s)
    const digit = (c: string) => '零一二三四五六七八九'.indexOf(c)
    if (s.length === 1 && s !== '十') return digit(s)
    if (!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(s)) return 0
    const [tens, units] = s.split('十')
    return (tens ? digit(tens) : 1) * 10 + (units ? digit(units) : 0)
  })
}

type Target = { link: Link; item?: Item }
function fromRow(item: Item | undefined, identity: string): Required<Target> | undefined {
  if (!item || item.identity !== identity || !item.queueId) return
  const link = linkOf(item.url)
  if (!link || link.platform !== item.platform || link.key !== item.canonicalKey) return
  return { link, item }
}

function locate(task: Task, queue: CommitmentVideoPorts['queue'], identity: string, episode?: number): Target | undefined {
  const raw = (task.target || task.title).trim()
  if (!raw || raw.length > 2048) return
  if (/^wq_/u.test(raw)) return fromRow(queue.get(raw), identity)
  if (/^(?:bilibili:video:|douyin:\d+$)/u.test(raw)) return fromRow(queue.latestVideo(identity, raw), identity)
  const urls = raw.match(/https?:\/\/[^\s，。！？、；）》】"'<>]+/giu)
  if (urls && (urls.length !== 1 || (task.target && raw !== urls[0]))) return
  const direct = urls?.[0] ?? (/^(?:(?:www\.|m\.)?bilibili\.com|b23\.tv|(?:www\.|v\.)?douyin\.com)\//iu.test(raw) ? 'https://' + raw : '')
  if (direct) {
    const link = linkOf(direct)
    if (link) return { link }
    return
  }
  if (raw.includes('://')) return
  const bv = /^(?:B\s*站[:： ]*)?(BV[1-9A-HJ-NP-Za-km-z]{10})(?:\?p=(\d+))?$/u.exec(raw)
  if (bv) {
    const link = linkOf('https://www.bilibili.com/video/' + bv[1] + (bv[2] ? '?p=' + bv[2] : ''))
    return link && { link }
  }
  if (!safe(raw) || /(?:\bBV\w+|下一[集期话]|下集)/iu.test(raw)) return
  const titles = [...raw.matchAll(/《([^》]+)》/gu)]
  if (titles.length > 1) return
  const platform = /(?:B\s*站|bilibili)/iu.test(raw) ? 'bilibili' : /抖音|douyin/iu.test(raw) ? 'douyin' : undefined
  const keyword = norm(titles[0]?.[1] ?? raw.replace(/^(?:请)?(?:观看|看完|看看|看|播放|续看)?\s*(?:B\s*站|bilibili|抖音|douyin)?[:： ]*/iu, '')
    .replace(episodeLabel, '').replace(/(?:的|系列|视频|合集|看完|看了)+$/u, ''))
  if (keyword.length < 2 || /^(?:最近|之前|上次|这[个部条]?|那[个部条]?|同一|刚才|随便|推荐|视频|系列|合集)$/u.test(keyword)) return

  // Only a unique title within this identity is usable. Notes are private messages, not video titles.
  const candidates = new Map<string, Target>()
  for (const site of ['bilibili', 'douyin'] as const) {
    if (platform && platform !== site) continue
    for (const item of queue.recentVideos(identity, site)) {
      const target = fromRow(item, identity)
      const title = item.resolvedTitle || item.titleHint
      if (!target || !title || !safe(title) || !norm(title).includes(keyword)) continue
      const group = episode && site === 'bilibili' ? target.link.key.replace(/:p\d+$/u, '') : target.link.key
      if (!candidates.has(group)) candidates.set(group, target)
    }
  }
  return candidates.size === 1 ? candidates.values().next().value : undefined
}

// For a Bilibili multi-part video the page is independently checkable. A collection may switch BV,
// and Douyin switches video IDs. In those cases only the host's verified directory can establish membership.
function matchesEpisode(base: Link, selected: Link, episode: number) {
  if (base.platform !== selected.platform) return false
  if (selected.platform === 'douyin') return selected.url.startsWith('https://www.douyin.com/video/')
  const bv = extractBvids(selected.url)[0]
  if (!bv) return false
  const page = bilibiliPage(selected.url)
  if (bv === extractBvids(base.url)[0]) return page === episode
  return page === 1 || page === episode
}

const partial = /抽帧|关键帧|未看完|没看完|未完整|未能播放|未能观看|仅(?:有|凭|依据|根据|参考)?(?:字幕|简介|封面|元数据)|只看了片段/u
function report(item: Item, task: Task, episode: number | undefined, now: number, offset = 480): Outcome {
  const watched = Date.parse(item.watchedAt ?? '')
  if (item.status !== 'watched' || !(watched >= Math.max(task.createdAt, task.dueAt) && watched <= now)) return incomplete()
  // This envelope is written by readBiliItem/watchDouyin only for a completed video-timeline.
  const match = /^【全程分段分析 · ([1-9]\d*) 段 · ([1-9]\d*) 秒 · (?:含音轨|音轨不完整)(?: · (?:部分)?字幕辅助)?】([\s\S]+)$/u.exec(item.summary ?? '')
  if (!match || Number(match[2]) > 7200 || Number(match[1]) > 7200) return incomplete()
  const title = item.resolvedTitle?.trim() ?? ''
  const summary = match[3]!.trim()
  if (!title || !/[\p{L}]/u.test(summary) || partial.test(summary) || !safe(title) || !safe(summary)) return incomplete()
  if (episode && numbers(title).some(n => n !== episode)) return noEpisode()
  const tight = (s: string) => s.normalize('NFKC').replace(/[\s\p{C}]/gu, '')
  const content = tight(title + ' ' + summary)
  if ([task.route, task.source, task.deliveryKey, task.persona, task.id].map(tight).some(key =>
    key.length >= 3 && content.includes(key))) return incomplete()
  const site = item.platform === 'bilibili' ? 'B站' : '抖音'
  const which = episode ? '第' + (episode >= 1000 ? String(episode).replace(/\d/gu, d => '零一二三四五六七八九'[Number(d)]!) : episode) + '集' : ''
  const name = title.replace(/\s+/gu, ' ').replace(/[《》]/gu, '').slice(0, 70)
  const detail = summary.replace(/\s+/gu, ' ')
  const excerpt = detail.length > 230 ? detail.slice(0, 229).replace(/[\uD800-\uDBFF]$/u, '') + '…' : detail
  const local = new Date(watched + (Number.isInteger(offset) && Math.abs(offset) <= 840 ? offset : 480) * 60_000)
  const stamp = (local.getUTCMonth() + 1) + '月' + local.getUTCDate() + '日 ' + local.toISOString().slice(11, 16)
  const minutes = Number(match[2]) < 60 ? '不足1分钟' : '约' + Math.round(Number(match[2]) / 60) + '分钟'
  return {
    state: 'ready',
    evidence: site + which + ' · 全程分段分析 · ' + minutes + ' · ' + stamp,
    result: '《' + name + '》' + (numbers(title).length ? '' : which) + '我看完了。' + excerpt,
  }
}

/** Uses the host's owner-scoped queue and continuous player. No browsing, account operations or delivery here. */
export function createCommitmentVideo(ports: CommitmentVideoPorts) {
  const { queue } = ports
  const active = new Set<string>()
  return async (task: Task, signal: AbortSignal): Promise<Outcome> => {
    const identity = task.persona
    const allowed = () => !signal.aborted && !!identity && task.kind === 'video' && task.status === 'running' &&
      ports.identity() === identity && ports.allowed(task)
    let lock: string | undefined
    try {
      if (!allowed()) return unavailable()
      if (ports.now() < task.dueAt) return waiting('尚未到约定的观看时间')
      const labels = numbers(task.title)
      if (task.target && !task.target.includes('://')) labels.push(...numbers(task.target))
      const episode = task.episode ?? labels[0]
      if (episode !== undefined && (!Number.isSafeInteger(episode) || episode < 1 || episode > 9999 ||
        labels.some(n => n !== episode))) return noEpisode()
      const found = locate(task, queue, identity, episode)
      if (!found) return missing()
      let link = found.link
      let item = found.item ?? queue.latestVideo(identity, link.key)
      // Directory responses identify the target. Only a fresh read of the queue proves its state.
      const current = (row: Item) => {
        const stored = fromRow(queue.get(row.queueId), identity)
        if (stored?.link.key === link.key) return { ...stored.item, url: stored.link.url }
      }
      if (episode && !(link.platform === 'bilibili' && episode > 1 && bilibiliPage(link.url) === episode)) {
        if (item) {
          item = current(item)
          if (!item || restricted(item)) return waiting('原视频已变更或有访问限制，请核实后再试')
          const selected = await ports.episode(item, episode, signal)
          if (!allowed()) return unavailable()
          if (!current(item)) return missing()
          const target = fromRow(selected, identity)
          if (!target || !matchesEpisode(link, target.link, episode)) return noEpisode()
          link = target.link
          item = target.item
        } else {
          const url = await ports.resolveEpisode?.(link.url, episode, signal)
          if (!allowed()) return unavailable()
          const selected = url && linkOf(url)
          if (!selected || !matchesEpisode(link, selected, episode)) return noEpisode()
          link = selected
          item = queue.latestVideo(identity, link.key)
        }
      }
      if (!allowed()) return unavailable()
      if (item) {
        item = current(item)
        if (!item || restricted(item)) return waiting('目标视频已移除或有访问限制')
        if (episode && numbers(item.resolvedTitle || item.titleHint || '').some(n => n !== episode)) return noEpisode()
      }
      if (item?.status === 'watching') return waiting('目标视频正在播放，等待完整观看记录')
      if (item?.status === 'watched' && Date.parse(item.watchedAt ?? '') >= Math.max(task.createdAt, task.dueAt))
        return report(item, task, episode, ports.now(), ports.offsetMinutes)
      const key = JSON.stringify([identity, link.key])
      if (active.has(key)) return waiting('该视频正在处理')
      active.add(key)
      lock = key
      // A historical watch cannot fulfil a later promise to watch. Obtain a fresh row for this same video.
      if (!item || item.status === 'watched') {
        const queued = queue.enqueue({ identity, url: link.url, source: 'chat', nowMs: ports.now() })
        item = queued && current(queued)
      }
      if (!item || !allowed()) return missing()
      const playback = await ports.watch(item, signal)
      if (!allowed()) return unavailable()
      const stored = current(item)
      if (!stored) return missing()
      if (restricted(stored) || terminalVideoFailure(playback.reason ?? '')) return waiting('视频有访问或内容限制，请先核实权限')
      if (!playback.ok || partial.test(playback.modeLabel ?? '')) return incomplete()
      return report(stored, task, episode, ports.now(), ports.offsetMinutes)
    } catch {
      return signal.aborted ? unavailable() : { state: 'failed', reason: '视频目录或播放服务异常，未确认观看完成' }
    } finally {
      if (lock) active.delete(lock)
    }
  }
}
