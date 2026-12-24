/**
 * DeepSeek Harness 风格「半色调点阵蓝鲸」久留一次性游过动画。
 *
 * 交互与视觉原则：
 * 1. 平时页面保持纯净无打扰；当用户停留在同一页面达到一定时间（默认 30 秒）后，
 *    触发一次完整且优雅的点阵蓝鲸游过动画（从左下缓缓游入、摆尾横穿画面、从右上游出消失）；
 * 2. 单次停留同一页面仅播放一次，播放完毕自动释放动画循环（零常驻 CPU 占用）；切换页面后重新计时；
 * 3. 采用精细蓝鲸剪影离屏栅格采样 + 规则半色调圆点矩阵 + 沿躯干行进的柔和摆尾波，
 *    清晰可辨、呼应主题色与明暗模式；尊重 `prefers-reduced-motion`。
 */
import { useEffect, useRef } from 'react'

/** 同一页面停留多久后触发一次性游过动画（毫秒）。 */
const IDLE_DELAY_MS = 30_000
/** 整条鲸鱼从画外游入、横穿屏幕到完全游出的总时长（毫秒）。 */
const SWIM_DURATION_MS = 16_500

const MASK_W = 320
const MASK_H = 160

/**
 * 离屏绘制高辨识度蓝鲸侧面剪影（朝右游动，含圆润吻部、拱背、小背鳍、胸鳍、修长尾柄与分叉月牙尾鳍），
 * 返回 alpha 密度数组（0..1），用于实时半色调点阵采样。
 */
function buildWhaleMask(): Float32Array {
  const off = document.createElement('canvas')
  off.width = MASK_W
  off.height = MASK_H
  const ctx = off.getContext('2d')
  const out = new Float32Array(MASK_W * MASK_H)
  if (!ctx) return out

  ctx.clearRect(0, 0, MASK_W, MASK_H)
  ctx.fillStyle = '#ffffff'

  // 1. 蓝鲸主躯干（饱满额头 + 拱背 + 小背鳍 + 修长尾柄）
  ctx.beginPath()
  // 吻部前端（右）
  ctx.moveTo(294, 84)
  // 上额头 → 圆润拱背
  ctx.bezierCurveTo(292, 54, 256, 36, 206, 36)
  // 中背 → 小背鳍前缘
  ctx.bezierCurveTo(166, 36, 134, 48, 114, 54)
  // 小背鳍（清晰微翘）
  ctx.quadraticCurveTo(106, 40, 96, 42)
  ctx.quadraticCurveTo(100, 52, 95, 60)
  // 尾柄上缘收细
  ctx.bezierCurveTo(78, 66, 60, 74, 44, 78)
  // 尾柄下缘
  ctx.lineTo(44, 88)
  ctx.bezierCurveTo(64, 88, 92, 92, 126, 98)
  // 丰满腹部 → 微笑下颌
  ctx.bezierCurveTo(176, 108, 242, 110, 276, 100)
  ctx.bezierCurveTo(289, 96, 295, 91, 294, 84)
  ctx.closePath()
  ctx.fill()

  // 2. 舒展胸鳍（向下后方自然伸展）
  ctx.beginPath()
  ctx.moveTo(222, 96)
  ctx.bezierCurveTo(212, 118, 188, 134, 166, 134)
  ctx.bezierCurveTo(162, 134, 162, 128, 170, 120)
  ctx.bezierCurveTo(182, 110, 192, 102, 198, 94)
  ctx.closePath()
  ctx.fill()

  // 3. 优雅月牙分叉尾鳍（上下两片宽大尾叶）
  ctx.beginPath()
  ctx.moveTo(52, 80)
  // 上尾叶外缘
  ctx.bezierCurveTo(38, 62, 20, 44, 6, 38)
  ctx.bezierCurveTo(12, 56, 22, 72, 34, 82)
  // 下尾叶外缘
  ctx.bezierCurveTo(22, 92, 14, 108, 10, 124)
  ctx.bezierCurveTo(26, 116, 42, 100, 52, 86)
  ctx.closePath()
  ctx.fill()

  // 4. 头顶轻柔喷泉水花（两道极细小弧线，强化鲸鱼辨识度）
  ctx.strokeStyle = '#ffffff'
  ctx.lineWidth = 4.5
  ctx.lineCap = 'round'
  ctx.beginPath()
  ctx.moveTo(252, 36)
  ctx.quadraticCurveTo(256, 18, 242, 12)
  ctx.moveTo(256, 36)
  ctx.quadraticCurveTo(264, 18, 278, 16)
  ctx.stroke()

  // 5. 微微雕出嘴角与眼睛负空间，让点阵鲸鱼更有神韵
  ctx.globalCompositeOperation = 'destination-out'
  ctx.beginPath()
  ctx.arc(266, 78, 3.6, 0, Math.PI * 2)
  ctx.fill()
  ctx.lineWidth = 3
  ctx.beginPath()
  ctx.moveTo(290, 90)
  ctx.quadraticCurveTo(268, 95, 248, 90)
  ctx.stroke()
  ctx.globalCompositeOperation = 'source-over'

  // 轻微高斯柔化效果（用 3×3 盒滤让边缘半色调自然过渡）
  const img = ctx.getImageData(0, 0, MASK_W, MASK_H).data
  const raw = new Float32Array(MASK_W * MASK_H)
  for (let i = 0; i < MASK_W * MASK_H; i += 1) {
    raw[i] = img[i * 4 + 3]! / 255
  }
  for (let y = 1; y < MASK_H - 1; y += 1) {
    for (let x = 1; x < MASK_W - 1; x += 1) {
      const idx = y * MASK_W + x
      out[idx] =
        (raw[idx - MASK_W - 1]! + raw[idx - MASK_W]! * 2 + raw[idx - MASK_W + 1]! +
          raw[idx - 1]! * 2 + raw[idx]! * 4 + raw[idx + 1]! * 2 +
          raw[idx + MASK_W - 1]! + raw[idx + MASK_W]! * 2 + raw[idx + MASK_W + 1]!) / 16
    }
  }
  return out
}

