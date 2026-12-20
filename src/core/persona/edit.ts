/**
 * 人设编辑核心（P1-C / 目录 07.2「编辑、审核」+ 06.1「稳定层 / 成长层」）。
 *
 * 三条设计红线：
 *
 * 1. **分层**：稳定层（她是谁）与成长层（她的兴趣/习惯）不是同一件事，
 *    补丁必须标明自己动的是哪一层，面板才有依据做"二次确认"。
 * 2. **写前可读回**：改完的 JSON 必须能被**同一套加载器**读回来（`validateCharacter`）。
 *    读不回来就拒绝保存 —— 绝不把一份坏文件写进磁盘。
 * 3. **版本号只增**：每次保存 `revision.number + 1`；回滚也产生**新版本号**（不是回到旧号），
 *    否则历史里会出现"两个 v5 内容不同"的歧义。
 *
 * 失败语义：所有可预期失败返回 `Result`（`INVALID_ARGUMENT` / `NOT_FOUND`），不抛异常。
 */
import type { Result } from '../../contracts/common.ts'
import { fail, ok } from '../memory/result.ts'

/** 稳定层字段（改动影响"她是谁"，面板要二次确认）。 */
export const STABLE_FIELDS = [
  'displayName',
  'identity',
  'values',
  'temperament',
  'knowledgeBoundary',
  'relationshipBoundaries',
  'contradictions',
  'backstory',
] as const

/** 成长层字段（可以频繁改，不改变她是谁的判断）。 */
export const GROWTH_FIELDS = ['interests', 'habits', 'preferences', 'longTermGoals', 'growthArc', 'expression'] as const

export type PersonaLayer = 'stable' | 'growth' | 'worldbook'

/** 世界书条目补丁（`op: 'delete'` 时只认 `id`）。 */
export interface WorldbookEntryPatch {
  readonly id: string
  readonly title?: string
  readonly body?: string
  readonly op: 'upsert' | 'delete'
}

/**
 * 允许修改的字段集合。
 *
 * **不是**整份 JSON 随便写：`characterId` / `worldId` / `schemaVersion` / `revision` 这些
 * 由系统维护，补丁里出现也不生效（`applyPersonaPatch` 只认下面这些）。
 */
export interface PersonaPatch {
  /**
   * v2 基座（2026-11-09 重构）。
   *
   * 独立命名空间而不是平铺：v2 里的字段既有稳定层语义（大五人格决定她怎么反应）
   * 也有会演化的（熟练度初始值）。平铺进 PersonaPatch 会和现有 8+6 个键
   * 混在一起，分层判断就没法做了。
   *
   * 形状由 core/persona/schema-v2.ts 定义，这里只声明它是"一坨对象"——
   * 校验交给那边的 normalize* 函数（它们对缺字段/垃圾数据都不抛错）。
   */
  readonly v2?: Record<string, unknown>
  readonly displayName?: string
  readonly identity?: Readonly<Record<string, unknown>>
  readonly values?: readonly unknown[]
  readonly temperament?: Readonly<Record<string, unknown>>
  readonly knowledgeBoundary?: Readonly<Record<string, unknown>>
  readonly relationshipBoundaries?: readonly unknown[]
  readonly contradictions?: readonly unknown[]
  readonly backstory?: unknown
  readonly interests?: readonly unknown[]
  readonly habits?: readonly unknown[]
  readonly preferences?: Readonly<Record<string, unknown>>
  readonly longTermGoals?: readonly unknown[]
  readonly growthArc?: unknown
  readonly expression?: Readonly<Record<string, unknown>>
  readonly worldbook?: readonly WorldbookEntryPatch[]
}

