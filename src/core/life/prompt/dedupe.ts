/**
 * 生活层 · Prompt 贡献 · 与记忆召回去重（互斥规则）
 *
 * 问题：同一条事实如果既出现在"近期经历"块、又出现在记忆召回里，模型会把它当两件事，
 * 于是在一轮对话里说两遍，或者把它们当"两件不同的事"编出因果。
 *
 * 方向（能实现的那一半）：本层能决定**自己**输出什么，决定不了记忆召回返回什么。所以：
 * 1. 召回里已经有的事件 → 从我的块里剔除（`dedupeAgainstRecall`）；
 * 2. 我收进块里的事件 → 输出 `excludedFromRecall`，装配层据此在召回结果里过滤掉（契约 `RecallHit` 可筛）。
 * 两个方向都做，互斥才是闭环，而不是"我这边去重就完事"。
 *
 * 判定口径（两条，任一命中即算重复）：
 * - **结构判定**（首选）：召回的 `source.kind === 'life-event'` 且 `source.locator` 等于账本事实 ID；
 * - **文本兜底**：召回正文与事实摘要高度重合（归一化后互为子串且长度 ≥ 12 字）。
 *   兜底只在结构判定缺失时使用——它可能误判，但没有它，跨 Provider 的召回就会漏去重。
 *
 * 失败语义：不失败；输入缺字段时退化为"不去重"并记入 `warnings`（宁可重复也不误删）。
 * 超时行为：纯计算。
 */
import type { RecallResult } from '../../../contracts/providers/memory.ts'

/** 召回片段（本层视角的最小形状）。 */
export interface RecalledFragment {
  readonly memoryId: string
  readonly content: string
  /** 若这条召回引用的是生活事件，给出账本事实 ID。 */
  readonly lifeEventId?: string
  readonly score?: number
}

/** 从契约召回结果提取片段（只取去重要用的字段，不碰 Provider 内部）。 */
export function fragmentsFromRecall(result: RecallResult | undefined): RecalledFragment[] {
  if (!result) return []
  return result.hits.map((hit) => ({
    memoryId: String(hit.memoryId),
    content: hit.content,
    ...(hit.source?.kind === 'life-event' && hit.source.locator !== undefined
      ? { lifeEventId: hit.source.locator }
      : {}),
    score: hit.score,
  }))
}

/** 召回里已经出现的事件 ID 集合。 */
export function recalledEventIds(fragments: readonly RecalledFragment[]): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const fragment of fragments) {
    if (fragment.lifeEventId !== undefined) ids.add(fragment.lifeEventId)
  }
  return ids
}

/** 归一化：去掉空白与标点，只留正文，用于文本兜底判定。 */
export function normalizeForCompare(text: string): string {
  return text.replace(/[\s，。、；：！？（）()「」『』"',.!?;:]/g, '')
}

/** 文本兜底判定：互为子串且足够长。 */
export function contentOverlaps(a: string, b: string): boolean {
  const left = normalizeForCompare(a)
  const right = normalizeForCompare(b)
  if (left.length < 12 || right.length < 12) return false
  return left.includes(right) || right.includes(left)
}

/** 去重结果。 */
export interface DedupeResult {
  /** 保留的行 ID（按输入顺序）。 */
  readonly keptLineIds: readonly string[]
  /** 被剔除的行 ID → 原因。 */
  readonly dropped: readonly { readonly lineId: string; readonly reason: string }[]
  readonly warnings: readonly string[]
}

/** 候选行（本层只关心 ID、事实 ID 与用于兜底比对的文本）。 */
export interface DedupeCandidate {
  readonly lineId: string
  readonly factIds: readonly string[]
  readonly text: string
}

/**
 * 把候选行与召回片段做互斥。
 *
 * 结构判定优先；文本兜底只在结构信息缺失（`lifeEventId` 未给出）时参与，避免误删。
 */
export function dedupeAgainstRecall(
  candidates: readonly DedupeCandidate[],
  fragments: readonly RecalledFragment[]
): DedupeResult {
  const warnings: string[] = []
  const structuralIds = recalledEventIds(fragments)
  const textual = fragments.filter((fragment) => fragment.lifeEventId === undefined)
  if (fragments.length > 0 && structuralIds.size === 0) {
    warnings.push('召回片段没有 life-event 来源信息，只做了文本兜底去重（可能漏判）')
  }

  const dropped: { lineId: string; reason: string }[] = []
  const keptLineIds: string[] = []
  for (const candidate of candidates) {
    const byStructure = candidate.factIds.find((factId) => structuralIds.has(factId))
    if (byStructure !== undefined) {
      dropped.push({ lineId: candidate.lineId, reason: `结构去重：召回已包含事件 ${byStructure}` })
      continue
    }
    const byText = textual.find((fragment) => contentOverlaps(fragment.content, candidate.text))
    if (byText !== undefined) {
      dropped.push({ lineId: candidate.lineId, reason: `文本去重：与召回 ${byText.memoryId} 高度重合` })
      continue
    }
    keptLineIds.push(candidate.lineId)
  }
  return { keptLineIds, dropped, warnings }
}
