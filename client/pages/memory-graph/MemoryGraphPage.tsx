import { OrbitMap } from './OrbitMap.tsx'
import { groupTopics } from './orbit-topics.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, FilterBar, Notice, Panel, Segmented } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { PageShell } from '../PageShell.tsx'
import { readAllMemoryGraph, type MemoryApi } from '../../api/memory.ts'
import type { KnowledgeApi } from '../../api/knowledge.ts'
import type { KnowledgeFilterKey } from '../../components/memory-stats-model.ts'
import { createStarRenderer, type StarEdge, type StarNode, type StarRenderer } from './star-canvas.ts'
import {
  GALAXY_STYLES,
  readGalaxyStyle,
  writeGalaxyStyle,
  type GalaxyStyle,
} from './star-galaxy.ts'
import { MemoryViewerPicker, useMemoryViewer, type MemoryViewerSelection } from '../../components/MemoryViewerPicker.tsx'
import { MemoryStatsBar, useMemoryStatsBarData } from '../../components/MemoryStatsBar.tsx'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { MEMORY_KIND_LABEL, MEMORY_STATUS_LABEL, memoryKindName, memoryStatusName } from '../../components/memory-labels.ts'
import { RelatedKnowledge } from '../../components/RelatedKnowledge.tsx'

export interface MemoryGraphPageProps {
  readonly api?: MemoryApi
  /** 查看范围（B6）：图谱页是记忆组唯一没有范围选择的页面，panel.tsx 补传。 */
  readonly selection?: MemoryViewerSelection
  /** 知识库 API（只读）：节点详情「查看相关知识」联想；不传则隐藏。 */
  readonly knowledgeApi?: KnowledgeApi
  /** 相关知识行 / 统计条待升级格点跳知识库。 */
  readonly onOpenKnowledge?: (opts?: { readonly category?: KnowledgeFilterKey; readonly docId?: string }) => void
}

type MemoryStar = StarNode & { readonly contentFull?: string; readonly archived?:boolean; readonly detailViewer?:{kind:'contact'|'group';id:string}; readonly sourcePrecision?: 'verified' | 'inferred' }

const EMPTY_NODES: readonly MemoryStar[] = []
const EMPTY_EDGES: readonly StarEdge[] = []
const PLATFORM_LABEL: Readonly<Record<string, string>> = {
  'qq-snowluma': 'QQ',
  'qq-napcat': 'QQ',
  snowluma: 'QQ',
  napcat: 'QQ',
  qq: 'QQ',
  bilibili: 'B 站',
  wechat: '微信',
  zhihu: '知乎',
  douyin: '抖音',
  xiaoheihe: '小黑盒',
  tieba: '贴吧',
}
/*
 * 状态/类型文案（B5/B6，2026-12）：改用 List/Timeline/Graph 共享的
 * `memory-labels.ts` —— 此前图谱页自己维护一份、列表页裸显英文枚举，
 * 同一个状态在不同页面两个名字。平台与可见范围的标签是图谱页独有的，留在本地。
 */
const VISIBILITY_LABEL: Readonly<Record<string, string>> = {
  contact_private: '联系人私密',
  group_public: '群内公开',
  'world-public': '世界公共',
  'bot-autobiography': '角色自传',
  platform_interaction: '平台互动',
}

const dateTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

function platformNames(platform?: string): string {
  if (!platform) return '未知来源'
  const names = platform.split('/').map((part) => part.trim()).filter(Boolean)
  return [...new Set(names.map((name) => PLATFORM_LABEL[name] ?? name))].join(' / ') || '未知来源'
}

function sourceDescription(node: MemoryStar): string {
  if (!node.platform || node.platform === 'unknown') return '来源未记录'
  const names = platformNames(node.platform)
  return node.sourcePrecision === 'verified' ? names : '可能来自 ' + names
}

const conversationTarget = (node: MemoryStar): string =>
  node.sourcePrecision === 'verified' && node.target ? node.target : '未定位到会话'

const statusName = (status?: string): string => memoryStatusName(status)
const kindName = (kind?: string): string => memoryKindName(kind)

function recordedAt(value?: string): string {
  const timestamp = value === undefined ? Number.NaN : Date.parse(value)
  return Number.isFinite(timestamp) ? dateTime.format(timestamp) : '未记录'
}

