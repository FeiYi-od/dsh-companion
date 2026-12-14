/** Boolean settings available from the quick configuration page. */
export const QUICK_CAPABILITIES = ['mergeReplies', 'qqTyping', 'proactiveShare', 'lifeStudy', 'lifeEvents', 'webRead', 'onlineStudy', 'languageLearning'] as const
/** Stable key identifying an individual quick setting. */
export type QuickCapability = (typeof QUICK_CAPABILITIES)[number]

/** A change to a single setting, preserving the other preferences. */
export interface CapabilityToggle {
  readonly key: QuickCapability
  readonly enabled: boolean
}

/** Persisted preference and current host support. */
export interface QuickCapabilityState {
  readonly enabled: boolean
  readonly available: boolean
}

/** Settings snapshot returned to the verified panel. */
export type QuickCapabilities = Readonly<Record<QuickCapability, QuickCapabilityState>>

/** Result of inspecting or applying a known runtime repair. */
export type RuntimeCheckStatus = 'healthy' | 'repaired' | 'blocked' | 'unavailable'

/** Redacted diagnosis row with a fixed operational hint. */
export interface RuntimeCheck {
  readonly target: 'snapshot' | 'clock' | 'owner' | 'qq-channel' | 'life'
  readonly status: RuntimeCheckStatus
  readonly hint?: string
}

/** Result of an entire check or repair request. */
export interface RuntimeCheckReport {
  readonly action: 'check' | 'repair'
  readonly results: readonly RuntimeCheck[]
}

export function readCapabilityToggle(input: unknown): CapabilityToggle | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
    Object.keys(input).length !== 2 || !Object.hasOwn(input, 'key') || !Object.hasOwn(input, 'enabled')) return undefined
  const { key, enabled } = input as Partial<CapabilityToggle>
  return key !== undefined && QUICK_CAPABILITIES.includes(key) && typeof enabled === 'boolean'
    ? { key, enabled }
    : undefined
}
