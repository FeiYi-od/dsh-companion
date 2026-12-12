/**
 * 星河布局：零依赖力导向（纯函数，可单测）
 *
 * 三步：
 *   1. `seedPositions` 用**确定性**伪随机撒点（同一份数据每次布局一致，截图可比）；
 *   2. `relax` 跑 `iterations` 次斥力/引力/向心/阻尼迭代（同步算完，再交给渲染）；
 *   3. `isSettled` 用总动能判断是否收敛，收敛后渲染层停掉迭代（省 CPU）。
 *
 * 不用 d3、不引依赖；也不做 3D（§10.6 首版约束）。
 */

export interface SimNode {
  readonly id: string
}

export interface SimEdge {
  readonly from: string
  readonly to: string
}

export interface Point {
  readonly x: number
  readonly y: number
}

export interface LayoutResult {
  readonly positions: ReadonlyMap<string, Point>
  readonly energy: number
  readonly iterations: number
}

/** 确定性伪随机（mulberry32）：种子固定 → 布局稳定，截图可复现。 */
function seeded(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface LayoutOptions {
  readonly width: number
  readonly height: number
  readonly iterations?: number
  readonly seed?: number
  /** 节点最小间距（px），避免小图挤成一团。 */
  readonly minGap?: number
}

const DAMPING = 0.85
const CENTER_PULL = 0.02

/**
 * 计算布局。调用方在数据量大时先跑 `iterations=300` 的"快收敛"，之后每帧再 `relax(1)`。
 */
export function computeLayout(nodes: readonly SimNode[], edges: readonly SimEdge[], options: LayoutOptions): LayoutResult {
  const { width, height, iterations = 300, seed = 20261106, minGap = 46 } = options
  const count = nodes.length
  if (count === 0) return { positions: new Map(), energy: 0, iterations: 0 }

  const random = seeded(seed)
  const cx = width / 2
  const cy = height / 2
  const positions: { x: number; y: number; vx: number; vy: number }[] = nodes.map(() => {
    const angle = random() * Math.PI * 2
    const radius = Math.min(width, height) * (0.12 + random() * 0.32)
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, vx: 0, vy: 0 }
  })

  const index = new Map<string, number>()
  nodes.forEach((node, i) => index.set(node.id, i))

  // k ≈ sqrt(area / n)：理想间距
  const k = Math.max(minGap, Math.sqrt((width * height) / Math.max(count, 1)) * 0.55)
  const area = width * height
  const repulsion = k * k * 1.6
  const attraction = 0.9 / k

  const linkPairs: [number, number][] = []
  for (const edge of edges) {
    const a = index.get(edge.from)
    const b = index.get(edge.to)
    if (a === undefined || b === undefined || a === b) continue
    linkPairs.push([a, b])
  }

  let energy = 0
  let done = 0
  for (let step = 0; step < iterations; step += 1) {
    done += 1
    // 斥力：两两
    for (let i = 0; i < count; i += 1) {
      for (let j = i + 1; j < count; j += 1) {
        const a = positions[i]!
        const b = positions[j]!
        let dx = a.x - b.x
        let dy = a.y - b.y
        let dist2 = dx * dx + dy * dy
        if (dist2 < 0.01) {
          // 完全重合时给一个确定性的微小偏移，避免除零
          dx = (i % 2 === 0 ? 0.5 : -0.5) * 0.7
          dy = (j % 2 === 0 ? 0.5 : -0.5) * 0.7
          dist2 = dx * dx + dy * dy
        }
        const dist = Math.sqrt(dist2)
        const force = repulsion / Math.max(dist2, 1)
        const fx = (dx / dist) * force
        const fy = (dy / dist) * force
        a.vx += fx
        a.vy += fy
        b.vx -= fx
        b.vy -= fy
      }
    }

    // 引力：边两端
    for (const [i, j] of linkPairs) {
      const a = positions[i]!
      const b = positions[j]!
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dist = Math.sqrt(dx * dx + dy * dy) || 0.01
      const force = dist * attraction * (area > 0 ? 1 : 0) * 0.02 + dist * 0.004
      const fx = (dx / dist) * force
      const fy = (dy / dist) * force
      a.vx += fx
      a.vy += fy
      b.vx -= fx
      b.vy -= fy
    }

    energy = 0
    for (const point of positions) {
      // 向心 + 阻尼
      point.vx += (cx - point.x) * CENTER_PULL
      point.vy += (cy - point.y) * CENTER_PULL
      point.vx *= DAMPING
      point.vy *= DAMPING
      point.x += point.vx
      point.y += point.vy
      // 边界内收（留出光晕半径）
      const margin = 28
      point.x = Math.min(width - margin, Math.max(margin, point.x))
      point.y = Math.min(height - margin, Math.max(margin, point.y))
      energy += point.vx * point.vx + point.vy * point.vy
    }

    if (energy < 0.02) break
  }

  const result = new Map<string, Point>()
  nodes.forEach((node, i) => {
    const point = positions[i]!
    result.set(node.id, { x: point.x, y: point.y })
  })
  return { positions: result, energy, iterations: done }
}

