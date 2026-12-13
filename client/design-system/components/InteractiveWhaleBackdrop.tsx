import { useEffect, useRef, useState } from 'react'
import { whalePlay } from './whale-play.ts'
import { crystalWhale } from './crystal-whale.ts'
import { SWIM_MS, swimPose } from './whale-motion.ts'

export const WHALE_SWIM_EVENT = 'dshc:whale-swim'
export const WHALE_SWIM_LABEL = '点一下让水晶鲸游一圈'
export const WHALE_PLAY_HINT = '轻点巡游，再点翻身。拖动鲸鱼跟游，长按或按 ↑ 喷水。'

const CONTENT_BLOCKS = [
  '.dshc-shell__header', '.dshc-shell__subnav', '.dshc-page-header:not([data-title-only])',
  '.dshc-overview__hero', '.dshc-overview__card', '.dshc-panel', '.dshc-surface', '.dshc-read',
  '.dshc-pv2-card', '.dshc-pv2__aside', '.dshc-pv2-editor-head', '.dshc-wv-switch', '.dshc-wv-aside',
  '.dshc-quick__control', '.dshc-quick__doctor', '.dshc-quick__intro',
  '.dshc-diary__sheet', '.dshc-diary__slip', '.dshc-diary-cal',
  '.dshc-storage__cat', '.dshc-storage__list-pane', '.dshc-storage__preview-pane', '.dshc-kb-kpi__body',
  '.dshc-calendar__card', '.dshc-calendar__sheet', '.dshc-bili-hero', '.dshc-bili-section',
  '.dshc-runtime-logs__console', '.dshc-token-usage__stat', '.dshc-notice', '.dshc-table', '.dshc-embed',
].join(', ')
const REST_MARGIN = 12


function playWhaleSong(audioRef: { current: AudioContext | null }): void {
  try {
    const AudioCtx = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) return
    let ctx = audioRef.current
    if (!ctx || ctx.state === 'closed') {
      ctx = new AudioCtx()
      audioRef.current = ctx
    }
    if (ctx.state === 'suspended') void ctx.resume()

    const now = ctx.currentTime

    // 1. Ethereal ocean whale call (gentle harmonic glide through warm resonant low-pass + underwater echo)
    const master = ctx.createGain()
    master.gain.setValueAtTime(0.0001, now)
    master.gain.linearRampToValueAtTime(0.11, now + 0.55)
    master.gain.exponentialRampToValueAtTime(0.075, now + 1.85)
    master.gain.exponentialRampToValueAtTime(0.0001, now + 3.4)
    master.connect(ctx.destination)

    const filter = ctx.createBiquadFilter()
    filter.type = 'lowpass'
    filter.frequency.setValueAtTime(520, now)
    filter.frequency.linearRampToValueAtTime(760, now + 1.1)
    filter.frequency.exponentialRampToValueAtTime(340, now + 3.2)
    filter.Q.value = 2.4

    const delay = ctx.createDelay(0.6)
    delay.delayTime.value = 0.31
    const feedback = ctx.createGain()
    feedback.gain.value = 0.36
    const wet = ctx.createGain()
    wet.gain.value = 0.42
    filter.connect(master)
    filter.connect(delay)
    delay.connect(feedback)
    feedback.connect(delay)
    delay.connect(wet)
    wet.connect(master)

    const voice = ctx.createOscillator()
    voice.type = 'sine'
    voice.frequency.setValueAtTime(228, now)
    voice.frequency.exponentialRampToValueAtTime(344, now + 0.95)
    voice.frequency.exponentialRampToValueAtTime(286, now + 1.75)
    voice.frequency.exponentialRampToValueAtTime(198, now + 2.55)
    voice.frequency.exponentialRampToValueAtTime(244, now + 3.25)

    const overtone = ctx.createOscillator()
    overtone.type = 'triangle'
    overtone.frequency.setValueAtTime(456, now)
    overtone.frequency.exponentialRampToValueAtTime(688, now + 0.95)
    overtone.frequency.exponentialRampToValueAtTime(572, now + 1.75)
    overtone.frequency.exponentialRampToValueAtTime(396, now + 2.55)
    const overtoneGain = ctx.createGain()
    overtoneGain.gain.value = 0.16

    voice.connect(filter)
    overtone.connect(overtoneGain)
    overtoneGain.connect(filter)
    voice.start(now)
    overtone.start(now)
    voice.stop(now + 3.45)
    overtone.stop(now + 3.45)

    // 2. Whisper-soft crystal glass water-drop chimes as ripples expand
    const chimes: readonly [number, number][] = [[784, 0.04], [1046.5, 0.24], [1318.5, 0.48]]
    for (const [freq, offset] of chimes) {
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(freq, now + offset)
      gain.gain.setValueAtTime(0.0001, now + offset)
      gain.gain.linearRampToValueAtTime(0.036, now + offset + 0.03)
      gain.gain.exponentialRampToValueAtTime(0.0001, now + offset + 1.45)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start(now + offset)
      osc.stop(now + offset + 1.5)
    }
  } catch {
    // Ignore when audio playback is blocked or unavailable in headless environments.
  }
}

