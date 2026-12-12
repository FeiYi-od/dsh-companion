import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { LifeEngineSnapshot } from '../../core/life/index.ts'

/** 角色设定改变时禁止静默把旧生活状态套进另一个人设。 */
export function lifePersonaHash(character: unknown, worldbook: unknown): string {
  return createHash('sha256').update(JSON.stringify([character, worldbook])).digest('hex')
}

function isSnapshot(value: unknown): value is LifeEngineSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const s = value as Record<string, unknown>
  if (s.version !== 1 || typeof s.nowMs !== 'number' || !Number.isFinite(s.nowMs)) return false
  if (typeof s.locationPlaceId !== 'string' || typeof s.body !== 'object' || s.body === null || Array.isArray(s.body)) return false
  const body = s.body as Record<string, unknown>
  if (!['energy', 'sleepDebtMin', 'hunger', 'fatigue', 'stress', 'mood', 'socialWillingness', 'atMs']
    .every((key) => typeof body[key] === 'number' && Number.isFinite(body[key]))) return false
  if (!Array.isArray(s.activities) || !Array.isArray(s.projects)) return false
  if (!s.activities.every((entry) => typeof entry === 'object' && entry !== null && typeof entry.activityId === 'string')) return false
  if (typeof s.ledger !== 'object' || s.ledger === null || Array.isArray(s.ledger)) return false
  const ledger = s.ledger as Record<string, unknown>
  return ledger.version === 1 && typeof ledger.botIdentityId === 'string' && typeof ledger.worldId === 'string'
    && typeof ledger.revision === 'number' && Number.isSafeInteger(ledger.revision) && ledger.revision >= 0
    && Array.isArray(ledger.facts) && Array.isArray(ledger.draws)
    && ledger.facts.every((entry) => typeof entry === 'object' && entry !== null)
    && ledger.draws.every((entry) => typeof entry === 'object' && entry !== null && typeof entry.purposeKey === 'string')
}

export function loadLifeSnapshot(db: DatabaseSync, personaHash: string): LifeEngineSnapshot | undefined {
  const row = db.prepare('select persona_hash, payload from companion_life_snapshot where id = 1').get()
  if (row === undefined) return undefined
  if (row.persona_hash !== personaHash) throw new Error('生活快照与当前人设不匹配，需先备份并明确迁移')
  if (typeof row.payload !== 'string') throw new Error('生活快照格式错误，保留原数据供恢复')
  let data: unknown
  try { data = JSON.parse(row.payload) } catch { throw new Error('生活快照无法解析，保留原数据供恢复') }
  if (!isSnapshot(data) || data.ledger.botIdentityId !== 'active') throw new Error('生活快照校验失败，保留原数据供恢复')
  return data
}

/**
 * 快照加载结果（2026-11-09）。
 *
 * 原来的 `loadLifeSnapshot` 在**人设换了**（personaHash 不匹配）时直接抛错，
 * 上层 `catch` 把整个生活引擎标记为不可用 —— 换个角色，她就没日程了。
 *
 * 那不是"保护数据"，那是"换个角色就瘫痪"。
 *
 * 这个类型把三种情况分开：
 * ```
 * none       没有快照（第一次跑）
 * ok         快照能用
 * mismatch   有快照但属于上一个人设 —— 调用方该**重新初始化**，
 *            同时把旧快照留着（不删），用户想回滚还能回
 * ```
 */
export type SnapshotLoad =
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly snapshot: LifeEngineSnapshot }
  | { readonly kind: 'mismatch'; readonly oldHash: string; readonly newHash: string }

/**
 * 容错版快照加载。
 *
 * 和 `loadLifeSnapshot` 的区别：**人设不匹配不抛错**，而是返回 `mismatch`。
 * 真正的数据损坏（格式错、校验失败）仍然抛 —— 那种该让人看见。
 */
export function loadLifeSnapshotSafe(db: DatabaseSync, personaHash: string): SnapshotLoad {
  let row: unknown
  try {
    row = db.prepare('select persona_hash, payload from companion_life_snapshot where id = 1').get()
  } catch {
    /* 表还不存在 —— 全新安装 */
    return { kind: 'none' }
  }
  if (row === undefined || row === null) return { kind: 'none' }

  const record = row as Record<string, unknown>
  const oldHash = typeof record['persona_hash'] === 'string' ? record['persona_hash'] : ''
  if (oldHash !== personaHash) {
    return { kind: 'mismatch', oldHash, newHash: personaHash }
  }

  /* 人设对得上，剩下的是真正的数据完整性问题 —— 这些该抛 */
  return { kind: 'ok', snapshot: loadLifeSnapshot(db, personaHash) as LifeEngineSnapshot }
}

export function saveLifeSnapshot(db: DatabaseSync, personaHash: string, snapshot: LifeEngineSnapshot): void {
  if (!isSnapshot(snapshot) || snapshot.ledger.botIdentityId !== 'active') throw new Error('拒绝保存无效生活快照')
  db.prepare(`insert into companion_life_snapshot (id, persona_hash, payload, updated_at)
    values (1, ?, ?, ?) on conflict(id) do update set
    persona_hash = excluded.persona_hash, payload = excluded.payload, updated_at = excluded.updated_at`)
    .run(personaHash, JSON.stringify(snapshot), new Date().toISOString())
}
