/** 面板只拥有 worldbook.worldview。保存时重新读取文件，不使用页面打开时的整本快照。 */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { normalizeWorldview, type WorldviewBase } from '../../client/design-system/worldview/worldview-schema.ts'
import type { Result } from '../contracts/common.ts'
import { fail, ok } from '../core/memory/result.ts'
import { validateWorldbook } from '../core/persona/edit.ts'
import type { PersonaStore } from './persona-store.ts'

type Row = Record<string, unknown>
const record = (value: unknown): value is Row =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** 只做乐观并发校验。其他分区的编辑不应使世界观表单过期。 */
export function worldviewVersion(book: unknown): string | undefined {
  if (!record(book)) return undefined
  const scope = { worldId: book['worldId'], worldview: book['worldview'] }
  return createHash('sha256').update(JSON.stringify(scope)).digest('hex')
}

function uniqueIds(ids: string[]): boolean {
  return new Set(ids).size === ids.length &&
    ids.every((id) => id.length > 0 && !['__proto__', 'prototype', 'constructor'].includes(id))
}

/** 读取时允许默认值，写入时不允许用默认值掩盖坏字段、越界值或被过滤的行。 */
function parseWorldview(value: unknown): Result<WorldviewBase> {
  if (!record(value)) return fail('INVALID_ARGUMENT', 'worldview 必须是世界观对象')
  try {
    const json = JSON.stringify(value, (_, item: unknown) => typeof item === 'string' ? item.trim() : item)
    if (Buffer.byteLength(json) > 256 * 1024) return fail('INVALID_ARGUMENT', '世界观内容过大')
    const draft = JSON.parse(json) as Row
    const view = normalizeWorldview(draft)
    // 可选价格参照留空时，表单会采用题材默认值。
    if (record(draft['economy']) && draft['economy']['priceAnchor'] === undefined) {
      draft['economy']['priceAnchor'] = view.economy.priceAnchor
    }
    const expected = JSON.parse(JSON.stringify(view)) as Row
    if (!isDeepStrictEqual(draft, expected)) {
      const key = Object.keys(expected).find((field) => !isDeepStrictEqual(draft[field], expected[field]))
      return fail('INVALID_ARGUMENT', `请检查世界观 ${key ?? ''} 的字段、取值范围及未填完的条目`)
    }
    if (!uniqueIds(view.events.map((item) => item.eventId)) ||
        !uniqueIds(view.places.map((item) => item.placeId)) ||
        !uniqueIds(view.npcs.map((item) => item.npcId))) {
      return fail('INVALID_ARGUMENT', '事件、地点或人物编号重复或无效')
    }
    return ok(view)
  } catch {
    return fail('INVALID_ARGUMENT', '世界观格式无效')
  }
}

/** 仅覆盖面板认识的键。旧文件扩展字段保留，列表按 ID 保留扩展，不能按位置串到另一人。 */
function mergeWorldview(previous: unknown, view: WorldviewBase): Row {
  const old = record(previous) ? previous : {}
  const next: Row = { ...old, ...view }
  for (const key of ['laws', 'region', 'social', 'time', 'phenology', 'society', 'economy', 'bridge'] as const) {
    if (record(old[key])) next[key] = { ...old[key], ...view[key] }
  }
  const region = old['region']
  if (record(region) && record(region['senses'])) {
    (next['region'] as Row)['senses'] = { ...region['senses'], ...view.region.senses }
  }
  for (const [key, id] of [['places', 'placeId'], ['events', 'eventId'], ['npcs', 'npcId']] as const) {
    const rows = old[key]
    if (!Array.isArray(rows)) continue
    const byId = new Map(rows.filter(record).map((row) => [row[id], row]))
    next[key] = view[key].map((row) => ({ ...byId.get((row as unknown as Row)[id]), ...row }))
  }
  // 与磁盘 JSON 语义一致，清空可选字段时移除旧值。
  return JSON.parse(JSON.stringify(next)) as Row
}

export function saveWorldview(store: Pick<PersonaStore, 'readWorldbook' | 'writeWorldbook'>, patch: Row): Result<Row> {
  if (Object.keys(patch).some((key) => key !== 'worldview' && key !== 'worldviewVersion') ||
      typeof patch['worldviewVersion'] !== 'string') {
    return fail('INVALID_ARGUMENT', '世界观需单独保存并携带读取版本')
  }
  const parsed = parseWorldview(patch['worldview'])
  if (!parsed.ok) return parsed
  const book = store.readWorldbook()
  if (!book) return fail('NOT_FOUND', '世界书不存在或无法读取')
  const valid = validateWorldbook(book)
  if (!valid.ok) return valid
  if (patch['worldviewVersion'] !== worldviewVersion(book)) {
    return fail('CONFLICT_REVISION', '世界观已在别处修改，请保留草稿并刷新后再保存')
  }
  const worldview = mergeWorldview(book['worldview'], parsed.value)
  const unchanged = isDeepStrictEqual(book['worldview'], worldview)
  const next = { ...book, worldview }
  if (!unchanged) {
    try {
      store.writeWorldbook(next)
      const saved = store.readWorldbook()
      if (!saved) {
        store.writeWorldbook(book)
        return fail('UNAVAILABLE', '保存后读回失败，已恢复原世界书')
      }
      if (!isDeepStrictEqual(saved, next)) {
        return fail('CONFLICT_REVISION', '写入后世界书发生变化，请刷新核对')
      }
    } catch {
      return fail('UNAVAILABLE', '世界书写入或复验失败，请刷新核对')
    }
  }
  return ok({
    worldviewVersion: worldviewVersion(next), unchanged,
    changed: unchanged ? [] : ['worldview'], layers: unchanged ? [] : ['worldbook'],
  })
}
