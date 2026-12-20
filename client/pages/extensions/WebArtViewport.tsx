import { useId, useLayoutEffect, useRef } from 'react'
import type { WebInput } from '../../../src/contracts/web-art.ts'

const specialKeys = new Set([
  'Enter', 'Tab', 'Backspace', 'Escape', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Delete', 'Home', 'End',
])

function securePage() {
  if (typeof window === 'undefined' || !window.isSecureContext) return false
  const { protocol, hostname } = window.location
  return protocol === 'https:' || (protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(hostname))
}

function siteOrigin(value: string) {
  try {
    const url = new URL(value)
    if (url.protocol === 'https:' && (url.origin === value || url.origin + '/' === value)) return url.origin
  } catch { /* 来源不明时仅预览 */ }
  return ''
}

function visible(image: HTMLImageElement) {
  if (image.checkVisibility) {
    return image.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true, contentVisibilityAuto: true })
  }
  // 较旧的移动浏览器没有 checkVisibility。命中测试本身不会排除透明祖先。
  for (let el: HTMLElement | null = image; el; el = el.parentElement) {
    const style = getComputedStyle(el)
    if (style.opacity === '0' || style.visibility !== 'visible') return false
  }
  return true
}

// 键盘没有指针坐标。在横向平移、页面滚动和双指缩放后，检查可见区域内的实际命中元素。
function inView(image: HTMLImageElement) {
  const doc = image.ownerDocument
  const screen = doc.defaultView!.visualViewport
  const x = screen?.offsetLeft ?? 0
  const y = screen?.offsetTop ?? 0
  const box = image.getBoundingClientRect()
  const clip = image.parentElement!.getBoundingClientRect()
  const left = Math.max(x, box.left, clip.left)
  const top = Math.max(y, box.top, clip.top)
  const right = Math.min(x + (screen?.width ?? doc.documentElement.clientWidth), box.right, clip.right)
  const bottom = Math.min(y + (screen?.height ?? doc.documentElement.clientHeight), box.bottom, clip.bottom)
  return right > left && bottom > top && doc.elementFromPoint((left + right) / 2, (top + bottom) / 2) === image
}

function bindFrame(image: HTMLImageElement, send: (event: WebInput) => void) {
  const doc = image.ownerDocument
  const controller = new AbortController()
  const options = { signal: controller.signal }
  function active(event: Event) {
    return event.isTrusted && !event.defaultPrevented && doc.visibilityState === 'visible' && doc.hasFocus()
      && doc.activeElement === image && image.complete && image.naturalWidth === 1200 && image.naturalHeight === 800
      && visible(image)
  }

  function point(event: MouseEvent) {
    if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || !active(event)) return
    const { clientX, clientY } = event
    if (doc.elementFromPoint(clientX, clientY) !== image) return
    // 仅用无边框、无内边距的图像本身，滚动偏移和 CSS 缩放都已反映在矩形里。
    const box = image.getBoundingClientRect()
    const x = (clientX - box.left) / box.width
    const y = (clientY - box.top) / box.height
    if (x >= 0 && x <= 1 && y >= 0 && y <= 1) return { x, y }
  }

  // 不捕获指针，也不主动抢焦点。拖动或浏览器接管平移、缩放后丢弃这次点击。
  let travel = Infinity
  image.addEventListener('pointerdown', event => {
    travel = event.isTrusted && event.isPrimary && event.button === 0 ? 0 : Infinity
  }, options)
  image.addEventListener('pointermove', event => {
    if (event.buttons) travel += Math.hypot(event.movementX, event.movementY)
  }, options)
  image.addEventListener('pointercancel', () => { travel = Infinity }, options)
  image.addEventListener('click', event => {
    const tap = travel < 5
    travel = Infinity
    if (!tap || event.button !== 0 || !event.detail) return
    const at = point(event)
    if (!at) return
    event.stopPropagation()
    send({ kind: 'click', ...at })
  }, options)

  // React 的被动 wheel 监听无法取消外层滚动。保留横向滚动和浏览器缩放手势。
  image.addEventListener('wheel', event => {
    const at = point(event)
    if (!at || !event.deltaY || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? 800 : 1
    const dy = Math.max(-700, Math.min(700, event.deltaY * unit))
    event.preventDefault()
    event.stopPropagation()
    send({ kind: 'wheel', ...at, dy })
  }, { ...options, passive: false })

  image.addEventListener('keydown', event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || !active(event) || !inView(image)) return
    const { key } = event
    const special = specialKeys.has(key)
    // 每次只发送一个可打印码点，最多两个 UTF-16 单元。Shift + Tab 留给本地移出焦点。
    if (special ? event.shiftKey : !/^[^\p{Cc}\p{Cs}]$/u.test(key)) return
    event.preventDefault()
    event.stopPropagation()
    send(special ? { kind: 'key', key } : { kind: 'text', text: key })
  }, options)
  return () => controller.abort()
}

export function WebArtViewport({ src, origin, disabled, onInput }: {
  src: string
  origin: string
  disabled: boolean
  onInput: (event: WebInput) => void
}) {
  const frame = useRef<HTMLImageElement | null>(null)
  const send = useRef(onInput)
  const caption = useId()
  const site = siteOrigin(origin)
  const secure = securePage()
  const hasFrame = src.startsWith('data:image/jpeg;base64,')
  const enabled = !disabled && secure && !!site && hasFrame
  // 同站点刷新不打断焦点或正在进行的点按，切换站点则通过 key 重建视口。
  useLayoutEffect(() => { send.current = onInput }, [onInput])
  useLayoutEffect(() => {
    if (enabled && frame.current) return bindFrame(frame.current, event => send.current(event))
  }, [enabled, site])

  return <figure className="dshc-web-art-viewport">
    <figcaption id={caption}>
      <strong>{site || '无法确认站点来源'}</strong>
      {!secure ? <span>请通过 HTTPS 或 localhost 打开面板后操作。</span>
        : site && <span>点击画面后，滚轮和按键将发送到该站点。按 <kbd>Shift + Tab</kbd> 移出焦点。<span className="dshc-web-art-touch">滑动查看原图，双指缩放。</span></span>}
    </figcaption>
    <div className="dshc-web-art-scroll" key={site}>
      {hasFrame ? <img ref={frame} src={src} width={1200} height={800} alt="远程浏览器画面"
        aria-describedby={caption} aria-disabled={!enabled} tabIndex={enabled ? 0 : undefined} draggable={false} />
        : <span>暂无浏览器画面</span>}
    </div>
  </figure>
}
