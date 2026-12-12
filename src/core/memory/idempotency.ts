/**
 * 记忆核心 · 写入幂等（§09.11 写超时不盲切后端、不产生双份）
 *
 * 问题：抽取管线是异步的，一次 `write()` 可能超时，而超时**不代表没写进去**。
 * 如果上层这时切换后端重试，就会产生两条同样的记忆；如果直接放弃，就会丢记忆。
 *
 * 解法（本文件三件套 + `memory(idem_key)` 唯一索引兜底）：
 * 1. 写之前落一条 `memory_write_intent(state='inflight')`；
 * 2. 写成功后 `committed`，写失败后 `failed`；
 * 3. 超时则**保持 inflight**，由对账器（reconciler）用**同一个 `idem_key`** 复查目标：
 *    查得到 → `committed`；查不到且未超次数 → 重投**同一后端**；超次数 → `failed` 交面板处理。
 *
 * 硬约束：
 * - **只允许重试同一后端**。`target` 字段就是为此存在；切后端等于制造双份（§09.11）。
 * - 重复 `beginWriteIntent` 必须幂等（同一个 `idem_key` 只增一次 `attempts`）。
 * - `committed` 之后再次写入同一个 `idem_key`，必须返回**原来那条 `mem_uid`**，不新建。
 *
 * 失败语义：所有函数都抛 `Error`（属基础设施错误），业务失败由调用方映射成 `Result`。
 */
import type { DatabaseSync } from 'node:sqlite'

/** 写入意图状态。 */
export type WriteIntentState = 'inflight' | 'committed' | 'failed' | 'abandoned'

