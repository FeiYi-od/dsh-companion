/**
 * 写操作状态机（纯逻辑，可单测；不碰网络、不碰 DOM）
 *
 * 为什么单独抽出来：§10.8 的写操作里，真正难测的不是"发请求"，
 * 而是**什么时候允许发**（危险操作确认门）、**失败后是什么状态**（409 冲突 / 202 不确定 / 5xx），
 * 以及**改完到底影响没影响召回**。这三件事都能用纯函数表达，也就都能单测。
 *
 * 危险分级（§10.8 硬要求：不可逆操作不能和普通操作一个手感）：
 *   - `forget`：退出召回，需**输入确认词** `遗忘`
 *   - `delete`：级联清理，需**输入确认词** `删除`
 *   - 其余（approve/correct/merge/pin/unpin/archive/restore/unforget/export）：二次确认即可
 *
 * G13 补全（2026-12）：契约 `MemoryMutation` 里的 `archive/restore/unpin/unforget`
 * 此前在面板上**没有按钮**（ORDER 缺席），用户只能靠正门动作绕路。
 * 四个都是可逆的状态迁移，所以全部 normal 档。
 */

export type MutationKind =
  | 'approve'
  | 'correct'
  | 'merge'
  | 'pin'
  | 'unpin'
  | 'archive'
  | 'restore'
  | 'forget'
  | 'unforget'
  | 'delete'
  | 'export'

export type DangerLevel = 'normal' | 'confirm-word' | 'long-press'

export interface MutationSpec {
  readonly kind: MutationKind
  readonly label: string
  readonly danger: DangerLevel
  /** 需要输入的确认词（仅 danger === 'confirm-word' 时有值）。 */
  readonly confirmWord?: string
  /** 人话影响预览：点下去之前必须让用户知道会发生什么。 */
  readonly impact: string
  /** 是否写操作（export 不是写，但它也要走鉴权接口）。 */
  readonly mutates: boolean
}

export const MUTATION_SPECS: Record<MutationKind, MutationSpec> = {
  approve: {
    kind: 'approve',
    label: '批准',
    danger: 'normal',
    mutates: true,
    impact: '这条从候选进入正式记忆，**下一轮召回就可能被引用**。',
  },
  correct: {
    kind: 'correct',
    label: '纠正',
    danger: 'normal',
    mutates: true,
    impact: '正文会被新值替换，旧值保留在修改记录里；召回从此使用新值。',
  },
  merge: {
    kind: 'merge',
    label: '合并',
    danger: 'normal',
    mutates: true,
    impact: '与目标记忆合并成一条；重复项标记为 merged，不再单独召回。',
  },
  pin: {
    kind: 'pin',
    label: '置顶',
    danger: 'normal',
    mutates: true,
    impact: '提高优先级，仍然参与正常召回。',
  },
  /*
   * G13 补全（2026-12）：契约里一直有、面板上一直没有按钮的四个状态迁移。
   * 全部可逆 → normal 档（危险确认词只留给不可逆的 forget/delete）。
   */
  unpin: {
    kind: 'unpin',
    label: '取消置顶',
    danger: 'normal',
    mutates: true,
    impact: '解除置顶：恢复常规排序与召回权重，记忆本身不变。',
  },
  archive: {
    kind: 'archive',
    label: '归档',
    danger: 'normal',
    mutates: true,
    impact: '移出默认召回视图（数据保留）：列表默认不再显示，需要时可「恢复」。',
  },
  restore: {
    kind: 'restore',
    label: '恢复',
    danger: 'normal',
    mutates: true,
    impact: '从归档回到默认视图：重新参与列表与召回（归档的反向操作）。',
  },
  forget: {
    kind: 'forget',
    label: '遗忘',
    danger: 'confirm-word',
    confirmWord: '遗忘',
    mutates: true,
    impact: '退出召回：正文保留但**不再被引用**，直到被重新记住。此操作不可撤销。',
  },
  unforget: {
    kind: 'unforget',
    label: '恢复召回',
    danger: 'normal',
    mutates: true,
    impact: '重新记起：这条记忆回到可召回状态（「遗忘」的反向操作，可反复使用）。',
  },
  delete: {
    kind: 'delete',
    label: '删除',
    danger: 'confirm-word',
    confirmWord: '删除',
    mutates: true,
    impact: '标记删除并级联清理：正文/检索文本/证据摘录一并清空，索引从召回中移除。',
  },
  export: {
    kind: 'export',
    label: '导出',
    danger: 'normal',
    mutates: false,
    impact: '生成一次性导出口令，凭它走鉴权下载；界面不显示文件路径。',
  },
}

