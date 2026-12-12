/** Independent learning source preferences. */
export const languageGroups = ['owner', 'people', 'books', 'screen'] as const
/** Source family managed by one switch. */
export type LanguageGroup = typeof languageGroups[number]
/** Scope used for admission, weighting and decay. */
export type LanguageKind = 'owner' | 'friend' | 'group' | 'book' | 'comic' | 'video'
/** Separate prose and speech registers. */
export type LanguageMode = 'speech' | 'writing'
/** Preference tier from low to high. */
export type LanguageLevel = 1 | 2 | 3
/** Operator preferences, independent of provider settings. */
export interface LanguageSettings {
  groups: Record<LanguageGroup, boolean>
  intensity: LanguageLevel
  speed: LanguageLevel
}
/** Validated command for the current persona and world. */
export type LanguageChange =
  | { action: 'group'; group: LanguageGroup; enabled: boolean }
  | { action: 'intensity' | 'speed'; value: LanguageLevel }
  | { action: 'clear' | 'resetBans' }
  | { action: 'forget' | 'end' | 'hold'; source: string }
  | { action: 'ban' | 'reduce'; source: string; habit: string }
/** Current phase of a source's influence. */
export type LanguageStatus = 'observing' | 'growing' | 'steady' | 'fading'
/** Aggregate values for one source without original passages. */
export interface LanguageRow {
  id: string
  label: string
  kind: LanguageKind
  status: LanguageStatus
  index: number
  days: number
  lastAt: number
  lastGain?: number
  lastUse?: number
  fadeDays?: number
  trend: number[]
  habits: { id: string; label: string; mode: LanguageMode; reduced: boolean }[]
}
/** Owner view of active source preferences and statistics. */
export interface LanguageMonitor {
  settings: LanguageSettings
  sources: LanguageRow[]
  bans: number
  inclination: string
}
/** Validate one exact command before applying it. */
export function readLanguageChange(value: unknown): LanguageChange | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  const count = Object.keys(v).length
  const action = v.action
  if (action === 'group' && count === 3 && languageGroups.includes(v.group as LanguageGroup) && typeof v.enabled === 'boolean')
    return { action, group: v.group as LanguageGroup, enabled: v.enabled }
  if ((action === 'intensity' || action === 'speed') && count === 2 && (v.value === 1 || v.value === 2 || v.value === 3))
    return { action, value: v.value }
  if ((action === 'clear' || action === 'resetBans') && count === 1) return { action }
  if (typeof v.source !== 'string' || !/^[a-f0-9]{24}$/.test(v.source)) return
  if ((action === 'forget' || action === 'end' || action === 'hold') && count === 2) return { action, source: v.source }
  if ((action === 'ban' || action === 'reduce') && count === 3 && typeof v.habit === 'string' && /^[a-f0-9]{24}$/.test(v.habit))
    return { action, source: v.source, habit: v.habit }
}
