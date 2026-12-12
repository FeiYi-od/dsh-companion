/**
 * 生活层 · Prompt 贡献 · 生活状态块（§08.1 §08.2 §08.20）
 *
 * 内容：现在几点（世界本地）、在哪、正在做什么 / 下一件事、精力睡眠债情绪、最近没做成的事。
 * 预算：默认 200 字（`DEFAULT_LIFE_STATE_BUDGET`）。
 * 裁剪：按"相关度 × 新鲜度"整行取舍；**行首的时空锚点必须保留**（没有它，其余内容会变成没头没尾的碎句）。
 *
 * 隐私：调用方传入观众视角（`viewer`）后，披露程度低的受众拿不到"未完成的事"与失败细节——
 * 与分享流水线同一口径，避免"对群成员说了私下才该说的话"。
 *
 * 失败语义：不失败；世界数据缺失时如实写"未知"，不猜。
 * 超时行为：纯计算。
 */
import type { LifeEventRef, LifeFact } from '../../../contracts/life-events.ts'
import type { LifeStateView } from '../engine.ts'
import type { ProjectState } from '../projects.ts'
import type { ScheduleBlock } from '../schedule.ts'
import { charCount, combinedScore, eventRefOf, fitWithinBudget, refToken, type PromptSectionDraft, type RankedLine } from './types.ts'

/** 生活状态块默认预算（字符）。 */
export const DEFAULT_LIFE_STATE_BUDGET = 200

/** 默认最多带几件"没做成/没弄完"的事。 */
const MAX_OPEN_ITEMS = 2

/**
 * 最多带几条"最近的变化"。
 *
 * 2 条是上限而不是 3 —— 预算 200 字里这条不算高分，
 * 给多了会把"手上在做什么"挤掉，那是更该留的信息。
 */
const MAX_SETTLEMENT_ITEMS = 2

/** 构造输入。 */
export interface LifeStateSectionInput {
  readonly state: LifeStateView
  /** 账本事实（找"最近的失败"要回跳到具体事实）。 */
  readonly facts: readonly LifeFact[]
  /** 项目表（拿未闭合线头的卡点）。 */
  readonly projects: readonly ProjectState[]
  /** 日程块（找"今天下一件事"）。 */
  readonly scheduleBlocks?: readonly ScheduleBlock[]
  /** 观众视角：决定能披露到什么程度；缺省按 `owner` 处理（调用方必须显式传，别依赖缺省）。 */
  readonly viewer?: { readonly role: string; readonly openness?: number }
  readonly budgetChars?: number
  /** 世界本地时区偏移（分钟），默认 +08:00 = 480。不靠系统时区推断。 */
  readonly offsetMinutes?: number
  readonly nowMs: number
  /**
   * 最近一天的结算变化（2026-11-09 加）。
   *
   * 这是「她长出来的东西」—— 热度掉了、熟练度涨了、目标推进了。
   *
   * 为什么它该进 prompt：`dynamic-state.json` 里那些数字如果不进这里，
   * **面板上看得到、模型看不到** —— 于是她不会说「最近没怎么练，手生了」
   * 这种话，只会照着人设的初始值硬撑。变化本身是她能感知到的唯一时间流逝。
   *
   * 缺省表示「没有变化」，此时这个槽位不输出任何行。
   */
  readonly settlement?: {
    readonly date: string
    readonly changes: readonly { readonly because: string }[]
  }
}

/** 结果：块 + 原件（面板可展示未裁剪版本）。 */
export interface LifeStateSectionResult {
  readonly section: PromptSectionDraft
  readonly fullLines: readonly RankedLine[]
}

/** 本地时区偏移（世界书 +08:00，这里接受显式传入，避免依赖系统时区）。 */
function localClock(iso: string, offsetMinutes: number): string {
  const shifted = new Date(Date.parse(iso) + offsetMinutes * 60_000)
  const hours = String(shifted.getUTCHours()).padStart(2, '0')
  const minutes = String(shifted.getUTCMinutes()).padStart(2, '0')
  const weekday = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'][(shifted.getUTCDay() + 6) % 7]
  return `${weekday} ${hours}:${minutes}`
}

