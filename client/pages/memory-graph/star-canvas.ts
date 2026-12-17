import { stellarDisk } from './milky-way.ts'
/** 三维星图的 Canvas 渲染、多样式体积星云与丝滑惯性视角交互。 */
import { project, type Point3D, type ProjectedPoint, type StarNode3D } from './star-layout3d.ts'
import type { SimEdge } from './star-layout.ts'
import {
  buildGalaxyStructure,
  computeGalaxyLayout,
  DEFAULT_GALAXY_STYLE,
  getGalaxyStyleMeta,
  type CloudTone,
  type GalaxyStyle,
} from './star-galaxy.ts'

export interface StarNode extends StarNode3D {
  readonly label: string
  readonly kind: string
  readonly degree?: number
  readonly visibility?: string
  readonly platform?: string
  readonly target?: string
  /** 记忆归属的人（`主人` / `杳`）。和 `target`（跟谁的对话）是两件事。 */
  readonly ownerLabel?: string
  readonly sourcePrecision?: 'verified' | 'inferred'
  readonly memoryKind?: string
  readonly status?: string
  readonly confidence?: number
  readonly createdAt?: string
}

export interface StarEdge extends SimEdge {
  readonly sourceKind?: string
  readonly confidence?: number
  readonly relation?: string
}

export interface StarInput {
  readonly nodes: readonly StarNode[]
  readonly edges: readonly StarEdge[]
  readonly width: number
  readonly height: number
}

interface Palette {
  readonly bg1: string
  readonly bg2: string
  readonly dust: string
  readonly dustLane: string
  readonly nebula: readonly string[]
  readonly core: string
  readonly coreWarm: string
  readonly coreGold: string
  readonly coreAmber: string
  readonly armBlue: string
  readonly armViolet: string
  readonly armCyan: string
  readonly armRose: string
  readonly anchor: string
  readonly glow: string
  readonly bridge: string
  readonly ripple: string
  readonly orbit: string
  readonly ambiguous: string
  readonly neutral: string
  readonly platforms: Readonly<Record<string, string>>
}

/** 颜色从 CSS 读取。Canvas 不会自动继承 CSS 变量。 */
export function readPalette(root: Element): Palette {
  const style = getComputedStyle(root)
  const read = (key: string, fallback: string): string => style.getPropertyValue('--dshc-starv-' + key).trim() || fallback
  const neutral = read('kind-neutral', style.color)
  const glow = read('glow', neutral)
  const core = read('core', neutral)
  const platforms = Object.fromEntries([
    'bilibili', 'qq-snowluma', 'qq-napcat', 'qq', 'wechat', 'zhihu', 'douyin', 'xiaoheihe', 'tieba', 'unknown',
  ].map((key) => [key, read('platform-' + key, neutral)]))
  return {
    bg1: read('bg-1', 'transparent'),
    bg2: read('bg-2', 'transparent'),
    dust: read('dust', neutral),
    dustLane: read('dust-lane', read('bg-1', 'transparent')),
    nebula: [read('nebula-1', 'transparent'), read('nebula-2', 'transparent'), read('nebula-3', 'transparent')],
    core,
    coreWarm: read('core-warm', core),
    coreGold: read('core-gold', glow),
    coreAmber: read('core-amber', glow),
    armBlue: read('arm-blue', read('nebula-1', glow)),
    armViolet: read('arm-violet', read('nebula-2', glow)),
    armCyan: read('arm-cyan', read('nebula-3', glow)),
    armRose: read('arm-rose', read('nebula-2', glow)),
    anchor: read('kind-event', glow),
    glow,
    bridge: read('bridge', glow),
    ripple: read('ripple', glow),
    orbit: read('orbit', glow),
    ambiguous: read('ambiguous', read('kind-preference', neutral)),
    neutral,
    platforms,
  }
}

/** 并列来源用独立色，避免把推定来源误着色为已确认平台。 */
export function platformColor(palette: Palette, platform: string | undefined): string {
  const key = platform?.toLowerCase().trim()
  if (key?.includes('/')) return palette.ambiguous
  if (!key) return palette.platforms['unknown'] ?? palette.neutral
  return palette.platforms[key] ?? palette.platforms[key.split('-')[0] ?? ''] ?? palette.neutral
}

export const radiusForImportance = (importance: number | undefined): number => {
  if (importance === undefined) return 4
  if (importance >= 5) return 9
  if (importance >= 4) return 7
  if (importance >= 3) return 5.5
  return 4
}

export const radiusForDegree = (degree?: number): number => {
  if (degree === undefined || degree === null) return 7
  if (degree >= 6) return 13
  if (degree >= 3) return 10
  return 7
}

const DASH_BY_VISIBILITY: Readonly<Record<string, readonly number[]>> = {
  contact_private: [],
  group_public: [5, 3],
  'world-public': [2, 3],
  'bot-autobiography': [8, 3, 2, 3],
  platform_interaction: [2, 2, 5, 2],
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))
const brightness = (confidence?: number): number => clamp(confidence ?? 0.7, 0.35, 1)
const easeOutCubic = (t: number): number => 1 - (1 - clamp(t, 0, 1)) ** 3
const TAU = 2 * Math.PI
const MIN_ZOOM = 0.54
const MAX_ZOOM = 2.85
const DRAG_THRESHOLD = 5
const MORPH_DURATION_MS = 760

export interface StarRenderer {
  readonly setHover: (nodeId: string | undefined) => void
  readonly setSelected: (nodeId: string | undefined) => void
  readonly setStyle: (style: GalaxyStyle) => void
  readonly focusNode: (nodeId: string) => void
  readonly zoomBy: (factor: number) => void
  readonly rotateBy: (yaw: number, pitch: number) => void
  readonly resetView: () => void
  readonly setMotion: (enabled: boolean) => void
  readonly setGuides: (enabled: boolean) => void
  readonly start: () => void
  readonly stop: () => void
  readonly dispose: () => void
  readonly nodesPerFrame: () => number
  readonly screenPositionOf: (nodeId: string) => { x: number; y: number } | undefined
}

