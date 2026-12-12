/** Owner-facing state of the release check and optional host installation. */
export interface VersionStatus {
  readonly current: string
  readonly latest?: string
  readonly phase: 'checking' | 'current' | 'ahead' | 'downloading' | 'ready' | 'applying' | 'failed'
  readonly checkedAt?: number
  readonly canApply: boolean
  readonly message?: string
}

const pattern = /^v?(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})\.(0|[1-9]\d{0,7})(?:-m([1-9]\d{0,7}))?$/u

/** Numeric milestone ordering. An unqualified release follows its milestones. */
export function compareVersions(left: string, right: string): number | undefined {
  const a = pattern.exec(left)
  const b = pattern.exec(right)
  if (!a || !b) return undefined
  for (let i = 1; i <= 4; i++) {
    const diff = Number(a[i] ?? Infinity) - Number(b[i] ?? Infinity)
    if (diff) return Math.sign(diff)
  }
  return 0
}
