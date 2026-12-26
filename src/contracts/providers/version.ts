/**
 * 正式版版本号规范与更新检查契约。
 *
 * 版本号迭代规则（根据更新规模选择）：
 * - 修订版（小更新，`+0.0.01`，如 `1.0.00 → 1.0.01`）：Bug 修复、UI 细节微调、图标/文案/性能优化。
 * - 次版本（功能更新，`+0.1.00`，如 `1.0.05 → 1.1.00`）：新增独立功能模块、新平台通道适配、核心机制升级。
 * - 主版本（重大迭代，`+1.0.00`，如 `1.2.03 → 2.0.00`）：重大架构升级、不兼容契约变更或里程碑式重构。
 *
 * 注：`package.json` 存储标准 SemVer（如 `1.0.0` / `1.0.1` / `1.1.0`）以兼容 npm 与 DSH 宿主，
 * 界面统一经由 `formatDisplayVersion` 展示为 `1.0.00` / `1.0.01` / `1.1.00` 格式；
 * 同时完整兼容历史开发版 `0.1.0-mXXX` 向上平滑升级。
 */
export interface VersionStatus {
  readonly current: string
  /** 当前安装版本的最近更新时间（ISO 时间戳，来自 package.json `releasedAt` 或包文件修改时间）。 */
  readonly updatedAt?: string
  readonly latest?: string
  /** GitHub 最新正式版的发布时间（ISO 时间戳，来自 Release `published_at`）。 */
  readonly latestUpdatedAt?: string
  readonly phase: 'checking' | 'current' | 'ahead' | 'downloading' | 'ready' | 'applying' | 'failed'
  readonly checkedAt?: number
  readonly canApply: boolean
  readonly message?: string
}

/** 发布版本的升级范围。 */
export type VersionBumpLevel = 'patch' | 'minor' | 'major'

const pattern = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(\d{1,8})(?:-m([1-9]\d{0,7}))?$/u

/**
 * 比较两个版本号：支持正式版（`1.0.0` / `1.0.00`）与历史开发版（`0.1.0-m195`）。
 * 同一主次修订号下，正式版严格高于 `-mXXX` 开发版；`1.0.00` 与 `1.0.0` 等价。
 */
export function compareVersions(left: string, right: string): number | undefined {
  const a = pattern.exec(left.trim())
  const b = pattern.exec(right.trim())
  if (!a || !b) return undefined
  for (let i = 1; i <= 4; i++) {
    const diff = Number(a[i] ?? Infinity) - Number(b[i] ?? Infinity)
    if (diff) return Math.sign(diff)
  }
  return 0
}

/**
 * 格式化给用户看的版本号：
 * - 正式版修订位至少两位补零：`1.0.0` → `1.0.00`，`1.0.5` → `1.0.05`，`1.2.12` → `1.2.12`；
 * - 历史开发版 `0.1.0-m195` 原样保留。
 */
export function formatDisplayVersion(raw: string): string {
  const trimmed = raw.trim().replace(/^v/u, '')
  const match = pattern.exec(trimmed)
  if (!match) return trimmed
  const [, major, minor, patch, milestone] = match
  if (milestone !== undefined) return `${major}.${minor}.${Number(patch)}-m${milestone}`
  const paddedPatch = String(Number(patch)).padStart(2, '0')
  return `${major}.${minor}.${paddedPatch}`
}

/**
 * 根据更新大小计算下一个正式版 SemVer（写入 package.json）。
 * 从旧开发版 `0.1.0-mXXX` 升级时直接进入 `1.0.0`（展示为 `1.0.00`）。
 */
export function bumpReleaseVersion(current: string, level: VersionBumpLevel): string {
  const match = pattern.exec(current.trim())
  if (!match) return '1.0.0'
  const major = Number(match[1])
  const minor = Number(match[2])
  const patch = Number(match[3])
  const milestone = match[4]
  if (milestone !== undefined || major === 0) return '1.0.0'
  if (level === 'major') return `${major + 1}.0.0`
  if (level === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}