export interface RendererOptions {
  readonly canvas: HTMLCanvasElement
  readonly root: Element
  readonly input: StarInput
  readonly reducedMotion: boolean
  readonly style?: GalaxyStyle
  readonly compact?: boolean
  readonly onHover?: (nodeId: string | undefined) => void
  readonly onSelect?: (nodeId: string | undefined) => void
}

interface ScreenStar {
  readonly id: string
  fromWorld: Point3D
  toWorld: Point3D
  world: Point3D
  readonly color: string
  readonly sprite: HTMLCanvasElement
  readonly radius: number
  readonly bright: number
  readonly dash: readonly number[]
  screen: ProjectedPoint
}

interface PointerPosition {
  readonly x: number
  readonly y: number
  readonly startX: number
  readonly startY: number
  readonly time: number
}

function toneColor(palette: Palette, tone: CloudTone): string {
  switch (tone) {
    case 'coreWarm': return palette.coreWarm
    case 'coreGold': return palette.coreGold
    case 'coreAmber': return palette.coreAmber
    case 'armBlue': return palette.armBlue
    case 'armViolet': return palette.armViolet
    case 'armCyan': return palette.armCyan
    case 'armRose': return palette.armRose
    case 'dustLane': return palette.dustLane
  }
}

function makeBackground(document: Document, width: number, height: number, palette: Palette, compact: boolean): HTMLCanvasElement {
  const background = document.createElement('canvas')
  background.width = width
  background.height = height
  const ctx = background.getContext('2d')
  if (!ctx) return background

  // 1. 深邃宇宙底幕：暗黑边缘 + 微弱星系中心深蓝穹顶
  const veil = ctx.createRadialGradient(width * 0.5, height * 0.5, 0, width * 0.5, height * 0.5, Math.hypot(width, height) * 0.58)
  veil.addColorStop(0, palette.bg2)
  veil.addColorStop(0.58, palette.bg1)
  veil.addColorStop(1, palette.bg1)
  ctx.fillStyle = veil
  ctx.fillRect(0, 0, width, height)

  // 2. 极柔和的远场深空星云氛围层（不抢主星系风头）
  const farNebulae = [
    [0.16, 0.24, 0.55, 0.16, palette.armViolet],
    [0.84, 0.76, 0.52, 0.15, palette.armBlue],
    [0.78, 0.22, 0.44, 0.12, palette.armCyan],
  ] as const
  for (const [xFraction, yFraction, size, opacity, color] of farNebulae) {
    const x = width * xFraction
    const y = height * yFraction
    const radius = Math.max(width, height) * size
    const tint = ctx.createRadialGradient(x, y, 0, x, y, radius)
    tint.addColorStop(0, color)
    tint.addColorStop(1, 'transparent')
    ctx.fillStyle = tint
    ctx.globalAlpha = opacity
    ctx.fillRect(0, 0, width, height)
  }

  // 3. 锐利繁密的深空背景星点（参考天文深空摄影，含冷暖光谱与远方十字亮星）
  let seed = 987654321
  const random = (): number => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return seed / 4294967296
  }
  const starTints = [palette.core, palette.dust, palette.coreWarm, palette.glow, palette.armViolet]
  const maxStars = compact ? 420 : 1450
  const count = Math.min(maxStars, Math.round((width * height) / (compact ? 360 : 540)))
  for (let index = 0; index < count; index += 1) {
    const x = width * random()
    const y = height * random()
    const rRoll = random()
    const size = 0.28 + rRoll ** 3.6 * 1.55
    const color = starTints[index % starTints.length] ?? palette.dust
    const alpha = 0.12 + random() ** 1.9 * 0.78
    ctx.fillStyle = color
    ctx.globalAlpha = alpha
    ctx.beginPath()
    ctx.arc(x, y, size, 0, TAU)
    ctx.fill()
    if (!compact && rRoll > 0.986) {
      drawStarSpikes(ctx, x, y, size * 5.2, color, alpha * 0.62)
    }
  }
  ctx.globalAlpha = 1
  return background
}

function drawStarSpikes(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  length: number,
  color: string,
  alpha: number,
): void {
  if (length < 4 || alpha <= 0.02) return
  ctx.save()
  ctx.globalAlpha = alpha
  ctx.strokeStyle = color
  ctx.lineWidth = 0.85
  ctx.beginPath()
  ctx.moveTo(x - length, y)
  ctx.lineTo(x + length, y)
  ctx.moveTo(x, y - length)
  ctx.lineTo(x, y + length)
  ctx.stroke()
  const diag = length * 0.44
  ctx.globalAlpha = alpha * 0.44
  ctx.lineWidth = 0.6
  ctx.beginPath()
  ctx.moveTo(x - diag, y - diag)
  ctx.lineTo(x + diag, y + diag)
  ctx.moveTo(x + diag, y - diag)
  ctx.lineTo(x - diag, y + diag)
  ctx.stroke()
  ctx.restore()
}

function makeGlow(document: Document, color: string, soft = false): HTMLCanvasElement {
  const sprite = document.createElement('canvas')
  const center = soft ? 48 : 32
  sprite.width = center * 2
  sprite.height = center * 2
  const ctx = sprite.getContext('2d')
  if (!ctx) return sprite
  const glow = ctx.createRadialGradient(center, center, 0, center, center, center)
  glow.addColorStop(0, color)
  if (soft) {
    glow.addColorStop(0.32, color)
    glow.addColorStop(0.68, 'transparent')
  }
  glow.addColorStop(1, 'transparent')
  ctx.fillStyle = glow
  ctx.fillRect(0, 0, sprite.width, sprite.height)
  return sprite
}

