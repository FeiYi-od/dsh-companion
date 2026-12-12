/**
 * 表达层 · 表达形式轮换（借鉴设计迁移 §4 的机制，不抄实现）
 *
 * 治的是"越聊越单薄"：不加轮换，模型会永远用同一个舒服的开头（"嗯哼""哈哈""确实"），
 * 一周下来像同一条消息重复了五十遍。
 *
 * 机制（三条都是从 §4 提炼的）：
 * 1. **没用过的权重最高**：新加入的形式先轮到一次，不会排在一堆"宠儿"后面永远吃灰；
 * 2. **用过的立即降权、随后随时间平滑恢复**：频率降低长期权重，但**永不归零**
 *    （`minWeight` 默认 0，意味着"用得多只降概率，不删除作者写进来的形式"）；
 * 3. **同一段对话内不连续用同一种开头**：这条是硬约束，不靠概率。
 *
 * 抽样用显式种子（`purposeKey`），同一轮重放得到同一选择——与 §08.11 同源。
 */
import { makeRng } from '../life/random.ts'

/** 一种可轮换的表达形式（开头/句式/语气词……由调用方定义语义）。 */
export interface ExpressionForm {
  readonly formId: string
  /** 展示用文本（进提示词时给模型看的示例）。 */
  readonly text: string
  /** 归类：同一次对话里"同类别连续"也算重复。 */
  readonly family: string
}

/** 使用记录（注入次数 + 最近一次注入时刻）。 */
export interface FormUsage {
  readonly injections: number
  readonly lastUsedAtMs?: number
}

/** 轮换参数。 */
export interface RotationConfig {
  /** 从未使用过的形式的权重（相对"刚用过"的基线）。 */
  readonly unusedWeight: number
  /** 用过的形式：降权半衰（次）。频率越高权重越低。 */
  readonly frequencyHalfLife: number
  /** 权重下限：0 表示"永不删除"。 */
  readonly minWeight: number
  /** 恢复窗口（毫秒）：距上次使用越久，权重越接近满值。 */
  readonly recoveryMs: number
}

export const DEFAULT_ROTATION: RotationConfig = {
  unusedWeight: 5,
  frequencyHalfLife: 4,
  minWeight: 0,
  recoveryMs: 14 * 24 * 3_600_000,
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(1, Math.max(0, value))
}

/**
 * 有效权重。
 *
 * 三步：未使用 → 直接给 `unusedWeight`（保证"每条都轮到"）；用过 → 频率降权 × 时间恢复；
 * 最后夹到 `minWeight` 之上（默认 0，即永不淘汰）。
 */
export function effectiveWeight(
  usage: FormUsage | undefined,
  nowMs: number,
  config: RotationConfig = DEFAULT_ROTATION
): number {
  if (usage === undefined || usage.injections <= 0) return config.unusedWeight
  const frequency = 1 / (1 + usage.injections / Math.max(1, config.frequencyHalfLife))
  const last = usage.lastUsedAtMs ?? nowMs
  const elapsed = Math.max(0, nowMs - last)
  const recovery = clamp01(elapsed / Math.max(1, config.recoveryMs))
  const weight = frequency * (0.15 + 0.85 * recovery)
  return Math.max(config.minWeight, weight)
}

/** 最近一次选择（用于"不连续"约束）。 */
export interface RotationState {
  readonly usage: Map<string, FormUsage>
  readonly lastFormId?: string
  readonly lastFamily?: string
}

export function createRotationState(): RotationState {
  return { usage: new Map() }
}

/** 选择结果。 */
export interface RotationPick {
  readonly form: ExpressionForm
  /** 参与抽样的候选（剔除被"不连续"规则排除的）。 */
  readonly candidates: readonly { readonly formId: string; readonly weight: number }[]
  /** 被排除的形式与原因（可解释）。 */
  readonly excluded: readonly { readonly formId: string; readonly reason: string }[]
  readonly roll: number
  readonly totalWeight: number
}

/**
 * 选一种形式。
 *
 * @param purposeKey 种子键（同一轮重放必须一致，例如 `expression:${conversationId}:${turnIndex}`）
 * @param forms 可选形式池（空池直接抛错，调用方必须保证有内容）
 * @param state 轮换状态（会被就地更新：记录注入次数与时刻）
 */
export function pickForm(
  purposeKey: string,
  forms: readonly ExpressionForm[],
  state: RotationState,
  nowMs: number,
  config: RotationConfig = DEFAULT_ROTATION
): RotationPick {
  if (forms.length === 0) throw new Error('表达形式池为空：调用方必须在编译期保证至少有一种形式')
  const excluded: { formId: string; reason: string }[] = []
  const eligible = forms.filter((form) => {
    if (form.formId === state.lastFormId) {
      excluded.push({ formId: form.formId, reason: '与上一轮同一种形式（不连续约束）' })
      return false
    }
    if (state.lastFamily !== undefined && form.family === state.lastFamily && forms.length > 1) {
      excluded.push({ formId: form.formId, reason: `与上一轮同族（${form.family}）` })
      return false
    }
    return true
  })
  // 全被排除时（只有一种形式 / 全是同族）退回全池——宁可连续，也不能不说话
  const pool = eligible.length > 0 ? eligible : forms
  const candidates = pool.map((form) => ({ formId: form.formId, weight: effectiveWeight(state.usage.get(form.formId), nowMs, config) }))
  const totalWeight = candidates.reduce((sum, entry) => sum + entry.weight, 0)
  const roll = makeRng(purposeKey)() * (totalWeight > 0 ? totalWeight : 1)

  let cursor = 0
  let chosen = pool[pool.length - 1] as ExpressionForm
  for (let index = 0; index < pool.length; index += 1) {
    const form = pool[index] as ExpressionForm
    const weight = candidates[index]?.weight ?? 0
    cursor += weight
    if (roll <= cursor) {
      chosen = form
      break
    }
  }

  recordInjection(state, chosen, nowMs)
  return { form: chosen, candidates, excluded, roll, totalWeight }
}

/** 记录一次注入（只对**确认注入**的形式 +1，与 §08.11 的计数口径一致）。 */
export function recordInjection(state: RotationState, form: ExpressionForm, nowMs: number): void {
  const previous = state.usage.get(form.formId)
  state.usage.set(form.formId, {
    injections: (previous?.injections ?? 0) + 1,
    lastUsedAtMs: nowMs,
  })
  ;(state as { lastFormId?: string }).lastFormId = form.formId
  ;(state as { lastFamily?: string }).lastFamily = form.family
}

/** 只读快照（面板用）。 */
export function rotationSnapshot(state: RotationState): {
  readonly forms: readonly { readonly formId: string; readonly injections: number; readonly lastUsedAtMs?: number }[]
} {
  return {
    forms: [...state.usage.entries()].map(([formId, usage]) => ({
      formId,
      injections: usage.injections,
      ...(usage.lastUsedAtMs === undefined ? {} : { lastUsedAtMs: usage.lastUsedAtMs }),
    })),
  }
}
