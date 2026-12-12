export interface KnowledgeMemoryDates {
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly recallCount?: number
  readonly lastRecalledAt?: string
}

export function computeMemoryRetention(doc: KnowledgeMemoryDates, nowMs = Date.now()): { retention: number; strength: number } {
  const anchorMs = [doc.lastRecalledAt, doc.updatedAt, doc.createdAt]
    .map((at) => Date.parse(at ?? ''))
    .find(Number.isFinite) ?? nowMs
  const stabilityDays = 3 * (1 + Math.max(0, doc.recallCount ?? 0) * 1.5)
  const elapsedDays = Math.max(0, (nowMs - anchorMs) / 86_400_000)
  const retention = Math.max(0.15, Math.exp(-elapsedDays / stabilityDays))
  return { retention, strength: Math.round(retention * 100) }
}
