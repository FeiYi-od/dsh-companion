/**
 * 生活层 · 项目与长期生活线（§08.4 §08.5 §08.10）
 *
 * 作用域：跨天推进的目标。三条来源合成同一份项目表：
 * 1. 世界书 `careerTrack`（事业线 + 里程碑 + 截止时间）；
 * 2. 角色卡 `lifeMaterial.openLoops`（未闭合线头——坏了没修的、答应没做的、话没说完的）；
 * 3. 角色卡 `longTermGoals`（长期目标）。
 *
 * 为什么把线头当项目：§08.10 要求"一个目标由多次活动推进、保留未完成的事"。线头是唯一能
 * 保证"每天不是重置"的抓手；不把它接进项目表，生活模型就只能靠随机事件填时间。
 *
 * 失败语义：纯函数；进度裁剪到 0–1。
 * 超时行为：纯计算。
 */
import type { WorldModel } from '../world/world-model.ts'

/** 项目状态。 */
export interface ProjectState {
  readonly projectId: string
  readonly title: string
  readonly kind: 'work' | 'study' | 'hobby' | 'creative' | 'personal'
  /** 进度 0–1，单调可解释（只增不减，除非显式回退）。 */
  readonly progress: number
  readonly milestones: readonly ProjectMilestone[]
  /** 当前困难（保留挫败与小挫折，§08.10 §08.11）。 */
  readonly blockers: readonly string[]
  readonly dueAtMs?: number
  /** 世界内合作者（`npc-` 前缀）。 */
  readonly collaborators: readonly string[]
}

/** 项目里的阶段目标。 */
export interface ProjectMilestone {
  readonly id: string
  readonly title: string
  readonly done: boolean
  readonly dueAtMs?: number
}

const clamp01 = (value: number): number => Math.min(1, Math.max(0, value))

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])
const asString = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)

/**
 * 从世界书 + 角色卡构造项目表。
 *
 * @param model 世界模型
 * @param character 角色卡（已解析）
 * @returns 事业线项目 + 每个未闭合线头一个项目 + 每个长期目标一个项目
 */
export function projectsFromPersona(model: WorldModel, character: unknown): readonly ProjectState[] {
  const projects: ProjectState[] = []

  // 1) 事业线：优先取角色职业名，避免面板裸露 track-xxx 内部 ID
  const identity = isRecord(character) && isRecord(character['identity']) ? character['identity'] : {}
  const rawOcc = identity['occupation']
  const occTitle = typeof rawOcc === 'string'
    ? rawOcc.trim()
    : isRecord(rawOcc)
      ? asString(rawOcc['title']).trim()
      : ''
  const careerTitle = occTitle !== '' ? `日常主业 · ${occTitle.slice(0, 36)}` : `事业主线`
  projects.push({
    projectId: model.trackId,
    title: careerTitle,
    kind: 'work',
    progress: 0,
    milestones: model.milestones.map((m) => ({
      id: m.milestoneId,
      title: m.label,
      done: false,
      dueAtMs: m.dueAtMs,
    })),
    blockers: [],
    ...(model.milestones[0] ? { dueAtMs: model.milestones[0].dueAtMs } : {}),
    collaborators: [],
  })

  if (!isRecord(character)) return projects
  const lifeMaterial = isRecord(character['lifeMaterial']) ? character['lifeMaterial'] : {}

  // 2) 未闭合线头 → 项目（线头本身不是事实，它的推进才是）
  for (const raw of asArray(lifeMaterial['openLoops'])) {
    if (!isRecord(raw)) continue
    const loopId = asString(raw['loopId'])
    if (!loopId) continue
    const category = asString(raw['category'], 'self')
    const kind: ProjectState['kind'] =
      category === 'project' ? 'work' : category === 'promise' || category === 'relationship' ? 'personal' : 'hobby'
    const relatedRefs = asArray(raw['relatedRefs']).map((r) => asString(r))
    const milestone = model.milestones.find((m) => relatedRefs.includes(m.milestoneId))
    projects.push({
      projectId: loopId,
      title: asString(raw['statement'], loopId),
      kind,
      progress: 0,
      milestones: milestone
        ? [{ id: milestone.milestoneId, title: milestone.label, done: false, dueAtMs: milestone.dueAtMs }]
        : [],
      blockers: [asString(raw['stuckAt'], '未说明卡点')],
      ...(milestone ? { dueAtMs: milestone.dueAtMs } : {}),
      collaborators: relatedRefs.filter((ref) => ref.startsWith('npc-')),
    })
  }

  // 3) 长期目标 → 项目
  for (const raw of asArray(character['longTermGoals'])) {
    if (!isRecord(raw)) continue
    const goalId = asString(raw['goalId'])
    if (!goalId) continue
    const horizon = asString(raw['horizon'], 'months')
    projects.push({
      projectId: goalId,
      title: asString(raw['goal'], goalId),
      kind: horizon === 'months' ? 'personal' : 'personal',
      progress: 0,
      milestones: [],
      blockers: asArray(raw['obstacles']).map((o) => asString(o)),
      collaborators: [],
    })
  }

  return projects
}

/** 推进项目进度；`delta` 为负时表示回退（返工），但会被裁剪到 0–1；推进达标时同步勾选阶段里程碑。 */
export function applyProgress(project: ProjectState, delta: number): ProjectState {
  const progress = clamp01(project.progress + delta)
  if (delta <= 0 || project.milestones.length === 0) return { ...project, progress }
  const total = project.milestones.length
  const milestones = project.milestones.map((milestone, index) => {
    const threshold = (index + 1) / total
    return milestone.done || progress + 1e-6 < threshold ? milestone : { ...milestone, done: true }
  })
  return { ...project, progress, milestones }
}

/** 标记里程碑完成/未完成。 */
export function setMilestone(project: ProjectState, milestoneId: string, done: boolean): ProjectState {
  return {
    ...project,
    milestones: project.milestones.map((m) => (m.id === milestoneId ? { ...m, done } : m)),
  }
}

/** 更新卡点（线头闭合时清空，闭合不了就换成新的卡点）。 */
export function setBlockers(project: ProjectState, blockers: readonly string[]): ProjectState {
  return { ...project, blockers: [...blockers] }
}

/** 找出已过截止时间且未完成里程碑的项目（供"延误与补偿"，§08.8）。 */
export function overdueProjects(
  projects: readonly ProjectState[],
  atMs: number
): readonly { readonly project: ProjectState; readonly milestone: ProjectMilestone; readonly lateByMin: number }[] {
  const result: { project: ProjectState; milestone: ProjectMilestone; lateByMin: number }[] = []
  for (const project of projects) {
    for (const milestone of project.milestones) {
      if (milestone.done) continue
      if (milestone.dueAtMs === undefined) continue
      if (milestone.dueAtMs >= atMs) continue
      result.push({ project, milestone, lateByMin: Math.round((atMs - milestone.dueAtMs) / 60_000) })
    }
  }
  return result
}
