import { armPhase } from './milky-way.ts'
/** 多样式三维星系布局与体积星云、旋臂星带、暗尘埃带粒子生成（零外部依赖，确定性可复现）。 */
import { computeRadialLayout, type Point3D, type RadialLayoutResult, type StarNode3D } from './star-layout3d.ts'

export type GalaxyStyle = 'spiral' | 'barred' | 'ring' | 'cluster'

export interface GalaxyStyleMeta {
  readonly id: GalaxyStyle
  readonly label: string
  readonly tag: string
  readonly defaultYaw: number
  readonly defaultPitch: number
  readonly autoSpinSpeed: number
}

export const GALAXY_STYLES: readonly GalaxyStyleMeta[] = [
  { id: 'spiral', label: '银河系', tag: '旋臂星云', defaultYaw: -0.34, defaultPitch: 0.71, autoSpinSpeed: 0.000024 },
  { id: 'barred', label: '棒旋星系', tag: '银棒双臂', defaultYaw: 0.26, defaultPitch: 0.66, autoSpinSpeed: 0.000044 },
  { id: 'ring', label: '星环星云', tag: '双环星轮', defaultYaw: -0.18, defaultPitch: 0.70, autoSpinSpeed: 0.000042 },
  { id: 'cluster', label: '球状星团', tag: '立体星穹', defaultYaw: -0.28, defaultPitch: 0.34, autoSpinSpeed: 0.000038 },
]

export const DEFAULT_GALAXY_STYLE: GalaxyStyle = 'spiral'

const STORAGE_KEY = 'dshc.memory.galaxyStyle'
const GALAXY_STYLE_EVENT = 'dshc-galaxy-style-change'

export function isGalaxyStyle(value: unknown): value is GalaxyStyle {
  return value === 'spiral' || value === 'barred' || value === 'ring' || value === 'cluster'
}

export function getGalaxyStyleMeta(style: GalaxyStyle): GalaxyStyleMeta {
  return GALAXY_STYLES.find((entry) => entry.id === style) ?? GALAXY_STYLES[0]!
}

export function readGalaxyStyle(): GalaxyStyle {
  try {
    const saved = globalThis.localStorage?.getItem(STORAGE_KEY)
    return isGalaxyStyle(saved) ? saved : DEFAULT_GALAXY_STYLE
  } catch {
    return DEFAULT_GALAXY_STYLE
  }
}

export function writeGalaxyStyle(style: GalaxyStyle): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, style)
  } catch {
    // ignore private mode / storage quota errors
  }
  try {
    globalThis.window?.dispatchEvent(new CustomEvent(GALAXY_STYLE_EVENT, { detail: style }))
  } catch {
    // ignore non-browser test environments
  }
}

export function subscribeGalaxyStyle(onChange: (style: GalaxyStyle) => void): () => void {
  const win = globalThis.window
  if (!win) return () => undefined
  const onCustom = (event: Event) => {
    const detail = (event as CustomEvent<unknown>).detail
    if (isGalaxyStyle(detail)) onChange(detail)
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY && isGalaxyStyle(event.newValue)) onChange(event.newValue)
  }
  win.addEventListener(GALAXY_STYLE_EVENT, onCustom)
  win.addEventListener('storage', onStorage)
  return () => {
    win.removeEventListener(GALAXY_STYLE_EVENT, onCustom)
    win.removeEventListener('storage', onStorage)
  }
}

const TAU = Math.PI * 2

function hashFraction(seed: number, text: string): number {
  let hash = 2166136261 ^ seed
  for (let index = 0; index < text.length; index += 1) {
    hash = Math.imul(hash ^ text.charCodeAt(index), 16777619)
  }
  hash = Math.imul(hash ^ (hash >>> 16), 0x85ebca6b)
  return ((hash ^ (hash >>> 13)) >>> 0) / 4294967296
}

function makeRng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0
    return state / 4294967296
  }
}

function gaussian(rand: () => number): number {
  const u = Math.max(1e-6, rand())
  const v = rand()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v)
}

