import type { WhalePose } from './whale-motion.ts'

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
const ease = (t: number) => t * t * (3 - 2 * t)
const { exp, sin, cos, PI } = Math

interface Bounds {
  x: number; y: number; left: number; right: number; top: number; bottom: number; width: number; sprayTop: number
}

/** Gesture state belongs to the current hero only. All motion runs on the whale's existing frame clock. */
export function whalePlay(stage: HTMLElement, cruising: () => boolean) {
  const drops = Array.from(stage.querySelectorAll<HTMLElement>('.dshc-whale-drop'))
  let berth: HTMLElement | undefined
  let bounds: Bounds
  let pointer: number | undefined
  let pressedX = 0, pressedY = 0, held = 0, ignoreClick = false
  let hover = 0, lift = 0, tilt = 0, gaze = 0, drag = false
  let targetX = 0, targetY = 0, x = 0, y = 0, vx = 0, vy = 0, heading = 0
  let fountain = 0, roll = 0, sprayX = 0, sprayY = 0
  let lastAction = ''
  function action(name: string) {
    if (name === lastAction) return
    stage.dataset.gesture = lastAction = name
  }

  function release() {
    const id = pointer
    pointer = undefined
    if (id !== undefined && berth?.hasPointerCapture(id)) berth.releasePointerCapture(id)
    drag = false
    targetX = targetY = held = 0
  }
  function leave() { hover = tilt = 0 }
  function reset() {
    release()
    leave()
    x = y = vx = vy = heading = gaze = lift = roll = fountain = 0
    for (const drop of drops) drop.style.opacity = '0'
    action('idle')
  }
  function spout() {
    if (cruising() || fountain || drag || document.hidden) return
    fountain = .001
    action('spout')
  }
  function down(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0 || pointer !== undefined) return
    ignoreClick = false
    if (cruising()) return
    pointer = e.pointerId
    pressedX = e.clientX
    pressedY = e.clientY
    held = 0
    berth?.setPointerCapture(e.pointerId)
  }
  function move(e: PointerEvent) {
    if (cruising() || !e.isPrimary) return
    if (pointer === undefined || pointer !== e.pointerId) {
      if (e.pointerType === 'mouse' && !e.buttons) {
        hover = 1
        tilt = clamp((e.clientX - bounds.x) / bounds.width * 2.4, -1, 1)
      }
      return
    }
    if (!drag && Math.hypot(e.clientX - pressedX, e.clientY - pressedY) < 8) return
    if (held >= .52) return
    drag = ignoreClick = true
    leave()
    // Keep the mesh inside the scroll pane even when a captured pointer leaves it.
    const b = bounds
    const pad = b.width * .37
    targetX = clamp(e.clientX, b.left + pad, b.right - pad) - b.x
    targetY = clamp(e.clientY, b.top + pad * .55, b.bottom - pad * .55) - b.y
  }
  function up(e: PointerEvent) {
    if (e.pointerId !== pointer) return
    if (e.pointerType !== 'mouse' || drag) leave()
    release()
  }
  function click(e: MouseEvent) {
    if (ignoreClick && e.detail) {
      e.preventDefault()
      e.stopPropagation()
    }
    ignoreClick = false
  }
  function key(e: KeyboardEvent) {
    if (e.key !== 'ArrowUp' || cruising()) return
    e.preventDefault()
    if (!e.repeat) spout()
  }
  function context(e: Event) { e.preventDefault() }
  function pause() {
    if (pointer !== undefined) ignoreClick = true
    release()
    leave()
  }
  let listeners: AbortController | undefined
  function attach(next: HTMLElement | undefined, region?: Bounds) {
    if (region) bounds = region
    if (next === berth) return
    listeners?.abort()
    reset()
    berth = next
    ignoreClick = false
    const button = next?.closest('button')
    if (!next || !button) return
    listeners = new AbortController()
    const options = { signal: listeners.signal }
    next.addEventListener('pointerdown', down, options)
    next.addEventListener('pointerenter', move, options)
    next.addEventListener('pointermove', move, options)
    next.addEventListener('pointerleave', leave, options)
    next.addEventListener('pointerup', up, options)
    next.addEventListener('pointercancel', up, options)
    next.addEventListener('lostpointercapture', up, options)
    next.addEventListener('contextmenu', context, options)
    button.addEventListener('click', click, { ...options, capture: true })
    button.addEventListener('keydown', key, options)
    window.addEventListener('blur', pause, options)
  }

  function spray(pose: WhalePose, dt: number) {
    const w = bounds.width
    if (fountain <= .15) {
      // The blowhole moves with the head during the initial lift.
      sprayX = pose.x - .105 * w * cos(pose.yaw)
      sprayY = pose.y - (.063 - pose.pitch * .104) * w
    }
    fountain += dt
    const height = Math.max(12, Math.min(72, w * .34, bounds.y + sprayY - bounds.sprayTop - 8))
    for (let i = 0; i < drops.length; i++) {
      const drop = drops[i]!
      const t = (fountain - .14 - (i % 6) * .068) / (.69 + (i % 4) * .08)
      if (t <= 0 || t >= 1) { drop.style.opacity = '0'; continue }
      const spread = (i % 2 ? -1 : 1) * (16 + i * 3.7) * Math.min(1, w / 220)
      const rise = height * (1 - (i % 5) * .105) * 4 * t * (1 - t)
      drop.style.transform = 'translate3d(' + (sprayX + spread * t) + 'px,' + (sprayY - rise)
        + 'px,0) scale(' + (.42 + (i % 3) * .29) + ')'
      drop.style.opacity = String(Math.min(1, t * 14, (1 - t) * 5))
    }
    if (fountain > 1.5) fountain = 0
  }

  function animate(pose: WhalePose, dt: number) {
    if (!berth) return
    const swimming = cruising()
    if (pointer !== undefined && !drag && held < .52) {
      held += dt
      if (held >= .52) { ignoreClick = true; spout() }
    }
    lift += ((swimming ? 0 : hover) - lift) * (1 - exp(-7 * dt))
    const following = drag || Math.hypot(x, y, vx * .1, vy * .1, heading * 20) > .2
    if (following) {
      // Exact critically damped spring step, independent of refresh rate.
      const k = drag ? 13 : 4.4
      const decay = exp(-k * dt)
      const ax = vx + k * (x - targetX), ay = vy + k * (y - targetY)
      x = targetX + (x - targetX + ax * dt) * decay
      y = targetY + (y - targetY + ay * dt) * decay
      vx = (vx - k * ax * dt) * decay
      vy = (vy - k * ay * dt) * decay
      const speed = Math.min(1, Math.hypot(vx, vy) / 210)
      const turn = vx > 55 ? 2.85 : vx < -30 || !drag && speed < .12 ? 0 : heading
      heading += (turn - heading) * (1 - exp(-6 * dt))
      pose.x += x
      pose.y += y
      pose.yaw += heading
      pose.pitch += clamp(vy / 460, -.54, .54)
      pose.roll += speed * .29 * sin(heading)
      pose.stroke += speed * .62
    } else { x = y = vx = vy = heading = 0 }
    const liftHead = fountain ? sin(PI * Math.min(1, fountain / .85)) : 0
    pose.pitch -= lift * .16 + liftHead * .34
    // Dip before the exhale to keep the water clear of the overview controls.
    pose.y += liftHead * Math.min(20, bounds.width * .08) - lift * 5
    pose.roll += lift * .15
    gaze += (tilt - gaze) * (1 - exp(-8 * dt))
    pose.yaw += lift * (.35 + .2 * gaze)
    pose.flap = lift * .25 + liftHead * .46
    if (fountain) spray(pose, dt)
    if (roll) {
      roll = Math.min(1, roll + dt / 1.24)
      pose.roll += 2 * PI * ease(roll)
      pose.y -= 13 * sin(roll * PI)
      pose.flap += .38 * sin(roll * PI)
      if (roll >= 1) roll = 0
    }
    action(roll ? 'roll' : swimming ? 'swim' : fountain ? 'spout' : drag ? 'follow' :
      following ? 'return' : lift > .05 ? 'greet' : 'idle')
  }

  return {
    attach, pause, animate, reset,
    roll() { if (berth && !roll) roll = .001 },
    active: () => pointer !== undefined || (lastAction !== 'idle' && lastAction !== ''),
  }
}
