/** 确定性三维布局。记忆按重要度分层，视角变化时只重新投影。 */
import type { SimNode } from './star-layout.ts'

export interface Point3D {
  readonly x: number
  readonly y: number
  readonly z: number
}

export interface StarNode3D extends SimNode {
  readonly importance?: number
  readonly isRoot?: boolean
  readonly cluster?: string
}

export interface RadialLayoutOptions {
  readonly radius?: number
  readonly seed?: number
  readonly jitter?: boolean
}

export interface RadialLayoutResult {
  readonly positions: ReadonlyMap<string, Point3D>
  readonly rootId?: string
}

function fraction(seed: number, id: string): number {
  let hash = 2166136261 ^ seed
  for (let index = 0; index < id.length; index += 1) {
    hash = Math.imul(hash ^ id.charCodeAt(index), 16777619)
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  return ((hash ^ (hash >>> 13)) >>> 0) / 4294967296
}

/** 黄金角让星体均匀分布。半步偏移避开各层重叠的南北两极。 */
function fibSphere(index: number, total: number, phase: number): Point3D {
  const golden = Math.PI * (3 - Math.sqrt(5))
  const y = 1 - ((index + 0.5) / total) * 2
  const ringRadius = Math.sqrt(1 - y * y)
  const theta = golden * index + phase
  return { x: Math.cos(theta) * ringRadius, y, z: Math.sin(theta) * ringRadius }
}

function shellFactor(importance: number | undefined): number {
  if (importance === undefined) return 0.77
  if (importance >= 5) return 0.66
  if (importance >= 4) return 0.75
  if (importance >= 3) return 0.84
  return 0.94
}

/** 只有显式的中心节点占据原点。普通记忆仍是独立星体。 */
export function computeRadialLayout(
  nodes: readonly StarNode3D[],
  options: RadialLayoutOptions = {},
): RadialLayoutResult {
  const radius = options.radius ?? 420
  const seed = options.seed ?? 20261118
  const jitter = options.jitter ?? true
  const ordered = [...nodes].sort((a, b) => a.id.localeCompare(b.id))
  const root = ordered.filter((node) => node.isRoot === true)
    .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0))[0]

  const positions = new Map<string, Point3D>()
  if (root !== undefined) positions.set(root.id, { x: 0, y: 0, z: 0 })

  const shells = new Map<number, StarNode3D[]>()
  const clusterCounts = new Map<string, number>()
  for (const node of ordered) {
    if (node.id === root?.id) continue
    const factor = shellFactor(node.importance)
    const bucket = shells.get(factor) ?? []
    bucket.push(node)
    shells.set(factor, bucket)
    if (node.cluster !== undefined) clusterCounts.set(node.cluster, (clusterCounts.get(node.cluster) ?? 0) + 1)
  }
  const clusters = [...clusterCounts].filter(([, count]) => count >= 2).map(([name]) => name).sort()
  const clusterCenters = new Map<string, Point3D>()
  if (clusters.length >= 2) {
    clusters.forEach((name, index) => clusterCenters.set(name, fibSphere(index, clusters.length, 0.28)))
  }

  for (const [factor, bucket] of shells) {
    const shellRadius = radius * factor
    const phase = 2 * Math.PI * fraction(seed, String(factor))
    bucket.forEach((node, index) => {
      const unit = fibSphere(index, bucket.length, phase)
      const anchor = node.cluster === undefined ? undefined : clusterCenters.get(node.cluster)
      // 只轻微收拢已确认同源的星体，未知和并列来源仍均匀分布。
      const direction = anchor === undefined ? unit : {
        x: unit.x + anchor.x * 0.62, y: unit.y + anchor.y * 0.62, z: unit.z + anchor.z * 0.62,
      }
      /* 一批重要度相同的星仍保留深度和内外间距。 */
      const wobble = (jitter ? 0.78 + fraction(seed, node.id) * 0.36 : 1)
        / Math.hypot(direction.x, direction.y, direction.z)
      positions.set(node.id, {
        x: direction.x * shellRadius * wobble,
        y: direction.y * shellRadius * wobble,
        z: direction.z * shellRadius * wobble,
      })
    })
  }

  return { positions, ...(root === undefined ? {} : { rootId: root.id }) }
}

export interface ProjectedPoint {
  readonly x: number
  readonly y: number
  readonly scale: number
  readonly depth: number
}

/** 针孔透视。depth 为 0（近）到 1（远）。 */
export function project(
  point: Point3D,
  options: {
    readonly width: number
    readonly height: number
    readonly focal?: number
    readonly zoom?: number
    readonly depthRange?: number
  },
): ProjectedPoint {
  const focal = options.focal ?? 900
  const zoom = options.zoom ?? 1
  const scale = (focal / Math.max(focal + point.z, focal * 0.25)) * zoom
  return {
    x: options.width / 2 + point.x * scale,
    y: options.height / 2 + point.y * scale,
    scale,
    depth: Math.max(0, Math.min(1, 0.5 + point.z / (2 * Math.max(1, options.depthRange ?? 420)))),
  }
}
