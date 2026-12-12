/**
 * 学习框架 · 每天一次"真学了"
 *
 * 流程：按进度选章 → 从资料端口取原文 → 在原文里**定位** 3–5 个关键点（存 `quote` + 偏移）→
 * 算掌握度 → 产出 `study-log` 事实（形状沿用 `activity.<id>.state/.outcome`）。
 *
 * 三条不许退让的规则：
 * 1. **取不到资料就报 `material-unavailable`**，产出一条"没学成"的事实，**绝不编书名/页码/章节号**；
 * 2. **每个关键点都必须能在原文里找到**（`findQuote` 失败就丢掉这个点）；少于 3 个可证实的点 → 视为资料不可用；
 * 3. **掌握度是算出来的**（完成度 + 复习次数 + 间隔），不是随机数。
 */
import type { Result } from '../../../contracts/common.ts'
import type { FactDraft } from '../../world/happenings.ts'
import { nextChapter, type StudyChapter, type StudyPlan, type StudyProgress } from './plan.ts'
import type { MaterialDoc, MaterialSource } from './material-source.ts'

/** 引文长度上限（分享与日志都用这个口径：**不许整段照搬**）。 */
export const MAX_QUOTE_CHARS = 30

/** 一条可证实的关键点。 */
export interface VerifiedPoint {
  readonly pointId: string
  readonly title: string
  /** 原文片段（≤30 字，来自原文，不改写）。 */
  readonly quote: string
  /** 在原文中的起始偏移（0-based，按 UTF-16 code unit 计）。 */
  readonly offset: number
}

/** 掌握度（1–5）。 */
export type MasteryLevel = 1 | 2 | 3 | 4 | 5

/** 掌握度输入。 */
export interface MasteryInput {
  /** 当天活动完成度 0–1。 */
  readonly completedRatio: number
  /** 该章已复习次数。 */
  readonly reviews: number
  /** 距上次复习的天数（首次学习传 0）。 */
  readonly daysSinceReview: number
}

/**
 * 掌握度公式（**确定性**，同一输入永远同一结果）：
 *
 * ```
 * 1 + round(完成度 × 2)            → 1–3
 * + (复习过至少一次 ? 1 : 0)        → 上限 4
 * − (间隔 > 7 天 ? 1 : 0) − (间隔 > 21 天 ? 1 : 0)
 * 夹到 1–5
 * ```
 *
 * 为什么复习只 +1 而衰减能 −2：**忘得比学得快**，这条比"加点随机更有趣"更重要。
 */
export function computeMastery(input: MasteryInput): MasteryLevel {
  const ratio = Math.min(1, Math.max(0, Number.isFinite(input.completedRatio) ? input.completedRatio : 0))
  let level = 1 + Math.round(ratio * 2)
  if (input.reviews >= 1) level += 1
  if (input.daysSinceReview > 7) level -= 1
  if (input.daysSinceReview > 21) level -= 1
  return Math.min(5, Math.max(1, level)) as MasteryLevel
}

/** 在原文里找引文：返回偏移与截断后的片段；找不到返回 `undefined`。 */
export function findQuote(
  text: string,
  anchor: string,
  maxChars = MAX_QUOTE_CHARS
): { readonly quote: string; readonly offset: number } | undefined {
  const offset = text.indexOf(anchor)
  if (offset < 0) return undefined
  // 截断时**保留锚文本本身**：从锚的起点向后取，避免把锚切掉一半
  const slice = text.slice(offset, offset + Math.max(anchor.length, Math.min(maxChars, anchor.length + 12)))
  const quote = [...slice].slice(0, Math.max(maxChars, [...anchor].length)).join('')
  return { quote, offset }
}

/** 一次学习的产物。 */
export interface StudyLog {
  readonly logId: string
  readonly dateKey: string
  readonly courseId: string
  readonly courseTitle: string
  readonly chapterId: string
  readonly chapterOrder: number
  readonly chapterTitle: string
  readonly docId: string
  readonly attribution: string
  readonly points: readonly VerifiedPoint[]
  readonly mastery: MasteryLevel
  readonly minutes: number
  /** 供分享用的**一句话**（不整段照搬原文）。 */
  readonly shareableGist: string
  readonly factDrafts: readonly FactDraft[]
}

/** 学习失败（资料不可用/课程学完/进度异常）的统一结果。 */
export type StudyDayResult =
  | { readonly ok: true; readonly log: StudyLog }
  | {
      readonly ok: false
      readonly code: 'MATERIAL_UNAVAILABLE' | 'MATERIAL_NOT_FOUND' | 'COURSE_COMPLETE' | 'INVALID_ARGUMENT' | 'INSUFFICIENT_EVIDENCE'
      readonly message: string
      /** 失败时也只产出一条事实（`material-unavailable`），绝不产出"学了点什么"的编造事实。 */
      readonly factDrafts: readonly FactDraft[]
    }

function stateFact(id: string, atIso: string, state: string): FactDraft {
  return { kind: 'activity', key: `activity.${id}.state`, value: state, atIso, sourceKind: 'simulated', locator: id }
}

function outcomeFact(id: string, atIso: string, value: Record<string, unknown>): FactDraft {
  return { kind: 'activity', key: `activity.${id}.outcome`, value, atIso, sourceKind: 'derived', locator: id }
}