type GraphResult = {
  readonly api: MemoryApi
  readonly aggregate: boolean
  readonly status: string
  readonly nodes?: readonly MemoryStar[]
  readonly edges?: readonly StarEdge[]
  readonly error?: string
}

function StarDetails({ node, edgeCount, onClear, knowledgeApi, onOpenKnowledge, api }: {
  readonly api?:MemoryApi
  readonly node: MemoryStar | undefined
  readonly edgeCount: number
  readonly onClear: () => void
  readonly knowledgeApi?: KnowledgeApi
  readonly onOpenKnowledge?: (opts?: { readonly docId?: string }) => void
}) {
  const dialog=useRef<HTMLDialogElement|null>(null)
  const initialFull = typeof node?.contentFull === 'string' && node.contentFull.length > 0 ? node.contentFull : undefined
  const [full,setFull]=useState<string|undefined>(initialFull)
  useEffect(()=>{
    const el=dialog.current
    if(!el||!node)return
    el.addEventListener('cancel',onClear)
    el.showModal()
    if (typeof node.contentFull === 'string' && node.contentFull.length > 0) {
      setFull(node.contentFull)
      return ()=>{el.removeEventListener('cancel',onClear);el.close()}
    }
    let active=true
    const reader=node.detailViewer?api?.forViewer?.(node.detailViewer):api
    if(node.kind==='memory'&&reader?.get){
      const timer = globalThis.setTimeout(() => { if (active) setFull((prev) => prev ?? '') }, 6_000)
      void reader.get(node.id).then(data=>{
        const body=(data as {contentFull?:unknown})?.contentFull
        if(active)setFull(typeof body==='string'?body:'')
      }).catch(()=>{if(active)setFull('')}).finally(() => globalThis.clearTimeout(timer))
    }else setFull('')
    return ()=>{active=false;el.removeEventListener('cancel',onClear);el.close()}
  },[node,api])
  const displayText = full && full.length > 0 ? full : node?.label ?? ''
  return (
    <dialog className="dshc-memory-dialog" ref={dialog} aria-label="星体详情"
      onClick={e=>{if(e.target===e.currentTarget)onClear()}}>
    <Panel title="星体详情" variant="read">
      {node === undefined ? (
        <p className="dshc-read__meta">尚未选择记忆。</p>
      ) : (
        <div className="dshc-star-detail">
          <div className="dshc-star-detail__tags">
            <span className="dshc-badge dshc-badge--empty">{kindName(node.memoryKind)}</span>
            <span className="dshc-badge dshc-badge--empty">{statusName(node.status)}</span>
            {node.archived && node.status!=='archived'?<span className="dshc-badge dshc-badge--empty">已归档</span>:null}
          </div>
          <p className="dshc-star-detail__excerpt">{displayText || '暂无记忆正文'}</p>
          <dl className="dshc-star-detail__facts">
            <dt>平台来源</dt><dd>{sourceDescription(node)}</dd>
            {/*
              记忆归属和对话对象分两行（2026-11-22）。
              「这条属于谁」永远答得出（挂在某人名下）；
              「跟谁的对话」只有追到会话才答得出 —— 混成一行会看不出差别。
            */}
            <dt>记忆归属</dt><dd>{node.ownerLabel ?? '未归属'}</dd>
            <dt>对话对象</dt><dd>{conversationTarget(node)}</dd>
            <dt>可见范围</dt><dd>{node.visibility ? VISIBILITY_LABEL[node.visibility] ?? node.visibility : '未标注'}</dd>
            <dt>记录时间</dt><dd>{recordedAt(node.createdAt)}</dd>
            <dt>重要度</dt><dd>{node.importance === undefined ? '未标注' : node.importance + ' / 5'}</dd>
            <dt>置信度</dt><dd>{node.confidence === undefined ? '未标注' : Math.round(node.confidence * 100) + '%'}</dd>
            <dt>已记录关联</dt><dd>{edgeCount} 条</dd>
          </dl>
          {/*
            * 查看相关知识（B6 / B9 记忆→知识）：拿星体标签做只读联想。
            * knowledgeApi 缺席（老宿主/无知识库）时整块不渲染，不打扰看图。
            */}
          {knowledgeApi === undefined ? null : (
            <RelatedKnowledge
              knowledgeApi={knowledgeApi}
              text={node.label}
              title="查看相关知识"
              onOpenKnowledge={onOpenKnowledge}
            />
          )}
          <Button variant="ghost" size="sm" onClick={onClear}>返回星图</Button>
        </div>
      )}
    </Panel>
    </dialog>
  )
}