/**
 * 生成生活状态摘要块。
 *
 * 行序（也是输出顺序）：
 *   1. 时空锚点（必留）：`现在是 {周几 HH:MM}，在{地点}`
 *   2. 手上的事 / 下一件事
 *   3. 身体与情绪：精力、睡眠债、情绪
 *   4. 最近没做成的事（低披露受众剔除）
 */
export function buildLifeStateSection(input: LifeStateSectionInput): LifeStateSectionResult {
  const budget = input.budgetChars ?? DEFAULT_LIFE_STATE_BUDGET
  const offsetMinutes = input.offsetMinutes ?? 480
  const viewerRole = input.viewer?.role ?? 'owner'
  const openness = input.viewer?.openness ?? 5
  const redactions: string[] = []
  const sources: string[] = ['stateView.atIso', 'stateView.locationName', 'body.energy', 'body.sleepDebt', 'mood.label']
  const refs: LifeEventRef[] = []
  const lines: RankedLine[] = []

  /* 1. 时空锚点（reserve：分数最高，且永远先占预算） */
  const anchorText = `现在是 ${localClock(input.state.atIso, offsetMinutes)}，在${input.state.locationName}。`
  const anchor: RankedLine = { lineId: 'anchor', text: anchorText, score: 1, refs: [] }

  /* 2. 手上 / 下一件 */
  const doing =
    input.state.activityState === 'in-progress' || input.state.activityState === 'paused'
      ? { text: `正在做：${input.state.activityTitle ?? '手上的活'}${input.state.activityState === 'paused' ? '（停了一下）' : ''}。`, score: 0.95 }
      : (() => {
          const next = nextBlockOfDay(input)
          if (next) return { text: `下一件：${next.expectedOutput}（${localClock(next.startIso, offsetMinutes)} 起）。`, score: 0.9 }
          if (input.state.nextBlockTitle) return { text: `下一件：${input.state.nextBlockTitle}。`, score: 0.8 }
          return { text: '今天日程已经不剩什么了。', score: 0.5 }
        })()
  lines.push({ lineId: 'doing', text: doing.text, score: combinedScore(doing.score, undefined, input.nowMs), refs: [] })
  sources.push('stateView.activityTitle', 'scheduleBlock.expectedOutput')

  /* 3. 身体与情绪 */
  const bodyText =
    `精力 ${input.state.energy}，睡眠债 ${input.state.sleepDebtMin} 分钟，情绪 ${moodPhrase(input.state.mood)}。`
  lines.push({
    lineId: 'body',
    text: bodyText,
    score: combinedScore(0.85, undefined, input.nowMs),
    refs: [],
  })

  /*
   * 3.5 最近这些天的变化。
   *
   * 没有变化就**一个字都不提** —— 天天说"我在努力"比不说还假。
   * 只取最近一天、最多两条，因为预算只有 200 字，而且这条的分不算高。
   *
   * 措辞用「最近」不用具体日期：模型会照抄日期，而"11 月 8 日的结算"
   * 听起来像系统日志，不像她自己的感受。
   */
  const settleChanges = (input.settlement?.changes ?? []).slice(0, MAX_SETTLEMENT_ITEMS)
  if (settleChanges.length > 0) {
    const joined = settleChanges.map((change) => change.because).join('；')
    lines.push({
      lineId: 'settlement',
      text: `最近：${joined}。`,
      score: combinedScore(0.7, undefined, input.nowMs),
      refs: [],
    })
    sources.push('dynamicState.history[0]')
  }

  /* 4. 最近没做成的事：低披露受众剔除（与分享流水线同一口径） */
  const openItems = recentOpenItems(input).slice(0, MAX_OPEN_ITEMS)
  if (openItems.length > 0 && openness <= 2) {
    redactions.push(`open-items：受众 ${viewerRole} 开放度 ${openness}，不披露未完成/失败细节`)
  } else {
    for (const item of openItems) {
      lines.push(item)
      refs.push(...item.refs)
    }
    sources.push('activity.<id>.state=failed', 'project.blockers')
  }

  const fit = fitWithinBudget(lines, budget, [anchor])
  const bodyLines = [anchor.text, ...fit.kept.filter((line) => line.lineId !== 'anchor').map((line) => line.text)]
  const body = bodyLines.join('\n')

  return {
    section: {
      sectionId: 'dsh-companion.life-state',
      slot: 'lifeState',
      order: 30,
      title: '当前生活',
      body,
      usedChars: charCount(body),
      budgetChars: budget,
      truncated: fit.truncated,
      omittedCount: fit.omittedCount,
      volatile: true,
      refs,
      sources,
      redactions,
    },
    fullLines: [anchor, ...lines],
  }
}

