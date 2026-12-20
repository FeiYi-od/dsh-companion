/**
 * 表情包自动收录（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「自己看到（各个平台）就收录，然后打上标注，需要发的时候读文字标注来选表情包」
 *
 * ## 流程
 *
 * ```
 * 入站消息带图
 *   ↓ 抠 raw.message[] 里的 image 段
 * 拿 url（NapCat/SnowLuma 的地址有 LRU，必须立刻下）
 *   ↓ 下载 + 限尺寸 + 去重
 * 判情绪（从同一条消息的文字 + 图的位置推）
 *   ↓
 * 存进 sticker 库，addedBy: 'bot'
 * ```
 *
 * ## 为什么要"立刻下"
 *
 * `segment.ts` 的注释写得很清楚：
 * > `url` / `path` 故意不进 media —— 它们是临时地址（NapCat LRU 会过期），
 * > 只在 raw 里留着。
 *
 * 所以**不能事后补**。消息到达的那一瞬间不下载，图就没了。
 *
 * ## 标注怎么做
 *
 * 两档：
 * ```
 * 规则档（默认）  从消息文字里找情绪词 → 打 tag
 * 模型档（可选）  调模型判断，准但慢且贵
 * ```
 *
 * 先做规则档 —— 大部分表情包是跟着"哈哈哈""笑死""呜呜"这类话发的，
 * 规则能覆盖七八成。留 `labelWithModel` 的接口给以后。
 *
 * ## 什么图不该收
 *
 * ```
 * 太大（> 2MB）     可能是照片不是表情
 * 太小（< 1KB）     可能是占位图
 * 重复（同 hash）    已经收过
 * 每天超上限        防刷屏
 * ```
 */

import { createHash } from 'node:crypto'

import { extractMedia } from '../../channels/onebot11/inbound.ts'
import { detectImageMime, isSafePublicHttpUrl } from './sticker-downloader.ts'
import type { StickerEmotion, StickerStore } from './sticker-store.ts'

/** 收录结果。 */
export type CaptureOutcome =
  | { readonly kind: 'captured'; readonly stickerId: string; readonly emotion: StickerEmotion; readonly tags: readonly string[] }
  | { readonly kind: 'skipped'; readonly reason: string }

/** 从消息 raw 里抠出来的图片引用。 */
export interface ImageRef {
  /** 仅从 HTTP(S) 地址下载，不读取消息里的本地路径。 */
  readonly url?: string
  readonly file?: string
  readonly sizeBytes?: number
  readonly summary?: string
}

/**
 * 接受 OneBot 事件、段数组和 SnowLuma 的 CQ 字符串。mface 交给原生表情通道。
 */
export function extractImages(raw: unknown): readonly ImageRef[] {
  if (typeof raw !== 'object' || raw === null) return []
  const record = raw as Record<string, unknown>
  const message = Array.isArray(raw) ? raw : record['message']
  if (!Array.isArray(message)) {
    // CQ 文本可能由对话者拼出。复用入站解析器解码，只采纳 QQ 图片域名。
    const images: ImageRef[] = []
    for (const media of extractMedia({ message, raw_message: record['raw_message'] })) {
      if (media.kind !== 'image' || !media.url) continue
      const safe = isSafePublicHttpUrl(media.url)
      if (safe.ok && !safe.url.port && /(?:^|\.)(?:qpic\.cn|qq\.com|gtimg\.cn)$/iu.test(safe.url.hostname)) {
        images.push({ url: media.url })
      }
    }
    return images
  }

  const out: ImageRef[] = []
  for (const segment of message) {
    if (typeof segment !== 'object' || segment === null) continue
    const seg = segment as Record<string, unknown>
    if (seg['type'] !== 'image') continue
    const data = seg['data']
    if (typeof data !== 'object' || data === null) continue
    const d = data as Record<string, unknown>

    const url = typeof d['url'] === 'string' && isSafePublicHttpUrl(d['url']).ok ? d['url'] : undefined
    const file = typeof d['file'] === 'string' ? d['file'] : undefined
    const rawSize = d['file_size']
    const size = typeof rawSize === 'number' ? rawSize :
      typeof rawSize === 'string' && /^\d+$/u.test(rawSize) ? Number(rawSize) : undefined
    const summary = typeof d['summary'] === 'string' ? d['summary'].trim().slice(0, 80) : ''

    if (url !== undefined || file !== undefined) {
      out.push({
        ...(url === undefined ? {} : { url }),
        ...(file === undefined ? {} : { file }),
        ...(size === undefined ? {} : { sizeBytes: size }),
        ...(summary ? { summary } : {}),
      })
    }
  }
  return out
}