/** 校验结果里带上"动了哪几层"，供日志与面板提示用。 */
export interface AppliedPatch {
  readonly next: Record<string, unknown>
  readonly worldbookNext: Record<string, unknown> | undefined
  readonly changed: readonly string[]
  readonly layers: readonly PersonaLayer[]
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * 校验"这份 character.json 能不能被加载器读回来"。
 *
 * 为什么不用 `JSON.parse` 就完事：`loadPersona` 现在只做 `JSON.parse`，
 * 但**产品语义**要求的那几个字段（`schemaVersion` / `kind` / `characterId` / `revision.number` /
 * `identity.fullName`）缺一个，下游会静默降级（名字变空、版本号 NaN）。
 * 所以这里把它们显式钉住：**宁可拒绝保存，也不写一份"能 parse 但读不出东西"的文件**。
 */
export function validateCharacter(value: unknown): Result<true> {
  if (!isPlainObject(value)) return fail('INVALID_ARGUMENT', 'character 必须是对象')
  for (const key of ['schemaVersion', 'kind', 'characterId', 'worldId']) {
    if (!(key in value)) return fail('INVALID_ARGUMENT', `缺少必填字段 ${key}`)
  }
  const revision = value['revision']
  if (!isPlainObject(revision)) return fail('INVALID_ARGUMENT', '缺少 revision 对象')
  if (typeof revision['number'] !== 'number' || !Number.isFinite(revision['number'])) {
    return fail('INVALID_ARGUMENT', 'revision.number 必须是有限数字')
  }
  const identity = value['identity']
  if (!isPlainObject(identity)) return fail('INVALID_ARGUMENT', '缺少 identity 对象')
  if (typeof identity['fullName'] !== 'string' || identity['fullName'].trim() === '') {
    return fail('INVALID_ARGUMENT', 'identity.fullName 必须是非空字符串')
  }
  if (typeof identity['age'] !== 'number' && typeof identity['age'] !== 'string') {
    return fail('INVALID_ARGUMENT', 'identity.age 缺失或类型不对')
  }
  return ok(true)
}

/** 校验 worldbook 的最小形状（`places` 数组 + 每条有 `placeId`）。 */
export function validateWorldbook(value: unknown): Result<true> {
  if (!isPlainObject(value)) return fail('INVALID_ARGUMENT', 'worldbook 必须是对象')
  const places = value['places']
  if (!Array.isArray(places)) return fail('INVALID_ARGUMENT', 'worldbook.places 必须是数组')
  for (const place of places) {
    if (!isPlainObject(place) || typeof place['placeId'] !== 'string' || place['placeId'] === '') {
      return fail('INVALID_ARGUMENT', 'worldbook.places 每项都要有非空 placeId')
    }
  }
  return ok(true)
}

const cloneDeep = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T

/**
 * 把补丁应用到当前 character / worldbook 上（**纯函数**，不写盘）。
 *
 * 语义：
 * - 只认 `PersonaPatch` 里声明的字段；其余键忽略（防止前端顺手塞 `revision` 改版本号）。
 * - `worldbook` 的 `upsert` 按 `placeId` 匹配：有则改 `name`/`description`，无则新建；
 *   `delete` 只删匹配项，删不到视为无变化（幂等）。
 * - `changed` 是"真的变了"的字段名列表：**空列表 = 没有改动**，调用方据此决定是否写盘。
 */
export function applyPersonaPatch(input: {
  readonly character: Record<string, unknown>
  readonly worldbook?: Record<string, unknown>
  readonly patch: PersonaPatch
  readonly nowIso: string
  readonly updatedBy: string
  readonly note?: string
}): Result<AppliedPatch> {
  const next = cloneDeep(input.character)
  const changed: string[] = []
  const layers = new Set<PersonaLayer>()

  const patch = input.patch

  // --- 稳定层 ---
  if (patch.displayName !== undefined) {
    const identity = isPlainObject(next['identity']) ? (next['identity'] as Record<string, unknown>) : {}
    const name = patch.displayName.trim()
    if (name === '') return fail('INVALID_ARGUMENT', 'displayName 不能为空')
    if (identity['fullName'] !== name) {
      identity['fullName'] = name
      next['identity'] = identity
      changed.push('displayName')
      layers.add('stable')
    }
  }
  for (const key of [
    'identity',
    'values',
    'temperament',
    'knowledgeBoundary',
    'relationshipBoundaries',
    'contradictions',
    'backstory',
  ] as const) {
    if (key === 'identity') continue // 已按"合并"处理，避免整块覆盖丢掉没传的字段
    const value = patch[key]
    if (value === undefined) continue
    if (JSON.stringify(next[key]) === JSON.stringify(value)) continue
    next[key] = cloneDeep(value)
    changed.push(key)
    layers.add('stable')
  }
  if (patch.identity !== undefined) {
    const identity = isPlainObject(next['identity']) ? (next['identity'] as Record<string, unknown>) : {}
    // **合并**而不是覆盖：前端只改年龄时不该把 fullName/occupation 抹掉。
    for (const [key, value] of Object.entries(patch.identity)) {
      if (JSON.stringify(identity[key]) === JSON.stringify(value)) continue
      identity[key] = cloneDeep(value)
      if (!changed.includes('identity')) changed.push('identity')
      layers.add('stable')
    }
    next['identity'] = identity
  }

  // --- 成长层 ---
  for (const key of ['interests', 'habits', 'preferences', 'longTermGoals', 'growthArc', 'expression'] as const) {
    const value = patch[key]
    if (value === undefined) continue
    if (JSON.stringify(next[key]) === JSON.stringify(value)) continue
    next[key] = cloneDeep(value)
    changed.push(key)
    layers.add('growth')
  }

  /*
   * v2 基座（2026-11-09 重构，**2026-11-10 修位置**）。
   *
   * 整体归到**稳定层** —— v2 里既有大五人格这种"她是谁"的字段，
   * 也有熟练度初始值。分不清就按更严格的那一边处理：改动要二次确认，
   * 因为改的是基座，生成器后续的所有演化都从这里出发。
   *
   * ## 这里踩过一个很隐蔽的坑
   *
   * 这段原本写在上面两个 `for (const key of [...])` 循环的**内部**，
   * 而 `v2` 并不在那两个 key 列表里。后果：
   *
   * ```
   * 只改性格/爱好（patch 里只有 v2）
   *   → 循环里每个 key 都是 undefined → 全部 continue
   *   → 这段代码一次都不执行 → v2 被静默丢弃
   *   → 接口返回 changed: [] / unchanged: true
   *   → 面板显示"已保存"，但一个字段都没写
   * ```
   *
   * 而如果**同时**改了 identity（在列表里），循环会走到这里，v2 才被保存 ——
   * 于是表现为「有些改动能存、有些改了没用」，极难定位。
   *
   * 所以必须放在循环**外面**，无条件执行一次。
   */
  if (patch['v2'] !== undefined) {
    const v2Value = patch['v2']
    if (JSON.stringify(next['v2']) !== JSON.stringify(v2Value)) {
      next['v2'] = cloneDeep(v2Value)
      changed.push('v2')
      layers.add('stable')
    }
  }

  // --- 世界书 ---
  let worldbookNext: Record<string, unknown> | undefined
  if (patch.worldbook !== undefined && !Array.isArray(patch.worldbook)) {
    return fail('INVALID_ARGUMENT', 'worldbook 必须是地点操作数组')
  }
  if (patch.worldbook !== undefined && input.worldbook !== undefined) {
    const valid = validateWorldbook(input.worldbook)
    if (!valid.ok) return valid
    const wb = cloneDeep(input.worldbook)
    const places = Array.isArray(wb['places']) ? (wb['places'] as Record<string, unknown>[]) : []
    for (const entry of patch.worldbook) {
      if (!isPlainObject(entry) || typeof entry.id !== 'string' || !entry.id.trim() ||
          (entry.op !== 'delete' && entry.op !== 'upsert') ||
          (entry.title !== undefined && typeof entry.title !== 'string') ||
          (entry.body !== undefined && typeof entry.body !== 'string')) {
        return fail('INVALID_ARGUMENT', '世界书地点操作格式无效')
      }
      const index = places.findIndex((place) => place['placeId'] === entry.id)
      if (entry.op === 'delete') {
        if (index >= 0) {
          places.splice(index, 1)
          changed.push(`worldbook.delete:${entry.id}`)
          layers.add('worldbook')
        }
        continue
      }
      if (index >= 0) {
        const current = places[index] as Record<string, unknown>
        const before = JSON.stringify(current)
        if (entry.title !== undefined) current['name'] = entry.title
        if (entry.body !== undefined) current['description'] = entry.body
        if (JSON.stringify(current) !== before) {
          changed.push(`worldbook.update:${entry.id}`)
          layers.add('worldbook')
        }
      } else {
        if (entry.title === undefined || entry.body === undefined) {
          return fail('INVALID_ARGUMENT', `新增世界书条目需要 title 与 body：${entry.id}`)
        }
        places.push({
          placeId: entry.id,
          name: entry.title,
          description: entry.body,
          category: 'custom',
          indoor: true,
          travelMinFromHome: 0,
          openingHours: ['all-day'],
          constraints: [],
        })
        changed.push(`worldbook.create:${entry.id}`)
        layers.add('worldbook')
      }
    }
    worldbookNext = { ...wb, places }
  } else if (patch.worldbook !== undefined) {
    return fail('INVALID_ARGUMENT', 'worldbook 不存在，无法应用世界书补丁')
  }

  if (changed.length === 0) return ok({ next, worldbookNext, changed, layers: [] })

  // 版本号只增：**调用方不能通过补丁改它**（这里强制覆盖）。
  const revision = isPlainObject(next['revision']) ? (next['revision'] as Record<string, unknown>) : {}
  const currentNumber = typeof revision['number'] === 'number' ? revision['number'] : 0
  next['revision'] = {
    ...revision,
    number: currentNumber + 1,
    updatedAt: input.nowIso,
    updatedBy: input.updatedBy,
    ...(input.note === undefined ? {} : { note: input.note }),
  }

  return ok({ next, worldbookNext, changed, layers: [...layers] })
}

/**
 * 回滚：把某个历史版本作为**当前内容**，但版本号继续递增（不是回到旧号）。
 *
 * 为什么版本号不能回到 5：历史里会出现"两个 v5、内容不同"的歧义，
 * 而"回滚也产生新版本"是唯一不留歧义的语义（目录 07.2 的审核要求）。
 */
export function rollbackTo(input: {
  readonly target: Record<string, unknown>
  readonly current: Record<string, unknown>
  readonly nowIso: string
  readonly updatedBy: string
  readonly targetRevision: number
}): Result<Record<string, unknown>> {
  const invalid = validateCharacter(input.target)
  if (!invalid.ok) return invalid as Result<Record<string, unknown>>
  const next = cloneDeep(input.target)
  const currentRevision = isPlainObject(input.current['revision'])
    ? (input.current['revision'] as Record<string, unknown>)
    : {}
  const currentNumber = typeof currentRevision['number'] === 'number' ? currentRevision['number'] : 0
  next['revision'] = {
    ...(isPlainObject(next['revision']) ? (next['revision'] as Record<string, unknown>) : {}),
    number: currentNumber + 1,
    updatedAt: input.nowIso,
    updatedBy: input.updatedBy,
    note: `回滚到 v${String(input.targetRevision)}（回滚本身产生新版本）`,
  }
  return ok(next)
}