/** 失败事实：只说明"没资料/没学成"，不附带任何书名页码。 */
function unavailableFacts(input: {
  readonly dateKey: string
  readonly courseId: string
  readonly atIso: string
  readonly chapter: StudyChapter | undefined
  readonly code: string
  readonly message: string
}): FactDraft[] {
  const logId = `study-${input.dateKey}-${input.courseId}`
  return [
    stateFact(logId, input.atIso, 'failed'),
    outcomeFact(logId, input.atIso, {
      state: 'failed',
      reason: `material-unavailable: ${input.message}`,
      code: input.code,
      // 只记"本来要学哪一章"的内部 ID，不记书名/页码
      plannedChapterId: input.chapter?.chapterId ?? null,
      followUps: ['把资料放进 materials/ 或换一个已有资料的章节'],
    }),
  ]
}

/**
 * 生成今天的学习日志。
 *
 * @param progress 进度（`lastCompletedOrder` 决定今天学哪一章；由调用方从账本读出来）
 * @param masteryInput 掌握度输入（首次学习传 `reviews: 0, daysSinceReview: 0`；复习时由调用方算间隔）
 */
export function planStudyDay(input: {
  readonly plan: StudyPlan
  readonly progress: StudyProgress
  readonly source: MaterialSource
  readonly dateKey: string
  readonly atIso: string
  /** 当天活动完成度（0–1）。 */
  readonly completedRatio: number
  readonly mastery: MasteryInput
}): StudyDayResult {
  const next = nextChapter(input.plan, input.progress)
  if (!next.ok) {
    const chapter = undefined
    return {
      ok: false,
      code: next.error.code === 'ILLEGAL_STATE' ? 'COURSE_COMPLETE' : 'INVALID_ARGUMENT',
      message: next.error.message,
      factDrafts: unavailableFacts({
        dateKey: input.dateKey,
        courseId: input.progress.courseId,
        atIso: input.atIso,
        chapter,
        code: next.error.code,
        message: next.error.message,
      }),
    }
  }

  const { course, chapter } = next.value
  const material: Result<MaterialDoc> = input.source.resolve(chapter.sourceRef)
  if (!material.ok) {
    return {
      ok: false,
      code: material.error.code === 'NOT_FOUND' ? 'MATERIAL_NOT_FOUND' : 'MATERIAL_UNAVAILABLE',
      message: material.error.message,
      factDrafts: unavailableFacts({
        dateKey: input.dateKey,
        courseId: input.progress.courseId,
        atIso: input.atIso,
        chapter,
        code: material.error.code,
        message: material.error.message,
      }),
    }
  }

  const verified: VerifiedPoint[] = []
  const missing: string[] = []
  for (const point of chapter.points) {
    const found = findQuote(material.value.text, point.anchor)
    if (found === undefined) {
      missing.push(point.pointId)
      continue
    }
    verified.push({ pointId: point.pointId, title: point.title, quote: found.quote, offset: found.offset })
    if (verified.length >= 5) break
  }

  if (verified.length < 3) {
    const message = `可证实的知识点不足 3 个（原文里找不到：${missing.join(',') || '无'}）`
    return {
      ok: false,
      code: 'INSUFFICIENT_EVIDENCE',
      message,
      factDrafts: unavailableFacts({
        dateKey: input.dateKey,
        courseId: input.progress.courseId,
        atIso: input.atIso,
        chapter,
        code: 'INSUFFICIENT_EVIDENCE',
        message,
      }),
    }
  }

  const mastery = computeMastery(input.mastery)
  const logId = `study-${input.dateKey}-${course.courseId}-${chapter.order}`
  const minutes = Math.max(5, chapter.estMinutes)

  const log: StudyLog = {
    logId,
    dateKey: input.dateKey,
    courseId: course.courseId,
    courseTitle: course.title,
    chapterId: chapter.chapterId,
    chapterOrder: chapter.order,
    chapterTitle: chapter.title,
    docId: material.value.docId,
    attribution: material.value.attribution,
    points: verified,
    mastery,
    minutes,
    shareableGist: buildGist(chapter, verified),
    factDrafts: [],
  }

  const factDrafts: FactDraft[] = [
    stateFact(logId, input.atIso, 'completed'),
    outcomeFact(logId, input.atIso, {
      state: 'completed',
      progressDelta: Math.min(1, Math.max(0, input.completedRatio)),
      summary: `${course.title}·第 ${chapter.order} 章「${chapter.title}」`,
      minutes,
      // 证据进事实：出处 + 3–5 条引文偏移，任何人都能回查
      attribution: material.value.attribution,
      docId: material.value.docId,
      chapterId: chapter.chapterId,
      chapterOrder: chapter.order,
      points: verified.map((point) => ({
        pointId: point.pointId,
        title: point.title,
        quote: point.quote,
        offset: point.offset,
      })),
      mastery,
      // 分享只用一句话，不整段照搬原文
      shareableGist: log.shareableGist,
      followUps: mastery <= 2 ? ['这一章还要再看一遍'] : [],
      study: true,
    }),
  ]

  return { ok: true, log: { ...log, factDrafts } }
}

/**
 * 生成可分享的一句话。
 *
 * **不拼接原文句子**（那是照搬）；只说"搞清楚了什么"，具体内容留给对话时由模型按需引用（≤30 字）。
 */
function buildGist(chapter: StudyChapter, points: readonly VerifiedPoint[]): string {
  const first = points[0]
  if (first === undefined) return `看了会儿${chapter.title}`
  return `把${chapter.title}里一直没绕明白的一点弄清楚了：${first.title}`
}