function importanceRadialBias(importance: number | undefined): number {
  if (importance === undefined) return 0.56
  if (importance >= 5) return 0.28
  if (importance >= 4) return 0.44
  if (importance >= 3) return 0.62
  if (importance >= 2) return 0.78
  return 0.90
}

export interface GalaxyLayoutOptions {
  readonly radius?: number
  readonly style?: GalaxyStyle
  readonly seed?: number
}

/** 按选定星系结构计算三维记忆节点坐标。同数据+同样式保证确定性。 */
export function computeGalaxyLayout(
  nodes: readonly StarNode3D[],
  options: GalaxyLayoutOptions = {},
): RadialLayoutResult {
  const style = options.style ?? DEFAULT_GALAXY_STYLE
  const radius = options.radius ?? 420
  const seed = options.seed ?? 20261207

  if (style === 'cluster') {
    return computeRadialLayout(nodes, { radius, seed, jitter: true })
  }

  const ordered = [...nodes].sort((a, b) => a.id.localeCompare(b.id))
  const root = ordered
    .filter((node) => node.isRoot === true)
    .sort((a, b) => (b.importance ?? 0) - (a.importance ?? 0))[0]

  const positions = new Map<string, Point3D>()
  if (root !== undefined) positions.set(root.id, { x: 0, y: 0, z: 0 })

  const members = ordered.filter((node) => node.id !== root?.id)
  if (members.length === 0) return { positions, ...(root === undefined ? {} : { rootId: root.id }) }

  const clusters = [...new Set(members.map((node) => node.cluster).filter((c): c is string => Boolean(c)))].sort()
  const clusterIndex = new Map<string, number>()
  clusters.forEach((name, idx) => clusterIndex.set(name, idx))

  members.forEach((node, index) => {
    const h1 = hashFraction(seed, node.id + ':a')
    const h2 = hashFraction(seed, node.id + ':b')
    const h3 = hashFraction(seed, node.id + ':c')
    const h4 = hashFraction(seed, node.id + ':d')
    const baseBias = importanceRadialBias(node.importance)
    const cIdx = node.cluster !== undefined ? clusterIndex.get(node.cluster) : undefined

    if (style === 'spiral') {
      // Distinct radii even when most memories have identical importance.
      const arm = Math.floor(h4*4)
      const radialT = 0.095 + Math.pow(h1,0.79)*0.88 + (baseBias-0.55)*0.09
      const r = radius * radialT
      const theta = armPhase(radialT) + arm*Math.PI/2 + (arm%2?-0.37:0) + (h2+h3-1)*0.94
      const y = (hashFraction(seed,node.id+':height')-0.5)*radius*(0.085-0.045*radialT)
      positions.set(node.id, { x: Math.cos(theta) * r, y, z: Math.sin(theta) * r })
      return
    }

    if (style === 'barred') {
      const inBar = baseBias <= 0.36 && h1 < 0.56
      if (inBar) {
        const side = index % 2 === 0 ? 1 : -1
        const along = side * radius * (0.10 + h2 * 0.32)
        const across = (h3 - 0.5) * radius * 0.11
        const y = (h4 - 0.5) * radius * 0.08
        positions.set(node.id, { x: along, y, z: across })
        return
      }
      const arm = cIdx !== undefined ? cIdx % 2 : index % 2
      const t = Math.min(1, Math.max(0.06, (baseBias - 0.16) * 0.74 + h1 * 0.40))
      const armAngle = arm * Math.PI + t * 1.18 * TAU + (h2 + h3 - 1) * 0.24
      const r = radius * (0.40 + t * 0.68)
      const y = (h4 - 0.5) * radius * 0.075
      positions.set(node.id, { x: Math.cos(armAngle) * r, y, z: Math.sin(armAngle) * r })
      return
    }

    // ring
    const inInner = baseBias <= 0.30
    const inSpoke = !inInner && h1 < 0.16
    if (inInner) {
      const angle = h2 * TAU
      const r = radius * (0.14 + h3 * 0.14)
      const y = (h4 - 0.5) * radius * 0.08
      positions.set(node.id, { x: Math.cos(angle) * r, y, z: Math.sin(angle) * r })
      return
    }
    if (inSpoke) {
      const spoke = (cIdx ?? index) % 6
      const angle = (spoke / 6) * TAU + (h2 - 0.5) * 0.12
      const r = radius * (0.34 + h3 * 0.36)
      const y = (h4 - 0.5) * radius * 0.05
      positions.set(node.id, { x: Math.cos(angle) * r, y, z: Math.sin(angle) * r })
      return
    }
    const sectorOffset = cIdx !== undefined ? (cIdx / Math.max(1, clusters.length)) * TAU : 0
    const angle = sectorOffset + (cIdx !== undefined ? (h2 - 0.5) * (TAU / Math.max(2, clusters.length)) * 1.25 : h2 * TAU)
    const r = radius * (0.74 + h3 * 0.26)
    const y = (h4 - 0.5) * radius * 0.08
    positions.set(node.id, { x: Math.cos(angle) * r, y, z: Math.sin(angle) * r })
  })

  return { positions, ...(root === undefined ? {} : { rootId: root.id }) }
}

