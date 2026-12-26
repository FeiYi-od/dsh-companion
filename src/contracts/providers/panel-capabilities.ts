/** Boolean settings available from the quick configuration page. */
export const QUICK_CAPABILITIES = ['mergeReplies', 'qqTyping', 'proactiveShare', 'lifeStudy', 'lifeEvents', 'webRead', 'onlineStudy', 'languageLearning'] as const
/** Stable key identifying an individual quick setting. */
export type QuickCapability = (typeof QUICK_CAPABILITIES)[number]

/** A change to a single setting, preserving the other preferences. */
export interface CapabilityToggle {
  readonly key: QuickCapability
  readonly enabled: boolean
  readonly frequency?: ShareFrequency
}

/** @deprecated 仅兼容旧版配置和调用方，自适应分享不使用固定频率。 */
export interface ShareFrequency {
  readonly dailyLimit: number
  readonly intervalHours: number
}

/** @deprecated 旧版频率默认值，保留导出供迁移。 */
export const DEFAULT_SHARE_FREQUENCY: ShareFrequency = { dailyLimit: 2, intervalHours: 4 }

/** 只读试算。当天的分享数和待选数仅用于观察。 */
export interface SharePreview {
  readonly day: string
  readonly used: number
  /** 当前分享意愿，0 到 100。 */
  readonly desire: number
  readonly state: string
  readonly reason: string
  readonly interests: string[]
  readonly pending: number
}

/** Persisted preference and current host support. */
export interface QuickCapabilityState {
  readonly enabled: boolean
  readonly available: boolean
}

/** Settings snapshot returned to the verified panel. */
export type QuickCapabilities = Readonly<Record<QuickCapability, QuickCapabilityState>> & {
  readonly proactiveShare: QuickCapabilityState & { readonly preview?: SharePreview }
}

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
    !Object.hasOwn(input, 'key') || !Object.hasOwn(input, 'enabled')) return undefined
  const { key, enabled, frequency } = input as Partial<CapabilityToggle>
  if (Object.hasOwn(input, 'frequency')) {
    if (Object.keys(input).length !== 3 || key !== 'proactiveShare' || typeof enabled !== 'boolean' ||
        !frequency || typeof frequency !== 'object' || Array.isArray(frequency) ||
        Object.keys(frequency).length !== 2 || !Object.hasOwn(frequency, 'dailyLimit') || !Object.hasOwn(frequency, 'intervalHours')) return undefined
    const { dailyLimit, intervalHours } = frequency
    if (![1, 2].includes(dailyLimit) || !Number.isInteger(intervalHours) || intervalHours < 4 || intervalHours > 24) return undefined
    return { key, enabled, frequency: { dailyLimit, intervalHours } }
  }
  if (Object.keys(input).length !== 2) return undefined
  return key !== undefined && QUICK_CAPABILITIES.includes(key) && typeof enabled === 'boolean'
    ? { key, enabled }
    : undefined
}