export function MemoryGraphPage({ api, selection, knowledgeApi, onOpenKnowledge }: MemoryGraphPageProps) {
  /* 查看范围（B6）：与列表/时间线共用同一份 selection（panel.tsx 传入）。 */
  const { viewer, setViewer, scopedApi: viewerApi } = useMemoryViewer(api, selection)
  const [aggregate,setAggregate]=useState(false)
  const scopedApi=aggregate?api:viewerApi
  const [status, setStatus] = useState('')
  /** 在已授权的分页结果内切换分类，保持各类计数一致。 */
  const [kind, setKind] = useState('')
  const [orbits,setOrbits]=useState(false)
  const [topicId,setTopicId]=useState<string|undefined>(undefined)
  const [search, setSearch] = useState('')
  const [result, setResult] = useState<GraphResult | undefined>(undefined)
  const [view, setView] = useState<'star' | 'table'>('star')
  const [hovered, setHovered] = useState<string | undefined>(undefined)
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [motion, setMotion] = useState(true)
  const [guides, setGuides] = useState(false)
  const [galaxyStyle, setGalaxyStyle] = useState<GalaxyStyle>(() => readGalaxyStyle())
  const [reducedMotion, setReducedMotion] = useState(() =>
    globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false)
  const frameRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const rendererRef = useRef<StarRenderer | undefined>(undefined)

  const current = result?.aggregate===aggregate && result.api === scopedApi && result.status === status ? result : undefined
  const allNodes = current?.nodes ?? EMPTY_NODES
  const allEdges = current?.edges ?? EMPTY_EDGES
  const error = current?.error
  const loading = scopedApi !== undefined && current === undefined
  const effectiveMotion = motion && !reducedMotion
  const keyword = search.trim().toLocaleLowerCase()
  const matched = useMemo(() => {
    const applicable = status==='archived' ? allNodes.filter(node=>node.archived || node.status==='archived') : allNodes
    if (!keyword) return applicable
    return applicable.filter((node) => [
      node.label, node.platform, sourceDescription(node), conversationTarget(node), kindName(node.memoryKind), statusName(node.status),
    ].some((value) => value?.toLocaleLowerCase().includes(keyword)))
  }, [allNodes, keyword, status])
  const categoryCounts=useMemo(()=>{
    const counts=new Map<string,number>()
    for(const node of matched)if(node.memoryKind)counts.set(node.memoryKind,(counts.get(node.memoryKind)??0)+1)
    return counts
  },[matched])
  const nodes=useMemo(()=>kind?matched.filter(n=>n.memoryKind===kind):matched,[matched,kind])
  const archiveCount = useMemo(()=>nodes.filter(n=>n.archived || n.status==='archived').length,[nodes])
  const edges = useMemo(() => {
    if (!keyword&&!kind&&status!=='archived') return allEdges
    const ids = new Set(nodes.map((node) => node.id))
    return allEdges.filter((edge) => ids.has(edge.from) && ids.has(edge.to))
  }, [allEdges, keyword, nodes, kind, status])
  const topics = useMemo(()=>orbits ? groupTopics(nodes,edges) : [],[orbits,nodes,edges])
  const topic = topics.find(t=>t.id===topicId)
  const inOrbit = view==='star' && orbits && topics.length>0
  useEffect(()=>{setTopicId(undefined);setSelected(undefined);setHovered(undefined)},[scopedApi,aggregate,kind,status,keyword])
  const selectedNode = nodes.find((node) => node.id === selected)
  const hoverNode = nodes.find((node) => node.id === hovered && node.id !== selected)
  const relatedCount = selectedNode === undefined ? 0 : allEdges.filter((edge) => edge.from === selectedNode.id || edge.to === selectedNode.id).length
  const preferences = useRef({ selected, effectiveMotion, guides, galaxyStyle })

  useEffect(() => {
    if (!scopedApi) return
    const controller = new AbortController()
    const query = {
      ...(status.length > 0 && status!=='archived' ? { status: [status] } : {}),
    }
    void readAllMemoryGraph(scopedApi, Object.keys(query).length > 0 ? query : undefined, controller.signal, aggregate?true:'visible')
      .then(({ nodes, edges }) => {
        if (!controller.signal.aborted) setResult({ api: scopedApi, aggregate, status, nodes, edges })
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) {
          setResult({ api: scopedApi, aggregate, status, error: cause instanceof Error ? cause.message : String(cause) })
        }
      })
    return () => controller.abort()
  }, [scopedApi, aggregate, status])

  useEffect(() => {
    const query = globalThis.matchMedia?.('(prefers-reduced-motion: reduce)')
    if (!query) return
    const update = (event: MediaQueryListEvent) => setReducedMotion(event.matches)
    query.addEventListener('change', update)
    return () => query.removeEventListener('change', update)
  }, [])

  useEffect(() => {
    const id = selectedNode?.id
    preferences.current = { selected: id, effectiveMotion, guides, galaxyStyle }
    const renderer = rendererRef.current
    renderer?.setSelected(id)
    renderer?.setMotion(effectiveMotion)
    renderer?.setGuides(guides)
    renderer?.setStyle(galaxyStyle)
  }, [selectedNode, effectiveMotion, guides, galaxyStyle])

  const handleSelectGalaxyStyle = (next: GalaxyStyle) => {
    setGalaxyStyle(next)
    writeGalaxyStyle(next)
  }

  useEffect(() => {
    const canvas = canvasRef.current
    const frame = frameRef.current
    if (view !== 'star' || inOrbit || !canvas || !frame || nodes.length === 0) return
    let width = 0
    let height = 0
    const render = () => {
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
        style: preferences.current.galaxyStyle,
        onHover: setHovered,
        onSelect: setSelected,
      })
      rendererRef.current = renderer
      renderer.setSelected(preferences.current.selected)
      renderer.setMotion(preferences.current.effectiveMotion)
      renderer.setGuides(preferences.current.guides)
      renderer.start()
    }
    render()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(render)
    observer?.observe(frame)
    return () => {
      observer?.disconnect()
      rendererRef.current?.dispose()
      rendererRef.current = undefined
    }
  }, [nodes, edges, view, reducedMotion, inOrbit])

  function handleCanvasKey(event: KeyboardEvent): void {
    const renderer = rendererRef.current
    if (!renderer) return
    switch (event.key) {
      case 'ArrowLeft': renderer.rotateBy(-0.13, 0); break
      case 'ArrowRight': renderer.rotateBy(0.13, 0); break
      case 'ArrowUp': renderer.rotateBy(0, -0.13); break
      case 'ArrowDown': renderer.rotateBy(0, 0.13); break
      case '+':
      case '=': renderer.zoomBy(1.2); break
      case '-': renderer.zoomBy(1 / 1.2); break
      case 'Home': renderer.resetView(); break
      case 'Escape': setSelected(undefined); break
      default: return
    }
    event.preventDefault()
  }

  const statsBar = useMemoryStatsBarData({ memoryApi: scopedApi, knowledgeApi })

  return (
    <PageShell
      title="记忆图谱"
      purpose="看清记忆彼此牵连的脉络。"
      dataSource=""
      ready={api !== undefined}
      actions={
        <Segmented
          label="图谱视图"
          value={view}
          onChange={(next) => {
            setHovered(undefined)
            setView(next === 'table' ? 'table' : 'star')
          }}
          options={[
            { value: 'star', label: '星图' },
            { value: 'table', label: '节点表' },
          ]}
        />
      }
    >
      {/* 查看范围（B6）：记忆组三页同款选择器，此前图谱页缺席。 */}
      <div className="dshc-orbit-path">
        <button type="button" aria-pressed={!aggregate} onClick={()=>setAggregate(false)}>按联系人查看</button>
        <button type="button" aria-pressed={aggregate} onClick={()=>{setAggregate(true);setGalaxyStyle('spiral');setKind('');setOrbits(false);setSelected(undefined);setView('star')}}>全部记忆</button>
        {aggregate?<span>当前角色和世界 · 含各联系人与群聊的记忆</span>:null}
      </div>
      {!aggregate?<MemoryViewerPicker api={api} viewer={viewer} onChange={setViewer} />:null}
      {/* 统计头条（B1）：记忆组四页同款。 */}
      {!aggregate?<MemoryStatsBar
        memStats={statsBar.memStats}
        kbStats={statsBar.kbStats}
        loading={statsBar.loading}
        onOpenKnowledge={onOpenKnowledge}
      />:null}

      <div className="dshc-star-explorer">
        <div className="dshc-star-toolbar">
          <label className="dshc-star-toolbar__search">
            <span>查找记忆</span>
            <input
              className="dshc-input"
              type="search"
              placeholder="关键词、平台或对话对象"
              value={search}
              onChange={(event) => {
                setHovered(undefined)
                setSelected(undefined)
                setSearch(event.currentTarget.value)
              }}
            />
          </label>
          <label>
            <span>记忆状态</span>
            <select className="dshc-input" value={status} onChange={(event) => {
              setHovered(undefined)
              setSelected(undefined)
              setStatus(event.currentTarget.value)
            }}>
              <option value="">全部记忆</option>
              {Object.entries(MEMORY_STATUS_LABEL).filter(([key])=>key!=='deleted').map(([key, label]) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
          {current && !error ? (
            <p className="dshc-star-toolbar__count" role="status">
              {nodes.length} 个星体{archiveCount>0?'（含归档 '+archiveCount+' 条'+(aggregate?'':'，上方统计不含归档')+'）':''} <span aria-hidden="true">·</span> {edges.length} 条关联
            </p>
          ) : null}
        </div>
        {/* 当前可见范围内按数量排列。 */}
        <FilterBar
          chips={[
            { key: 'kind-all', label: '全部类型', pressed: kind.length === 0 },
            ...Object.keys(MEMORY_KIND_LABEL).sort((a,b)=>(categoryCounts.get(b)??0)-(categoryCounts.get(a)??0)).map((value) => ({
              key: `kind:${value}`,
              label: memoryKindName(value)+' · '+(categoryCounts.get(value)??0),
              pressed: kind === value,
            })),
          ]}
          onToggle={(key) => {
            setHovered(undefined)
            setSelected(undefined)
            const next=key==='kind-all' || key.slice(5)===kind ? '' : key.slice(5)
            setKind(next)
            setOrbits(!!next)
          }}
          onClear={() => {setKind('');setStatus('');setSearch('');setOrbits(false);setTopicId(undefined)}}
        />
        <GuideDetail title="星图读法与操作">颜色代表平台，浅紫表示多平台推断。星体越大，记忆越重要，亮度随置信度和距离变化。拖动旋转，双击回正，聚焦后用滚轮或双指捏合缩放。选择行星查看话题，选择卫星阅读记忆。</GuideDetail>
        {view==='star' && <div className="dshc-orbit-path">
          <button type="button" aria-pressed={!orbits} onClick={()=>{setOrbits(false);setKind('');setTopicId(undefined);setSelected(undefined)}}>银河系 · 当前范围</button>
          <span>›</span>
          <button type="button" aria-pressed={orbits&&!topic} onClick={()=>{setOrbits(true);setTopicId(undefined);setSelected(undefined)}}>{kind?memoryKindName(kind):'全部话题'} · 恒星系</button>
          {topic?<><span>›</span><strong>记忆卫星 · {topic.items.length} 条</strong></>:null}
        </div>}
        {loading ? <p className="dshc-read__meta" role="status">正在加载记忆图谱…</p> : null}
        {error ? <Notice kind="danger" variant="inline" title="图谱读取失败">{error}</Notice> : null}
        {current && !error && nodes.length === 0 ? (
          <Panel title="星图" variant="read">
            <div className="dshc-empty">
              <EmptyArt id="memory-jar" />
              {keyword ? '没有匹配的记忆。' : status || kind ? '没有符合此筛选的记忆。' : '暂无记忆。'}
            </div>
          </Panel>
        ) : null}

        {nodes.length > 0 ? (
          <div className="dshc-star-workspace dshc-star-immersive">
            {inOrbit ? <OrbitMap key={[viewer?.kind,viewer?.id,kind,keyword,status].join('|')} topics={topics} topic={topic}
              motion={motion} reducedMotion={reducedMotion} onMotion={()=>setMotion(v=>!v)}
              selected={selected} onSelect={setSelected} onTopic={setTopicId} category={kind?memoryKindName(kind):'全部话题'}/> : view === 'star' ? (
              <div className="dshc-star-observatory">
                <div className="dshc-starfield" ref={frameRef}>
                  <canvas
                    ref={canvasRef}
                    className="dshc-starfield__canvas"
                    tabIndex={0}
                    role="img"
                    aria-label={nodes.length + ' 个星体，' + edges.length + ' 条已记录关联。可切换节点表逐条读取。'}
                    aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight + - Home Escape"
                    onKeyDown={handleCanvasKey}
                  />
                  <div className="dshc-starfield__styles" role="radiogroup" aria-label="星系样式">
                    {GALAXY_STYLES.map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        role="radio"
                        aria-checked={galaxyStyle === item.id}
                        className="dshc-starfield__style-pill"
                        onClick={() => handleSelectGalaxyStyle(item.id)}
                        title={`${item.label} · ${item.tag}`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  {hoverNode ? (
                    <div className="dshc-starfield__hud" aria-hidden="true">
                      <span className="dshc-starfield__hud-tag">{kindName(hoverNode.memoryKind)}</span>
                    </div>
                  ) : null}
                  <div className="dshc-starfield__controls" role="group" aria-label="星图视角">
                    <button type="button" aria-label="缩小" title="缩小" onClick={() => rendererRef.current?.zoomBy(1 / 1.2)}>−</button>
                    <button type="button" aria-label="放大" title="放大" onClick={() => rendererRef.current?.zoomBy(1.2)}>+</button>
                    <button type="button" aria-label="重置视角" title="重置视角" onClick={() => rendererRef.current?.resetView()}>↺</button>
                  </div>
                </div>
                <div className="dshc-star-observatory__footer">
                  <Button variant="ghost" size="sm" aria-pressed={guides} onClick={() => setGuides((value) => !value)}>参考轨道</Button>
                  {!reducedMotion ? (
                    <Button variant="ghost" size="sm" onClick={() => setMotion((value) => !value)}>
                      {motion ? '暂停自转' : '恢复自转'}
                    </Button>
                  ) : <span>已按系统偏好停用自转</span>}
                  {guides ? <span>轨道仅作为空间参照。{edges.length ? '关联线来自已记录的关系。' : '当前暂无关联线。'}</span> : null}
                </div>
              </div>
            ) : (
              <Panel title="记忆节点" variant="read">
                <div className="dshc-star-table" role="region" tabIndex={0} aria-label="记忆节点表">
                  <table className="dshc-table">
                    <thead>
                      <tr>
                        <th scope="col">记忆类型</th>
                        <th scope="col">平台来源</th>
                        <th scope="col">记忆归属</th>
                        <th scope="col">对话对象</th>
                        <th scope="col">审核状态</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nodes.map((node) => (
                        <tr key={node.id}>
                          <td>
                            <button
                              type="button"
                              className="dshc-star-table__select"
                              aria-pressed={selected === node.id}
                              onClick={() => setSelected(node.id)}
                            >{kindName(node.memoryKind)} · 查看</button>
                          </td>
                          <td>{sourceDescription(node)}</td>
                          <td>{node.ownerLabel ?? '未归属'}</td>
                          <td>{conversationTarget(node)}</td>
                          <td>{statusName(node.status)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </Panel>
            )}
            <aside aria-label="记忆详情与图例" className="dshc-star-sidebar">
              {selectedNode?<StarDetails key={selectedNode.id} api={scopedApi}
                node={selectedNode}
                edgeCount={relatedCount}
                onClear={() => setSelected(undefined)}
                knowledgeApi={knowledgeApi}
                onOpenKnowledge={onOpenKnowledge}
              />:null}
              <details className="dshc-star-help">
                <summary>记忆审核与召回</summary>
                <p>写入检查先拦截提示注入、提权和敏感信息。通过后，记忆按状态参与召回。</p>
                <dl>
                  <dt>待审核</dt><dd>可参与召回，尚待确认。</dd>
                  <dt>有效</dt><dd>已确认，可正常召回。</dd>
                  <dt>有争议</dt><dd>召回时标记存疑。</dd>
                  <dt>已归档</dt><dd>留档。</dd>
                </dl>
              </details>
            </aside>
          </div>
        ) : null}
      </div>
    </PageShell>
  )
}
