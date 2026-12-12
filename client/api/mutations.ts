/**
 * 写操作执行器：把状态机接到真实 API 上（只换 transport 就能联调）
 *
 * 契约要点（dev-contracts §11.4）：
 *   - 成功：用返回的 `revision` 失效本地缓存（**不许自己 +1**）；
 *   - `409`：带当前值进冲突态，绝不自动合并；
 *   - `202`：进"不确定"态，**不重发**；
 *   - 其它错误：保留本地视图不变（界面不许说改了其实没改）。
 */

import type { MemoryApi } from './memory.ts'
import { PanelApiError } from './transport.ts'
import {
  MUTATION_SPECS,
  type MutationEvent,
  type MutationKind,
  type MutationState,
  type RecallDelta,
  type RecallPreviewLike,
  recallDelta,
} from './mutation-machine.ts'

export interface MutationRequest {
  readonly kind: MutationKind
  readonly memoryId: string
  readonly expectedRevision: number
  /** correct/merge 需要的新值或目标 id。 */
  readonly patch?: Record<string, unknown>
  /** 危险操作的确认词（由 UI 传入；这里再校验一次，双保险）。 */
  readonly confirmText?: string
  /** 当前查看范围（受众），写操作必须显式带上。 */
  readonly audience?: { readonly role?: string; readonly contactId?: string; readonly groupId?: string }
}

export interface MutationOutcome {
  readonly events: readonly MutationEvent[]
  readonly revision?: number
}

const mutationBody = (request: MutationRequest): Record<string, unknown> => {
  // expectedRevision 必须进 mutation 体：契约的乐观锁字段在这里，不在传输层的 ticket 里
  const base = { memoryId: request.memoryId, expectedRevision: request.expectedRevision, ...(request.patch ?? {}) }
  /*
   * 契约字段是 `action`（`MemoryMutation`），服务端 `query-service` 就 switch 它。
   * 第一版这里写成了 `type` —— 真服务端上所有面板写操作都会落到
   * UNSUPPORTED_CAPABILITY（`mapStatusForAction(undefined)`）。
   * 修正后仍镜像一份 `type`，兼容只认 `type` 的旧 fixture / 旧宿主分发层。
   */
  const withAction = (kind: MutationKind): Record<string, unknown> => ({ action: kind, type: kind, ...base })
  switch (request.kind) {
    case 'approve':
      return withAction('approve')
    case 'correct':
      return withAction('correct')
    case 'merge':
      return withAction('merge')
    case 'pin':
      return withAction('pin')
    case 'unpin':
      return withAction('unpin')
    case 'archive':
      return withAction('archive')
    case 'restore':
      return withAction('restore')
    case 'forget':
      return withAction('forget')
    case 'unforget':
      return withAction('unforget')
    case 'delete':
      return withAction('delete')
    case 'export':
      return withAction('export')
    default:
      return { action: String(request.kind), type: String(request.kind), ...base }
  }
}

/**
 * 执行一次写操作，返回该 dispatch 的事件序列（UI 直接喂给 `reduce`）。
 * 危险操作确认词不匹配时**不产生任何请求**——返回空事件，界面状态不变。
 */
export async function performMutation(api: MemoryApi, request: MutationRequest): Promise<MutationOutcome> {
  const spec = MUTATION_SPECS[request.kind]
  if (spec.danger === 'confirm-word' && (request.confirmText ?? '').trim() !== (spec.confirmWord ?? '')) {
    return { events: [] }
  }

  try {
    const raw = await api.mutate(mutationBody(request), request.audience ?? { role: 'panel_admin' }, request.expectedRevision)
    const result = raw as { revision?: number; affected?: readonly string[]; uncertain?: boolean; exportId?: string }
    if (result?.uncertain === true) return { events: [{ type: 'uncertain' }] }
    return { events: [{ type: 'succeed', revision: result?.revision ?? request.expectedRevision }], revision: result?.revision }
  } catch (error) {
    if (error instanceof PanelApiError) {
      if (error.code === 'CONFLICT_REVISION') {
        // 冲突时尽量拿到"当前值"给冲突面板；拿不到就用请求里的旧值
        const current = await api
          .get(request.memoryId)
          .then((value) => (value as { revision?: number }).revision ?? request.expectedRevision)
          .catch(() => request.expectedRevision)
        return { events: [{ type: 'conflict', currentRevision: current }] }
      }
      if (error.code === 'UNCERTAIN_RESULT' || error.uncertain) return { events: [{ type: 'uncertain' }] }
      return { events: [{ type: 'fail', code: error.code, message: error.message }] }
    }
    return { events: [{ type: 'fail', code: 'UNAVAILABLE', message: String(error).slice(0, 140) }] }
  }
}

/**
 * 召回影响对比：同一筛选下改前/改后各跑一次 `diagnostics(query)`。
 * 任一时刻取不到就返回 `unknown`，**不拿"没数据"冒充"没影响"**。
 */
export async function measureRecallImpact(
  api: MemoryApi,
  memoryId: string,
  query: unknown,
  before: RecallPreviewLike | undefined,
): Promise<{ before: RecallPreviewLike | undefined; after: RecallPreviewLike | undefined; delta: RecallDelta }> {
  const after = await api
    .diagnostics(query)
    .then((value) => (value as { recallPreview?: RecallPreviewLike }).recallPreview)
    .catch(() => undefined)
  return { before, after, delta: recallDelta(memoryId, before, after) }
}

/** 读取一次"改前快照"（写操作前调用）。 */
export async function snapshotRecall(api: MemoryApi, query: unknown): Promise<RecallPreviewLike | undefined> {
  return api
    .diagnostics(query)
    .then((value) => (value as { recallPreview?: RecallPreviewLike }).recallPreview)
    .catch(() => undefined)
}

export type { MutationState }