/** 收敛判据：渲染层据此停止逐帧迭代（省 CPU，也让画面不再抖）。 */
export const isSettled = (energy: number): boolean => energy < 0.02

/** 端点解析：查询层给 `type:id`，节点 id 是裸 id（实测踩过，必须两边都试）。 */
export function resolveEndpoint(positions: ReadonlyMap<string, Point>, endpoint: string | undefined): Point | undefined {
  if (endpoint === undefined) return undefined
  const direct = positions.get(endpoint)
  if (direct !== undefined) return direct
  const bare = endpoint.includes(':') ? endpoint.slice(endpoint.indexOf(':') + 1) : endpoint
  return positions.get(bare)
}


// ───────────────────────── 增量模拟器（渲染层用） ─────────────────────────

export interface Simulation {
  readonly positions: Map<string, Point>
  /** 推进若干步，返回该步后的总动能。 */
  readonly step: (steps?: number) => number
  readonly settled: () => boolean
}

/** 无边或节点较多时，用确定性散点布局控制首屏开销。 */
function spreadPositions(
  nodes: readonly SimNode[],
  width: number,
  height: number,
  random: () => number,
): Map<string, Point> {
  const columns = Math.min(nodes.length, Math.max(1, Math.ceil(Math.sqrt((nodes.length * width) / Math.max(1, height)))))
  const rows = Math.ceil(nodes.length / columns)
  const inset = Math.min(24, width / 12, height / 12)
  const cellWidth = (width - 2 * inset) / columns
  const cellHeight = (height - 2 * inset) / rows
  return new Map(nodes.map(({ id }, index) => {
    const column = index % columns
    const row = Math.floor(index / columns)
    const nodesInRow = Math.min(columns, nodes.length - row * columns)
    return [id, {
      x: inset + (column + (columns - nodesInRow) / 2 + 0.33 + random() * 0.34) * cellWidth,
      y: inset + (row + 0.33 + random() * 0.34) * cellHeight,
    }]
  }))
}

/**
 * 与 `computeLayout` 用同一套力，但**保留上一帧的位置**逐步推进。
 *
 * 为什么必须这样：早先实现每帧都调 `computeLayout(iterations:1)`，
 * 而它是纯函数、每次都从种子重新撒点 —— 结果每帧位置被重置，
 * 画面在"初始环 → 一步"之间抖动，hover 也永远追不上（实测踩到）。
 */