export type CloudTone = 'coreWarm' | 'coreGold' | 'coreAmber' | 'armBlue' | 'armViolet' | 'armCyan' | 'armRose' | 'dustLane'

export interface GalaxyRibbonPoint {
  readonly world: Point3D
  readonly tone: CloudTone
  readonly widthFactor: number
  readonly alpha: number
}

export interface GalaxyRibbon {
  readonly kind: 'glow' | 'dust'
  readonly baseWidth: number
  readonly points: readonly GalaxyRibbonPoint[]
}

export interface GalaxyCloudPuff {
  readonly world: Point3D
  readonly radius: number
  readonly alpha: number
  readonly tone: CloudTone
  readonly kind: 'nebula' | 'dust'
}

export interface GalaxyMote {
  readonly world: Point3D
  readonly size: number
  readonly alpha: number
  readonly tone: CloudTone
  readonly twinklePhase: number
  readonly twinkleSpeed: number
  readonly bright: boolean
}

export interface GalaxyStructure {
  readonly ribbons: readonly GalaxyRibbon[]
  readonly puffs: readonly GalaxyCloudPuff[]
  readonly motes: readonly GalaxyMote[]
}

/**
 * 生成随 3D 视角共同旋转的连续旋臂星带、暗尘埃沟槽、体积星云团与高密度星尘微粒。
 */