/** 情绪关键词 → 情绪。顺序有意义：先匹配更具体的。 */
const EMOTION_KEYWORDS: readonly (readonly [StickerEmotion, readonly string[]])[] = [
  ['love', ['爱你', '喜欢', '亲亲', '抱抱', '想你了', 'heart', 'love']],
  ['angry', ['生气', '气死', '烦', '滚', '讨厌', '怒', 'angry', 'mad']],
  ['sad', ['不开心', '难过', '哭', '呜呜', '伤心', '委屈', '泪', 'sad', 'cry']],
  ['shy', ['害羞', '不好意思', '脸红', '羞', 'shy', 'blush']],
  ['confused', ['困惑', '疑惑', '不懂', '什么鬼', 'confused', 'huh']],
  ['tired', ['累', '困', '睡', '躺', '疲', 'tired', 'sleepy']],
  ['surprised', ['惊', '居然', '竟然', '卧槽', '天啊', 'surprised', 'wow']],
  ['smug', ['得意', '嚣张', '哼', 'smug', 'hehe']],
  ['think', ['想想', '思考', '嗯…', 'think', 'hmm']],
  ['happy', ['哈哈', '笑死', '开心', '好耶', '嘻', 'happy', 'lol', 'hhh']],
]

/**
 * 从一段文字猜情绪。
 *
 * 返回 `undefined` 表示猜不出 —— 那就不收，宁缺毋滥。
 * 硬塞一个 `happy` 会让库越来越脏，最后按标注选图就不准了。
 */
export function guessEmotion(text: string): { emotion: StickerEmotion; matched: string } | undefined {
  const lowered = text.toLowerCase()
  for (const [emotion, keywords] of EMOTION_KEYWORDS) {
    if (emotion === 'love' && /(?:不|不想|不要|(?<!特)别|拒绝)(?:爱你|喜欢|亲亲|抱抱|想你)/u.test(lowered)) continue
    for (const keyword of keywords) {
      if (lowered.includes(keyword.toLowerCase())) {
        return { emotion, matched: keyword }
      }
    }
  }
  return undefined
}

/**
 * 从文字里抽几个可读标签。
 *
 * 只抽"像表情标注"的短词 —— 整句话当标签没有检索价值。
 */
export function guessTags(text: string, matched: string): string[] {
  const tags: string[] = []
  if (matched.length > 0) tags.push(matched)

  /* 抓连续的汉字/字母片段，长度 2-6 的才算标签 */
  const chunks = text.match(/[\u4e00-\u9fa5A-Za-z]{2,6}/g) ?? []
  for (const chunk of chunks) {
    if (tags.length >= 4) break
    if (!tags.includes(chunk)) tags.push(chunk)
  }
  return tags.slice(0, 4)
}

/** 尺寸与数量限制。 */
export const MAX_STICKER_BYTES = 2 * 1024 * 1024
export const MIN_STICKER_BYTES = 1024
export const DAILY_CAPTURE_LIMIT = 30

/** 收录器的依赖（便于测试注入）。 */
export interface CaptureDeps {
  readonly store: StickerStore
  /** 下载图片。返回 `undefined` 表示失败。 */
  readonly download: (url: string) => Promise<Uint8Array | undefined>
  readonly now?: () => Date
}

/** 内存里的去重集合 + 日计数（重启后重置 —— 够用）。 */
interface CaptureState {
  readonly hashes: Set<string>
  day: string
  count: number
}

