export const SWIM_MS = 11400
const tau = 2 * Math.PI
const { sin, cos } = Math
const smooth = (x: number) => x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x)

export interface WhalePose {
  x: number; y: number; yaw: number; pitch: number; roll: number
  phase: number; stroke: number; turn: number; scale: number; flap?: number
}

/** Distance eases only at departure and arrival. Stroke phase is continuous through both. */
export function swimPose(seconds: number, progress: number, spanX: number, spanY: number): WhalePose {
  const t = Math.min(1, Math.max(0, progress))
  const u = t - sin(t * tau) / tau * .63 - sin(t * tau * 2) / (tau * 2) * .37
  const angle = tau * u
  const moving = smooth(t / .18) * smooth((1 - t) / .18)
  const beat = seconds * tau / 5.6 + 4 * angle
  const stroke = .23 + moving * (.63 + .14 * cos(2 * angle))
  // A small surge following the power stroke. Keep the path and the heading in sync.
  const a = angle + .012 * sin(beat * 2 - .5) * moving
  const hx = .5 * sin(a) + .17 * cos(a)
  const hy = .5 * sin(a) - .11 * cos(a) + .24 * cos(2 * a)
  const yaw = Math.atan2(-.197 * cos(a + .328), hx)
  const turn = moving * .092 / (.17 + 2.6 * hx * hx)
  const depth = sin(a - .98) + sin(.98)
  return {
    x: -spanX * (.5 - .5 * cos(a) + .17 * sin(a)) + 3 * sin(seconds * .83),
    y: spanY * (.5 - .5 * cos(a) - .11 * sin(a) + .12 * sin(2 * a)) + 4 * sin(seconds * 1.03),
    yaw: yaw * moving + .14 * (1 - moving),
    pitch: (1 - moving) * .13 + moving * Math.atan2(spanY * hy, Math.max(85, spanX * Math.hypot(hx, .24))) * .78
      + stroke * .052 * sin(beat + .62),
    roll: -.32 + .085 * sin(seconds * 1.37) - turn * .81,
    scale: 1 + .10 * depth - .04 * sin(a * 2),
    phase: beat, stroke, turn,
  }
}

// Body coordinates run from snout (0) to the fluke notch (.95). Integrating
// unit tangents preserves vertebra spacing even when banking across the camera.
export function skeleton(m: Float32Array, pose: WhalePose) {
  const { yaw, pitch, roll, phase, stroke, turn } = pose
  let x = 0, y = 0, z = 0
  for (let i = 0; i <= 20; i++) {
    const s = i / 20
    const tail = smooth((s - .32) / .62)
    const heading = yaw - turn * (s - .39) * 2.4 + .04 * sin(phase - s * 3) * tail
    const bend = pitch + (.05 + .47 * tail) * stroke * sin(phase - (s - .35) * 6.1)
      + .10 * tail - .05 * (1 - tail)
    const cx = cos(bend) * cos(heading), cy = sin(bend), cz = -cos(bend) * sin(heading)
    const k = 16 * i
    if (i) {
      x += (m[k - 16]! + cx) * .025
      y += (m[k - 15]! + cy) * .025
      z += (m[k - 14]! + cz) * .025
    }
    function frame(bone: number, bank: number) {
      const j = bone * 16
      const ux = -sin(bend) * cos(heading), uy = cos(bend), uz = sin(bend) * sin(heading)
      const c = cos(bank), s = sin(bank)
      m[j] = cx; m[j + 1] = cy; m[j + 2] = cz
      m[j + 4] = ux * c + sin(heading) * s
      m[j + 5] = uy * c
      m[j + 6] = uz * c + cos(heading) * s
      m[j + 8] = sin(heading) * c - ux * s
      m[j + 9] = -uy * s
      m[j + 10] = cos(heading) * c - uz * s
      m[j + 12] = x - i * .05 * cx
      m[j + 13] = y - i * .05 * cy
      m[j + 14] = z - i * .05 * cz
      m[j + 15] = 1
    }
    frame(i, roll + tail * .10 * sin(phase - 2))
    if (i === 7) {
      const flap = (pose.flap ?? 0) + .17 * sin(phase * .5 + .7) + .08 * sin(phase - 1.1) * stroke
      frame(21, roll + flap)
      frame(22, roll - flap)
    }
  }
  const midX = m[8 * 16 + 12]! + .4 * m[8 * 16]!
  const midY = m[8 * 16 + 13]! + .4 * m[8 * 16 + 1]!
  const midZ = m[8 * 16 + 14]! + .4 * m[8 * 16 + 2]!
  for (let j = 0; j < m.length; j += 16) {
    m[j + 12] = m[j + 12]! - midX
    m[j + 13] = m[j + 13]! - midY
    m[j + 14] = m[j + 14]! - midZ
  }
}
