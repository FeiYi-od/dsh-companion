import { createHash } from 'node:crypto'
import type { ProactiveCandidate } from './policy.ts'

export type OwnerEvidence = { text: string; kind: 'chat' | 'interest'; at: number }
const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
const generic = new Set(('今天 昨天 明天 最近 之前 刚刚 刚才 现在 以后 一直 有点 这个 那个 这些 这样 这种 那种 什么 怎么 ' +
  '为什么 如何 发现 首次 研究 真的 比较 不错 好看 可以 觉得 喜欢 感兴趣 有意思 希望 想要 看看 看过 看到 看了 知道 了解 ' +
  '分享 讨论 推荐 内容 话题 视频 文章 小说 新闻 资讯 日常 生活 最新 更新 故事 系列 一起 自己 我们 你们 他们 帮我 ' +
  '知乎 抖音 贴吧 小黑盒 哔哩 站上 网站 时候 事情 一个 一些 一下 还有 有没有 需要 问题 感觉 特别 非常 其实 如果 ' +
  '然后 因为 所以 但是 可能 这么 那么 不是 就是 还是 应该 进行 开始 已经 确实 终于 朋友 老师 主人 晚上 早上 ' +
  'the and with this that about how why what for you your new from like love have really more').split(' '))
const negative = /不(?:再|太|是很|怎么|大|那么)?(?:喜欢|爱看|想(?:再)?(?:看|听|聊)|感兴趣|关注)|没(?:有)?兴趣|无感|讨厌|反感|屏蔽|(?:别|不要|不用|不必)(?:再|继续|给我|跟我|向我|总|老)*(?:发|聊|推|看|分享|提|讲|说)|不感冒|看腻|烦死|dislike|hate|not interested/iu
export const declinesShare = (text: string) => negative.test(text)
const preference = /喜欢|爱好|爱看|感兴趣|想(?:再|继续)?(?:看|了解|学|聊|听)|在追|沉迷|热衷|关注|研究了|favorite|interested in|\b(?:love|like)\b/iu
const normalize = (s: string) => s.normalize('NFKC').toLowerCase().replace(/https?:\/\/\S+|\[CQ:[^\]]*\]/giu, ' ')
const compact = (s: string) => normalize(s).replace(/[^\p{L}\p{N}]/gu, '')
function words(text: string) {
  const terms = new Set<string>()
  let singles = ''
  for (const { segment, isWordLike } of segmenter.segment(normalize(text))) {
    // ICU sometimes splits names (热液口、小鸟) into a run of single characters.
    if (/^[\p{Script=Han}]$/u.test(segment) && !/[一的了我是你他它她在与有就对和也很还都想去让看说把从给吗呀呢吧]/u.test(segment)) {
      singles += segment
      if (singles.length >= 2 && !generic.has(singles.slice(-2))) terms.add(singles.slice(-2))
      if (singles.length >= 3) terms.add(singles.slice(-3))
    } else singles = ''
    if (isWordLike && segment.length >= 2 && /\p{L}/u.test(segment) && !generic.has(segment)) terms.add(segment)
  }
  return terms
}

export function groundedShare(body: string, material: string) {
  const source = normalize(material)
  return [...words(body)].some(term => source.includes(term))
}