/** 状态机的全部状态。`conflict` 与 `uncertain` 是**并列的终态**，不是错误。 */
export type MutationPhase = 'idle' | 'confirming' | 'submitting' | 'ok' | 'conflict' | 'uncertain' | 'error'

export interface MutationState {
  readonly phase: MutationPhase
  readonly kind?: MutationKind
  readonly memoryId?: string
  /** 用户已输入的确认词（危险操作用）。 */
  readonly confirmText?: string
  /** 409 时携带当前值，供冲突面板展示"左草稿 / 右当前值"。 */
  readonly currentRevision?: number
  /** 202 时的提示键（面板据此给"去诊断页看出站回执"入口）。 */
  readonly noteKey?: string
  /** 出错时的错误码（`CONFLICT_REVISION` / `UNCERTAIN_RESULT` / 其它）。 */
  readonly code?: string
  readonly message?: string
}

export const INITIAL_STATE: MutationState = { phase: 'idle' }

export type MutationEvent =
  | { readonly type: 'open'; readonly kind: MutationKind; readonly memoryId: string; readonly currentRevision: number }
  | { readonly type: 'type-confirm'; readonly text: string }
  | { readonly type: 'submit' }
  | { readonly type: 'succeed'; readonly revision: number }
  | { readonly type: 'conflict'; readonly currentRevision: number }
  | { readonly type: 'uncertain' }
  | { readonly type: 'fail'; readonly code: string; readonly message: string }
  | { readonly type: 'dismiss' }

/** 危险操作必须确认词完全匹配——少一个字都不发请求。 */
export function confirmSatisfied(state: MutationState): boolean {
  if (state.kind === undefined) return false
  const spec = MUTATION_SPECS[state.kind]
  if (spec.danger !== 'confirm-word') return true
  return (state.confirmText ?? '').trim() === (spec.confirmWord ?? '')
}

/** 当前状态能不能真的发请求（UI 用它决定按钮 disabled）。 */
export function canSubmit(state: MutationState): boolean {
  if (state.phase !== 'confirming') return false
  return confirmSatisfied(state)
}

// ───────────────────────── 发请求前的最后门禁（m108 / GLM #6） ─────────────────────────

export interface MutationGateInput {
  readonly kind: MutationKind
  readonly memoryId: string
  /** correct 的新值草稿（用户要改成的正文）。 */
  readonly draft: string
  /** 当前正文：correct 的「未改动」判定用。缺省时退化为只拦空草稿。 */
  readonly currentContent?: string
  /** merge 的目标记忆（不含自身；契约 merge 变体要求 `memoryIds`）。 */
  readonly mergeTargetIds?: readonly string[]
}

export interface MutationGate {
  readonly ok: boolean
  /** 拦下时的人话原因：按钮 tooltip / 提示条直接渲染，不各处自己编。 */
  readonly reason?: string
}

/**
 * 发请求前的最后门禁（纯函数，单测盯着）：
 *
 * - `merge`：契约变体是 `{ action:'merge', memoryIds, reason, expectedRevision }` ——
 *   服务端 switch 的是 `mutation.memoryIds`，空/缺目标只能换来 400/500。
 *   面板当前没有多选入口，没目标时**停用按钮**而不是把残缺请求发出去看报错。
 * - `correct`：空草稿、或草稿与当前正文一致时不发 —— 那次提交只会空转一次
 *   修订（revision +1），什么都没改。
 *
 * `canSubmit`（确认词门）管的是"用户确认了没有"，这里管的是"这个请求本身
 * 成不成立"——两道门缺一不可。
 */