/** 今天的下一件事（只看当天、且在当前时刻之后）。 */
function nextBlockOfDay(input: LifeStateSectionInput): ScheduleBlock | undefined {
  const blocks = input.scheduleBlocks
  if (!blocks || blocks.length === 0) return undefined
  const today = localDateOf(input.nowMs, input.offsetMinutes ?? 480)
  const nowMs = input.nowMs
  return blocks
    .filter((block) => block.startIso.slice(0, 10) === today.slice(0, 10) || localDateKey(block.dateIso) === today)
    .find((block) => Date.parse(block.startIso) >= nowMs)
}

function localDateOf(nowMs: number, offsetMinutes: number): string {
  return new Date(nowMs + offsetMinutes * 60_000).toISOString().slice(0, 10)
}

function localDateKey(dateIso: string): string {
  return dateIso.slice(0, 10)
}

/** 情绪标签 → 人话说。 */
function moodPhrase(mood: string): string {
  const table: Record<string, string> = {
    calm: '还算平',
    warm: '不错',
    content: '挺好',
    reserved: '偏低',
    restless: '有点躁',
    'low-key-anxious': '有点闷',
  }
  return table[mood] ?? mood
}

/** 最近的失败 / 未闭合线头（带账本回跳）。 */
function recentOpenItems(input: LifeStateInputLike): RankedLine[] {
  const items: RankedLine[] = []
  const failures = input.facts
    .filter((fact) => fact.key.startsWith('activity.') && fact.key.endsWith('.outcome'))
    .map((fact) => ({ fact, value: asRecord(fact.value) }))
    .filter((entry) => entry.value?.['state'] === 'failed')
    .sort((a, b) => Date.parse(b.fact.validFrom) - Date.parse(a.fact.validFrom))

  for (const entry of failures.slice(0, 1)) {
    const reason = String(entry.value?.['reason'] ?? '没写原因')
    items.push({
      lineId: `failed:${entry.fact.factId}`,
      text: `最近没做成：${shorten(reason, 40)} ${refToken(entry.fact.factId)}`,
      score: combinedScore(0.92, entry.fact, input.nowMs),
      refs: [eventRefOf(entry.fact)],
    })
  }

  const loops = input.projects
    .filter((project) => project.projectId.startsWith('loop-') && project.blockers.length > 0)
    .slice(0, 1)
  for (const loop of loops) {
    items.push({
      lineId: `loop:${loop.projectId}`,
      text: `还卡着：${shorten(loop.blockers[0] ?? '未记录', 36)}`,
      score: 0.7,
      refs: [],
    })
  }
  return items
}

interface LifeStateInputLike {
  readonly facts: readonly LifeFact[]
  readonly projects: readonly ProjectState[]
  readonly nowMs: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function shorten(text: string, max: number): string {
  const chars = [...text]
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…`
}