/** Only the title/material can match. Notes, knowledge snippets, channel and the bot's interests are not evidence. */
export function ownerTopics(evidence: readonly OwnerEvidence[]) {
  const positive = new Map<string, { weight: number; count: number }>()
  const rejected = new Map<string, number>()
  const reopened = new Map<string, number>()
  for (const row of evidence) {
    for (const part of row.text.slice(0, 320).split(/[。；！？!?\n]|但是|不过|反而|[，,]\s*(?=(?:我|但|也|更)*(?:别|不|喜欢|想|讨厌))/u)) {
      if (/(?:你|他|她|朋友|同事|别人|家人)(?:们|也|很|最近)*(?:喜欢|想看|在追|爱看|感兴趣)/u.test(part)) continue
      const deny = declinesShare(part)
      const strong = row.kind === 'interest' || preference.test(part)
      for (const word of words(part)) {
        if (deny) {
          rejected.set(word, Math.max(rejected.get(word) ?? -Infinity, row.at))
          continue
        }
        // A later explicit owner request may reopen a topic. Likes and passive mentions cannot.
        if (row.kind === 'chat' && strong) reopened.set(word, Math.max(reopened.get(word) ?? -Infinity, row.at))
        const prev = positive.get(word)
        positive.set(word, { weight: Math.max(strong ? 3 : 1, prev?.weight ?? 0), count: (prev?.count ?? 0) + 1 })
      }
    }
  }
  return (candidate: Parameters<typeof shareTitle>[0]) => {
    const title = shareTitle(candidate)
    const terms = words(title)
    const hits: string[] = []
    let weight = 0
    for (const word of terms) {
      const rejectedAt = rejected.get(word)
      if (rejectedAt !== undefined && rejectedAt >= (reopened.get(word) ?? -Infinity))
        return { reason: '主人表示过不感兴趣', rank: 0, hits: [], veto: true }
      const found = positive.get(word)
      if (!found) continue
      hits.push(word)
      weight = Math.max(weight, found.weight, found.count >= 2 ? 2 : 0, word.length >= 3 ? 2 : 0)
    }
    if (weight < 2 && hits.length < 2) return { reason: '缺少明确的主人兴趣或私聊话题', rank: 0, hits: [] }
    return { reason: weight === 3 ? '匹配主人明确兴趣' : '匹配主人聊过的话题',
      rank: weight + Math.min(0.5, hits.length * 0.1), hits }
  }
}

export const shareTitle = (entry: Pick<ProactiveCandidate, 'materialText' | 'discoveryText' | 'shareMeta'>) =>
  (entry.shareMeta?.title || entry.materialText || entry.discoveryText || '').trim().slice(0, 180)
export const digest = (text: string) => createHash('sha256').update(text).digest('hex')

/** Stored fingerprints contain neither raw chat nor the matched preference. */
export function sharePrint(key: string, title: string, hits: readonly string[], body = '', publicLink?: string) {
  const grams = (value: string) => {
    const s = compact(value).slice(0, 150)
    if (s.length === 1) return [digest(s).slice(0, 12)]
    return [...new Set(Array.from({ length: s.length - 1 }, (_, i) => digest(s.slice(i, i + 2)).slice(0, 12)))]
  }
  // Numbered episodes often share almost the entire title. The number only disambiguates
  // similar titles; neither a new episode nor a follow-up may repeat a link or a message.
  const episode = compact(title).match(/第([零〇一二三四五六七八九十百千两\d]+)(?:集|话|期|章|回|部|季|篇|段)|(?:episode|ep|part|s\d+e)(\d+)/u)
  return {
    ...(episode ? { episode: digest(episode[1] ?? episode[2]!) } : {}),
    ...(publicLink ? { link: digest(publicLink) } : {}),
    key: digest(key.replace(/discovery:\d{4}-\d\d-\d\d:/u, 'discovery:')),
    topics: hits.map(digest), title: grams(title), body: grams(body),
  }
}
export type SharePrint = ReturnType<typeof sharePrint>
function similar(a: string[], b: string[]) {
  if (!a.length || !b.length) return false
  const right = new Set(b)
  const count = a.filter(x => right.has(x)).length
  return count * 2 >= (a.length + b.length) * 0.62 || (count >= 5 && count >= Math.min(a.length, b.length) * 0.83)
}
export function duplicateShare(a: SharePrint, b: SharePrint) {
  const distinctEpisodes = a.episode && b.episode && a.episode !== b.episode
  return a.key === b.key || (a.link !== undefined && a.link === b.link) ||
    similar(a.body, b.body) || (!distinctEpisodes && similar(a.title, b.title))
}