export function canRunMutation(input: MutationGateInput): MutationGate {
  if (input.kind === 'merge') {
    const targets = (input.mergeTargetIds ?? []).filter((id) => id.length > 0 && id !== input.memoryId)
    if (targets.length === 0) {
      return { ok: false, reason: '合并需要先选定至少一条目标记忆（memoryIds）；当前没有可合并的目标，不会发出请求。' }
    }
    return { ok: true }
  }
  if (input.kind === 'correct') {
    const draft = input.draft.trim()
    if (draft.length === 0) {
      return { ok: false, reason: '纠正需要新内容：先在下方草稿框输入要改成的正文。' }
    }
    if (input.currentContent !== undefined && draft === input.currentContent.trim()) {
      return { ok: false, reason: '草稿与当前正文相同：提交只会空转一次修订，不会改动任何内容。' }
    }
    return { ok: true }
  }
  return { ok: true }
}

/** 状态迁移：唯一入口，UI 只 dispatch 事件，不自己 if/else 改状态。 */
export function reduce(state: MutationState, event: MutationEvent): MutationState {
  switch (event.type) {
    case 'open':
      return {
        phase: 'confirming',
        kind: event.kind,
        memoryId: event.memoryId,
        currentRevision: event.currentRevision,
        confirmText: MUTATION_SPECS[event.kind].danger === 'confirm-word' ? '' : undefined,
      }
    case 'type-confirm':
      return { ...state, confirmText: event.text }
    case 'submit':
      // 门禁：确认不满足就不进 submitting（这条是"缺确认词不发请求"的机器保证）
      return canSubmit(state) ? { ...state, phase: 'submitting' } : state
    case 'succeed':
      return { ...state, phase: 'ok', currentRevision: event.revision, code: undefined, message: undefined }
    case 'conflict':
      return { ...state, phase: 'conflict', code: 'CONFLICT_REVISION', currentRevision: event.currentRevision, noteKey: 'conflict.reload-or-resubmit' }
    case 'uncertain':
      return { ...state, phase: 'uncertain', code: 'UNCERTAIN_RESULT', noteKey: 'uncertain.do-not-resend' }
    case 'fail':
      return { ...state, phase: 'error', code: event.code, message: event.message }
    case 'dismiss':
      return INITIAL_STATE
    default:
      return state
  }
}

/** 三个分支的固定提示文案（界面只读这里，避免各处自己编）。 */
/*
 * 失败文案表。
 *
 * 类型写成 **`Record<string, ...>` 与「已知 key 的精确形状」的交叉**，不是单纯的
 * `Record<string, ...>` —— 因为 `noUncheckedIndexedAccess` 下 `Record<string, T>`
 * 的任何访问都是 `T | undefined`，于是 `FAILURE_COPY.UNCERTAIN_RESULT.title`
 * 会报「可能为 undefined」，而它明明是个常量字面量。
 *
 * 交叉之后两边都对：
 * ```
 * FAILURE_COPY.UNCERTAIN_RESULT   → 精确类型（不用判空）
 * FAILURE_COPY[state.code]        → T | undefined（动态键仍须判空，这是对的）
 * ```
 */
export const FAILURE_COPY: Record<string, { title: string; body: string; action: string }> & {
  CONFLICT_REVISION: { title: string; body: string; action: string }
  UNCERTAIN_RESULT: { title: string; body: string; action: string }
  PAYLOAD_TOO_LARGE: { title: string; body: string; action: string }
  RATE_LIMITED: { title: string; body: string; action: string }
  UNAVAILABLE: { title: string; body: string; action: string }
  BACKEND_ERROR: { title: string; body: string; action: string }
} = {
  CONFLICT_REVISION: {
    title: '这条记忆已被改动',
    body: '你看到的不是最新版本。请对照右侧当前值，选择重载或基于新版本重提交——**不会自动合并**。',
    action: '重载最新值',
  },
  UNCERTAIN_RESULT: {
    title: '结果不确定，未重发',
    body: '写操作可能已经生效。为避免重复写入，面板没有自动重试；请先核对当前值，再去"安全诊断"看这次出站回执。',
    action: '去安全诊断看出站回执',
  },
  PAYLOAD_TOO_LARGE: { title: '内容过大', body: '单次提交不得超过 256 KiB，请拆分后再试。', action: '知道了' },
  RATE_LIMITED: { title: '太频繁', body: '短时间内提交过多，稍后再试。', action: '知道了' },
  UNAVAILABLE: { title: '服务不可达', body: '写操作没有送达，本地视图保持原样。', action: '知道了' },
  BACKEND_ERROR: { title: '服务内部错误', body: '写操作结果未知，请先核对当前值再决定。', action: '知道了' },
}