function makeCoreSprite(document: Document, palette: Palette): HTMLCanvasElement {
  const sprite = document.createElement('canvas')
  const center = 96
  sprite.width = center * 2
  sprite.height = center * 2
  const ctx = sprite.getContext('2d')
  if (!ctx) return sprite
  const grad = ctx.createRadialGradient(center, center, 0, center, center, center)
  grad.addColorStop(0, palette.core)
  grad.addColorStop(0.14, palette.coreWarm)
  grad.addColorStop(0.34, palette.coreGold)
  grad.addColorStop(0.64, palette.coreAmber)
  grad.addColorStop(1, 'transparent')
  ctx.fillStyle = grad
  ctx.fillRect(0, 0, sprite.width, sprite.height)
  return sprite
}

function normalizeAngleDelta(delta: number): number {
  let wrapped = ((delta + Math.PI) % TAU + TAU) % TAU - Math.PI
  if (wrapped < -Math.PI) wrapped += TAU
  return wrapped
}

export function createStarRenderer(options: RendererOptions): StarRenderer {
  const { canvas, root, input, reducedMotion, onHover, onSelect } = options
  const compact = options.compact === true
  const context = canvas.getContext('2d')
  const palette = readPalette(root)
  const document = canvas.ownerDocument
  const width = Math.max(1, input.width)
  const height = Math.max(1, input.height)
  const dpr = Math.min(globalThis.devicePixelRatio ?? 1, 2)
  const radius = Math.min(width * (compact ? 0.43 : 0.45), height * (compact ? 0.46 : 0.44))
  const focal = radius * (compact ? 2.65 : 2.95)
  const widthScale = compact
    ? Math.max(1.06, Math.min(1.42, width / Math.max(1, height * 1.1)))
    : Math.max(1.02, Math.min(1.48, width / Math.max(1, height * 1.08)))

  let activeStyle: GalaxyStyle = options.style ?? DEFAULT_GALAXY_STYLE
  const layoutInput = input.nodes.map((node) => {
    const platform = node.sourcePrecision === 'verified' ? node.platform : undefined
    return {
      id: node.id,
      importance: node.importance,
      isRoot: node.isRoot ?? (node.memoryKind === 'persona_autobiography' || node.visibility === 'bot-autobiography'),
      cluster: platform?.startsWith('qq-') ? 'qq' : platform,
    }
  })

  let layout = computeGalaxyLayout(layoutInput, { radius, style: activeStyle })
  let galaxy = buildGalaxyStructure(activeStyle, radius, compact)

  canvas.width = Math.round(width * dpr)
  canvas.height = Math.round(height * dpr)
  canvas.style.width = String(width) + 'px'
  canvas.style.height = String(height) + 'px'

  const background = makeBackground(document, width, height, palette, compact)
  let twinkleSeed = 135792468
  const nextRand = (): number => {
    twinkleSeed = (Math.imul(1664525, twinkleSeed) + 1013904223) >>> 0
    return twinkleSeed / 4294967296
  }
  const twinklers = Array.from({ length: compact ? 28 : 76 }, (_, index) => ({
    x: nextRand() * width,
    y: nextRand() * height,
    size: 0.5 + nextRand() ** 2.5 * 1.3,
    phase: nextRand() * TAU,
    speed: 0.001 + nextRand() * 0.002,
    sparkle: !compact && index < 14,
  }))

  const sprites = new Map<string, HTMLCanvasElement>()
  const spriteFor = (color: string, soft = false): HTMLCanvasElement => {
    const key = (soft ? 's:' : 'n:') + color
    const cached = sprites.get(key)
    if (cached) return cached
    const sprite = makeGlow(document, color, soft)
    sprites.set(key, sprite)
    return sprite
  }

  const coreSprite = makeCoreSprite(document, palette)
  const cloudSprites: Record<CloudTone, HTMLCanvasElement> = {
    coreWarm: spriteFor(palette.coreWarm, true),
    coreGold: spriteFor(palette.coreGold, true),
    coreAmber: spriteFor(palette.coreAmber, true),
    armBlue: spriteFor(palette.armBlue, true),
    armViolet: spriteFor(palette.armViolet, true),
    armCyan: spriteFor(palette.armCyan, true),
    armRose: spriteFor(palette.armRose, true),
    dustLane: spriteFor(palette.dustLane, true),
  }

  const stars = new Map<string, ScreenStar>()
  const center = { x: 0, y: 0, z: 0 }
  for (const node of input.nodes) {
    const position = layout.positions.get(node.id)
    if (!position) continue
    const color = platformColor(palette, node.platform)
    stars.set(node.id, {
      id: node.id,
      fromWorld: position,
      toWorld: position,
      world: position,
      color,
      sprite: spriteFor(color),
      radius: node.importance === undefined ? radiusForDegree(node.degree) : radiusForImportance(node.importance),
      bright: brightness(node.confidence),
      dash: DASH_BY_VISIBILITY[node.visibility ?? ''] ?? [],
      screen: project(position, { width, height, focal, depthRange: radius }),
    })
  }
  const orderedStars = [...stars.values()]
  const orbits = [0.42, 0.72, 1.0].map((factor) => Array.from({ length: 73 }, (_, index) => {
    const angle = index * TAU / 72
    const ringSize = radius * factor
    return { x: Math.cos(angle) * ringSize, y: 0, z: Math.sin(angle) * ringSize }
  }))

  const styleMeta = () => getGalaxyStyleMeta(activeStyle)
  let yaw = styleMeta().defaultYaw
  let pitch = compact ? Math.max(0.56, styleMeta().defaultPitch) : styleMeta().defaultPitch
  let zoom = compact ? 1.08 : 1
  let targetYaw = yaw
  let targetPitch = pitch
  let targetZoom = zoom
  let velYaw = 0
  let velPitch = 0
  let spinWeight = 1
  let morphProgress = 1

  let hovered: string | undefined
  let selected: string | undefined
  let guides = false
  let motion = !reducedMotion
  let running = false
  let disposed = false
  let animation: number | undefined
  let lastFrame: number | undefined
  let elapsed = 0
  let frameCount = 0
  let dragged = false
  let primaryPointer: number | undefined
  const pointers = new Map<number, PointerPosition>()

  function paint(): void {
    if (!context || disposed) return
    const ctx = context
    const yawCos = Math.cos(yaw)
    const yawSin = Math.sin(yaw)
    const pitchCos = Math.cos(pitch)
    const pitchSin = Math.sin(pitch)
    const projection = { width, height, focal, zoom, depthRange: radius }
    const diskWidth=Math.min(width*0.44,height*0.61)/radius
    const roll=-0.235
    const tiltC=Math.cos(roll),tiltS=Math.sin(roll)
    const toScreen = (point: Point3D): ProjectedPoint => {
      const z = point.x * yawSin + point.z * yawCos
      if(activeStyle==='spiral'){
        const u=(point.x*yawCos-point.z*yawSin)*diskWidth*zoom
        const v=(point.y*pitchCos-z*pitchSin)*diskWidth*zoom
        const depth=clamp(0.5+(z*pitchCos+point.y*pitchSin)/radius*0.48,0,1)
        return {x:width/2+u*tiltC-v*tiltS,y:height/2+u*tiltS+v*tiltC,depth,scale:zoom*(1.16-depth*0.32)}
      }
      return project({
        x: (point.x * yawCos - point.z * yawSin) * widthScale,
        y: point.y * pitchCos - z * pitchSin,
        z: point.y * pitchSin + z * pitchCos,
      }, projection)
    }

    for (const star of orderedStars) star.screen = toScreen(star.world)
    orderedStars.sort((a, b) => a.screen.scale - b.screen.scale)

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(background, 0, 0, width, height)

    // 1. 远景实时闪烁星辰 + 偶发流星
    for (const twinkle of twinklers) {
      const wave = motion ? 0.5 + 0.5 * Math.sin(elapsed * twinkle.speed + twinkle.phase) : 0.72
      const alpha = 0.14 + wave * 0.76
      ctx.globalAlpha = alpha
      ctx.fillStyle = palette.core
      ctx.beginPath()
      ctx.arc(twinkle.x, twinkle.y, twinkle.size, 0, TAU)
      ctx.fill()
      if (twinkle.sparkle && wave > 0.65) {
        drawStarSpikes(ctx, twinkle.x, twinkle.y, twinkle.size * 4.2, palette.core, alpha * 0.55)
      }
    }
    if (motion && !compact) {
      const cycle = elapsed % 12_500
      if (cycle < 1_050) {
        const progress = cycle / 1_050
        const fade = Math.sin(progress * Math.PI)
        const headX = width * (0.14 + progress * 0.36)
        const headY = height * (0.10 + progress * 0.22)
        const tailX = headX - width * 0.09
        const tailY = headY - height * 0.055
        const streak = ctx.createLinearGradient(headX, headY, tailX, tailY)
        streak.addColorStop(0, palette.core)
        streak.addColorStop(0.35, palette.glow)
        streak.addColorStop(1, 'transparent')
        ctx.save()
        ctx.globalAlpha = fade * 0.68
        ctx.strokeStyle = streak
        ctx.lineWidth = 1.35
        ctx.beginPath()
        ctx.moveTo(headX, headY)
        ctx.lineTo(tailX, tailY)
        ctx.stroke()
        ctx.restore()
      }
    }

    // 2. 3D 体积星云丝带、暗尘埃带与星团颗粒（连续平滑无接缝二次贝塞尔曲线 + 有机柔雾星云）
    const origin = toScreen(center)
    const strokeContinuousBand = (
      pts: readonly { readonly x: number; readonly y: number }[],
      widthPx: number,
      color: string,
      alpha: number,
    ) => {
      if (pts.length < 2 || alpha <= 0.005 || widthPx < 0.8) return
      ctx.strokeStyle = color
      ctx.lineWidth = widthPx
      ctx.globalAlpha = alpha
      ctx.lineCap = 'round'
      ctx.lineJoin = 'round'
      ctx.beginPath()
      ctx.moveTo(pts[0]!.x, pts[0]!.y)
      for (let i = 1; i < pts.length - 1; i += 1) {
        const curr = pts[i]!
        const next = pts[i + 1]!
        ctx.quadraticCurveTo(curr.x, curr.y, (curr.x + next.x) * 0.5, (curr.y + next.y) * 0.5)
      }
      const last = pts[pts.length - 1]!
      ctx.lineTo(last.x, last.y)
      ctx.stroke()
    }

    const drawRibbons = (kind: 'dust' | 'glow') => {
      for (const ribbon of galaxy.ribbons) {
        if (ribbon.kind !== kind || ribbon.points.length < 3) continue
        const projected = ribbon.points.map((pt) => ({ pt, screen: toScreen(pt.world) }))
        // 按色调分段绘制连续单路径（每段含 1 个重叠锚点保证无缝过渡，彻底消除圆帽叠印！）
        const runs: { tone: CloudTone; pts: { x: number; y: number }[]; avgScale: number; avgAlpha: number; avgWidth: number }[] = []
        let currentTone = projected[0]!.pt.tone
        let runPts: { x: number; y: number }[] = [{ x: projected[0]!.screen.x, y: projected[0]!.screen.y }]
        let scaleSum = projected[0]!.screen.scale
        let alphaSum = projected[0]!.pt.alpha
        let widthSum = projected[0]!.pt.widthFactor
        const flushRun = () => {
          if (runPts.length >= 2) {
            const n = runPts.length
            runs.push({ tone: currentTone, pts: runPts, avgScale: scaleSum / n, avgAlpha: alphaSum / n, avgWidth: widthSum / n })
          }
        }
        for (let i = 1; i < projected.length; i += 1) {
          const item = projected[i]!
          const pt = { x: item.screen.x, y: item.screen.y }
          if (item.pt.tone !== currentTone) {
            runPts.push(pt)
            scaleSum += item.screen.scale
            alphaSum += item.pt.alpha
            widthSum += item.pt.widthFactor
            flushRun()
            currentTone = item.pt.tone
            runPts = [pt]
            scaleSum = item.screen.scale
            alphaSum = item.pt.alpha
            widthSum = item.pt.widthFactor
          } else {
            runPts.push(pt)
            scaleSum += item.screen.scale
            alphaSum += item.pt.alpha
            widthSum += item.pt.widthFactor
          }
        }
        flushRun()

        if (kind === 'dust') {
          ctx.globalCompositeOperation = 'source-over'
          for (const run of runs) {
            const w = ribbon.baseWidth * run.avgWidth * run.avgScale
            strokeContinuousBand(run.pts, w * 1.15, palette.dustLane, clamp(run.avgAlpha * 0.42, 0.04, 0.48))
            strokeContinuousBand(run.pts, w * 0.52, palette.dustLane, clamp(run.avgAlpha * 0.58, 0.05, 0.62))
          }
        } else {
          ctx.globalCompositeOperation = 'lighter'
          const layers = [
            { widthMul: 2.05, alphaMul: 0.055 },
            { widthMul: 1.15, alphaMul: 0.095 },
            { widthMul: 0.48, alphaMul: 0.145 },
            { widthMul: 0.16, alphaMul: 0.17 },
          ] as const
          for (const run of runs) {
            const w = ribbon.baseWidth * run.avgWidth * run.avgScale
            const color = toneColor(palette, run.tone)
            for (const layer of layers) {
              strokeContinuousBand(run.pts, w * layer.widthMul, color, clamp(run.avgAlpha * layer.alphaMul, 0.015, 0.30))
            }
          }
        }
      }
    }

    if(activeStyle==='spiral'){
      const half=radius*1.2*diskWidth*zoom
      ctx.save()
      ctx.translate(origin.x,origin.y)
      ctx.rotate(roll)
      ctx.scale(1,-pitchSin)
      ctx.rotate(yaw)
      ctx.globalCompositeOperation='lighter'
      ctx.drawImage(stellarDisk(document),-half,-half,half*2,half*2)
      ctx.restore()
    }else{
    const projectedPuffs = galaxy.puffs.map((puff) => ({
      puff,
      screen: toScreen(puff.world),
    }))
    projectedPuffs.sort((a, b) => a.screen.scale - b.screen.scale)

    // 2a. 加法光晕混合画出连续丝滑 3D 悬臂星云 + 有机体积星云团
    ctx.save()
    drawRibbons('glow')
    ctx.globalCompositeOperation = 'lighter'
    for (const { puff, screen } of projectedPuffs) {
      if (puff.kind !== 'nebula') continue
      const r = puff.radius * screen.scale
      if (r < 2 || screen.x + r < 0 || screen.x - r > width || screen.y + r < 0 || screen.y - r > height) continue
      const depthBoost = 1.06 - screen.depth * 0.42
      ctx.globalAlpha = clamp(puff.alpha * depthBoost, 0.018, 0.34)
      ctx.drawImage(cloudSprites[puff.tone], screen.x - r, screen.y - r, r * 2, r * 2)
    }
    ctx.restore()

    // 2b. 在旋臂内凹处雕出深空星际暗尘埃带（制造照片级明暗层次对比）
    ctx.save()
    drawRibbons('dust')
    ctx.restore()
    }

    // 2c. 温暖克制的椭圆银河银核（Core Bulge）+ 3D 旋臂高密度星海微粒
    ctx.save()
    ctx.globalCompositeOperation = 'lighter'
    const corePulse = motion ? 1 + Math.sin(elapsed / 3200) * 0.04 : 1
    const coreMajor = radius * (activeStyle === 'barred' ? 0.34 : activeStyle === 'ring' ? 0.24 : activeStyle === 'cluster' ? 0.32 : 0.30) * zoom * corePulse
    const flatness = activeStyle === 'cluster' ? 1 : clamp(0.44 + Math.abs(Math.sin(pitch)) * 0.56, 0.44, 1)
    const coreMinor = coreMajor * flatness * (activeStyle === 'spiral' ? 0.80 : 1)
    ctx.save()
    ctx.translate(origin.x, origin.y)
    ctx.rotate(activeStyle === 'barred' ? -yaw * 0.45 : -0.26)
    ctx.globalAlpha = activeStyle==='spiral'?0.35:compact ? 0.88 : 0.84
    ctx.drawImage(coreSprite, -coreMajor, -coreMinor, coreMajor * 2, coreMinor * 2)
    const innerR = coreMajor * 0.36
    const innerY = coreMinor * 0.36
    ctx.globalAlpha = 0.66
    ctx.drawImage(coreSprite, -innerR, -innerY, innerR * 2, innerY * 2)
    ctx.restore()

    // 2d. 3D 旋臂细碎星尘微粒（点缀出深空望远镜照片的亿万星群颗粒感）
    if(activeStyle!=='spiral')for (const mote of galaxy.motes) {
      const screen = toScreen(mote.world)
      if (screen.x < -8 || screen.x > width + 8 || screen.y < -8 || screen.y > height + 8) continue
      const wave = motion ? 0.72 + 0.28 * Math.sin(elapsed * mote.twinkleSpeed + mote.twinklePhase) : 0.88
      const depthLight = 1.06 - screen.depth * 0.50
      const dotSize = Math.max(0.42, mote.size * screen.scale * 0.74)
      const alpha = clamp(mote.alpha * wave * depthLight, 0.08, 0.96)
      ctx.globalAlpha = alpha
      ctx.fillStyle = mote.bright ? palette.core : toneColor(palette, mote.tone)
      ctx.beginPath()
      ctx.arc(screen.x, screen.y, dotSize, 0, TAU)
      ctx.fill()
      if (mote.bright && !compact && wave > 0.76) {
        drawStarSpikes(ctx, screen.x, screen.y, dotSize * 3.8, palette.core, alpha * 0.52)
      }
    }
    ctx.restore()

    // 3. 可选参考轨道（仅在星图详情页开启「参考轨道」时显示）
    if (!compact && guides) {
      ctx.strokeStyle = palette.orbit
      ctx.lineWidth = 0.8
      ctx.globalAlpha = 0.24
      for (const orbit of orbits) {
        ctx.beginPath()
        for (const [index, point] of orbit.entries()) {
          const screen = toScreen(point)
          if (index === 0) ctx.moveTo(screen.x, screen.y)
          else ctx.lineTo(screen.x, screen.y)
        }
        ctx.stroke()
      }
      ctx.setLineDash([2, 6])
      ctx.lineWidth = 0.7
      for (const star of orderedStars) {
        if (star.id === layout.rootId) continue
        ctx.globalAlpha = star.id === hovered || star.id === selected ? 0.58 : 0.09
        ctx.strokeStyle = star.color
        ctx.beginPath()
        ctx.moveTo(origin.x, origin.y)
        ctx.lineTo(star.screen.x, star.screen.y)
        ctx.stroke()
      }
      ctx.setLineDash([])
    }

    // 4. 记忆关联星座连线
    if (input.edges.length > 0) {
      ctx.strokeStyle = palette.bridge
      for (const edge of input.edges) {
        const start = stars.get(edge.from)?.screen
        const end = stars.get(edge.to)?.screen
        if (!start || !end) continue
        const emphasized = edge.from === selected || edge.to === selected || edge.from === hovered || edge.to === hovered
        if (activeStyle==='spiral' && !emphasized && !guides) continue
        ctx.globalAlpha = compact ? 0.24 : emphasized ? 0.90 : brightness(edge.confidence) * 0.36
        ctx.lineWidth = compact ? 0.7 : emphasized ? 1.65 : 0.85
        ctx.setLineDash(edge.sourceKind === 'derived' ? [3, 4] : [])
        ctx.beginPath()
        ctx.moveTo(start.x, start.y)
        ctx.lineTo(end.x, end.y)
        ctx.stroke()
      }
      ctx.setLineDash([])
    }

    // 5. 记忆星体（additive 外晕 + 饱和星体 + 纯白星核 + 天文十字星芒）
    const activeNeighbors = new Set<string>()
    if (selected || hovered) {
      const focusId = selected ?? hovered
      for (const edge of input.edges) {
        if (edge.from === focusId) activeNeighbors.add(edge.to)
        else if (edge.to === focusId) activeNeighbors.add(edge.from)
      }
    }

    for (const star of orderedStars) {
      const { x, y, depth, scale } = star.screen
      if (x < -48 || x > width + 48 || y < -48 || y > height + 48) continue
      const emphasis = star.id === selected || star.id === hovered
      const neighbor = activeNeighbors.has(star.id)
      const isRoot = star.id === layout.rootId
      const baseScale = compact ? 0.42 : (isRoot ? 1.05 : 0.58)
      const fine=activeStyle==='spiral' && !emphasis && !isRoot
      const starRadius = fine? Math.max(0.8,star.radius*scale*(compact?0.16:0.235)):
        Math.max(compact ? 1.1 : 1.4, star.radius * scale * baseScale)
      const pulse = (isRoot || emphasis) && motion ? 1 + Math.sin(elapsed / 2200) * 0.11 : 1
      const glow = starRadius * (emphasis ? 6.2 : isRoot ? 5.6 : neighbor ? 4.8 : compact ? 3.8 : 4.2) * pulse
      const depthLight = 1.04 - depth * 0.48
      const dimOthers = !compact && (selected !== undefined) && !emphasis && !neighbor ? 0.56 : 1

      ctx.save()
      ctx.globalCompositeOperation = 'lighter'
      ctx.globalAlpha = clamp((emphasis ? 0.94 : neighbor ? 0.76 : 0.62) * depthLight * dimOthers, 0.12, 0.96)
      ctx.drawImage(star.sprite, x - glow, y - glow, glow * 2, glow * 2)
      ctx.restore()

      ctx.globalAlpha = clamp((star.bright * depthLight + 0.34) * dimOthers, 0.25, 1)
      ctx.fillStyle = star.color
      ctx.beginPath()
      ctx.arc(x, y, starRadius, 0, TAU)
      ctx.fill()

      ctx.globalAlpha = (emphasis ? 1 : depthLight * 0.92) * dimOthers
      ctx.fillStyle = palette.core
      ctx.beginPath()
      ctx.arc(x, y, Math.max(0.85, starRadius * 0.42), 0, TAU)
      ctx.fill()

      if (emphasis || isRoot || (!fine && star.radius >= 8) || (!compact && fine && starRadius>2.2)) {
        const spikeLength = starRadius * (emphasis ? 4.4 : isRoot ? 3.8 : 2.6) * pulse
        drawStarSpikes(ctx, x, y, spikeLength, palette.core, (emphasis ? 0.92 : 0.60) * depthLight * dimOthers)
      }

      if (!compact && ((!fine && star.dash.length > 0) || emphasis)) {
        ctx.globalAlpha = (emphasis ? 0.95 : 0.36 * depthLight) * dimOthers
        ctx.strokeStyle = emphasis ? palette.ripple : star.color
        ctx.lineWidth = emphasis ? 1.55 : 0.80
        ctx.setLineDash(emphasis ? [] : [...star.dash])
        ctx.beginPath()
        ctx.arc(x, y, starRadius + (emphasis ? 5.5 : 2.6), 0, TAU)
        ctx.stroke()
        ctx.setLineDash([])
      }
    }

    ctx.globalAlpha = 1
    frameCount += 1
  }

  const hasCameraMotion = (): boolean =>
    Math.abs(normalizeAngleDelta(targetYaw - yaw)) > 0.0004
    || Math.abs(targetPitch - pitch) > 0.0004
    || Math.abs(targetZoom - zoom) > 0.0005
    || Math.abs(velYaw) > 0.00002
    || Math.abs(velPitch) > 0.00002
    || morphProgress < 1

  const shouldAnimate = (): boolean =>
    running && !disposed && (motion || hasCameraMotion() || pointers.size > 0)

  const tick = (now: number): void => {
    animation = undefined
    if (!shouldAnimate()) return
    const rawDelta = lastFrame === undefined ? 16 : now - lastFrame
    lastFrame = now
    const step = clamp(rawDelta, 1, 64)
    const lerpAlpha = 1 - Math.exp(-step / 85)

    // 1. 平滑悬停降速：悬停在星体上时自动优雅放缓自转，方便精准点击
    const desiredSpinWeight = (!motion || pointers.size > 0 || hovered !== undefined || selected !== undefined) ? 0 : 1
    spinWeight += (desiredSpinWeight - spinWeight) * (1 - Math.exp(-step / 240))

    if (motion && spinWeight > 0.002) {
      const spinSpeed = styleMeta().autoSpinSpeed * (compact ? 1.15 : 1)
      targetYaw += step * spinSpeed * spinWeight
      // 极轻柔的呼吸俯仰微摆（仅在非手动拖拽时）
      if (pointers.size === 0 && Math.abs(velPitch) < 0.00005) {
        const breath = Math.sin(elapsed * 0.00032) * 0.000018 * step * spinWeight
        targetPitch = clamp(targetPitch + breath, -1.32, 1.38)
      }
    }

    // 2. 拖拽松手后的丝滑阻尼惯性滑行
    if (pointers.size === 0 && (Math.abs(velYaw) > 0.00001 || Math.abs(velPitch) > 0.00001)) {
      targetYaw += velYaw * step
      targetPitch = clamp(targetPitch + velPitch * step, -1.36, 1.42)
      const damping = Math.pow(0.92, step / 16)
      velYaw *= damping
      velPitch *= damping
      if (Math.abs(velYaw) < 0.000015) velYaw = 0
      if (Math.abs(velPitch) < 0.000015) velPitch = 0
    }

    // 3. 相机角度 & 缩放丝滑阻尼插值
    yaw += normalizeAngleDelta(targetYaw - yaw) * lerpAlpha
    pitch += (targetPitch - pitch) * lerpAlpha
    zoom += (targetZoom - zoom) * (1 - Math.exp(-step / 95))

    // 4. 星系切换 3D 形变插值
    if (morphProgress < 1) {
      morphProgress = Math.min(1, morphProgress + step / MORPH_DURATION_MS)
      const eased = easeOutCubic(morphProgress)
      for (const star of orderedStars) {
        star.world = {
          x: star.fromWorld.x + (star.toWorld.x - star.fromWorld.x) * eased,
          y: star.fromWorld.y + (star.toWorld.y - star.fromWorld.y) * eased,
          z: star.fromWorld.z + (star.toWorld.z - star.fromWorld.z) * eased,
        }
      }
    }

    elapsed += step
    paint()
    animation = globalThis.requestAnimationFrame(tick)
  }

  const manageAnimation = (): void => {
    if (shouldAnimate()) {
      if (animation === undefined) animation = globalThis.requestAnimationFrame(tick)
    } else if (animation !== undefined) {
      globalThis.cancelAnimationFrame(animation)
      animation = undefined
      lastFrame = undefined
    }
  }

  const rotateBy = (yawDelta: number, pitchDelta: number): void => {
    if (!Number.isFinite(yawDelta) || !Number.isFinite(pitchDelta)) return
    targetYaw += yawDelta
    targetPitch = clamp(targetPitch + pitchDelta, -1.36, 1.42)
    if (!running) {
      yaw = targetYaw
      pitch = targetPitch
      paint()
    } else {
      manageAnimation()
    }
  }

  const zoomBy = (factor: number): void => {
    if (!Number.isFinite(factor) || factor <= 0) return
    targetZoom = clamp(targetZoom * factor, MIN_ZOOM, MAX_ZOOM)
    if (!running) {
      zoom = targetZoom
      paint()
    } else {
      manageAnimation()
    }
  }

  const focusNode = (nodeId: string): void => {
    const star = stars.get(nodeId)
    if (!star) return
    const distXZ = Math.hypot(star.toWorld.x, star.toWorld.z)
    if (distXZ > 6) {
      // 将选中星体优雅地旋转至面向观者的前景象限
      const desiredYaw = Math.atan2(star.toWorld.x, star.toWorld.z) + Math.PI
      targetYaw = yaw + normalizeAngleDelta(desiredYaw - yaw) * 0.72
      velYaw = 0
      velPitch = 0
    }
    manageAnimation()
  }

  const setStyle = (nextStyle: GalaxyStyle): void => {
    if (nextStyle === activeStyle) return
    activeStyle = nextStyle
    layout = computeGalaxyLayout(layoutInput, { radius, style: activeStyle })
    galaxy = buildGalaxyStructure(activeStyle, radius, compact)
    for (const star of orderedStars) {
      const nextPos = layout.positions.get(star.id)
      if (!nextPos) continue
      star.fromWorld = { ...star.world }
      star.toWorld = nextPos
    }
    const meta = styleMeta()
    targetYaw = yaw + normalizeAngleDelta(meta.defaultYaw - yaw)
    targetPitch = compact ? Math.max(0.56, meta.defaultPitch) : meta.defaultPitch
    velYaw = 0
    velPitch = 0
    if (reducedMotion || !running) {
      morphProgress = 1
      for (const star of orderedStars) star.world = star.toWorld
      yaw = targetYaw
      pitch = targetPitch
      paint()
    } else {
      morphProgress = 0
      manageAnimation()
    }
  }

  const hitTest = (clientX: number, clientY: number): string | undefined => {
    const rect = canvas.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return undefined
    const x = (clientX - rect.left) * width / rect.width
    const y = (clientY - rect.top) * height / rect.height
    let best: string | undefined
    let bestScore = Infinity
    for (const star of orderedStars) {
      const tolerance = Math.max(12, star.radius * star.screen.scale * 0.62 + 6)
      const distance = Math.hypot(star.screen.x - x, star.screen.y - y)
      if (distance > tolerance) continue
      const score = distance / tolerance + star.screen.depth * 0.34
      if (score < bestScore) {
        best = star.id
        bestScore = score
      }
    }
    return best
  }

  const updateHover = (next: string | undefined): void => {
    if (next === hovered) return
    hovered = next
    onHover?.(next)
    paint()
    manageAnimation()
  }

  const pointerDown = (event: PointerEvent): void => {
    if (compact) return
    if (event.button !== 0 || (pointers.size > 0 && event.pointerType !== 'touch')) return
    canvas.focus({ preventScroll: true })
    if (pointers.size === 0) {
      primaryPointer = event.pointerId
      dragged = false
      velYaw = 0
      velPitch = 0
    } else {
      dragged = true
    }
    pointers.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
      startX: event.clientX,
      startY: event.clientY,
      time: performance.now(),
    })
    canvas.setPointerCapture(event.pointerId)
    manageAnimation()
  }

  const pointerMove = (event: PointerEvent): void => {
    if (compact) return
    const prior = pointers.get(event.pointerId)
    if (!prior) {
      if (pointers.size === 0 && event.pointerType !== 'touch') updateHover(hitTest(event.clientX, event.clientY))
      return
    }
    const x = event.clientX
    const y = event.clientY
    const now = performance.now()
    const dt = Math.max(4, now - prior.time)
    pointers.set(event.pointerId, { ...prior, x, y, time: now })
    const other = [...pointers].find(([id]) => id !== event.pointerId)?.[1]
    if (other) {
      updateHover(undefined)
      const prevDistance = Math.hypot(prior.x - other.x, prior.y - other.y)
      const nextDistance = Math.hypot(x - other.x, y - other.y)
      if (prevDistance >= 8 && nextDistance >= 8) zoomBy(nextDistance / prevDistance)
      return
    }
    if (!dragged && Math.hypot(x - prior.startX, y - prior.startY) < DRAG_THRESHOLD) return
    dragged = true
    updateHover(undefined)
    const dyaw = (x - prior.x) * 0.0068
    const dpitch = (y - prior.y) * 0.0062
    targetYaw += dyaw
    targetPitch = clamp(targetPitch + dpitch, -1.36, 1.42)
    yaw = targetYaw
    pitch = targetPitch
    velYaw = velYaw * 0.45 + clamp(dyaw / dt, -0.012, 0.012) * 0.55
    velPitch = velPitch * 0.45 + clamp(dpitch / dt, -0.009, 0.009) * 0.55
    paint()
  }

  const clearPointer = (event: PointerEvent): void => {
    if (!pointers.delete(event.pointerId)) return
    if (pointers.size === 0) primaryPointer = undefined
    manageAnimation()
  }

  const pointerUp = (event: PointerEvent): void => {
    if (compact) return
    if (pointers.has(event.pointerId) && !dragged && event.pointerId === primaryPointer) {
      selected = hitTest(event.clientX, event.clientY)
      onSelect?.(selected)
      if (selected) focusNode(selected)
      paint()
    }
    clearPointer(event)
  }

  const pointerLeave = (): void => {
    if (compact) return
    if (pointers.size === 0) updateHover(undefined)
  }

  const dblClick = (): void => {
    if (compact) return
    if (hovered !== undefined) return
    const meta = styleMeta()
    targetYaw = yaw + normalizeAngleDelta(meta.defaultYaw - yaw)
    targetPitch = meta.defaultPitch
    targetZoom = 1
    velYaw = 0
    velPitch = 0
    manageAnimation()
  }

  const wheel = (event: WheelEvent): void => {
    if (compact) return
    // 页面可继续滚动：聚焦画布后直接滚轮平滑缩放，避免误抢页面滚动。
    if (document.activeElement !== canvas || event.ctrlKey || event.metaKey) return
    event.preventDefault()
    const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? height : 1
    zoomBy(Math.exp(clamp(-event.deltaY * units * 0.00115, -0.32, 0.32)))
  }

  if (!compact) {
    canvas.addEventListener('pointerdown', pointerDown)
    canvas.addEventListener('pointermove', pointerMove)
    canvas.addEventListener('pointerup', pointerUp)
    canvas.addEventListener('pointercancel', clearPointer)
    canvas.addEventListener('lostpointercapture', clearPointer)
    canvas.addEventListener('pointerleave', pointerLeave)
    canvas.addEventListener('dblclick', dblClick)
    canvas.addEventListener('wheel', wheel, { passive: false })
  }
  paint()

  return {
    setHover: updateHover,
    setSelected: (nodeId) => {
      selected = nodeId
      paint()
      manageAnimation()
    },
    setStyle,
    focusNode,
    zoomBy,
    rotateBy,
    resetView: () => {
      const meta = styleMeta()
      targetYaw = yaw + normalizeAngleDelta(meta.defaultYaw - yaw)
      targetPitch = compact ? Math.max(0.56, meta.defaultPitch) : meta.defaultPitch
      targetZoom = compact ? 1.08 : 1
      velYaw = 0
      velPitch = 0
      if (!running) {
        yaw = targetYaw
        pitch = targetPitch
        zoom = targetZoom
        paint()
      } else {
        manageAnimation()
      }
    },
    setMotion: (enabled) => {
      motion = enabled && !reducedMotion
      manageAnimation()
    },
    setGuides: (enabled) => {
      guides = enabled
      paint()
    },
    start: () => {
      running = true
      manageAnimation()
    },
    stop: () => {
      running = false
      manageAnimation()
    },
    dispose: () => {
      disposed = true
      manageAnimation()
      pointers.clear()
      if (!compact) {
        canvas.removeEventListener('pointerdown', pointerDown)
        canvas.removeEventListener('pointermove', pointerMove)
        canvas.removeEventListener('pointerup', pointerUp)
        canvas.removeEventListener('pointercancel', clearPointer)
        canvas.removeEventListener('lostpointercapture', clearPointer)
        canvas.removeEventListener('pointerleave', pointerLeave)
        canvas.removeEventListener('dblclick', dblClick)
        canvas.removeEventListener('wheel', wheel)
      }
    },
    nodesPerFrame: () => frameCount,
    screenPositionOf: (nodeId) => {
      const screen = stars.get(nodeId)?.screen
      return screen && { x: screen.x, y: screen.y }
    },
  }
}