export function createSimulation(nodes: readonly SimNode[], edges: readonly SimEdge[], options: LayoutOptions): Simulation {
  const { width, height, seed = 20261106, minGap = 46 } = options
  const count = nodes.length
  const random = seeded(seed)
  if (count === 0) return { positions: new Map(), step: () => 0, settled: () => true }
  if (count > 64 || edges.length === 0) {
    return { positions: spreadPositions(nodes, width, height, random), step: () => 0, settled: () => true }
  }
  const cx = width / 2
  const cy = height / 2
  const state = nodes.map(() => {
    const angle = random() * Math.PI * 2
    const radius = Math.min(width, height) * (0.12 + random() * 0.32)
    return { x: cx + Math.cos(angle) * radius, y: cy + Math.sin(angle) * radius, vx: 0, vy: 0 }
  })
  const index = new Map<string, number>()
  nodes.forEach((node, i) => index.set(node.id, i))
  const k = Math.max(minGap, Math.sqrt((width * height) / Math.max(count, 1)) * 0.55)
  const repulsion = k * k * 1.6
  const attraction = 0.9 / k
  const links: [number, number][] = []
  for (const edge of edges) {
    const a = index.get(edge.from)
    const b = index.get(edge.to)
    if (a === undefined || b === undefined || a === b) continue
    links.push([a, b])
  }

  const positions = new Map<string, Point>()
  const sync = (): void => {
    nodes.forEach((node, i) => {
      const point = state[i]!
      positions.set(node.id, { x: point.x, y: point.y })
    })
  }
  sync()

  const step = (steps = 1): number => {
    let energy = 0
    for (let s = 0; s < steps; s += 1) {
      for (let i = 0; i < count; i += 1) {
        for (let j = i + 1; j < count; j += 1) {
          const a = state[i]!
          const b = state[j]!
          let dx = a.x - b.x
          let dy = a.y - b.y
          let dist2 = dx * dx + dy * dy
          if (dist2 < 0.01) {
            dx = (i % 2 === 0 ? 0.5 : -0.5) * 0.7
            dy = (j % 2 === 0 ? 0.5 : -0.5) * 0.7
            dist2 = dx * dx + dy * dy
          }
          const dist = Math.sqrt(dist2)
          const force = repulsion / Math.max(dist2, 1)
          const fx = (dx / dist) * force
          const fy = (dy / dist) * force
          a.vx += fx
          a.vy += fy
          b.vx -= fx
          b.vy -= fy
        }
      }
      for (const [i, j] of links) {
        const a = state[i]!
        const b = state[j]!
        const dx = b.x - a.x
        const dy = b.y - a.y
        const dist = Math.sqrt(dx * dx + dy * dy) || 0.01
        const force = dist * attraction * 0.02 + dist * 0.004
        const fx = (dx / dist) * force
        const fy = (dy / dist) * force
        a.vx += fx
        a.vy += fy
        b.vx -= fx
        b.vy -= fy
      }
      energy = 0
      for (const point of state) {
        point.vx += (cx - point.x) * CENTER_PULL
        point.vy += (cy - point.y) * CENTER_PULL
        point.vx *= DAMPING
        point.vy *= DAMPING
        point.x += point.vx
        point.y += point.vy
        const margin = 28
        point.x = Math.min(width - margin, Math.max(margin, point.x))
        point.y = Math.min(height - margin, Math.max(margin, point.y))
        energy += point.vx * point.vx + point.vy * point.vy
      }
    }
    sync()
    return energy
  }

  // 初始快收敛：一次跑完再交给渲染（避免首帧看到"炸开"）
  let lastEnergy = step(220)
  let stableFrames = 0
  return {
    positions,
    step: (steps = 1) => {
      const previous = lastEnergy
      lastEnergy = step(steps)
      // 收敛判据：能量足够小 **或** 连续多步几乎不变（力平衡但残余速度不为零的情况）
      if (lastEnergy < 0.02 || Math.abs(previous - lastEnergy) < 0.002) stableFrames += 1
      else stableFrames = 0
      return lastEnergy
    },
    settled: () => lastEnergy < 0.02 || stableFrames >= 3,
  }
}