// ───────────────────────── 召回影响（验收组 9 的核心） ─────────────────────────

export interface RecallPreviewLike {
  readonly injected?: readonly { readonly memoryId?: string; readonly uid?: string }[]
  readonly candidates?: readonly { readonly memoryId?: string; readonly uid?: string; readonly dropped?: string }[]
}

export interface RecallDelta {
  readonly wasInjected: boolean
  readonly stillInjected: boolean
  /** 从 injected 消失、且在 candidates 里带上了丢弃归因 → 才叫"改完真的影响召回"。 */
  readonly droppedReason?: string
  readonly verdict: 'affected' | 'unaffected' | 'unknown'
}

const idsOf = (list: RecallPreviewLike['injected']): Set<string> => {
  const out = new Set<string>()
  for (const item of list ?? []) {
    const id = item.memoryId ?? item.uid
    if (id !== undefined) out.add(id)
  }
  return out
}

/**
 * 纯函数：比较改前/改后的 `diagnostics(query).recallPreview`，回答
 * "这条记忆是否真的从注入里消失、以及它被丢弃的归因是什么"。
 *
 * 三态而不是布尔：没有改前快照时**不能**说"没影响"，只能说"未知"（诚实优先）。
 */
export function recallDelta(memoryId: string, before: RecallPreviewLike | undefined, after: RecallPreviewLike | undefined): RecallDelta {
  if (before === undefined && after === undefined) return { wasInjected: false, stillInjected: false, verdict: 'unknown' }
  const beforeIds = idsOf(before?.injected)
  const afterIds = idsOf(after?.injected)
  const wasInjected = beforeIds.has(memoryId)
  const stillInjected = afterIds.has(memoryId)
  const dropped = (after?.candidates ?? []).find((item) => (item.memoryId ?? item.uid) === memoryId)?.dropped

  if (before === undefined) return { wasInjected, stillInjected, droppedReason: dropped, verdict: 'unknown' }
  if (!wasInjected) return { wasInjected, stillInjected, droppedReason: dropped, verdict: 'unknown' }
  if (stillInjected) return { wasInjected, stillInjected, droppedReason: dropped, verdict: 'unaffected' }
  return { wasInjected, stillInjected, droppedReason: dropped, verdict: 'affected' }
}

/** 面板上显示的一句话结论（避免各处自己拼文案）。 */
export function describeDelta(delta: RecallDelta): string {
  switch (delta.verdict) {
    case 'affected':
      return delta.droppedReason === undefined
        ? '改前这条在注入里，改后已不在注入中（未带丢弃归因）'
        : `改前在注入里，改后已退出，归因：${delta.droppedReason}`
    case 'unaffected':
      return '改前改后都仍在注入里——说明这次写操作没有影响本轮召回'
    default:
      return '需要改前快照才能判断影响；当前无法下结论'
  }
}


// ───────────────────────── 409 冲突三选一（纯函数） ─────────────────────────

export type ConflictAction = 'reload' | 'resubmit' | 'cancel'

export interface ConflictResolution {
  /** 会不会再次发写请求。 */
  readonly willResubmit: boolean
  /** 重提交时使用的 expectedRevision（reload 取服务端值，resubmit 也必须用服务端值）。 */
  readonly expectedRevision?: number
  /** 放下之后的状态。 */
  readonly nextPhase: MutationPhase
  /** 是否保留用户草稿。 */
  readonly keepDraft: boolean
}

/**
 * 冲突三选一：**没有任何一条会自动合并**。
 * - reload：丢弃草稿，取服务端最新值（不再发写请求）
 * - resubmit：保留草稿，用**服务端当前 revision** 重发（不是自己 +1）
 * - cancel：保留草稿、什么都不发
 */
export function resolveConflict(action: ConflictAction, currentRevision: number): ConflictResolution {
  switch (action) {
    case 'reload':
      return { willResubmit: false, expectedRevision: currentRevision, nextPhase: 'idle', keepDraft: false }
    case 'resubmit':
      return { willResubmit: true, expectedRevision: currentRevision, nextPhase: 'submitting', keepDraft: true }
    default:
      return { willResubmit: false, expectedRevision: currentRevision, nextPhase: 'idle', keepDraft: true }
  }
}
