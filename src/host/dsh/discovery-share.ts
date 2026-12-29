import { createHash } from 'node:crypto'
import type { ProactiveCandidate } from '../../core/proactive/policy.ts'
import { contentShareValue, type ShareKind } from '../../core/proactive/sharing-score.ts'

const FRESH_FOR_MS = 3 * 3_600_000

export interface DiscoveryShare {
  readonly dateKey: string
  readonly atIso: string
  readonly title: string
  readonly url: string
  readonly source: string
  readonly kind?: Exclude<ShareKind, 'life' | 'greeting'>
  readonly summary?: string | undefined
  readonly fromOwnerLink?: boolean | undefined
  readonly ownerNote?: string | undefined
  readonly keyPoints?: readonly string[] | undefined
  readonly relatedKnowledge?: readonly string[] | undefined
}

type Target = Required<Pick<ProactiveCandidate, 'contactId' | 'conversationId' | 'platform'>>

/** Rebuild a canonical public video URL. Model text, query tokens and redirect URLs never enter this field. */
export function publicVideoLink(raw: string): string | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  if (/^(?:www\.|m\.)?bilibili\.com$/u.test(url.hostname)) {
    const id = /^\/video\/(BV[a-zA-Z0-9]{10}|av\d{1,16})\/?$/u.exec(url.pathname)?.[1]
    const part = url.searchParams.get('p')
    if (id) return 'https://www.bilibili.com/video/' + id + (part && /^[1-9]\d{0,3}$/u.test(part) ? '?p=' + part : '')
  }
  if (/^(?:www\.)?douyin\.com$/u.test(url.hostname)) {
    const id = /^\/video\/(\d{12,23})\/?$/u.exec(url.pathname)?.[1]
    if (id) return 'https://www.douyin.com/video/' + id
  }
  return
}

/** Stable across role days. The queue still keeps the date on each individual opportunity. */
export function discoveryLinkId(raw: string): string | undefined {
  let url: URL
  try { url = new URL(raw) } catch { return undefined }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|spm_id_from|spm|vd_source|share_source|share_medium|share_plat|from|ref)$/iu.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  return createHash('sha256').update(url.hostname.replace(/^www\./u, '') +
    url.pathname.replace(/\/$/u, '') + url.search).digest('hex').slice(0, 24)
}

export function discoveryShareCandidate(discovery: DiscoveryShare, target: Target, nowMs: number,
  sharingDesire = 0.58, mode: 'standalone' | 'chat' | 'daily' = 'standalone'): ProactiveCandidate | undefined {
  const createdAtMs = Date.parse(discovery.atIso)
  const expiresAtMs = createdAtMs + (mode !== 'standalone' ? 24 * 3_600_000 : FRESH_FOR_MS)
  if (!Number.isFinite(createdAtMs) || nowMs < createdAtMs || nowMs >= expiresAtMs) return undefined

  const line = (value: string, limit: number) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, limit)
  const title = line(discovery.title, 180)
  if (title === '') return undefined
  const itemKey = discoveryLinkId(discovery.url)
  const publicLink = discovery.fromOwnerLink ? undefined : publicVideoLink(discovery.url)
  if (!itemKey) return undefined
  const materialId = 'discovery:' + discovery.dateKey + ':' + itemKey
  const source = line(discovery.source, 70)
  const summary = line(discovery.summary ?? '', 280)
  const ownerNote = line(discovery.ownerNote ?? '', 180)
  const keyPoints = (discovery.keyPoints ?? [])
    .map((item) => line(item, 120))
    .filter((item) => item.length > 0)
    .slice(0, 5)
  const relatedKnowledge = (discovery.relatedKnowledge ?? [])
    .map((item) => line(item, 140))
    .filter((item) => item.length > 0)
    .slice(0, 4)

  const summaryForScore = summary || keyPoints.join('；').slice(0, 280)
  const dailyDiscovery = mode==='daily' && !discovery.fromOwnerLink &&
    summaryForScore.replace(title,'').replace(/[\s\p{P}]/gu,'').length>=20 &&
    !/无法获取|请求失败|未能读取|仅标题|需要登录|访问受限|摘要失败|未能观看|暂不可用/u.test(summaryForScore)
  if (mode==='daily' && !dailyDiscovery && nowMs-createdAtMs>=FRESH_FOR_MS) return
  const lead = discovery.fromOwnerLink === true
    ? '你之前发来的《' + title + '》' + (source ? '（' + source + '）' : '')
    : (mode==='daily'||nowMs-createdAtMs>=FRESH_FOR_MS?'今天从':'刚从') + source + '看到《' + title + '》'
  const extraParts = [
    lead + (summary ? '。' + summary : ''),
    ownerNote ? '你当时附言：' + ownerNote : '',
    keyPoints.length > 0 ? '细节：' + keyPoints.join('；') : '',
    relatedKnowledge.length > 0 ? '关联背景：' + relatedKnowledge.join('；') : '',
  ].filter(Boolean)

  const hasExtendedMeta =
    discovery.fromOwnerLink === true ||
    ownerNote.length > 0 ||
    keyPoints.length > 0 ||
    relatedKnowledge.length > 0

  return {
    ...target,
    ...(dailyDiscovery ? {dailyDiscovery:true} : {}),
    intentKey: 'share:' + target.contactId + ':' + materialId,
    materialIds: [materialId],
    dedupeKey: 'share:' + materialId,
    importance: 0.65,
    relevance: 0.68,
    sharingDesire,
    shareValue: contentShareValue({ kind: discovery.kind ?? 'news', title, summary: summaryForScore, importance: 0.65, novelty: 0.70 }),
    createdAtMs,
    expiresAtMs,
    discoveryText: extraParts.join('。'),
    ...(hasExtendedMeta || source || title
      ? {
          shareMeta: {
            title,
            ...(publicLink ? { publicLink } : {}),
            ...(source ? { source } : {}),
            ...(discovery.fromOwnerLink === true ? { fromOwnerLink: true } : {}),
            ...(ownerNote ? { ownerNote } : {}),
            ...(keyPoints.length > 0 ? { keyPoints } : {}),
            ...(relatedKnowledge.length > 0 ? { relatedKnowledge } : {}),
          },
        }
      : {}),
  }
}

const compact = (value: string) => value.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
const englishStopWords = /^(?:the|this|that|how|why|with|what|does|from|about|have|into|new|their)$/iu

/** Match a title or a distinctive phrase from it. A shared generic word is insufficient. */
export function mentionsDiscovery(reply: string, title: string): boolean {
  const normalized = compact(reply)
  const fullTitle = compact(title)
  if (fullTitle.length >= 5 && normalized.includes(fullTitle)) return true
  const phrases = title.replace(/^(?:【[^】]*】|\[[^\]]*\])+/u, '')
    .split(/[，。！？；：、:;!?]|(?:附近|周边|如何|为何|为什么|首次|发现|有了|发布|揭示|的)/u)
  if (phrases.some((phrase) => {
    const topic = compact(phrase)
    return /^\p{Script=Han}{5,16}$/u.test(topic) && normalized.includes(topic)
  })) return true
  const words = title.normalize('NFKC').toLowerCase().match(/[a-z]{3,}/gu) ?? []
  const significant = words.filter((word) => !englishStopWords.test(word))
  const replyWords = new Set(reply.normalize('NFKC').toLowerCase().match(/[a-z]{3,}/gu) ?? [])
  return new Set(significant.filter((word) => replyWords.has(word))).size >= Math.max(3, Math.ceil(significant.length * 0.7))
}