export function buildGalaxyStructure(style: GalaxyStyle, radius: number, compact: boolean): GalaxyStructure {
  const seed = style === 'spiral' ? 20261207 : style === 'barred' ? 20261213 : style === 'ring' ? 20261219 : 20261229
  const rand = makeRng(seed)
  const ribbons: GalaxyRibbon[] = []
  const puffs: GalaxyCloudPuff[] = []
  const motes: GalaxyMote[] = []
  const density = compact ? 0.50 : 1

  const addPuff = (x: number, y: number, z: number, size: number, alpha: number, tone: CloudTone, kind: 'nebula' | 'dust' = 'nebula') => {
    puffs.push({ world: { x, y, z }, radius: size, alpha, tone, kind })
  }
  const addMote = (x: number, y: number, z: number, size: number, alpha: number, tone: CloudTone, bright = false) => {
    motes.push({
      world: { x, y, z },
      size,
      alpha,
      tone,
      twinklePhase: rand() * TAU,
      twinkleSpeed: 0.001 + rand() * 0.0022,
      bright,
    })
  }

  if (style === 'spiral') {
    // 1. 两条主对数旋臂 + 两条柔和次旋臂连续 3D 星云丝带（清晰勾勒出深空照片的螺旋沟壑与光晕层次）
    const armSpecs = [
      { baseAngle: 0, turns: 2.15, main: true, width: radius * 0.14 },
      { baseAngle: Math.PI, turns: 2.15, main: true, width: radius * 0.14 },
      { baseAngle: Math.PI * 0.52, turns: 1.82, main: false, width: radius * 0.095 },
      { baseAngle: Math.PI * 1.52, turns: 1.82, main: false, width: radius * 0.095 },
    ]
    const steps = compact ? 54 : 84
    for (const spec of armSpecs) {
      const glowPts: GalaxyRibbonPoint[] = []
      const dustPts: GalaxyRibbonPoint[] = []
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps
        const r = radius * (0.14 + Math.pow(t, 1.06) * 0.96)
        const theta = spec.baseAngle + t * spec.turns * TAU
        const taper = Math.sin(Math.min(1, t * 1.04) * Math.PI) ** 0.55
        const tone: CloudTone =
          t < 0.24 ? 'coreGold'
            : t < 0.36 ? 'coreAmber'
              : t < 0.68 ? 'armBlue'
                : t < 0.86 ? 'armCyan' : 'armViolet'
        glowPts.push({
          world: { x: Math.cos(theta) * r, y: 0, z: Math.sin(theta) * r },
          tone,
          widthFactor: 0.55 + t * 0.95,
          alpha: (spec.main ? 1 : 0.54) * (0.25 + 0.75 * taper),
        })
        if (spec.main && t > 0.08 && t < 0.88) {
          const dustTheta = theta - 0.20
          const dustR = r * 0.93
          dustPts.push({
            world: { x: Math.cos(dustTheta) * dustR, y: 0, z: Math.sin(dustTheta) * dustR },
            tone: 'dustLane',
            widthFactor: 0.45 + t * 0.72,
            alpha: 0.62 * taper,
          })
        }
      }
      ribbons.push({ kind: 'glow', baseWidth: spec.width, points: glowPts })
      if (dustPts.length > 2) ribbons.push({ kind: 'dust', baseWidth: spec.width * 0.72, points: dustPts })
    }

    // 2. 紧贴旋臂脊线的细碎体积云团与星团亮节（克制透明度，绝不过曝糊成白团！）
    const knotCount = Math.round(160 * density)
    for (let i = 0; i < knotCount; i += 1) {
      const arm = i % 2
      const t = 0.14 + Math.pow(rand(), 0.9) * 0.84
      const r = radius * (0.14 + Math.pow(t, 1.06) * 0.96)
      const theta = arm * Math.PI + t * 2.15 * TAU + gaussian(rand) * 0.08
      const y = gaussian(rand) * radius * 0.016
      const tone: CloudTone = t < 0.30 ? 'coreAmber' : rand() < 0.56 ? 'armBlue' : rand() < 0.82 ? 'armCyan' : 'armViolet'
      addPuff(Math.cos(theta) * r, y, Math.sin(theta) * r, radius * (0.045 + t * 0.045 + rand() * 0.025), 0.068 * (1 - t * 0.32), tone)
    }

    // 3. 1,350 颗高密度三维银河星尘（紧沿旋臂与温暖银核分布，还原照片级星海颗粒感）
    const moteCount = Math.round(1350 * density)
    for (let i = 0; i < moteCount; i += 1) {
      if (i < moteCount * 0.20) {
        // 温暖椭圆银核星群
        const r = Math.abs(gaussian(rand)) * radius * 0.17
        const theta = rand() * TAU
        const y = gaussian(rand) * radius * 0.048
        addMote(Math.cos(theta) * r * 1.24, y, Math.sin(theta) * r * 0.86, 0.42 + rand() ** 2.1 * 1.15, 0.34 + rand() * 0.56, r < radius * 0.10 ? 'coreWarm' : 'coreGold', rand() < 0.05)
        continue
      }
      const arm = i % 4
      const isMain = arm < 2
      const turns = isMain ? 2.15 : 1.82
      const baseAngle = isMain ? arm * Math.PI : (arm - 2) * Math.PI + Math.PI * 0.52
      const t = Math.pow(rand(), 0.82)
      const r = radius * (0.14 + Math.pow(t, 1.06) * 0.98)
      const spread = gaussian(rand) * (isMain ? 0.095 + t * 0.09 : 0.14 + t * 0.12)
      const theta = baseAngle + t * turns * TAU + spread
      const y = gaussian(rand) * radius * (0.032 * Math.exp(-t * 1.5) + 0.014)
      const tone: CloudTone =
        t < 0.25 ? 'coreGold'
          : t < 0.36 ? 'coreWarm'
            : rand() < 0.46 ? 'armBlue' : rand() < 0.78 ? 'armCyan' : 'armViolet'
      const bright = rand() < 0.042
      addMote(Math.cos(theta) * r, y, Math.sin(theta) * r, bright ? 1.3 + rand() * 0.75 : 0.36 + rand() ** 2.3 * 1.05, 0.28 + rand() * 0.66, tone, bright)
    }
  } else if (style === 'barred') {
    // 1. 明亮温暖中央银棒丝带
    const barPts: GalaxyRibbonPoint[] = []
    const barSteps = 32
    for (let s = 0; s <= barSteps; s += 1) {
      const u = (s / barSteps) * 2 - 1
      const taper = 1 - Math.abs(u) * 0.45
      barPts.push({
        world: { x: u * radius * 0.42, y: 0, z: 0 },
        tone: Math.abs(u) < 0.42 ? 'coreWarm' : 'coreGold',
        widthFactor: 0.75 * taper,
        alpha: 0.95 * taper,
      })
    }
    ribbons.push({ kind: 'glow', baseWidth: radius * 0.14, points: barPts })

    // 2. 从银棒两端优雅舒展出的两条宏大旋臂 + 暗尘埃带
    const steps = compact ? 48 : 72
    for (let arm = 0; arm < 2; arm += 1) {
      const sign = arm === 0 ? 1 : -1
      const glowPts: GalaxyRibbonPoint[] = []
      const dustPts: GalaxyRibbonPoint[] = []
      for (let s = 0; s <= steps; s += 1) {
        const t = s / steps
        const r = radius * (0.41 + Math.pow(t, 1.02) * 0.68)
        const theta = (sign > 0 ? 0 : Math.PI) + t * 1.32 * TAU
        const taper = Math.sin(Math.min(1, (0.08 + t * 0.92)) * Math.PI) ** 0.5
        const tone: CloudTone = t < 0.18 ? 'armRose' : t < 0.56 ? 'armBlue' : t < 0.82 ? 'armCyan' : 'armViolet'
        glowPts.push({
          world: { x: Math.cos(theta) * r, y: 0, z: Math.sin(theta) * r },
          tone,
          widthFactor: 0.62 + t * 0.85,
          alpha: 0.95 * taper,
        })
        if (t > 0.05 && t < 0.86) {
          dustPts.push({
            world: { x: Math.cos(theta - 0.16) * r * 0.93, y: 0, z: Math.sin(theta - 0.16) * r * 0.93 },
            tone: 'dustLane',
            widthFactor: 0.52 + t * 0.55,
            alpha: 0.58 * taper,
          })
        }
      }
      ribbons.push({ kind: 'glow', baseWidth: radius * 0.14, points: glowPts })
      ribbons.push({ kind: 'dust', baseWidth: radius * 0.095, points: dustPts })
    }

    const knotCount = Math.round(130 * density)
    for (let i = 0; i < knotCount; i += 1) {
      const arm = i % 2
      const t = rand()
      const r = radius * (0.41 + t * 0.68)
      const theta = arm * Math.PI + t * 1.32 * TAU + gaussian(rand) * 0.08
      const tone: CloudTone = t < 0.16 ? 'armRose' : rand() < 0.55 ? 'armBlue' : 'armViolet'
      addPuff(Math.cos(theta) * r, gaussian(rand) * radius * 0.015, Math.sin(theta) * r, radius * (0.048 + t * 0.042), 0.068 * (1 - t * 0.28), tone)
    }

    const moteCount = Math.round(1150 * density)
    for (let i = 0; i < moteCount; i += 1) {
      if (i < moteCount * 0.28) {
        const along = (rand() * 2 - 1) * radius * 0.43
        const across = gaussian(rand) * radius * 0.042 * (1 - Math.abs(along) / (radius * 0.65))
        addMote(along, gaussian(rand) * radius * 0.032, across, 0.40 + rand() ** 2.2 * 1.15, 0.34 + rand() * 0.58, Math.abs(along) < radius * 0.18 ? 'coreWarm' : 'coreGold', rand() < 0.05)
        continue
      }
      const arm = i % 2
      const t = Math.pow(rand(), 0.85)
      const r = radius * (0.40 + t * 0.70)
      const theta = arm * Math.PI + t * 1.32 * TAU + gaussian(rand) * (0.10 + t * 0.10)
      const tone: CloudTone = t < 0.18 && rand() < 0.5 ? 'armRose' : rand() < 0.52 ? 'armBlue' : rand() < 0.82 ? 'armCyan' : 'armViolet'
      const bright = rand() < 0.045
      addMote(Math.cos(theta) * r, gaussian(rand) * radius * 0.022, Math.sin(theta) * r, bright ? 1.35 + rand() * 0.7 : 0.38 + rand() ** 2.3 * 1.05, 0.28 + rand() * 0.66, tone, bright)
    }
  } else if (style === 'ring') {
    // 1. 璀璨双外星环（车轮星系 / 猫眼星云质感）+ 内环 + 6 道星桥辐条
    const ringSteps = compact ? 64 : 96
    const outerPts: GalaxyRibbonPoint[] = []
    const outerVioletPts: GalaxyRibbonPoint[] = []
    const innerPts: GalaxyRibbonPoint[] = []
    const moatDust: GalaxyRibbonPoint[] = []
    for (let s = 0; s <= ringSteps; s += 1) {
      const theta = (s / ringSteps) * TAU
      const wobble = 1 + Math.sin(theta * 3) * 0.035
      outerPts.push({
        world: { x: Math.cos(theta) * radius * 0.84 * wobble, y: 0, z: Math.sin(theta) * radius * 0.84 * wobble },
        tone: s % 3 === 0 ? 'armCyan' : 'armBlue',
        widthFactor: 1.05,
        alpha: 0.92,
      })
      outerVioletPts.push({
        world: { x: Math.cos(theta) * radius * 0.94 * wobble, y: 0, z: Math.sin(theta) * radius * 0.94 * wobble },
        tone: s % 4 === 0 ? 'armRose' : 'armViolet',
        widthFactor: 0.88,
        alpha: 0.65,
      })
      innerPts.push({
        world: { x: Math.cos(theta) * radius * 0.24, y: 0, z: Math.sin(theta) * radius * 0.24 },
        tone: 'coreGold',
        widthFactor: 0.72,
        alpha: 0.82,
      })
      moatDust.push({
        world: { x: Math.cos(theta) * radius * 0.54, y: 0, z: Math.sin(theta) * radius * 0.54 },
        tone: 'dustLane',
        widthFactor: 1.15,
        alpha: 0.52,
      })
    }
    ribbons.push({ kind: 'dust', baseWidth: radius * 0.16, points: moatDust })
    ribbons.push({ kind: 'glow', baseWidth: radius * 0.15, points: outerPts })
    ribbons.push({ kind: 'glow', baseWidth: radius * 0.12, points: outerVioletPts })
    ribbons.push({ kind: 'glow', baseWidth: radius * 0.09, points: innerPts })

    // 6 道弯弧星桥辐条
    for (let spoke = 0; spoke < 6; spoke += 1) {
      const spokePts: GalaxyRibbonPoint[] = []
      const baseAngle = (spoke / 6) * TAU
      for (let s = 0; s <= 18; s += 1) {
        const t = s / 18
        const r = radius * (0.24 + t * 0.58)
        const theta = baseAngle + t * 0.52
        spokePts.push({
          world: { x: Math.cos(theta) * r, y: 0, z: Math.sin(theta) * r },
          tone: t < 0.35 ? 'coreAmber' : 'armViolet',
          widthFactor: 0.45 + Math.sin(t * Math.PI) * 0.35,
          alpha: 0.44 * Math.sin(t * Math.PI) ** 0.45,
        })
      }
      ribbons.push({ kind: 'glow', baseWidth: radius * 0.065, points: spokePts })
    }

    const knotCount = Math.round(135 * density)
    for (let i = 0; i < knotCount; i += 1) {
      const theta = rand() * TAU
      const r = radius * (0.84 + gaussian(rand) * 0.075)
      const tone: CloudTone = rand() < 0.42 ? 'armCyan' : rand() < 0.74 ? 'armBlue' : rand() < 0.90 ? 'armViolet' : 'armRose'
      addPuff(Math.cos(theta) * r, gaussian(rand) * radius * 0.02, Math.sin(theta) * r, radius * (0.048 + rand() * 0.036), 0.068, tone)
    }

    const moteCount = Math.round(1200 * density)
    for (let i = 0; i < moteCount; i += 1) {
      if (i < moteCount * 0.22) {
        const r = Math.abs(gaussian(rand)) * radius * 0.24
        const theta = rand() * TAU
        addMote(Math.cos(theta) * r, gaussian(rand) * radius * 0.042, Math.sin(theta) * r, 0.42 + rand() ** 2.2 * 1.1, 0.34 + rand() * 0.58, r < radius * 0.14 ? 'coreWarm' : 'coreGold', rand() < 0.05)
        continue
      }
      const theta = rand() * TAU
      const r = radius * (0.85 + gaussian(rand) * 0.085)
      const tone: CloudTone = rand() < 0.42 ? 'armCyan' : rand() < 0.74 ? 'armBlue' : rand() < 0.90 ? 'armViolet' : 'armRose'
      const bright = rand() < 0.05
      addMote(Math.cos(theta) * r, gaussian(rand) * radius * 0.028, Math.sin(theta) * r, bright ? 1.35 + rand() * 0.75 : 0.38 + rand() ** 2.3 * 1.08, 0.30 + rand() * 0.66, tone, bright)
    }
  } else {
    // cluster: 3D 立体球状星团 + 梦幻紫蓝星云云团（丰富三维层次与球状光晕）
    const cloudPuffs = Math.round(145 * density)
    for (let i = 0; i < cloudPuffs; i += 1) {
      const u = rand() * 2 - 1
      const theta = rand() * TAU
      const s = Math.sqrt(1 - u * u)
      const r = Math.pow(rand(), 1.08) * radius * 0.96
      const tone: CloudTone = r < radius * 0.26 ? 'coreAmber' : rand() < 0.44 ? 'armBlue' : rand() < 0.78 ? 'armViolet' : rand() < 0.92 ? 'armCyan' : 'armRose'
      addPuff(s * Math.cos(theta) * r, u * r, s * Math.sin(theta) * r, radius * (0.095 + rand() * 0.095), 0.078 + rand() * 0.045, tone)
    }
    const moteCount = Math.round(1350 * density)
    for (let i = 0; i < moteCount; i += 1) {
      const u = rand() * 2 - 1
      const theta = rand() * TAU
      const s = Math.sqrt(1 - u * u)
      const r = Math.pow(rand(), 1.65) * radius * 1.06
      const tone: CloudTone = r < radius * 0.28 ? 'coreWarm' : r < radius * 0.44 ? 'coreGold' : rand() < 0.46 ? 'armBlue' : rand() < 0.78 ? 'armViolet' : 'armCyan'
      const bright = rand() < 0.06
      addMote(s * Math.cos(theta) * r, u * r, s * Math.sin(theta) * r, bright ? 1.42 + rand() * 0.78 : 0.40 + rand() ** 2.2 * 1.12, 0.34 + rand() * 0.64, tone, bright)
    }
  }

  return { ribbons, puffs, motes }
}
