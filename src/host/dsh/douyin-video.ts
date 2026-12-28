import type { WatchQueueItem } from './shared-link-inbox.ts'

export function douyinVideoTarget(value: string): string | undefined {
  let url: URL
  try { url = new URL(value) } catch { return undefined }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return undefined
  if (url.hostname === 'v.douyin.com' && /^\/[\w-]{3,100}\/?$/u.test(url.pathname)) {
    return url.origin + url.pathname
  }
  if (!['www.douyin.com', 'douyin.com', 'm.douyin.com', 'www.iesdouyin.com'].includes(url.hostname)) return undefined
  const direct = /^\/(?:share\/)?video\/(\d{6,24})\/?$/u.exec(url.pathname)?.[1]
  const modal = url.searchParams.get('modal_id')
  if (direct && modal && direct !== modal) return undefined
  const id = direct ?? modal
  return id && /^\d{6,24}$/u.test(id) ? 'https://www.douyin.com/video/' + id : undefined
}

/** Listing/search links are untrusted. A modal on a login or verification URL is not a video. */
export function douyinBrowseTarget(value: string): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return
  let url: URL
  try { url = new URL(value) } catch { return }
  if (url.hostname === 'so.douyin.com') {
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.pathname !== '/video/detail') return
    const ids = url.searchParams.getAll('aweme_id')
    if (ids.length !== 1 || !/^\d{6,24}$/u.test(ids[0]!) || url.searchParams.has('modal_id')) return
    return 'https://www.douyin.com/video/' + ids[0]
  }
  const target = douyinVideoTarget(value)
  if (!target) return
  const modal = url.searchParams.getAll('modal_id')
  if (modal.length > 1 || (modal.length && !/^\d{6,24}$/u.test(modal[0]!))) return
  if (url.hostname === 'v.douyin.com') return modal.length ? undefined : target
  if (/^\/(?:share\/)?video\/\d{6,24}\/?$/u.test(url.pathname)) return target
  if (url.hostname === 'www.douyin.com' && /^\/(?:(?:discover|hot|jingxuan|recommend|search|user|channel)(?:\/[^/]+)?\/?)?$/u.test(url.pathname)) return target
  return
}

export interface DouyinFrames {
  readonly title: string
  readonly url: string
  readonly bytes: Uint8Array
  readonly seconds: number
  readonly times: readonly number[]
}

export interface DouyinCaption { readonly url: string; readonly text: string }
export type DouyinRead = ({ ok: true; frames: DouyinFrames } | { ok: false; reason: string }) & { caption?: DouyinCaption }

// Serialized into the public detail page. Never fall back to document.title, page text or comments.
export function visibleDouyinCaption(path: string): string | undefined {
  if (location.pathname !== path || location.origin !== 'https://www.douyin.com' || !/^\/video\/\d{6,24}\/?$/u.test(path)) return
  const selector = '[data-e2e="video-desc"], [data-e2e="aweme-desc"], [data-e2e="feed-video-desc"], [data-e2e="detail-video-desc"], h1'
  const captions = new Set<string>()
  const headings = new Set<string>()
  for (const node of document.querySelectorAll<HTMLElement>(selector)) {
    if (node.closest('aside, header, nav, [role=dialog], [data-e2e*="comment"], [data-e2e="aweme-relate"], [data-e2e="aweme-mix"]')) continue
    const owner = node.closest('[data-aweme-id]')?.getAttribute('data-aweme-id')
    if (owner && owner !== path.split('/')[2]) continue
    const rect = node.getBoundingClientRect()
    if (!rect.width || !rect.height || rect.bottom <= 0 || rect.top >= innerHeight ||
        rect.right <= 0 || rect.left >= innerWidth || getComputedStyle(node).visibility !== 'visible' || getComputedStyle(node).opacity === '0') continue
    const text = node.innerText.replace(/\s+/gu, ' ').trim()
    // The standalone page can put the post itself in h1. A short title is not a caption.
    if (node.tagName === 'H1') {
      if (text.length >= 30 && /[，。！？；,!?]/u.test(text)) headings.add(text.slice(0, 480))
    } else if (text) captions.add(text.slice(0, 480))
  }
  if (captions.size === 1) return captions.values().next().value
  if (!captions.size && headings.size === 1) return headings.values().next().value
}

