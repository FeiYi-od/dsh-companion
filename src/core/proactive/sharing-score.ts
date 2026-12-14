const clamp = (value: number, min = 0, max = 1): number => Number.isNaN(value) ? min : Math.min(max, Math.max(min, value))
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const list = (value: unknown): readonly unknown[] => Array.isArray(value) ? value : []
const text = (value: unknown): string => typeof value === 'string' ? value : ''

// Character cards use five-point trait and boundary scales. Older expression
// and Big Five cards may use ten-point or hundred-point scales.
function centered(value: unknown, scale: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0
  const max = value <= scale ? scale : value <= 10 ? 10 : 100
  return clamp((value - 1) / (max - 1)) * 2 - 1
}

export function personaSharingDesire(character: unknown): number {
  const card = record(character)
  const temperament = record(card.temperament)
  const traits = list(temperament.traits)
  const traitMap = record(temperament.traits)
  const bigFive = record(record(card.personality).bigFive)
  const expression = record(card.expression)
  const owner = list(record(card.relationshipBoundaries).tiers).map(record)
    .find((tier) => (tier.audience ?? tier.role ?? tier.tier) === 'owner')
  const trait = (key: string, label: RegExp): number => {
    const entry = traits.map(record).find((row) => label.test(text(row.trait ?? row.name)))
    const level = entry?.level ?? record(traitMap[key]).level ?? traitMap[key]
    return level === undefined ? centered(bigFive[key], 100) : centered(level, 5)
  }
  const descriptors = [
    ...traits.map((entry) => typeof entry === 'string' ? entry :
      [record(entry).trait, record(entry).observableBehavior].map(text).join(' ')),
    text(temperament.defaultMood),
    text(expression.initiative),
  ].join(' ')
  const reserved = /话不多|不太爱说|内向|克制|安静|寡言|reserved|introvert|soft.spoken/iu.test(descriptors)
  const outgoing = /话多|外向|爱分享|热情|粘人|黏人|好奇|outgoing|talkative|affectionate|curious/iu
    .test(descriptors.replace(/(?:不|没那么)(?:话多|外向|爱分享|热情|粘人|黏人|好奇)/gu, ''))
  const expressionScale = [expression.verbosity, expression.emotionalDisplay]
    .some((value) => typeof value === 'number' && value > 5) ? 10 : 5
  const expressionLevel = (value: unknown) => typeof value === 'string'
    ? /high|verbose|expressive|丰富|健谈|话多|外露/iu.test(value) ? 1
      : /low|restrained|quiet|克制|简短|寡言|含蓄/iu.test(value) ? -1 : 0
    : centered(value, expressionScale)
  return clamp(0.58 +
    0.15 * trait('extraversion', /^(?:extraversion|外向性?)$/iu) +
    0.08 * trait('openness', /^(?:openness|开放性?)$/iu) +
    0.035 * trait('agreeableness', /^(?:agreeableness|宜人性?)$/iu) +
    0.065 * expressionLevel(expression.verbosity) +
    0.045 * expressionLevel(expression.emotionalDisplay) +
    0.07 * centered(owner?.openness, 5) +
    0.10 * (Number(outgoing) - Number(reserved)), 0.20, 0.90)
}

export type ShareKind = 'news' | 'bilibili' | 'zhihu' | 'douyin' | 'xiaoheihe' | 'tieba' | 'study' | 'life' | 'greeting'