/** 一条写入意图。 */
export interface WriteIntent {
  readonly idemKey: string
  readonly payloadJson: string
  readonly target: string
  readonly state: WriteIntentState
  readonly attempts: number
  readonly lastError: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

/** 默认目标标识（默认记忆服务自身）。 */
export const DEFAULT_WRITE_TARGET = 'default'

/** 最大自动重投次数；超过即判定 `failed`，交面板人工处理。 */
export const MAX_WRITE_ATTEMPTS = 3

function mapRow(row: {
  idem_key: string
  payload_json: string
  target: string
  state: string
  attempts: number
  last_error: string | null
  created_at: number
  updated_at: number
}): WriteIntent {
  return {
    idemKey: row.idem_key,
    payloadJson: row.payload_json,
    target: row.target,
    state: row.state as WriteIntentState,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

/** 读写入意图；不存在返回 `undefined`。 */
export function readWriteIntent(db: DatabaseSync, idemKey: string): WriteIntent | undefined {
  const row = db
    .prepare(
      `select idem_key, payload_json, target, state, attempts, last_error, created_at, updated_at
       from memory_write_intent where idem_key = ?`,
    )
    .get(idemKey) as Parameters<typeof mapRow>[0] | undefined
  return row === undefined ? undefined : mapRow(row)
}

/**
 * 开始一次写入（幂等）。
 *
 * - 不存在 → 新建 `inflight`，`attempts = 1`；
 * - 已存在且 `committed` → **不改状态**，返回原意图（调用方据此直接返回已写入结果）；
 * - 已存在且 `inflight`/`failed` → `attempts + 1`，状态改回 `inflight`（重投同一后端）。
 *
 * @returns 当前意图（调用方须先看 `state` 再决定是否真的执行写入）。
 */
export function beginWriteIntent(
  db: DatabaseSync,
  input: {
    readonly idemKey: string
    readonly payloadJson: string
    readonly target?: string
    readonly now: number
  },
): WriteIntent {
  const target = input.target ?? DEFAULT_WRITE_TARGET
  const existing = readWriteIntent(db, input.idemKey)

  if (existing === undefined) {
    db.prepare(
      `insert into memory_write_intent
         (idem_key, payload_json, target, state, attempts, last_error, created_at, updated_at)
       values (?, ?, ?, 'inflight', 1, null, ?, ?)`,
    ).run(input.idemKey, input.payloadJson, target, input.now, input.now)
    return {
      idemKey: input.idemKey,
      payloadJson: input.payloadJson,
      target,
      state: 'inflight',
      attempts: 1,
      lastError: null,
      createdAt: input.now,
      updatedAt: input.now,
    }
  }

  // 已提交：绝不重写、绝不重复计数 —— 这正是"幂等"的核心。
  if (existing.state === 'committed') return existing

  const attempts = existing.attempts + 1
  db.prepare(
    `update memory_write_intent
       set payload_json = ?, target = ?, state = 'inflight', attempts = ?, updated_at = ?
     where idem_key = ?`,
  ).run(input.payloadJson, target, attempts, input.now, input.idemKey)

  return {
    ...existing,
    payloadJson: input.payloadJson,
    target,
    state: 'inflight',
    attempts,
    updatedAt: input.now,
  }
}

/** 标记写入已提交。 */
export function commitWriteIntent(db: DatabaseSync, idemKey: string, now: number): void {
  db.prepare(
    `update memory_write_intent set state = 'committed', last_error = null, updated_at = ?
     where idem_key = ?`,
  ).run(now, idemKey)
}

/**
 * 标记写入失败。
 *
 * `attempts >= MAX_WRITE_ATTEMPTS` 时直接置 `failed`（不再自动重投），否则置回 `inflight`
 * 表示"允许对账器再试一次同一后端"。
 */
export function failWriteIntent(
  db: DatabaseSync,
  idemKey: string,
  error: string,
  now: number,
): 'inflight' | 'failed' {
  const existing = readWriteIntent(db, idemKey)
  const attempts = existing?.attempts ?? 1
  const state: 'inflight' | 'failed' = attempts >= MAX_WRITE_ATTEMPTS ? 'failed' : 'inflight'
  db.prepare(
    `update memory_write_intent set state = ?, last_error = ?, updated_at = ? where idem_key = ?`,
  ).run(state, error, now, idemKey)
  return state
}

/** 标记放弃（不可重试的业务失败，例如防污染拦截）。 */
export function abandonWriteIntent(
  db: DatabaseSync,
  idemKey: string,
  reason: string,
  now: number,
): void {
  db.prepare(
    `update memory_write_intent set state = 'abandoned', last_error = ?, updated_at = ?
     where idem_key = ?`,
  ).run(reason, now, idemKey)
}

/**
 * 对账器要复查的意图：`inflight` 且已停止更新超过 `staleAfterMs`。
 *
 * 只挑 `inflight`：`committed` 已确认，`failed` 已交人工，`abandoned` 不再重试。
 */
export function listStaleInflightIntents(
  db: DatabaseSync,
  staleBefore: number,
  limit = 50,
): readonly WriteIntent[] {
  const rows = db
    .prepare(
      `select idem_key, payload_json, target, state, attempts, last_error, created_at, updated_at
       from memory_write_intent
       where state = 'inflight' and updated_at <= ?
       order by updated_at limit ?`,
    )
    .all(staleBefore, limit) as Parameters<typeof mapRow>[0][]
  return rows.map(mapRow)
}

/**
 * 对账结论：把 `inflight` 收紧为 `committed`。
 *
 * 场景：写请求超时了，但对账器发现**目标里其实已经有这条记录**（`memory.idem_key` 命中），
 * 说明写入其实成功了 —— 此时必须补记 `committed`，而不是重投。
 */
export function reconcileAsCommitted(db: DatabaseSync, idemKey: string, now: number): void {
  db.prepare(
    `update memory_write_intent set state = 'committed', last_error = null, updated_at = ?
     where idem_key = ? and state = 'inflight'`,
  ).run(now, idemKey)
}

/** 各状态计数（诊断用）。 */
export function countWriteIntents(db: DatabaseSync): Readonly<Record<string, number>> {
  const rows = db
    .prepare('select state, count(*) as c from memory_write_intent group by state')
    .all() as { state: string; c: number | bigint }[]
  const out: Record<string, number> = {}
  for (const row of rows) out[row.state] = Number(row.c)
  return out
}
