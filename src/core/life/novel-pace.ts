import type { LifeScheduleSettings } from './generation-settings.ts'

export const MAX_MANUAL_CHAPTERS = 50
const DEFAULT_MANUAL_CHAPTERS = 3
const MIN_AUTO_CHAPTERS = 3
export type NovelReadingMode = 'auto' | 'manual'

/** 旧版显式章数沿用手动模式。显式切回自动时保留滑块值。 */
export function novelReadingMode(settings: Partial<LifeScheduleSettings>): NovelReadingMode {
  return settings.novelReadingMode ?? (settings.novelChaptersPerSession === undefined ? 'auto' : 'manual')
}

export function manualChapters(value?: number): number {
  return value !== undefined && Number.isFinite(value)
    ? Math.max(1, Math.min(MAX_MANUAL_CHAPTERS, Math.trunc(value)))
    : DEFAULT_MANUAL_CHAPTERS
}

export function novelSessionPace(
  settings: Partial<LifeScheduleSettings>,
  week?: readonly { readonly activityKind?: string; readonly kind?: string }[],
  override?: number,
) {
  const chaptersPerSession = override !== undefined && Number.isFinite(override)
    ? manualChapters(override)
    : novelReadingMode(settings) === 'manual' ? manualChapters(settings.novelChaptersPerSession) : undefined
  const sessionsPerWeek = week?.filter(block => (block.activityKind ?? block.kind) === 'novel-reading').length
  return { chaptersPerSession, sessionsPerWeek }
}

/** 按排定的阅读次数分配整本书。没有周表的独立调用按每天一次估算。 */
export function computeChaptersPerSession(totalChapters: number, explicit?: number, sessionsPerWeek?: number): number {
  if (explicit !== undefined && Number.isFinite(explicit)) return manualChapters(explicit)
  const weekly = sessionsPerWeek !== undefined && Number.isSafeInteger(sessionsPerWeek) && sessionsPerWeek > 0 ? sessionsPerWeek : 7
  const monthlySessions = Math.round(30 * weekly / 7)
  return Math.max(MIN_AUTO_CHAPTERS, Math.ceil(totalChapters / monthlySessions))
}
