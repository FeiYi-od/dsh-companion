/**
 * 学习框架 · 课程计划（课程 → 章节 → 知识点）
 *
 * 铁律：**计划里每一个章节都必须指向一份真实存在的资料**（`sourceRef`）。
 * 没有资料的章节不允许排进计划——否则"M2 的今天学了什么"就会变成凭空编书名页码。
 *
 * 本模块只做**结构校验**，不判断资料内容对不对（那是 `material-source.ts` 的事）。
 */
import type { Result } from '../../../contracts/common.ts'

/** 资料引用：指向 `persona/original/materials/**` 下的某个文件。 */
export interface StudySourceRef {
  /** 资料 ID（与文件名无关的稳定标识）。 */
  readonly docId: string
  /** 相对 `materials/` 的路径，例如 `sample-paper-repair.md`。 */
  readonly file: string
  /** 可选定位提示（例如小节标题）；用于人工核对，不参与证据计算。 */
  readonly locator?: string
}

/** 一个知识点。`anchor` 是**必须能在原文里找到**的锚文本（证据校验用它）。 */
export interface StudyPoint {
  readonly pointId: string
  readonly title: string
  /** 锚文本：原文里必须存在这一段，否则这个知识点不允许进日志。 */
  readonly anchor: string
}

/** 一章。 */
export interface StudyChapter {
  readonly chapterId: string
  /** 章序号，从 1 开始，同一课程内唯一且严格递增。 */
  readonly order: number
  readonly title: string
  readonly sourceRef: StudySourceRef
  readonly estMinutes: number
  readonly points: readonly StudyPoint[]
}

/** 一门课。 */
export interface StudyCourse {
  readonly courseId: string
  readonly title: string
  /** 教育阶段（决定课堂注意力策略）。 */
  readonly stage?: 'middle-school' | 'high-school' | 'university' | 'none'
  readonly chapters: readonly StudyChapter[]
}

/** 整份计划。 */
export interface StudyPlan {
  readonly version: 1
  readonly courses: readonly StudyCourse[]
}

function invalid(message: string, detail?: Record<string, string | number>): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, retryable: false, ...(detail ? { detail } : {}) } }
}

function asString(value: unknown, field: string): Result<string> {
  if (typeof value !== 'string' || value.trim().length === 0) return invalid(`${field} 必须是非空字符串`)
  return { ok: true, value }
}

function asNumber(value: unknown, field: string): Result<number> {
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalid(`${field} 必须是数字`)
  return { ok: true, value }
}

/**
 * 严格解析计划。
 *
 * 拒绝条件（每条都对应一个"编造"的入口）：
 * - 章节缺 `sourceRef.file` → 会退化成"没有资料的章节"（必须拒绝，不是警告）；
 * - 章序号重复或不连续 → 进度会跳；
 * - 知识点缺 `anchor` → 证据无从校验；
 * - 未知字段 → 防止后续悄悄加一个"author"、"page" 之类的字段再被当成真资料引用。
 */