export function contentShareValue(input: {
  readonly kind: ShareKind
  readonly title: string
  readonly summary?: string
  readonly importance?: number
  readonly novelty?: number
}): number {
  const title = input.title.normalize('NFKC').trim()
  const summary = input.summary?.normalize('NFKC').trim() ?? ''
  const generic = /^(?:今日新闻|最新资讯|热点新闻|新闻|看看新闻|视频|刷(?:了|一会儿)?(?:手机|知乎|B站)|早饭|午饭|晚饭|早餐|午餐|晚餐|吃饭|睡觉|睡醒了|起床|日常推进|早安|晚安|daily news|latest news|update|good morning|good night)[\s\p{P}]*$/iu
  const detail = /发现|首次|罕见|意外|为何|为什么|原理|实测|对照|如何|研究|观察|测量|看出|竟然|discover|unexpected|experiment|measured|why\b|how\b/giu
  const distinctDetails = new Set([...title.matchAll(detail), ...summary.matchAll(detail)].map(([word]) => word.toLowerCase())).size
  const clauses = new Set(summary.split(/[。！？；;!?\n]+/u).map((clause) => clause.trim())
    .filter((clause) => [...clause].length >= 12)).size
  const topicLength = Math.min(0.12, [...title].filter((char) => /[\p{L}\p{N}]/u.test(char)).length / 150)
  const specificFacts = /\d\s*(?:%|万|亿|年|次|个月|毫米|公里|°|hours?|km\b)/iu.test(title + ' ' + summary) ? 0.055 : 0
  const base = input.kind === 'greeting' ? 0.23 : input.kind === 'life' ? 0.22 : 0.38
  const importance = input.importance !== undefined && Number.isFinite(input.importance) ? clamp(input.importance) : 0.5
  const novelty = input.novelty !== undefined && Number.isFinite(input.novelty) ? clamp(input.novelty) : 0.5
  const routineDiscount = input.kind !== 'greeting' && (title === '' || generic.test(title)) ? 0.24 : 0
  return clamp(base + topicLength + Math.min(0.17, clauses * 0.055) + Math.min(0.15, distinctDetails * 0.044) +
    specificFacts + 0.12 * importance + 0.18 * novelty - routineDiscount, 0.10, 0.98)
}

export function weightedShareScore(input: {
  readonly sharingDesire: number
  readonly shareValue: number
  readonly relevance: number
  readonly sharedTodayCount: number
  readonly desireWeight?: number
  readonly valueWeight?: number
}): { readonly score: number; readonly threshold: number; readonly shouldShare: boolean; readonly fatigue: number } {
  const desire = clamp(input.desireWeight ?? 0.45)
  const value = clamp(input.valueWeight ?? 0.55)
  const weighted = desire + value > 0
    ? (desire * clamp(input.sharingDesire) + value * clamp(input.shareValue)) / (desire + value)
    : 0.45 * clamp(input.sharingDesire) + 0.55 * clamp(input.shareValue)
  const fatigue = clamp(input.sharedTodayCount * 0.04, 0, 0.28)
  const score = clamp(weighted + (clamp(input.relevance) - 0.5) * 0.08 - fatigue)
  const threshold = 0.50
  return { score, threshold, shouldShare: score >= threshold, fatigue }
}

export type GreetingKind = 'wake' | 'meal' | 'night'

export function shouldSendSituationalGreeting(input: {
  readonly kind: GreetingKind
  readonly sharingDesire: number
  readonly localMinute: number
  readonly minutesSinceLastChat?: number
  readonly lastChatLocalMinute?: number
}): boolean {
  const { kind, localMinute, lastChatLocalMinute } = input
  const silence = input.minutesSinceLastChat ?? Infinity
  if (silence < 90) return false
  const wake = kind === 'wake'
  const night = kind === 'night'
  if (wake || night) {
    const start = wake ? 6 * 60 : 20 * 60 + 30
    const end = wake ? 10 * 60 + 30 : 24 * 60
    if (localMinute < start || localMinute >= end) return false
    if (silence <= localMinute && lastChatLocalMinute !== undefined && lastChatLocalMinute >= start) return false
  } else if (![[6 * 60 + 30, 10 * 60], [11 * 60, 14 * 60 + 30], [17 * 60, 20 * 60 + 30]]
    .some(([start, end]) => localMinute >= start! && localMinute < end!)) return false

  const gap = Math.min(silence / 240, 1)
  return 0.65 * clamp(input.sharingDesire) + 0.35 * gap >= (kind === 'meal' ? 0.66 : 0.64)
}
