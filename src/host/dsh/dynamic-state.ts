/**
 * `dynamic-state.json` 的读写（2026-11-09）。
 *
 * ## 为什么单独一个文件
 *
 * `character.json` 是**人写的基座**，`dynamic-state.json` 是**生成器写的当前值**。
 * 混在一起的后果见设计文档：
 * ```
 * ✗ 生成器改状态会覆盖人填的内容
 * ✗ 人改基座会抹掉衍生进度
 * ✗ 没法回答"这个值是谁定的"
 * ```
 *
 * ## 可丢弃
 *
 * 这个文件**丢了不坏** —— 删除后所有进度回到基座里的初始值，
 * 相当于"她回到刚设定好的那天"。所以写盘失败不该阻塞任何主流程。
 *
 * ## 原子写
 *
 * 先写 `.tmp` 再 `rename`。和 `knowledge-store.ts` 一样的做法：
 * 中途被打断不会留下半个 JSON。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'

import { emptyState, type DynamicState, type SettlementDay } from '../../core/persona/settlement.ts'

export interface DynamicStateStore {
  read(): DynamicState
  write(state: DynamicState): void
  /** 重置为"什么都没发生过"（面板上的"让她重新开始"）。 */
  reset(): void
  /** 状态文件路径（排障用）。 */
  path(): string
}

const STATE_VERSION = 1

/** 宽容读取：任何字段坏了都退回默认，不抛错。 */
function normalizeState(raw: unknown): DynamicState | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>

  const num = (value: unknown, fallback: number): number =>
    typeof value === 'number' && Number.isFinite(value) ? value : fallback
  const str = (value: unknown): string => (typeof value === 'string' ? value : '')

  const settledThrough = str(record['settledThrough'])
  if (settledThrough.length === 0) return undefined

  const interests: Record<string, { heat: number; skill: number }> = {}
  const rawInterests = record['interests']
  if (typeof rawInterests === 'object' && rawInterests !== null) {
    for (const [id, value] of Object.entries(rawInterests as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const item = value as Record<string, unknown>
      interests[id] = { heat: num(item['heat'], 0), skill: num(item['skill'], 0) }
    }
  }

  const identities: Record<string, { seniority: number; status: string; title?: string }> = {}
  const rawIdentities = record['identities']
  if (typeof rawIdentities === 'object' && rawIdentities !== null) {
    for (const [id, value] of Object.entries(rawIdentities as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const item = value as Record<string, unknown>
      identities[id] = {
        seniority: num(item['seniority'], 0),
        status: str(item['status']) || 'active',
        ...(typeof item['title'] === 'string' ? { title: item['title'] } : {}),
      }
    }
  }

  const goals: Record<string, { progress: number; archivedAt?: string }> = {}
  const rawGoals = record['goals']
  if (typeof rawGoals === 'object' && rawGoals !== null) {
    for (const [id, value] of Object.entries(rawGoals as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const item = value as Record<string, unknown>
      goals[id] = {
        progress: num(item['progress'], 0),
        ...(typeof item['archivedAt'] === 'string' ? { archivedAt: item['archivedAt'] } : {}),
      }
    }
  }

  const history: SettlementDay[] = []
  if (Array.isArray(record['history'])) {
    for (const entry of record['history']) {
      if (typeof entry !== 'object' || entry === null) continue
      const item = entry as Record<string, unknown>
      const date = str(item['date'])
      if (date.length === 0) continue
      const changes = Array.isArray(item['changes'])
        ? item['changes'].flatMap((rawChange) => {
            if (typeof rawChange !== 'object' || rawChange === null) return []
            const change = rawChange as Record<string, unknown>
            return [
              {
                kind: str(change['kind']),
                id: str(change['id']),
                field: str(change['field']),
                from: typeof change['from'] === 'number' ? change['from'] : str(change['from']),
                to: typeof change['to'] === 'number' ? change['to'] : str(change['to']),
                because: str(change['because']),
              },
            ]
          })
        : []
      history.push({ date, changes })
    }
  }

  const npcs: Record<string, { closeness: number; tension: number; trend: string; scale: string }> = {}
  const rawNpcs = record['npcs']
  if (typeof rawNpcs === 'object' && rawNpcs !== null && !Array.isArray(rawNpcs)) {
    for (const [id, value] of Object.entries(rawNpcs as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue
      const item = value as Record<string, unknown>
      npcs[id] = {
        closeness: num(item['closeness'], 50),
        tension: num(item['tension'], 20),
        trend: str(item['trend']) || 'stable',
        /* 量纲记错了会把 0-100 数据写成 0-5，所以只认这两个值 */
        scale: str(item['scale']) === 'percent' ? 'percent' : 'stored-5',
      }
    }
  }

  return { settledThrough, interests, identities, goals, npcs, history: history.slice(-30) }
}

export function createDynamicStateStore(options: { readonly dataDir: string }): DynamicStateStore {
  const file = path.join(options.dataDir, 'dynamic-state.json')

  return {
    read() {
      if (!existsSync(file)) {
        /*
         * 文件不存在 = 她还没开始过日子。
         *
         * `settledThrough` 用空串表示"一天都没结算过" ——
         * 用今天的日期会让她第一天就停止结算。
         */
        return emptyState('')
      }
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
        return normalizeState(parsed) ?? emptyState('')
      } catch {
        /* 文件坏了就当没有 —— 这个文件是可丢弃的，不该因为它让插件起不来 */
        return emptyState('')
      }
    },

    write(state) {
      mkdirSync(options.dataDir, { recursive: true })
      const payload = {
        schemaVersion: STATE_VERSION,
        kind: 'dynamic-state',
        updatedAt: new Date().toISOString(),
        ...state,
      }
      /* 原子写：先 tmp 再 rename，中途被打断不会留半个 JSON */
      const tmp = `${file}.tmp`
      writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
      renameSync(tmp, file)
    },

    reset() {
      this.write(emptyState(''))
    },

    path() {
      return file
    },
  }
}