const state: CaptureState = { hashes: new Set(), day: '', count: 0 }

/** 重置内部状态（测试用）。 */
export function resetCaptureState(): void {
  state.hashes.clear()
  state.day = ''
  state.count = 0
}

/**
 * 试着收一张图。
 *
 * 不做副作用之外的事：判不出情绪就 `skipped`，不硬塞。
 */
export async function captureImage(
  deps: CaptureDeps,
  input: {
    readonly image: ImageRef
    /** 同一条消息的文字（用来判情绪）。 */
    readonly contextText: string
  },
): Promise<CaptureOutcome> {
  const now = deps.now?.() ?? new Date()
  const today = now.toISOString().slice(0, 10)

  /* 日计数 */
  if (state.day !== today) {
    state.day = today
    state.count = 0
  }
  if (state.count >= DAILY_CAPTURE_LIMIT) {
    return { kind: 'skipped', reason: `今天已经收了 ${String(DAILY_CAPTURE_LIMIT)} 张，够了` }
  }

  /* 尺寸预判（NapCat 常给 file_size，省一次下载） */
  if (input.image.sizeBytes !== undefined) {
    if (input.image.sizeBytes > MAX_STICKER_BYTES) {
      return { kind: 'skipped', reason: `太大（${String(Math.round(input.image.sizeBytes / 1024))}KB）` }
    }
    if (input.image.sizeBytes < MIN_STICKER_BYTES) {
      return { kind: 'skipped', reason: '太小，可能是占位图' }
    }
  }

  /* 判情绪：判不出就不收 */
  const textGuess = guessEmotion(input.contextText)
  const context = textGuess ? input.contextText : input.image.summary ?? ''
  const guess = textGuess ?? guessEmotion(context)
  if (guess === undefined) {
    return { kind: 'skipped', reason: '看不出这张图什么情绪' }
  }

  const url = input.image.url
  if (url === undefined) {
    return { kind: 'skipped', reason: '没有可下载的地址' }
  }

  const data = await deps.download(url)
  if (data === undefined) return { kind: 'skipped', reason: '下载失败' }
  if (data.byteLength > MAX_STICKER_BYTES) return { kind: 'skipped', reason: '下载后超过 2MB' }
  if (data.byteLength < MIN_STICKER_BYTES) return { kind: 'skipped', reason: '下载后太小' }
  const detected = detectImageMime(data)
  if (!detected) return { kind: 'skipped', reason: '无法识别图片格式' }
  // 并发下载完成时额度可能已经被其他消息用掉。
  if (state.count >= DAILY_CAPTURE_LIMIT) return { kind: 'skipped', reason: '今天收录已达上限' }

  /* 去重：按内容 hash */
  const hash = createHash('sha1').update(data).digest('hex')
  if (state.hashes.has(hash)) return { kind: 'skipped', reason: '已经收过这张了' }

  const tags = guessTags(context, guess.matched)
  try {
    const record = deps.store.add({
      data,
      ext: detected.ext,
      emotion: guess.emotion,
      tags,
      source: 'bot',
      addedBy: 'bot',
      note: `在「${context.slice(0, 30)}」的时候收的`,
    })
    state.hashes.add(hash)
    state.count += 1
    return { kind: 'captured', stickerId: record.stickerId, emotion: record.emotion, tags: record.tags }
  } catch (error: unknown) {
    return { kind: 'skipped', reason: error instanceof Error ? error.message : '入库失败' }
  }
}

/**
 * 从一条入站消息里收所有图。
 *
 * 一条消息可能带多张，但**只收第一张** —— 表情包场景里多图通常是一组
 * 图片消息，全收会让库迅速膨胀且都是同情绪的重复。
 */
export async function captureFromMessage(
  deps: CaptureDeps,
  raw: unknown,
  text: string,
): Promise<CaptureOutcome | undefined> {
  const images = extractImages(raw)
  const first = images[0]
  if (first === undefined) return undefined
  return captureImage(deps, { image: first, contextText: text })
}