export function parseStudyPlan(raw: unknown): Result<StudyPlan> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return invalid('计划必须是对象')
  const record = raw as Record<string, unknown>
  const extra = Object.keys(record).filter((key) => key !== 'version' && key !== 'courses')
  if (extra.length > 0) return invalid(`计划含未授权字段：${extra.join(',')}`)
  if (record['version'] !== 1) return invalid('计划 version 必须是 1')
  const coursesRaw = record['courses']
  if (!Array.isArray(coursesRaw) || coursesRaw.length === 0) return invalid('课程不能为空')

  const courses: StudyCourse[] = []
  for (const [courseIndex, courseRaw] of coursesRaw.entries()) {
    if (typeof courseRaw !== 'object' || courseRaw === null) return invalid(`课程 #${courseIndex} 必须是对象`)
    const course = courseRaw as Record<string, unknown>
    const courseId = asString(course['courseId'], `courses[${courseIndex}].courseId`)
    if (!courseId.ok) return courseId
    const title = asString(course['title'], `courses[${courseIndex}].title`)
    if (!title.ok) return title
    const chaptersRaw = course['chapters']
    if (!Array.isArray(chaptersRaw) || chaptersRaw.length === 0) return invalid(`课程 ${courseId.value} 没有章节`)

    const chapters: StudyChapter[] = []
    const seenOrders = new Set<number>()
    for (const [chapterIndex, chapterRaw] of chaptersRaw.entries()) {
      if (typeof chapterRaw !== 'object' || chapterRaw === null) return invalid(`章节 #${chapterIndex} 必须是对象`)
      const chapter = chapterRaw as Record<string, unknown>
      const chapterId = asString(chapter['chapterId'], `chapters[${chapterIndex}].chapterId`)
      if (!chapterId.ok) return chapterId
      const order = asNumber(chapter['order'], `chapters[${chapterIndex}].order`)
      if (!order.ok) return order
      if (!Number.isInteger(order.value) || order.value < 1) return invalid(`章节 ${chapterId.value} 的 order 必须是 ≥1 的整数`)
      if (seenOrders.has(order.value)) return invalid(`章序号重复：${order.value}`)
      seenOrders.add(order.value)
      const chapterTitle = asString(chapter['title'], `chapters[${chapterIndex}].title`)
      if (!chapterTitle.ok) return chapterTitle
      const estMinutes = asNumber(chapter['estMinutes'], `chapters[${chapterIndex}].estMinutes`)
      if (!estMinutes.ok) return estMinutes

      const sourceRaw = chapter['sourceRef']
      if (typeof sourceRaw !== 'object' || sourceRaw === null) return invalid(`章节 ${chapterId.value} 缺 sourceRef`)
      const source = sourceRaw as Record<string, unknown>
      const docId = asString(source['docId'], `chapters[${chapterIndex}].sourceRef.docId`)
      if (!docId.ok) return docId
      const file = asString(source['file'], `chapters[${chapterIndex}].sourceRef.file`)
      if (!file.ok) return file

      const pointsRaw = chapter['points']
      if (!Array.isArray(pointsRaw) || pointsRaw.length < 3) {
        return invalid(`章节 ${chapterId.value} 至少要有 3 个知识点（日志要求 3–5 个）`)
      }
      const points: StudyPoint[] = []
      for (const [pointIndex, pointRaw] of pointsRaw.entries()) {
        if (typeof pointRaw !== 'object' || pointRaw === null) return invalid(`知识点 #${pointIndex} 必须是对象`)
        const point = pointRaw as Record<string, unknown>
        const pointId = asString(point['pointId'], `points[${pointIndex}].pointId`)
        if (!pointId.ok) return pointId
        const pointTitle = asString(point['title'], `points[${pointIndex}].title`)
        if (!pointTitle.ok) return pointTitle
        const anchor = asString(point['anchor'], `points[${pointIndex}].anchor`)
        if (!anchor.ok) return anchor
        if (anchor.value.length < 4) return invalid(`知识点 ${pointId.value} 的锚文本太短（至少 4 字）`)
        points.push({ pointId: pointId.value, title: pointTitle.value, anchor: anchor.value })
      }

      chapters.push({
        chapterId: chapterId.value,
        order: order.value,
        title: chapterTitle.value,
        sourceRef: {
          docId: docId.value,
          file: file.value,
          ...(typeof source['locator'] === 'string' ? { locator: source['locator'] } : {}),
        },
        estMinutes: estMinutes.value,
        points,
      })
    }
    chapters.sort((a, b) => a.order - b.order)
    for (let index = 0; index < chapters.length; index += 1) {
      const expected = (chapters[0] as StudyChapter).order + index
      if ((chapters[index] as StudyChapter).order !== expected) {
        return invalid(`章序号必须从 ${(chapters[0] as StudyChapter).order} 起连续递增，实际跳号到 ${(chapters[index] as StudyChapter).order}`)
      }
    }
    courses.push({
      courseId: courseId.value,
      title: title.value,
      ...(typeof course['stage'] === 'string' ? { stage: course['stage'] as StudyCourse['stage'] } : {}),
      chapters,
    })
  }
  return { ok: true, value: { version: 1, courses } }
}

/** 取一门课。 */
export function findCourse(plan: StudyPlan, courseId: string): StudyCourse | undefined {
  return plan.courses.find((course) => course.courseId === courseId)
}

/** 学习进度（存在账本事实里，这里只描述形状）。 */
export interface StudyProgress {
  readonly courseId: string
  /** 已经学完的章序号（单调不减）。 */
  readonly lastCompletedOrder: number
  /** 已经学过的章节 ID（用于"不倒退"校验）。 */
  readonly completedChapterIds: readonly string[]
}

/**
 * 选今天该学哪一章。
 *
 * 规则：**永远取比 `lastCompletedOrder` 大的最小 order**。
 * - 中断几天后再来，仍然从原地继续（因为进度只由"真正产出日志"推进）；
 * - 不跳章（取最小，而不是最新的）；
 * - 全部学完 → `COURSE_COMPLETE`。
 */
export function nextChapter(
  plan: StudyPlan,
  progress: StudyProgress
): Result<{ readonly course: StudyCourse; readonly chapter: StudyChapter; readonly index: number }> {
  const course = findCourse(plan, progress.courseId)
  if (course === undefined) {
    return { ok: false, error: { code: 'NOT_FOUND', message: `计划里没有课程 ${progress.courseId}`, retryable: false } }
  }
  const known = new Set(course.chapters.map((chapter) => chapter.order))
  if (progress.lastCompletedOrder > 0 && !known.has(progress.lastCompletedOrder)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `进度指向不存在的章序号 ${progress.lastCompletedOrder}（课程共 ${course.chapters.length} 章）`,
        retryable: false,
      },
    }
  }
  const ordered = [...course.chapters].sort((a, b) => a.order - b.order)
  const index = ordered.findIndex((chapter) => chapter.order > progress.lastCompletedOrder)
  if (index < 0) {
    return {
      ok: false,
      error: {
        code: 'ILLEGAL_STATE',
        message: `[course-complete] 《${course.title}》已经全部学完`,
        retryable: false,
        detail: { reason: 'course-complete' },
      },
    }
  }
  return { ok: true, value: { course, chapter: ordered[index] as StudyChapter, index } }
}