export function InteractiveWhaleBackdrop() {
  const stage = useRef<HTMLDivElement | null>(null)
  const audioRef = useRef<AudioContext | null>(null)
  const launch = useRef<() => void>(() => {})
  const [swimming, setSwimming] = useState(false)
  const [hidden, setHidden] = useState(true)

  useEffect(() => {
    const host = stage.current!
    const shell = host.closest<HTMLElement>('.dshc-shell')!
    const body = shell.querySelector<HTMLElement>('.dshc-shell__body')
    if (!body) return
    const route = host.querySelector<HTMLElement>('.dshc-whale__route')!
    const spot = host.querySelector<HTMLElement>('.dshc-whale__rest')!
    const canvas = host.querySelector('canvas')!
    const wake = Array.from(host.querySelectorAll<HTMLElement>('.dshc-whale-bubble'))
    const media = ['prefers-reduced-motion: reduce', 'prefers-reduced-transparency: reduce', 'prefers-contrast: more', 'forced-colors: active']
      .map(rule => window.matchMedia('(' + rule + ')'))
    let renderer: ReturnType<typeof crystalWhale>
    let attempted = false, frame = 0, dirty = true, running = false, reduced = false
    let dark = false, hero = false, covered = true, visible = true, elapsed = 0, seconds = 0, last = 0
    let originX = 0, originY = 0, dx = 0, dy = 0, width = 0
    const play = whalePlay(host, () => running)
    let blocks = new Set<Element>()
    const resize = new ResizeObserver(invalidate)
    resize.observe(host)
    resize.observe(spot)
    resize.observe(body)
    const schedule = () => { if (!frame && !document.hidden) frame = requestAnimationFrame(draw) }
    function invalidate() { dirty = true; schedule() }
    function finish() {
      running = false
      play.reset()
      setSwimming(false)
      setHidden(hero || covered || reduced)
      for (const bubble of wake) bubble.style.opacity = '0'
    }
    function measure() {
      dirty = false
      dark = shell.dataset.dshcTheme === 'dark'
      reduced = !!getComputedStyle(host).getPropertyValue('--lg-motion-off').trim()
      visible = host.offsetWidth > 0 && getComputedStyle(host).visibility !== 'hidden'
      if (!visible) {
        if (running) finish()
        play.attach(undefined)
        setHidden(true)
        return
      }
      const berth = body!.querySelector<HTMLElement>('.dshc-whale-berth')
      const next = new Set<Element>(berth ? [berth] : body!.querySelectorAll(CONTENT_BLOCKS))
      for (const block of blocks) if (!next.has(block)) resize.unobserve(block)
      for (const block of next) if (!blocks.has(block)) resize.observe(block)
      blocks = next
      const box = host.getBoundingClientRect()
      const port = body!.getBoundingClientRect()
      const resting = (berth ?? spot).getBoundingClientRect()
      if (running && hero !== !!berth) finish()
      hero = !!berth
      host.dataset.hero = String(hero)
      const left = Math.max(box.left, port.left)
      const right = Math.min(box.right, port.right)
      const top = Math.max(box.top, port.top)
      const bottom = Math.min(box.bottom, port.bottom)
      const x = resting.left + resting.width / 2, y = resting.top + resting.height / 2
      covered = hero ? y < top + resting.height * .25 || y > bottom - resting.height * .25 :
        [...blocks].some(block => {
          const r = block.getBoundingClientRect()
          return r.width > 0 && r.height > 0 && r.left < Math.min(right, resting.right + REST_MARGIN) &&
            r.right > Math.max(left, resting.left - REST_MARGIN) && r.top < Math.min(bottom, resting.bottom + REST_MARGIN) &&
            r.bottom > Math.max(top, resting.top - REST_MARGIN) && getComputedStyle(block).visibility === 'visible'
        })
      if (running && (reduced || (hero && covered))) finish()
      setHidden(hero || covered || reduced)
      originX = x - box.left
      originY = y - box.top
      width = Math.max(1, Math.min(resting.width * 1.23, (right - left) * .58, (bottom - top) * .76))
      const sprayTop = Math.max(top, body!.querySelector('.dshc-overview-header')?.getBoundingClientRect().bottom ?? top)
      play.attach(berth && !reduced && !covered ? berth : undefined, { x, y, left, right, top, bottom, width, sprayTop })
      dx = Math.max(0, (x - left - width * .47) * .92)
      dy = hero ? Math.max(0, (bottom - y - width * .43) * .69) : -Math.max(0, (y - top - width * .43) * .67)
      host.style.setProperty('--whale-x', originX + 'px')
      host.style.setProperty('--whale-y', originY + 'px')
      route.style.width = width + 'px'
      route.style.height = width * .736 + 'px'
      if (!attempted && !reduced && (!covered || running)) {
        attempted = true
        try { renderer = crystalWhale(canvas) } catch { /* fallback for unsupported GPUs */ }
      }
      host.dataset.berth = String(!reduced)
      host.dataset.crystal = String(Boolean(renderer) && !reduced)
      const resolution = Math.min(660, Math.round(width * Math.min(2.2, Math.max(1.4, window.devicePixelRatio))))
      if (canvas.width !== resolution) {
        canvas.width = resolution
        canvas.height = Math.round(resolution * .736)
      }
      route.style.visibility = reduced && hero || covered && !running ? 'hidden' : 'visible'
    }
    function draw(now: number) {
      frame = 0
      if (dirty) measure()
      if (!visible || document.hidden || (covered && !running) || reduced) {
        last = 0
        if (reduced) route.style.transform = 'translate(-50%, -50%)'
        return
      }
      const delta = last ? Math.min(65, now - last) : 0
      if (!running && !play.active() && last && delta < 32) { schedule(); return }
      last = now
      seconds += delta / 1000
      if (running) elapsed += delta
      if (elapsed >= SWIM_MS && running) { finish(); dirty = true }
      const t = running ? elapsed / SWIM_MS : 0
      const pose = swimPose(seconds, t, dx, dy)
      play.animate(pose, delta / 1000)
      const scale = pose.scale * (1 - .14 * Math.sin(t * Math.PI))
      const fallback = renderer ? '' : ' rotate(' + (-pose.pitch) + 'rad) scaleX(' + (Math.cos(pose.yaw) < 0 ? -1 : 1) + ')'
      route.style.transform = 'translate3d(calc(-50% + ' + pose.x + 'px),calc(-50% + ' + pose.y + 'px),0) scale(' + scale + ')' + fallback
      renderer?.draw(pose, seconds, dark)
      if (running) {
        for (let i = 0; i < wake.length; i++) {
          const bubble = wake[i]!
          const life = 1.34 + (i % 4) * .17
          const age = (elapsed / 1000 + life * i / wake.length) % life
          const birth = elapsed - age * 1000
          if (birth < 0) { bubble.style.opacity = '0'; continue }
          const past = swimPose(seconds - age, birth / SWIM_MS, dx, dy)
          const x = past.x + Math.cos(past.yaw) * width * .24 + Math.sin(i * 2 + age * 3) * 7
          const y = past.y - Math.sin(past.pitch) * width * .19 - age * (27 + i % 4 * 9)
          bubble.style.transform = 'translate3d(' + x + 'px,' + y + 'px,0) scale(' + (.45 + age * .44 + (i % 3) * .22) + ')'
          bubble.style.opacity = String(.8 * Math.sin(Math.PI * age / life) * Math.min(1, (1 - t) * 7))
        }
      }
      schedule()
    }
    launch.current = () => {
      if (document.hidden || !host.getClientRects().length) return
      if (running) {
        if (elapsed < SWIM_MS - 1300) play.roll()
        return
      }
      measure()
      if (!visible || (hero && covered)) return
      playWhaleSong(audioRef)
      if (reduced) return
      play.pause()
      elapsed = 0
      running = true
      setSwimming(true)
      invalidate()
    }
    const swim = (event: Event) => {
      const target = event instanceof CustomEvent ? event.detail : undefined
      if (target == null || target === shell) launch.current()
    }
    // Hit-test the moving mesh without putting a floating button over other controls.
    const tapWhale = (event: MouseEvent) => {
      if (!hero || !running || event.defaultPrevented || !event.detail || !(event.target instanceof Element) ||
        event.target.closest('button, a, input, textarea, select, [role="button"], [contenteditable]')) return
      const rect = route.getBoundingClientRect()
      const x = (event.clientX - rect.left) / rect.width - .5
      const y = (event.clientY - rect.top) / rect.height - .5
      if (Math.hypot(x / .36, y / .21) < 1) launch.current()
    }
    const visibility = () => {
      if (document.hidden) play.pause()
      last = 0
      if (frame) cancelAnimationFrame(frame)
      frame = 0
      invalidate()
    }
    const lost = (event: Event) => { event.preventDefault(); renderer = undefined; invalidate() }
    const restored = () => { attempted = false; invalidate() }
    canvas.addEventListener('webglcontextlost', lost)
    canvas.addEventListener('webglcontextrestored', restored)
    const mutation = new MutationObserver(invalidate)
    mutation.observe(body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'hidden', 'open', 'style', 'aria-modal'] })
    mutation.observe(shell, { attributes: true, attributeFilter: ['data-dshc-theme', 'data-dshc-motion', 'data-dshc-glass', 'data-dshc-contrast'] })
    body.addEventListener('click', tapWhale)
    body.addEventListener('scroll', invalidate, { passive: true, capture: true })
    body.addEventListener('animationend', invalidate)
    body.addEventListener('transitionend', invalidate)
    for (const rule of media) rule.addEventListener('change', invalidate)
    window.addEventListener(WHALE_SWIM_EVENT, swim)
    window.addEventListener('resize', invalidate)
    document.addEventListener('visibilitychange', visibility)
    invalidate()
    return () => {
      cancelAnimationFrame(frame)
      play.attach(undefined)
      mutation.disconnect()
      resize.disconnect()
      renderer?.dispose()
      canvas.removeEventListener('webglcontextlost', lost)
      canvas.removeEventListener('webglcontextrestored', restored)
      body.removeEventListener('click', tapWhale)
      body.removeEventListener('scroll', invalidate, true)
      body.removeEventListener('animationend', invalidate)
      body.removeEventListener('transitionend', invalidate)
      for (const rule of media) rule.removeEventListener('change', invalidate)
      window.removeEventListener(WHALE_SWIM_EVENT, swim)
      window.removeEventListener('resize', invalidate)
      document.removeEventListener('visibilitychange', visibility)
      if (audioRef.current && audioRef.current.state !== 'closed') void audioRef.current.close().catch(() => undefined)
      audioRef.current = null
    }
  }, [])

  return (
    <div ref={stage} className="dshc-whale-stage" data-swimming={swimming}>
      <div className="dshc-whale__rest" aria-hidden="true" />
      <div className="dshc-whale__wake" aria-hidden="true">
        {Array.from({ length: 18 }, (_, i) => <span key={'drop' + i} className="dshc-whale-drop" />)}
        {Array.from({ length: 12 }, (_, i) => <span key={i} className="dshc-whale-bubble" />)}
        {swimming ? <><span className="dshc-whale-ripple" /><span className="dshc-whale-ripple" /></> : null}
      </div>
      <div className="dshc-whale__route">
        <button type="button" className="dshc-whale-trigger" aria-label={WHALE_SWIM_LABEL}
          title={WHALE_SWIM_LABEL} tabIndex={hidden || swimming ? -1 : undefined} aria-hidden={hidden || undefined}
          aria-disabled={swimming || hidden || undefined} onClick={() => launch.current()}>
          <span className="dshc-whale__art" aria-hidden="true"><canvas /></span>
        </button>
      </div>
    </div>
  )
}
