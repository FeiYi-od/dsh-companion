/**
 * 小说提取 → 人设补丁的映射（纯函数）。
 *
 * `novel-extract.ts` 负责"从模型输出里解析出结构化数据"，这里负责
 * "把那堆数据变成 `persona/save` 能接受的形状"。
 *
 * ## 为什么必须合并而不是直接覆盖
 *
 * 提取结果天然**不完整** —— 小说里不会写"她的公开事实按披露策略分三档"，
 * 也不会写 `interestId` 和 `sharingPolicy`。如果直接 `{ ...extracted }` 覆盖，
 * 那些没被提到的字段会被清空：
 * ```
 * ✗ identity.publicFacts      → 整组消失（她的"哪些话能主动说"没了）
 * ✗ identity.residencePlaceId → 变空，日程找不到她住哪
 * ✗ interests[].sharingPolicy → 变 undefined，分享逻辑拿不到策略
 * ```
 * 所以这层的做法是 **existing 打底，extracted 覆盖非空部分**。
 *
 * ## 空值不算"要改"
 *
 * 提取器把所有认不出的字段给成 `''` / `[]` / `{}`。如果把这些也算成补丁，
 * 结果就是"用户点了一键填充，然后一半字段被清空"——比不做更糟。
 * 所以 `toPersonaPatch` 只把**有内容**的字段放进补丁。
 */

import type { ExtractedPersona } from './novel-extract.ts'

/** 提取结果里可能出现的兴趣条目（字段都可能是任意值）。 */
type RawInterest = Readonly<Record<string, unknown>>

/** 补丁：扁平 16 键，与 `persona/save` 的白名单一致。 */
export type PersonaPatch = Record<string, unknown>

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

/** 非空字符串才算"有这个信息"。 */
const has = (value: string): boolean => value.length > 0

/** 非空数组才算。 */
function nonEmpty<T>(list: readonly T[]): boolean {
  return list.length > 0
}

/**
 * 职业阶段：提取器给的是 `junior | mid | senior`，而 schema 要
 * `intern | assistant | regular | senior`。做一次映射，认不出就不带这个字段。
 */
function stageOf(value: unknown): string | undefined {
  const raw = str(value).toLowerCase()
  if (raw === 'intern' || raw === 'assistant' || raw === 'regular' || raw === 'senior') return raw
  if (raw === 'junior') return 'assistant'
  if (raw === 'mid' || raw === 'middle') return 'regular'
  return undefined
}

/** 兴趣深度：提取器给 `casual | hobby | devoted`，schema 要 `serious | steady | lifelong`。 */
function depthOf(value: unknown): 'serious' | 'steady' | 'lifelong' {
  const raw = str(value).toLowerCase()
  if (raw === 'serious' || raw === 'steady' || raw === 'lifelong') return raw
  if (raw === 'devoted' || raw === 'deep') return 'lifelong'
  if (raw === 'hobby' || raw === 'regular') return 'steady'
  // casual / 认不出 → 最轻的一档
  return 'serious'
}

/** 由索引与名字造一个稳定 id（同一份提取结果重复导入不会产生新 id）。 */
function interestIdOf(name: string, index: number): string {
  const slug = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `interest-${slug.length > 0 ? slug : String(index)}`
}

export interface MergeContext {
  /** 现有 identity（用来保留 `publicFacts` / `residencePlaceId` 等提取不出的字段）。 */
  readonly existingIdentity?: Record<string, unknown>
  /** 现有 interests（用来按名字复用 `interestId` / `sharingPolicy`）。 */
  readonly existingInterests?: readonly RawInterest[]
}

/**
 * 把提取结果转成 `persona/save` 的补丁。
 *
 * **只放进有内容的字段**：空字符串 / 空数组 / 空对象一律跳过，
 * 这样"一键填充"不会把没提取到的部分清空。
 */
