/**
 * 生活层 · Prompt 贡献 · 类型与预算工具
 *
 * 作用域：把生活引擎的**领域状态**变成"可注入 system prompt 的内容"。本层是纯函数 + 纯数据：
 * 不读宿主、不注册 section、不发请求——宿主侧（`src/host/dsh/prompt-sections.ts`）只负责注册与顺序。
 * 这样领域知识（哪些事实重要、什么该说、什么永远不说）留在 `src/core/`，漏不进适配层。
 *
 * 三条硬规则（写在这里，实现不许绕）：
 * 1. **每块都能反查到账本事实**：每行内容都带 `[e:<factId>]` 回跳标记 + `refs` 里的 `LifeEventRef`。
 * 2. **超预算按"相关度 × 新鲜度"裁剪，不切字符串**：整行丢弃并计数，绝不在句子中间截断
 *    （截断会产生"她今天在修复室补"这种半句，模型会自己补完，等于我们帮它编）。
 * 3. **section 的存续与顺序固定**：空块也要占位（写"（暂无）"），否则 KV cache 前缀会随内容抖动。
 *
 * 失败语义：不失败；内容不足时返回更短的块并置 `omittedCount`。
 * 超时行为：纯计算。
 */
import type { LifeEventRef, LifeFact } from '../../../contracts/life-events.ts'

/**
 * 摘要块的固定槽位（数值越小越靠前）。
 *
 * **这些数字是契约的一部分**：宿主侧与面板都按它排序，改数字等于改装配顺序。
 * 槽位是"形状"，内容是"液体"——形状固定，液体随便换，前缀才稳。
 */
export const SECTION_SLOTS = {
  /** 人格与身份（稳定内容，几乎不变）。 */
  persona: 10,
  /** 工具协议与能力说明（稳定内容，随工具集变化，不随对话变化）。 */
  toolProtocol: 20,
  /** 当前生活状态（每轮可能变）。 */
  lifeState: 30,
  /** 近期经历（随账本增长）。 */
  recentExperience: 40,
  /** 记忆召回（每次查询结果不同）。 */
  memoryRecall: 50,
} as const

/** 槽位名。 */
export type SectionSlot = keyof typeof SECTION_SLOTS

/** 一个 Prompt 摘要块（domain 产物；宿主只注册，不改内容）。 */
export interface PromptSectionDraft {
  /** 稳定 section id（宿主注册键，带插件命名空间）。 */
  readonly sectionId: string
  readonly slot: SectionSlot
  /** 排序值，来自 `SECTION_SLOTS`。 */
  readonly order: number
  readonly title: string
  /** 正文（已按预算裁剪；空块写占位符，不省略整块）。 */
  readonly body: string
  readonly usedChars: number
  readonly budgetChars: number
  /** 是否发生裁剪（不代表内容不足）。 */
  readonly truncated: boolean
  /** 被丢弃的行数（按分数裁剪掉的那些）。 */
  readonly omittedCount: number
  /** 内容是否会随轮次变化。`false` 的块构成 KV cache 的稳定前缀。 */
  readonly volatile: boolean
  /** 回跳引用：面板证据抽屉与"这句话凭什么这么说"都用它。 */
  readonly refs: readonly LifeEventRef[]
  /** 字段来源说明（给人看的可审计信息，不进 prompt 正文）。 */
  readonly sources: readonly string[]
  /** 因隐私被剔除的条目（只记类型与原因，不记正文）。 */
  readonly redactions: readonly string[]
}

/** 排好序的行（内部用）。 */
export interface RankedLine {
  /** 稳定标识（事实 ID / 项目 ID），用于去重与回跳。 */
  readonly lineId: string
  readonly text: string
  /** 相关度 × 新鲜度，越大越该留。 */
  readonly score: number
  readonly refs: readonly LifeEventRef[]
}

/** 裁剪结果。 */
export interface FitResult {
  /** 按**原始顺序**保留的行。 */
  readonly kept: readonly RankedLine[]
  readonly omittedCount: number
  readonly usedChars: number
  readonly truncated: boolean
}

/** 字符数（按 Unicode 码点，与 `ContextBudget.maxChars` 同口径）。 */
export function charCount(text: string): number {
  return [...text].length
}

/**
 * 按预算装入行：**按分数选择、按原顺序输出、整行取舍**。
 *
 * @param lines 候选行（顺序即输出顺序）
 * @param budgetChars 正文字符预算
 * @param reserveLines 必须优先保留的行（例如"现在几点了、在哪"），它们先占预算
 */
export function fitWithinBudget(
  lines: readonly RankedLine[],
  budgetChars: number,
  reserveLines: readonly RankedLine[] = []
): FitResult {
  const kept = new Set<string>()
  let used = 0
  const tryAdd = (line: RankedLine): boolean => {
    const cost = charCount(line.text) + 1 // +1 为换行
    if (used + cost > budgetChars) return false
    kept.add(line.lineId)
    used += cost
    return true
  }

  for (const line of reserveLines) tryAdd(line)
  const rest = [...lines].filter((line) => !kept.has(line.lineId)).sort((a, b) => b.score - a.score)
  for (const line of rest) tryAdd(line)

  const keptInOrder = lines.filter((line) => kept.has(line.lineId))
  return {
    kept: keptInOrder,
    omittedCount: lines.length - keptInOrder.length,
    usedChars: used,
    truncated: keptInOrder.length < lines.length,
  }
}

/** 新鲜度衰减：默认 24 小时半衰期。 */
export function freshnessOf(fact: LifeFact, nowMs: number, halfLifeHours = 24): number {
  const at = Date.parse(fact.validFrom)
  if (!Number.isFinite(at)) return 0
  const ageHours = Math.max(0, (nowMs - at) / 3_600_000)
  return Math.pow(0.5, ageHours / halfLifeHours)
}

/** 相关度 × 新鲜度（本层统一打分口径）。 */
export function combinedScore(relevance: number, fact: LifeFact | undefined, nowMs: number): number {
  const freshness = fact ? freshnessOf(fact, nowMs) : 0.5
  return Math.min(1, Math.max(0, relevance)) * (0.35 + 0.65 * freshness)
}

/** 把事实转成回跳引用（契约冻结形状）。 */
export function eventRefOf(fact: LifeFact): LifeEventRef {
  return {
    eventId: fact.factId,
    occurredAt: fact.validFrom,
    sourceKind: fact.source.kind,
    stateRevision: fact.revision,
  }
}

/** 行尾回跳标记：让每一次输出都能指回账本（也方便测试断言可追溯）。 */
export function refToken(factId: string): string {
  return `[e:${factId}]`
}
