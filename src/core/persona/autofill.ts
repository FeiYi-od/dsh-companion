/**
 * 人设自动补全（autofill）
 *
 * 用户填不全很正常，但"补"和"填"必须能分开：
 * **补出来的值要带 `filledBy`，不许假装是用户填的。** 否则面板上看到的就是假数据。
 *
 * 每个字段一条 fallback 链，顺序固定：`user` → `inferred` → `default`。
 */

/** 这个值是用户填的、推的、还是兜底给的。 */
export type FillSource = 'user' | 'inferred' | 'default'

export interface AutofillResult {
  /** 补齐后的角色（新对象，不改入参）。 */
  readonly character: Record<string, unknown>
  /** 字段路径 → 来源。用户原本填了的字段也会记 `user`。 */
  readonly filledBy: Readonly<Record<string, FillSource>>
  /** 补了哪些字段（面板显示"12 个字段里有 5 个是自动补的"）。 */
  readonly filledFields: readonly string[]
}

/** 职业推断用的关键词（从 backstory 里找）。 */
const OCCUPATION_KEYWORDS: readonly { readonly keyword: string; readonly occupation: string }[] = [
  { keyword: '修复', occupation: '古籍修复师' },
  { keyword: '档案', occupation: '档案管理员' },
  { keyword: '图书馆', occupation: '图书馆员' },
  { keyword: '教书', occupation: '教员' },
  { keyword: '画画', occupation: '画师' },
  { keyword: '写', occupation: '文字工作者' },
  { keyword: '咖啡', occupation: '咖啡师' },
  { keyword: '面馆', occupation: '面点师傅' },
]

/** 标准成年人精力曲线（兜底值，明确标注 default）。 */
const DEFAULT_ENERGY_CURVE = [
  { hour: 0, energy: 10 },
  { hour: 6, energy: 45 },
  { hour: 9, energy: 82 },
  { hour: 12, energy: 70 },
  { hour: 15, energy: 60 },
  { hour: 18, energy: 52 },
  { hour: 22, energy: 22 },
] as const

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? { ...(value as Record<string, unknown>) } : {}
}
function isBlank(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return value.trim().length === 0
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value as Record<string, unknown>).length === 0
  return false
}

/**
 * 补齐人设。
 *
 * 只补**影响日程推导**的字段（职业、作息曲线、作息类型、睡眠需求）——
 * 补一堆不影响行为的字段只会让面板看起来丰富，实际没用。
 */
export function autofillCharacter(input: Record<string, unknown>): AutofillResult {
  const character = { ...input }
  const filledBy: Record<string, FillSource> = {}
  const filledFields: string[] = []

  const mark = (path: string, source: FillSource): void => {
    filledBy[path] = source
    if (source !== 'user') filledFields.push(path)
  }

  // ── identity.occupation ──
  const identity = asRecord(character['identity'])
  const backstoryText = [
    character['backstory'],
    character['summary'],
    identity['backstory'],
    ...(Array.isArray(character['interests'])
      ? (character['interests'] as unknown[]).map((item) => asRecord(item)['name'])
      : []),
  ]
    .filter((piece): piece is string => typeof piece === 'string')
    .join(' ')

  if (!isBlank(identity['occupation'])) {
    mark('identity.occupation', 'user')
  } else {
    const hit = OCCUPATION_KEYWORDS.find((entry) => backstoryText.includes(entry.keyword))
    if (hit !== undefined) {
      identity['occupation'] = hit.occupation
      mark('identity.occupation', 'inferred')
    } else {
      identity['occupation'] = '自由职业'
      mark('identity.occupation', 'default')
    }
  }
  character['identity'] = identity

  // ── rhythm.energyCurve ──
  const rhythm = asRecord(character['rhythm'])
  const curve = rhythm['energyCurve']
  if (Array.isArray(curve) && curve.length >= 4) {
    mark('rhythm.energyCurve', 'user')
  } else {
    rhythm['energyCurve'] = DEFAULT_ENERGY_CURVE.map((sample) => ({ ...sample }))
    mark('rhythm.energyCurve', 'default')
  }

  // ── rhythm.chronotype：从 sleepWindow 的入睡时刻反推 ──
  if (!isBlank(rhythm['chronotype'])) {
    mark('rhythm.chronotype', 'user')
  } else {
    const window = asRecord(rhythm['sleepWindow'])
    const earliest = typeof window['earliest'] === 'string' ? window['earliest'] : ''
    const hour = Number(earliest.split(':')[0] ?? 'NaN')
    rhythm['chronotype'] = Number.isNaN(hour) ? 'neutral' : hour >= 23 || hour <= 2 ? 'late' : hour <= 21 ? 'early' : 'neutral'
    mark('rhythm.chronotype', Number.isNaN(hour) ? 'default' : 'inferred')
  }

  // ── rhythm.sleepNeedHours ──
  if (!isBlank(rhythm['sleepNeedHours'])) {
    mark('rhythm.sleepNeedHours', 'user')
  } else {
    rhythm['sleepNeedHours'] = 7.5
    mark('rhythm.sleepNeedHours', 'default')
  }
  character['rhythm'] = rhythm

  return { character, filledBy, filledFields }
}
