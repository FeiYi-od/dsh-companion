/**
 * 记忆详情里的写操作面板（§10.8 七种操作 + 乐观锁 + 召回影响）
 *
 * 契约：不改 `src/`；本轮用 transport 直连 fixture 写端点验证，
 * **未经真服务端联调**（CSRF/角色/413 等分支要在 M4 用真 WebServer 复验）。
 */

import { useMemo, useState } from 'react'
import { Button, Notice, Panel } from '../design-system/components/index.ts'
import type { MemoryApi } from '../api/memory.ts'
import {
  FAILURE_COPY,
  MUTATION_SPECS,
  canRunMutation,
  canSubmit,
  describeDelta,
  reduce,
  type MutationKind,
  type MutationState,
  type RecallDelta,
} from '../api/mutation-machine.ts'
import { measureRecallImpact, performMutation, snapshotRecall } from '../api/mutations.ts'
import { resolveConflict } from '../api/mutation-machine.ts'
import { ConflictModal, type ConflictAction } from './ConflictModal.tsx'

export interface MutationPanelProps {
  readonly api?: MemoryApi
  readonly memoryId: string
  readonly revision: number
  /** 当前筛选（用于改前/改后跑同一个 diagnostics）。 */
  readonly query: unknown
  /**
   * 当前正文（m108 / GLM #6）：correct 的「未改动」判定用 —— 草稿与它一致时
   * 提交只会空转一次修订。缺省时退化为只拦空草稿。
   */
  readonly currentContent?: string
  /**
   * merge 的目标记忆（契约 `memoryIds`）。当前面板没有多选入口 → 缺省为空，
   * 合并按钮**停用**并说明原因（此前点它发的是缺 memoryIds 的请求，服务端只能 400/500）。
   * 有值时当前记忆作为存留主记忆（服务端取 memoryIds[0]），目标们被标记 merged。
   */
  readonly mergeTargetIds?: readonly string[]
  /** 写成功后通知外层刷新列表/详情。 */
  readonly onMutated?: (revision: number) => void
  /** 能否去诊断页（外层传进来的导航回调）。 */
  readonly onOpenDiagnostics?: () => void
}

/*
 * 动作顺序（G13 补全，2026-12）：契约里的可逆状态迁移全部上按钮 ——
 * `unpin / archive / restore / unforget` 此前缺席，用户只能绕路。
 * 排列原则：正向动作在前，反向紧随（pin → unpin / archive → restore / forget → unforget），
 * 不可逆的 forget/delete 压轴，export 收尾。
 */
const ORDER: readonly MutationKind[] = [
  'approve', 'correct', 'merge',
  'pin', 'unpin',
  'archive', 'restore',
  'forget', 'unforget',
  'delete', 'export',
]

