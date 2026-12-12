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
}

type Target = Required<Pick<ProactiveCandidate, 'contactId' | 'conversationId' | 'platform'>>

export function discoveryShareCandidate(discovery: DiscoveryShare, target: Target, nowMs: number,
  sharingDesire = 0.58, mode: 'standalone' | 'chat' = 'standalone'): ProactiveCandidate | undefined {
  const createdAtMs = Date.parse(discovery.atIso)
  const expiresAtMs = createdAtMs + (mode === 'chat' ? 24 * 3_600_000 : FRESH_FOR_MS)
  if (!Number.isFinite(createdAtMs) || nowMs < createdAtMs || nowMs >= expiresAtMs) return undefined

  const line = (value: string, limit: number) => value.replace(/[\s\p{Cc}]+/gu, ' ').trim().slice(0, limit)
  const title = line(discovery.title, 180)
  if (title === '') return undefined
  let url: URL
  try { url = new URL(discovery.url) } catch { return undefined }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return undefined
  url.hash = ''
  for (const key of [...url.searchParams.keys()]) {
    if (/^(?:utm_.*|spm_id_from|from|ref)$/iu.test(key)) url.searchParams.delete(key)
  }
  url.searchParams.sort()
  const itemKey = createHash('sha256').update(url.hostname.replace(/^www\./u, '') +
    url.pathname.replace(/\/$/u, '') + url.search).digest('hex').slice(0, 24)
  const materialId = 'discovery:' + discovery.dateKey + ':' + itemKey
  const summary = line(discovery.summary ?? '', 280)
  return {
    ...target,
    intentKey: 'share:' + target.contactId + ':' + materialId,
    materialIds: [materialId],
    dedupeKey: 'share:' + materialId,
    importance: 0.65,
    relevance: 0.68,
    sharingDesire,
    shareValue: contentShareValue({ kind: discovery.kind ?? 'news', title, summary, importance: 0.65, novelty: 0.70 }),
    createdAtMs,
    expiresAtMs,
    discoveryText: '刚从' + line(discovery.source, 70) + '看到《' + title + '》' + (summary ? '。' + summary : ''),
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
