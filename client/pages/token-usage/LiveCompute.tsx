import { useLayoutEffect, useRef, useState } from 'react'
import type { ComputeSnapshot } from '../../../src/contracts/compute.ts'
import { readLiveCompute, usageAccessDenied } from '../../api/token-usage.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { ComputeUsage } from './ComputeUsage.tsx'

interface Props {
  initial: ComputeSnapshot
  transport: AnyTransport
  enabled: boolean
  busy: { current: boolean }
  onDenied: (source: ComputeSnapshot) => void
}

// 刷新状态只属于算力面板，不让五秒一次的更新重绘历史费用和模型明细。
export function LiveCompute({ initial, transport, enabled, busy, onDenied }: Props) {
  const root = useRef<HTMLDivElement | null>(null)
  const [update, setUpdate] = useState<{ source: ComputeSnapshot; value: ComputeSnapshot; stale: boolean } | undefined>(undefined)
  const live = enabled && initial.live === true
  useLayoutEffect(() => {
    const element = root.current
    if (!live || !element) return
    let disposed = false
    let epoch = 0
    let timer: number | undefined
    let inView = typeof IntersectionObserver === 'undefined'
    let pageActive = true
    const visible = () => pageActive && !document.hidden && inView
    function stop() {
      epoch++
      window.clearInterval(timer)
      timer = undefined
    }
    async function poll() {
      if (disposed || busy.current || !visible() || !element?.getClientRects().length) return
      const started = epoch
      busy.current = true
      try {
        const value = await readLiveCompute(transport)
        if (!disposed && started === epoch && visible()) setUpdate({ source: initial, value, stale: false })
      } catch (error) {
        if (disposed) return
        if (usageAccessDenied(error)) {
          stop()
          onDenied(initial)
        } else if (started === epoch && visible()) {
          setUpdate(previous => ({
            source: initial, value: previous?.source === initial ? previous.value : initial, stale: true,
          }))
        }
      } finally {
        busy.current = false
      }
    }
    function sync() {
      if (disposed || !visible()) stop()
      else if (timer === undefined) timer = window.setInterval(() => { void poll() }, 5000)
    }
    function hide() { pageActive = false; sync() }
    function show() { pageActive = true; sync() }
    const observer = typeof IntersectionObserver === 'undefined' ? null : new IntersectionObserver(entries => {
      inView = entries.at(-1)?.isIntersecting === true
      sync()
    })
    observer?.observe(element)
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('pagehide', hide)
    window.addEventListener('pageshow', show)
    sync()
    return () => {
      disposed = true
      stop()
      observer?.disconnect()
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('pageshow', show)
    }
  }, [initial, transport, live, busy, onDenied])

  const current = update?.source === initial ? update : undefined
  const status = !live ? '' : current?.stale ? '更新失败，显示上次结果，稍后重试' : '每 5 秒更新'
  return <div ref={root}><ComputeUsage snapshot={current?.value ?? initial} status={status} /></div>
}