function parseAccentRgb(shell: HTMLElement, dark: boolean): readonly [number, number, number] {
  const raw = getComputedStyle(shell).getPropertyValue('--dshc-nav-icon-fill-active').trim()
  const hex = raw.match(/^#([0-9a-f]{6})$/i)?.[1]
  if (hex) {
    return [
      parseInt(hex.slice(0, 2), 16),
      parseInt(hex.slice(2, 4), 16),
      parseInt(hex.slice(4, 6), 16),
    ]
  }
  const rgb = raw.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i)
  if (rgb) return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]
  return dark ? [138, 180, 255] : [48, 98, 210]
}

export interface DotMatrixWhaleBackdropProps {
  /** 当前所在页面键：切页时重置久留计时，停留在同一页面满时长后游过一次。 */
  readonly pageKey: string
}

export function DotMatrixWhaleBackdrop({ pageKey }: DotMatrixWhaleBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const maskRef = useRef<Float32Array | null>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    const shell = canvas.closest<HTMLElement>('.dshc-shell')
    if (!shell) return

    const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)')
    if (reducedMotion.matches) {
      ctx.clearRect(0, 0, canvas.width, canvas.height)
      return
    }

    if (!maskRef.current) maskRef.current = buildWhaleMask()
    const mask = maskRef.current

    let rafId = 0
    let idleTimer: ReturnType<typeof setTimeout> | undefined
    let swimStart = 0
    let lastDraw = 0
    let width = 0
    let height = 0
    let dpr = 1
    let disposed = false

    const resize = () => {
      const rect = shell.getBoundingClientRect()
      width = Math.max(320, Math.round(rect.width))
      height = Math.max(240, Math.round(rect.height))
      dpr = Math.min(window.devicePixelRatio || 1, 1.5)
      canvas.width = Math.round(width * dpr)
      canvas.height = Math.round(height * dpr)
      canvas.style.width = `${width}px`
      canvas.style.height = `${height}px`
    }

    const clearCanvas = () => {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)
    }

    const renderFrame = (nowMs: number) => {
      rafId = 0
      if (disposed || document.hidden) return
      const elapsed = nowMs - swimStart
      if (elapsed >= SWIM_DURATION_MS) {
        clearCanvas()
        return
      }
      if (nowMs - lastDraw < 28) {
        rafId = requestAnimationFrame(renderFrame)
        return
      }
      lastDraw = nowMs

      const progress = elapsed / SWIM_DURATION_MS // 0 → 1
      const t = elapsed * 0.001
      const dark = shell.getAttribute('data-dshc-mode') === 'dark'
      const [r, g, b] = parseAccentRgb(shell, dark)

      // 柔和淡入与淡出（首尾各 10%）
      const envelope =
        progress < 0.1 ? progress / 0.1
          : progress > 0.88 ? (1 - progress) / 0.12
            : 1

      // 鲸鱼尺寸与横穿轨迹（从左下方缓缓游向右上角）
      const whaleW = Math.min(width * 0.56, 640)
      const whaleH = whaleW * (MASK_H / MASK_W)
      const startX = -whaleW * 0.65
      const endX = width + whaleW * 0.65
      const cx = startX + (endX - startX) * progress
      const cy = height * (0.60 - 0.24 * progress) + Math.sin(progress * Math.PI * 2.2) * height * 0.045
      const tilt = -0.15 + Math.cos(progress * Math.PI * 2.2) * 0.055
      const cosT = Math.cos(tilt)
      const sinT = Math.sin(tilt)

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
      ctx.clearRect(0, 0, width, height)

      const step = width < 768 ? 10 : 9.5
      const maxRadius = step * 0.39
      const baseAlpha = (dark ? 0.32 : 0.23) * envelope

      const minX = Math.max(0, Math.floor((cx - whaleW * 0.65) / step) * step)
      const maxX = Math.min(width, Math.ceil((cx + whaleW * 0.65) / step) * step)
      const minY = Math.max(0, Math.floor((cy - whaleH * 0.85) / step) * step)
      const maxY = Math.min(height, Math.ceil((cy + whaleH * 0.85) / step) * step)

      for (let py = minY; py <= maxY; py += step) {
        for (let px = minX; px <= maxX; px += step) {
          const dx = px - cx
          const dy = py - cy
          // 反旋回鲸鱼局部坐标
          const lx = dx * cosT + dy * sinT
          const ly = -dx * sinT + dy * cosT

          const nx = lx / whaleW + 0.5 // 0 = 尾端, 1 = 吻端
          if (nx < -0.02 || nx > 1.02) continue

          // 沿躯干向尾部逐渐增强的柔和摆尾波动
          const tailWeight = Math.pow(Math.max(0, 1 - nx), 1.45)
          const waveOffset = Math.sin(nx * 5.2 - t * 2.6) * whaleH * 0.14 * tailWeight
          const ny = (ly - waveOffset) / whaleH + 0.5
          if (ny < 0 || ny >= 1) continue

          const mx = Math.floor(nx * MASK_W)
          const my = Math.floor(ny * MASK_H)
          if (mx < 0 || mx >= MASK_W || my < 0 || my >= MASK_H) continue

          const d = mask[my * MASK_W + mx]!
          if (d <= 0.08) continue

          // 背部圆点稍饱满、腹部稍轻盈，再叠加流动水波微光
          const shade = 0.68 + 0.32 * (1 - ny)
          const shimmer = 0.88 + 0.12 * Math.sin(nx * 10 - t * 3.0 + ny * 4)
          const strength = Math.min(1, d * shade * shimmer)
          const radius = maxRadius * (0.28 + 0.72 * strength)
          const alpha = baseAlpha * (0.35 + 0.65 * strength)

          ctx.fillStyle = `rgba(${r},${g},${b},${alpha.toFixed(3)})`
          ctx.beginPath()
          ctx.arc(px, py, radius, 0, Math.PI * 2)
          ctx.fill()
        }
      }

      rafId = requestAnimationFrame(renderFrame)
    }

    resize()
    clearCanvas()

    const ro = new ResizeObserver(() => resize())
    ro.observe(shell)

    // 停留在当前页面满 IDLE_DELAY_MS 后，触发一次完整的游过动画
    idleTimer = setTimeout(() => {
      if (disposed || document.hidden) return
      swimStart = performance.now()
      lastDraw = 0
      rafId = requestAnimationFrame(renderFrame)
    }, IDLE_DELAY_MS)

    return () => {
      disposed = true
      if (idleTimer !== undefined) clearTimeout(idleTimer)
      if (rafId) cancelAnimationFrame(rafId)
      ro.disconnect()
      clearCanvas()
    }
  }, [pageKey])

  return (
    <canvas
      ref={canvasRef}
      className="dshc-dot-whale"
      aria-hidden="true"
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 0,
      }}
    />
  )
}
