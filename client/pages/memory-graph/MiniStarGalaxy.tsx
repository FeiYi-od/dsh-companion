import { useEffect, useRef, useState } from 'react'
import { readAllMemoryGraph, type MemoryApi } from '../../api/memory.ts'
import { createStarRenderer, type StarEdge, type StarNode, type StarRenderer } from './star-canvas.ts'
import {
  getGalaxyStyleMeta,
  readGalaxyStyle,
  subscribeGalaxyStyle,
  type GalaxyStyle,
} from './star-galaxy.ts'

export interface MiniStarGalaxyProps {
  readonly api?: MemoryApi
  readonly totalCount?: number
  readonly onOpenGraph?: () => void
}

const EMPTY_NODES: readonly StarNode[] = []
const EMPTY_EDGES: readonly StarEdge[] = []

export function MiniStarGalaxy({ api, totalCount, onOpenGraph }: MiniStarGalaxyProps) {
  const [nodes, setNodes] = useState<readonly StarNode[]>(EMPTY_NODES)
  const [edges, setEdges] = useState<readonly StarEdge[]>(EMPTY_EDGES)
  const [style, setStyle] = useState<GalaxyStyle>(() => readGalaxyStyle())
  const [reducedMotion, setReducedMotion] = useState(() =>
    globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<StarRenderer | undefined>(undefined)

  useEffect(() => subscribeGalaxyStyle(setStyle), [])

  useEffect(() => {
    const query = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!query) return
    const update = (event: MediaQueryListEvent) => setReducedMotion(event.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    if (!api) return
    const controller = new AbortController()
    void readAllMemoryGraph(api, undefined, controller.signal)
      .then((graph) => {
        if (controller.signal.aborted) return
        // 总览缩略图保留前 140 颗星与关联，兼顾层次感与流畅帧率
        const nextNodes = graph.nodes.slice(0, 140)
        const idSet = new Set(nextNodes.map((node) => node.id))
        const nextEdges = graph.edges.filter((edge) => idSet.has(edge.from) && idSet.has(edge.to)).slice(0, 180)
        setNodes(nextNodes)
        setEdges(nextEdges)
      })
      .catch(() => {
        // 保持纯深空星云预览，不打断总览主流程
      })
    return () => controller.abort()
  }, [api])

  useEffect(() => {
    rendererRef.current?.setStyle(style)
  }, [style])

  useEffect(() => {
    const canvas = canvasRef.current
    const frame = frameRef.current
    if (!canvas || !frame) return
    let width = 0
    let height = 0
    const mount = () => {
      const nextWidth = frame.clientWidth
      const nextHeight = frame.clientHeight
      if (nextWidth === 0 || nextHeight === 0 || (nextWidth === width && nextHeight === height)) return
      width = nextWidth
      height = nextHeight
      rendererRef.current?.dispose()
      const renderer = createStarRenderer({
        canvas,
        root: frame,
        input: { nodes, edges, width, height },
        reducedMotion,
        style,
        compact: true,
      })
      rendererRef.current = renderer
      renderer.start()
    }
    mount()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(mount)
    observer?.observe(frame)
    return () => {
      observer?.disconnect()
      rendererRef.current?.dispose()
      rendererRef.current = undefined
    }
  }, [nodes, edges, reducedMotion])

  const meta = getGalaxyStyleMeta(style)
  const starCount = nodes.length > 0 ? nodes.length : (totalCount ?? 0)
  const summaryText = starCount > 0
    ? `${starCount} 颗记忆星${edges.length > 0 ? ` · ${edges.length} 条星轨` : ''}`
    : '深空星域待点亮'

  return (
    <button
      type="button"
      className="dshc-mini-galaxy dshc-focus-inset"
      onClick={onOpenGraph}
      disabled={onOpenGraph === undefined}
      aria-label={`记忆星图简略预览（${meta.label}，${summaryText}），点击前往完整记忆图谱`}
    >
      <div className="dshc-mini-galaxy__stage" ref={frameRef}>
        <canvas ref={canvasRef} className="dshc-mini-galaxy__canvas" aria-hidden="true" />
        <div className="dshc-mini-galaxy__scrim" aria-hidden="true" />
        <div className="dshc-mini-galaxy__top">
          <span className="dshc-mini-galaxy__badge">{meta.label}</span>
          <span className="dshc-mini-galaxy__tag">{meta.tag}</span>
        </div>
        <div className="dshc-mini-galaxy__bottom">
          <span className="dshc-mini-galaxy__meta">{summaryText}</span>
          <span className="dshc-mini-galaxy__cta">探索星图 →</span>
        </div>
      </div>
    </button>
  )
}