// Runs inside an isolated, logged-out, read-only page. Only the visible main player is eligible.
// Never submit the surrounding page, comments, recommendations or the sender's message to a model.
export async function samplePublicPlayer(input: string | { path: string; preview: true }) {
  const preview = typeof input !== 'string'
  const expectedPath = preview ? input.path : input
  const wait = (delay: number) => new Promise<void>(resolve => setTimeout(resolve, delay))
  const find = () => {
    const selector = preview ? '[data-e2e="player-container"] video, [data-e2e="feed-active-video"] video, .xgplayer video' :
      '[data-e2e="player-container"] video'
    const eligible = [...document.querySelectorAll<HTMLVideoElement>(selector)].filter(v => {
      if (v.clientWidth < 120 || v.clientHeight < 100 || v.readyState < 2 || !v.videoWidth || !v.videoHeight ||
          !Number.isFinite(v.duration) || v.duration < 1 || v.mediaKeys) return false
      if (!preview) return true
      if (v.closest('aside, [role=dialog], [data-e2e*="comment"], [data-e2e="aweme-relate"]')) return false
      const owner = v.closest('[data-aweme-id]')?.getAttribute('data-aweme-id')
      if (owner && owner !== expectedPath.split('/')[2]) return false
      const rect = v.getBoundingClientRect()
      return rect.top < innerHeight && rect.bottom > 0 && rect.left < innerWidth && rect.right > 0 &&
        getComputedStyle(v).visibility === 'visible' && getComputedStyle(v).opacity !== '0'
    })
    return preview && eligible.length !== 1 ? undefined : eligible[0]
  }
  let video = find()
  for (let n = 0; !video && n < 36; n++) {
    if (location.pathname !== expectedPath) return undefined
    await wait(250)
    video = find()
  }
  const title = (document.querySelector('h1')?.textContent || document.title).trim().slice(0, 180)
  if (!video || !title || /安全验证|访问受限|登录后观看|视频已删除/u.test(title)) return undefined
  const duration = video.duration
  const source = video.currentSrc
  video.pause()
  const canvas = document.createElement('canvas')
  const portrait = video.videoHeight > video.videoWidth
  const cols = preview ? 2 : portrait ? 4 : 3
  const rows = preview ? 2 : portrait ? 3 : 4
  const scale = Math.min(1, (preview ? 960 : 1536) / (video.videoWidth * cols), (preview ? 1080 : 1752) / (video.videoHeight * rows))
  const width = Math.floor(video.videoWidth * scale)
  const height = Math.floor(video.videoHeight * scale)
  if (width < 64 || height < 64) return undefined
  canvas.width = width * cols
  canvas.height = (height + 22) * rows
  const ctx = canvas.getContext('2d')
  if (!ctx) return undefined
  ctx.fillStyle = '#15171a'
  ctx.fillRect(0, 0, canvas.width, canvas.height)
  ctx.fillStyle = '#fff'
  ctx.font = '15px sans-serif'
  const times: number[] = []
  const count = Math.min(cols * rows, Math.max(3, Math.floor(duration)))
  const end = Date.now() + (preview ? 9000 : 17_000)
  for (let i = 0; i < count && Date.now() < end; i++) {
    const goal = duration * (i + 0.5) / count
    video.currentTime = goal
    for (let j = 0; j < 36 && (video.seeking || video.readyState < 2); j++) await wait(65)
    if (!video.isConnected || source !== video.currentSrc || video.mediaKeys ||
      location.pathname !== expectedPath || Math.abs(video.duration-duration)>0.25) return undefined
    if (video.seeking || video.readyState < 2 || Math.abs(video.currentTime - goal) > 0.5) continue
    const x = times.length % cols * width
    const y = Math.floor(times.length / cols) * (height + 22)
    ctx.drawImage(video, x, y, width, height)
    ctx.fillText(video.currentTime.toFixed(1) + ' s', x + 5, y + height + 16)
    times.push(Math.round(video.currentTime * 100) / 100)
  }
  if (times.length < 3) return undefined
  return { title, seconds: duration, times, jpeg: canvas.toDataURL('image/jpeg', 0.85) }
}

export function validateSamples(url: string, data: Awaited<ReturnType<typeof samplePublicPlayer>>): DouyinFrames | undefined {
  const canonical = douyinVideoTarget(url)
  if (!canonical?.startsWith('https://www.douyin.com/video/') || !data || typeof data.title !== 'string' ||
    !data.title.trim() || data.title.length > 180 || !Number.isFinite(data.seconds) || data.seconds < 1 ||
    !Array.isArray(data.times) || data.times.length < 3 || data.times.length > 12 ||
    !data.times.every((t, i) => Number.isFinite(t) && t >= 0 && t <= data.seconds && (!i || t > data.times[i - 1]!)) ||
    typeof data.jpeg !== 'string' || data.jpeg.length > 5_500_000 || !data.jpeg.startsWith('data:image/jpeg;base64,')) return undefined
  const bytes = Buffer.from(data.jpeg.slice('data:image/jpeg;base64,'.length), 'base64')
  if (bytes.length < 128 || bytes[0] !== 255 || bytes[1] !== 216 || bytes[2] !== 255) return undefined
  return { title: data.title, url: canonical, bytes, seconds: data.seconds, times: data.times }
}

export function findDouyinShare(items: readonly WatchQueueItem[], keyword: string) {
  const term = keyword.trim().toLowerCase()
  if (!term) return undefined
  const candidates = items.filter(item => item.platform === 'douyin' &&
    (term === '最近' || [item.resolvedTitle, item.titleHint, item.senderNote].some(s => s?.toLowerCase().includes(term))))
  if (term !== '最近' && new Set(candidates.map(c => c.canonicalKey)).size > 1) return undefined
  return candidates.sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0]
}
