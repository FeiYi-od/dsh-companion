import type { Result } from '../../contracts/common.ts'
import type { ScheduleBlock } from './schedule.ts'

export const CREATIVE_ARTIFACT_KINDS = ['fiction', 'essay', 'cultivation', 'script', 'game'] as const
export type CreativeArtifactKind = (typeof CREATIVE_ARTIFACT_KINDS)[number]
export const MAX_CREATIVE_ARTIFACT_BYTES = 64 * 1024
// Existing creative-plan.json files may contain oversized values that were clamped on load.
const MAX_CONFIGURED_ARTIFACT_BYTES = 32 * 1024

export interface CreativeProject {
  readonly projectId: string
  readonly title: string
  readonly format: string
  readonly purpose: string
  readonly outline: readonly string[]
  readonly sessionsPerWeek: number
  readonly sessionMinutes: number
  readonly artifactKind?: CreativeArtifactKind
  readonly tokenBudget?: number
  readonly maxArtifactBytes?: number
}

export interface CreativePlan {
  readonly projects: readonly CreativeProject[]
  readonly startsOn?: string
}

const projectIdPattern = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u
const recordOf = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
const textOf = (value: unknown, max: number): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text.length > 0 && text.length <= max ? text : undefined
}
const integerBetween = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max

function invalid(message: string): Result<never> {
  return { ok: false, error: { code: 'INVALID_ARGUMENT', message, retryable: false } }
}

/** Read one persona's creative projects from creative-plan.json. */
export function parseCreativePlan(raw: unknown): Result<CreativePlan> {
  const object = recordOf(raw)
  const items = object?.['projects']
  const startsOn = object?.['startsOn']
  if (startsOn !== undefined && (typeof startsOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(startsOn) ||
    !Number.isFinite(Date.parse(startsOn)) || new Date(startsOn).toISOString().slice(0, 10) !== startsOn)) {
    return invalid('startsOn 应为有效的 YYYY-MM-DD 日期')
  }
  if (!Array.isArray(items) || items.length > 20) return invalid('projects 应为最多 20 个项目的列表')
  const projects: CreativeProject[] = []
  const ids = new Set<string>()
  for (const [index, rawProject] of items.entries()) {
    const record = recordOf(rawProject)
    const projectId = textOf(record?.['projectId'], 64)
    const path = `projects[${index}]`
    if (projectId === undefined || !projectIdPattern.test(projectId)) return invalid(`${path}.projectId 格式不正确`)
    if (ids.has(projectId.toLowerCase())) return invalid(`创作项目 ID 重复：${projectId}`)

    const title = textOf(record?.['title'], 100)
    const format = textOf(record?.['format'], 40)
    const purpose = textOf(record?.['purpose'], 300)
    if (title === undefined || format === undefined || purpose === undefined) {
      return invalid(`${path} 的 title、format 和 purpose 均需填写`)
    }
    const entries = record?.['outline']
    if (!Array.isArray(entries) || entries.length > 48) return invalid(`${path}.outline 应为最多 48 项的列表`)
    const outline: string[] = []
    for (const [outlineIndex, value] of entries.entries()) {
      const point = textOf(value, 240)
      if (point === undefined) return invalid(`${path}.outline[${outlineIndex}] 应为 1 到 240 字的文本`)
      outline.push(point)
    }
    const sessionsPerWeek = record?.['sessionsPerWeek']
    const sessionMinutes = record?.['sessionMinutes']
    if (!integerBetween(sessionsPerWeek, 1, 7)) return invalid(`${path}.sessionsPerWeek 应为 1 到 7 的整数`)
    if (!integerBetween(sessionMinutes, 20, 45)) return invalid(`${path}.sessionMinutes 应为 20 到 45 的整数`)
    const artifactKind = record?.['artifactKind'] as CreativeArtifactKind | undefined
    if (artifactKind !== undefined && !CREATIVE_ARTIFACT_KINDS.includes(artifactKind)) {
      return invalid(`${path}.artifactKind 暂不支持`)
    }
    const tokenBudget = record?.['tokenBudget']
    if (tokenBudget !== undefined && !integerBetween(tokenBudget, 8_192, 1_000_000)) {
      return invalid(`${path}.tokenBudget 应为 8192 到 1000000 的整数`)
    }
    const maxArtifactBytes = record?.['maxArtifactBytes']
    if (maxArtifactBytes !== undefined && !integerBetween(maxArtifactBytes, 1, Number.MAX_SAFE_INTEGER)) {
      return invalid(`${path}.maxArtifactBytes 应为正整数`)
    }
    ids.add(projectId.toLowerCase())
    projects.push({
      projectId, title, format, purpose, outline, sessionsPerWeek, sessionMinutes,
      ...(artifactKind === undefined ? {} : { artifactKind }),
      ...(tokenBudget === undefined ? {} : { tokenBudget }),
      ...(maxArtifactBytes === undefined ? {} : { maxArtifactBytes: Math.min(maxArtifactBytes, MAX_CONFIGURED_ARTIFACT_BYTES) }),
    })
  }
  return { ok: true, value: { projects, ...(typeof startsOn === 'string' ? { startsOn } : {}) } }
}

export function creativeBlockId(projectId: string, dateKey: string): string {
  return `daily-creative-${projectId}-${dateKey}`
}

export function creativeProjectForBlock(
  plan: CreativePlan,
  block: Pick<ScheduleBlock, 'blockId' | 'activityKind' | 'dateIso'>,
): CreativeProject | undefined {
  if (block.activityKind !== 'creative') return undefined
  return plan.projects.find((project) => creativeBlockId(project.projectId, block.dateIso) === block.blockId)
}