export function MutationPanel({ api, memoryId, revision, query, currentContent, mergeTargetIds, onMutated, onOpenDiagnostics }: MutationPanelProps) {
  const [state, setState] = useState<MutationState>({ phase: 'idle' })
  const [impact, setImpact] = useState<{ before?: unknown; after?: unknown; delta: RecallDelta } | undefined>(undefined)
  /** correct 的草稿（用户要改成的值）。 */
  const [draft, setDraft] = useState('')
  /** 409 时抓到的服务端当前值，供冲突面板右侧展示。 */
  const [conflictCurrent, setConflictCurrent] = useState<{ content: string; revision: number } | undefined>(undefined)
  const dispatch = (event: Parameters<typeof reduce>[1]): void => setState((current) => reduce(current, event))

  /** merge 目标（剔除空值与自身），契约要求至少一条才算请求成立。 */
  const mergeTargets = useMemo(
    () => (mergeTargetIds ?? []).filter((id) => id.length > 0 && id !== memoryId),
    [mergeTargetIds, memoryId],
  )
  /** 发请求前的最后门禁（m108 / GLM #6）：按钮 disabled、tooltip、提交守卫共用一份判定。 */
  const gateOf = (kind: MutationKind) => canRunMutation({ kind, memoryId, draft, currentContent, mergeTargetIds: mergeTargets })
  const mergeGate = gateOf('merge')
  const correctGate = gateOf('correct')

  const run = async (kind: MutationKind): Promise<void> => {
    if (!api) return
    // 双保险：按钮已按同一门禁 disabled，这里再拦一次（键盘/程序化路径也进不来）。
    if (!gateOf(kind).ok) return
    const opened = reduce({ phase: 'idle' } as MutationState, { type: 'open', kind, memoryId, currentRevision: revision })
    if (MUTATION_SPECS[kind].danger === 'confirm-word') {
      // 危险操作：先等确认词，不自动提交
      setState(opened)
      return
    }
    // 一次性推进到 submitting（避免两次 setState 的竞态：open 还没落地就 submit）
    setState(reduce(opened, { type: 'submit' }))
    await submit(kind, undefined)
  }

  const submit = async (kind: MutationKind, confirmText: string | undefined, expectedRevision?: number): Promise<void> => {
    if (!api) return
    const useRevision = expectedRevision ?? revision
    // 改前快照：forget/delete 才需要（其它写操作也顺手取，便于以后扩展）
    const before = kind === 'forget' || kind === 'delete' ? await snapshotRecall(api, query) : undefined
    const patch =
      kind === 'correct' && draft.trim().length > 0
        ? { content: draft.trim() }
        : kind === 'merge'
          // 契约 merge 变体要求 memoryIds + reason；当前记忆为存留主记忆（memoryIds[0]）
          ? { memoryIds: [memoryId, ...mergeTargets], reason: '面板合并：重复记忆并入当前条目' }
          : undefined
    const outcome = await performMutation(api, { kind, memoryId, expectedRevision: useRevision, patch, confirmText, audience: { role: 'panel_admin' } })
    setState((current) => outcome.events.reduce((acc, event) => reduce(acc, event), current))
    if (outcome.events.some((event) => event.type === 'conflict') && api) {
      const snapshot = await api.get(memoryId).catch(() => undefined)
      const shape = snapshot as { contentFull?: string; content?: string; revision?: number } | undefined
      if (shape) setConflictCurrent({ content: shape.contentFull ?? shape.content ?? '', revision: shape.revision ?? 0 })
    }
    const succeeded = outcome.events.some((event) => event.type === 'succeed')
    if (succeeded) {
      onMutated?.(outcome.revision ?? revision)
      const measured = await measureRecallImpact(api, memoryId, query, before as never)
      setImpact(measured)
    }
  }

  const copy = state.code !== undefined ? FAILURE_COPY[state.code] : undefined

  return (
    <Panel title="写操作" variant="plain" subtitle="全部经统一记忆服务写回">
      <div className="dshc-row" role="group" aria-label="记忆写操作">
        {ORDER.map((kind) => {
          const spec = MUTATION_SPECS[kind]
          const busy = state.phase === 'submitting' && state.kind === kind
          /*
           * m108 / GLM #6：请求本身不成立的动作直接停用 ——
           * merge 缺 memoryIds（服务端 400/500）、correct 空草稿或未改动
           * （no-op 修订号 +1）。tooltip 换成拦下的原因，正常动作仍给影响预览。
           */
          const gate = gateOf(kind)
          const blocked = !gate.ok
          return (
            <Button
              key={kind}
              variant={spec.danger === 'confirm-word' ? 'secondary' : 'ghost'}
              size="sm"
              loading={busy}
              disabled={!api || state.phase === 'submitting' || blocked}
              onClick={() => void run(kind)}
              title={blocked ? gate.reason : spec.impact}
            >
              {spec.label}
              {spec.danger === 'confirm-word' ? '（不可逆）' : ''}
            </Button>
          )
        })}
      </div>

      {/*
        * 停用原因常驻展示（不只靠悬停 tooltip）：merge 当前没有多选入口，
        * 这行会一直在，用户不用猜按钮为什么灰。
        */}
      {!mergeGate.ok ? <p className="dshc-read__meta">{mergeGate.reason}</p> : null}

      {/* 草稿输入常驻：否则用户得先点「纠正」才能填草稿（顺序死锁） */}
      {true ? (
        <label className="dshc-read__meta">
          要改成：
          <input
            className="dshc-input"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            aria-label="纠正后的内容"
            placeholder="输入新内容后再点「纠正」"
          />
        </label>
      ) : null}
      {/* 草稿已填但被门禁拦下（与当前正文一致）→ 说明为什么「纠正」还停着；空草稿靠 placeholder 说明。 */}
      {draft.trim().length > 0 && !correctGate.ok ? <p className="dshc-read__meta">{correctGate.reason}</p> : null}
      {state.phase === 'confirming' && state.kind !== undefined && MUTATION_SPECS[state.kind].danger === 'confirm-word' ? (
        <div className="dshc-stack">
          <Notice kind="warn" variant="inline" title={`确认“${MUTATION_SPECS[state.kind].label}”`}>
            {MUTATION_SPECS[state.kind].impact}
          </Notice>
          <label className="dshc-read__meta">
            输入「{MUTATION_SPECS[state.kind].confirmWord}」以继续：
            <input
              className="dshc-input"
              value={state.confirmText ?? ''}
              onChange={(event) => dispatch({ type: 'type-confirm', text: event.target.value })}
              aria-label="确认词"
            />
          </label>
          <div className="dshc-row">
            <Button
              variant="danger"
              size="sm"
              disabled={!canSubmit(state)}
              onClick={() => {
                const kind = state.kind as MutationKind
                dispatch({ type: 'submit' })
                void submit(kind, state.confirmText)
              }}
            >
              确认{MUTATION_SPECS[state.kind].label}
            </Button>
            <Button variant="ghost" size="sm" onClick={() => dispatch({ type: 'dismiss' })}>
              取消
            </Button>
          </div>
        </div>
      ) : null}

      <ConflictModal
        open={state.phase === 'conflict'}
        draft={draft}
        current={conflictCurrent?.content ?? '（未能读取当前值）'}
        yourRevision={revision}
        currentRevision={conflictCurrent?.revision ?? state.currentRevision ?? revision}
        busy={state.phase === 'submitting'}
        onAction={(action: ConflictAction) => {
          const resolution = resolveConflict(action, conflictCurrent?.revision ?? state.currentRevision ?? revision)
          setState((current) => ({ ...current, phase: resolution.nextPhase }))
          if (!resolution.willResubmit) return
          const kind = state.kind
          if (kind === undefined) return
          void submit(kind, state.confirmText, resolution.expectedRevision)
        }}
      />

      {state.phase === 'uncertain' ? (
        <Notice kind="warn" variant="inline" title={FAILURE_COPY.UNCERTAIN_RESULT.title}>
          {FAILURE_COPY.UNCERTAIN_RESULT.body}
          <div className="dshc-row">
            <Button variant="secondary" size="sm" onClick={onOpenDiagnostics}>
              {FAILURE_COPY.UNCERTAIN_RESULT.action}
            </Button>
          </div>
        </Notice>
      ) : null}

      {state.phase === 'error' && copy ? (
        <Notice kind="danger" variant="inline" title={copy.title}>
          {copy.body}
          <div className="dshc-row">
            <span className="dshc-read__meta">错误码 {state.code}</span>
            <Button variant="ghost" size="sm" onClick={() => dispatch({ type: 'dismiss' })}>
              {copy.action}
            </Button>
          </div>
        </Notice>
      ) : null}

      {state.phase === 'ok' ? (
        <Notice kind="success" variant="inline" title="已写回">
          修订号已更新为 r{state.currentRevision}（用服务端返回值，不是本地 +1）。
        </Notice>
      ) : null}

      {impact !== undefined ? (
        <Notice kind={impact.delta.verdict === 'affected' ? 'success' : 'info'} variant="inline" title="召回影响">
          {describeDelta(impact.delta)}
          <div className="dshc-read__meta">
            改前注入 {Array.isArray((impact.before as { injected?: unknown[] } | undefined)?.injected) ? ((impact.before as { injected: unknown[] }).injected.length) : '—'} 条 ·
            改后注入 {Array.isArray((impact.after as { injected?: unknown[] } | undefined)?.injected) ? ((impact.after as { injected: unknown[] }).injected.length) : '—'} 条
          </div>
        </Notice>
      ) : null}
    </Panel>
  )
}
