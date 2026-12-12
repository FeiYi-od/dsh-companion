/**
 * 生活层 · Prompt 贡献 · 近期经历块
 *
 * 内容：最近已提交的生活事件（尤其"没做成"的），每条带 `[e:<factId>]` 与 `LifeEventRef` 回跳，
 * 让模型能在对话里自然提起（"你昨天那个折页最后还是没压平吧"），而不是凭空寒暄。
 *
 * 预算：默认 400 字、最多 5 条；**按重要性 × 新鲜度裁剪整行**，不切字符串。
 * 重要性口径：失败 0.95 > 只有一点 0.6 > 完成 0.4，再乘新鲜度衰减。
 *
 * 互斥：与记忆召回双向去重（见 `dedupe.ts`）。
 * 永不进入：`imagined` 来源、被隐私门拦住的条目、以及墓碑记忆（记忆侧职责，本层只声明）。
 *
 * 失败语义：不失败；内容不足返回更短的块。
 * 超时行为：纯计算。
 */
import type { LifeEventRef, LifeFact } from '../../../contracts/life-events.ts'
import { dedupeAgainstRecall, type RecalledFragment } from './dedupe.ts'
import {
  charCount,
  combinedScore,
  eventRefOf,
  fitWithinBudget,
  refToken,
  type PromptSectionDraft,
  type RankedLine,
} from './types.ts'

/** 近期经历块默认预算。 */
export const DEFAULT_RECENT_BUDGET = 400
/** 默认最多几条。 */
export const DEFAULT_RECENT_ITEMS = 5

/** 构造输入。 */
export interface RecentExperienceInput {
  readonly facts: readonly LifeFact[]
  /** 记忆召回片段（用于互斥去重）。 */
  readonly recalled?: readonly RecalledFragment[]
  /** 观众视角（低披露受众拿不到失败细节）。 */
  readonly viewer?: { readonly role: string; readonly openness?: number }
  readonly budgetChars?: number
  readonly maxItems?: number
  readonly nowMs: number
}

/** 结果。 */
export interface RecentExperienceResult {
  readonly section: PromptSectionDraft
  /** 被互斥规则剔除的行（面板可展示"为什么这条没进 prompt"）。 */
  readonly dedupedOut: readonly { readonly lineId: string; readonly reason: string }[]
  /** 本块已包含的事件 ID：装配层据此从召回结果里剔除，避免重复注入。 */
  readonly excludedFromRecall: readonly string[]
  readonly warnings: readonly string[]
}

const MAX_REASON_CHARS = 34

/**
 * 生成近期经历块。
 *
 * 每条一行：`· 6 日 19:30 补试修页——没做成：手抖，补纸对不齐帘纹 [e:fact-…]`
 */
export function buildRecentExperienceSection(input: RecentExperienceInput): RecentExperienceResult {
  const budget = input.budgetChars ?? DEFAULT_RECENT_BUDGET
  const maxItems = input.maxItems ?? DEFAULT_RECENT_ITEMS
  const openness = input.viewer?.openness ?? 5
  const redactions: string[] = []
  const warnings: string[] = []

  const outcomeByActivity = new Map<string, LifeFact>()
  for (const fact of input.facts) {
    const match = /^activity\.(.+)\.outcome$/.exec(fact.key)
    if (match?.[1]) outcomeByActivity.set(match[1], fact)
  }

  const stateFacts = input.facts
    .filter((fact) => fact.key.startsWith('activity.') && fact.key.endsWith('.state'))
    .filter((fact) => fact.value === 'completed' || fact.value === 'failed')
    .sort((a, b) => Date.parse(b.validFrom) - Date.parse(a.validFrom))

  const lines: RankedLine[] = []
  const seenActivity = new Set<string>()
  for (const stateFact of stateFacts) {
    const activityId = stateFact.key.slice('activity.'.length, -'.state'.length)
    if (seenActivity.has(activityId)) continue
    seenActivity.add(activityId)

    // 永不进入：想象来源
    if (stateFact.source.kind === 'imagined') {
      redactions.push(`${activityId}：imagined 来源不进 prompt`)
      continue
    }
    const outcome = outcomeByActivity.get(activityId)
    const outcomeValue = asRecord(outcome?.value)
    const failed = stateFact.value === 'failed'
    const progress = Number(outcomeValue?.['progressDelta'] ?? (failed ? 0 : 1))
    const summary = String(outcomeValue?.['summary'] ?? '').trim() || activityId
    const reason = String(outcomeValue?.['reason'] ?? '').trim()

    // 低披露受众：失败细节剔除，只留"有事没成"这类粗粒度
    if (failed && openness <= 2) {
      redactions.push(`${activityId}：受众开放度 ${openness}，剔除失败细节`)
      continue
    }

    const importance = failed ? 0.95 : progress <= 0.6 ? 0.6 : 0.4
    const when = formatShortTime(stateFact.validFrom)
    const tail = failed
      ? `没做成${reason && reason !== summary ? `：${clip(reason, MAX_REASON_CHARS)}` : ''}`
      : progress <= 0.6
        ? `只做了一点（进度 ${Math.round(progress * 100)}%）`
        : '做完了'
    const refs: LifeEventRef[] = [eventRefOf(stateFact), ...(outcome ? [eventRefOf(outcome)] : [])]
    lines.push({
      lineId: activityId,
      text: `· ${when} ${clip(summary, 30)}——${tail} ${refToken(stateFact.factId)}`,
      score: combinedScore(importance, stateFact, input.nowMs),
      refs,
    })
  }

  // 互斥去重：召回里已有的事件不再进本块
  const dedupe = dedupeAgainstRecall(
    lines.map((line) => ({
      lineId: line.lineId,
      factIds: line.refs.map((ref) => ref.eventId),
      text: line.text,
    })),
    input.recalled ?? []
  )
  warnings.push(...dedupe.warnings)
  const keptLines = lines.filter((line) => dedupe.keptLineIds.includes(line.lineId))

  const fit = fitWithinBudget(keptLines.slice(0, maxItems), budget)
  const included = fit.kept
  const body = included.length > 0 ? included.map((line) => line.text).join('\n') : '（最近没有什么特别的事）'
  const refs = included.flatMap((line) => line.refs)

  return {
    section: {
      sectionId: 'dsh-companion.recent-experience',
      slot: 'recentExperience',
      order: 40,
      title: '最近经历',
      body,
      usedChars: charCount(body),
      budgetChars: budget,
      truncated: fit.truncated || keptLines.length > maxItems,
      omittedCount: fit.omittedCount + Math.max(0, keptLines.length - maxItems),
      volatile: true,
      refs,
      sources: ['activity.<id>.state', 'activity.<id>.outcome', 'LifeEventRef'],
      redactions,
    },
    dedupedOut: dedupe.dropped,
    excludedFromRecall: refs.map((ref) => ref.eventId),
    warnings,
  }
}

/** `11-06 19:30` 形式（只用世界本地时间里的月日与时刻，不写年份省预算）。 */
function formatShortTime(iso: string): string {
  const shifted = new Date(Date.parse(iso) + 480 * 60_000)
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0')
  const day = String(shifted.getUTCDate()).padStart(2, '0')
  const hours = String(shifted.getUTCHours()).padStart(2, '0')
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0')
  return `${month}-${day} ${hours}:${minutes}`
}

function clip(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}
