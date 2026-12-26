import type { RecallOutcome, ScoredCandidate } from './recall.ts'

/** Spend the existing prompt budget by taking one distinct hit from each topic per pass.
 * Each lookup retains its own relevance threshold, privacy gate and scope. */
export function recallMemoryByTopic(
  queries: readonly string[], lookup: (text: string) => RecallOutcome,
  budget = { maxItems: 5, maxChars: 640 },
): RecallOutcome {
  const results = [...new Set(queries.map(q => q.trim()).filter(Boolean))].slice(0, 5).map(lookup)
  const hits: RecallOutcome['hits'][number][] = []
  const candidates: ScoredCandidate[] = []
  const ids = new Set<string>()
  const seen = new Set<string>()
  let usedChars = 0
  let truncated = results.some(r => r.truncated)
  const queues = results.map(r => r.hits.slice())
  for (let more = true; more;) {
    more = false
    for (const queue of queues) {
      while (queue.length) {
        const hit = queue.shift()!
        const key = hit.content.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
        if (ids.has(hit.memoryId) || !key || seen.has(key)) continue
        if (hits.length >= budget.maxItems || usedChars + hit.content.length > budget.maxChars) {
          truncated = true
          continue
        }
        hits.push({ ...hit, reason: { ...hit.reason, rank: hits.length + 1, injected: true } })
        usedChars += hit.content.length
        ids.add(hit.memoryId)
        seen.add(key)
        more = true
        break
      }
    }
  }
  // Only the winning query can account for a row in the recall log.
  const rows = new Map<string, ScoredCandidate>()
  for (const result of results) for (const c of result.candidates) {
    const id = c.row.mem_uid
    if (!rows.get(id)?.explanation.injected) rows.set(id, c)
  }
  for (const hit of hits) {
    const candidate = rows.get(hit.memoryId)
    if (candidate) candidates.push({ row: candidate.row, explanation: hit.reason, injectedText: hit.content })
    rows.delete(hit.memoryId)
  }
  for (const c of rows.values()) {
    candidates.push(c.explanation.injected
      ? { row: c.row, dropped: seen.has((c.injectedText ?? '').normalize('NFKC').replace(/\s+/gu, '').toLowerCase())
          ? 'deduped' : 'over-budget', explanation: { ...c.explanation, injected: false } }
      : c)
  }
  return { hits, candidates, usedChars, truncated, degraded: results.some(r => r.degraded) }
}