export function toPersonaPatch(extracted: ExtractedPersona, context: MergeContext = {}): PersonaPatch {
  const patch: PersonaPatch = {}

  /* ── displayName ───────────────────────────────────────────────────── */
  if (has(extracted.displayName)) patch['displayName'] = extracted.displayName

  /* ── identity：合并，不是替换 ───────────────────────────────────────── */
  const existingIdentity = asRecord(context.existingIdentity)
  const incomingIdentity = asRecord(extracted.identity)
  const identity: Record<string, unknown> = { ...existingIdentity }

  for (const key of ['fullName', 'shortName', 'birthday', 'education', 'selfDescription']) {
    const value = str(incomingIdentity[key])
    if (has(value)) identity[key] = value
  }
  /*
   * `age` 是数字或 null。null 表示"原文没写" —— **不能写进去**，
   * 否则会把用户手填的年龄清掉。
   */
  const age = incomingIdentity['age']
  if (typeof age === 'number' && Number.isFinite(age) && age > 0) identity['age'] = age
  const pronouns = str(incomingIdentity['pronouns'])
  if (has(pronouns)) identity['pronouns'] = pronouns

  /* occupation 是嵌套对象，同样逐字段合并 */
  const incomingOccupation = asRecord(incomingIdentity['occupation'])
  const existingOccupation = asRecord(existingIdentity['occupation'])
  const occupation: Record<string, unknown> = { ...existingOccupation }
  for (const key of ['title', 'organization']) {
    const value = str(incomingOccupation[key])
    if (has(value)) occupation[key] = value
  }
  const stage = stageOf(incomingOccupation['stage'])
  if (stage !== undefined) occupation['stage'] = stage
  const sinceYear = incomingOccupation['sinceYear']
  if (typeof sinceYear === 'number' && Number.isFinite(sinceYear)) occupation['sinceYear'] = sinceYear
  if (Object.keys(occupation).length > 0) identity['occupation'] = occupation

  /*
   * 只有 identity 里真的带进了新东西才写这个键。
   * 否则"提取结果没提身份"会让补丁里多一个空 identity，把现有内容覆盖成 {}。
   */
  const identityChanged =
    Object.keys(identity).length > Object.keys(existingIdentity).length ||
    Object.entries(identity).some(([key, value]) => existingIdentity[key] !== value)
  if (identityChanged && Object.keys(identity).length > 0) patch['identity'] = identity

  /* ── 纯字符串字段 ──────────────────────────────────────────────────── */
  for (const [field, value] of [
    ['temperament', extracted.temperament],
    ['backstory', extracted.backstory],
    ['growthArc', extracted.growthArc],
  ] as const) {
    if (has(value)) patch[field] = value
  }

  /* ── 纯字符串数组字段 ──────────────────────────────────────────────── */
  for (const [field, list] of [
    ['values', extracted.values],
    ['relationshipBoundaries', extracted.relationshipBoundaries],
    ['contradictions', extracted.contradictions],
    ['habits', extracted.habits],
    ['preferences', extracted.preferences],
    ['longTermGoals', extracted.longTermGoals],
  ] as const) {
    if (nonEmpty(list)) patch[field] = [...list]
  }

  /* ── knowledgeBoundary：两边都可以空，有意义才写 ────────────────────── */
  const boundary = {
    known: [...extracted.knowledgeBoundary.known],
    unknown: [...extracted.knowledgeBoundary.unknown],
  }
  if (nonEmpty(boundary.known) || nonEmpty(boundary.unknown)) patch['knowledgeBoundary'] = boundary

  /* ── interests：合并（按名字复用现有 id 与 sharingPolicy） ───────────── */
  const existingByName = new Map<string, RawInterest>()
  for (const item of context.existingInterests ?? []) {
    const name = str(asRecord(item)['name'])
    if (name.length > 0) existingByName.set(name, item)
  }
  const interests = extracted.interests.map((raw, index) => {
    const item = asRecord(raw)
    const name = str(item['name'])
    const previous = existingByName.get(name)
    const previousRecord = asRecord(previous)
    return {
      interestId: str(previousRecord['interestId']).length > 0 ? str(previousRecord['interestId']) : interestIdOf(name, index),
      name,
      depth: depthOf(item['depth']),
      practice: str(item['practice']),
      artifacts: Array.isArray(previousRecord['artifacts']) ? previousRecord['artifacts'] : [],
      /*
       * 分享策略默认 `by-topic`：不问不说、聊到才说。
       * 不给 `active` 是因为那会让她的兴趣变成"主动播报"，很吵；
       * 不给 `never` 是因为那等于把刚提取的兴趣藏起来。
       */
      sharingPolicy:
        previousRecord['sharingPolicy'] === 'never' ||
        previousRecord['sharingPolicy'] === 'by-topic' ||
        previousRecord['sharingPolicy'] === 'active'
          ? previousRecord['sharingPolicy']
          : 'by-topic',
    }
  })
  if (nonEmpty(interests)) patch['interests'] = interests

  /* ── expression：只带非空的部分 ────────────────────────────────────── */
  const incomingExpression = asRecord(extracted.expression)
  const expression: Record<string, unknown> = {}
  const catchphrases = Array.isArray(incomingExpression['catchphrases'])
    ? incomingExpression['catchphrases'].map((item) => str(item)).filter(has)
    : []
  if (nonEmpty(catchphrases)) expression['catchphrases'] = catchphrases
  const speechStyle = str(incomingExpression['speechStyle'])
  if (has(speechStyle)) expression['speechStyle'] = speechStyle
  if (Object.keys(expression).length > 0) patch['expression'] = expression

  return patch
}

/** 补丁里有哪些字段（面板上要显示"这次会改什么"）。 */
export function patchFields(patch: PersonaPatch): readonly string[] {
  return Object.keys(patch)
}

/** 这个补丁会不会改到稳定层（决定要不要二次确认）。 */
export function touchesStableLayer(patch: PersonaPatch): boolean {
  const STABLE = new Set([
    'displayName',
    'identity',
    'values',
    'temperament',
    'knowledgeBoundary',
    'relationshipBoundaries',
    'contradictions',
    'backstory',
  ])
  return Object.keys(patch).some((key) => STABLE.has(key))
}
