/**
 * 面板壳（最小可挂载面板）：只做"能挂上 + 主题跟随 + 卸载干净"三件事。
 *
 * 用途：M3-D 的探针页，用来在真实宿主里验证四件事（见 docs/…§13.2）：
 *   1. `dsh.client.inject` 写了不存在的包时的真实表现；
 *   2. `ctx.theme` 快照字段；
 *   3. 桌面端 CSP 是否允许内联 <style>/SVG；
 *   4. 卸载后 style / portal / 监听器 / 定时器全部清理。
 *
 * 它不是产品页面：真实页面在 `client/pages/`，复用同一套设计系统。
 */

import { InteractiveWhaleBackdrop } from './design-system/components/InteractiveWhaleBackdrop.tsx'
import { DotMatrixWhaleBackdrop } from './design-system/components/DotMatrixWhaleBackdrop.tsx'
import { readCookie } from './api/transport.ts'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Button, Icon, Notice, Sidebar } from './design-system/components/index.ts'
import { injectDesignSystemStyles } from './design-system/index.ts'
import { applyModeAttributes, createPerfGuard, lowerTier, readDeviceCapability, readSystemPreferences, resolveInitialMode, watchSystemPreferences } from './design-system/accessibility/preferences.ts'
import { GuideScope, PageGuide } from './components/PageGuide.tsx'
import { VersionCheck } from './pages/overview/VersionCheck.tsx'
import { OverviewPage } from './pages/overview/OverviewPage.tsx'
import { PersonaPageV2 } from './pages/persona/v2/PersonaPageV2.tsx'
import { WorldviewPage } from './pages/worldview/WorldviewPage.tsx'
import { createPersonaApi } from './api/persona.ts'
import { IdentitiesPage } from './pages/identities/IdentitiesPage.tsx'
import { RelationPage } from './pages/relation/RelationPage.tsx'
import { GrowthPage } from './pages/persona/GrowthPage.tsx'
import { StickersPage } from './pages/stickers/StickersPage.tsx'
import { FileStoragePage } from './pages/storage/FileStoragePage.tsx'
import { LifeCalendarPage } from './pages/life-calendar/LifeCalendarPage.tsx'
import { LifeProjectsPage } from './pages/life-projects/LifeProjectsPage.tsx'
import { CreativeWorksPage } from './pages/life-creative/CreativeWorksPage.tsx'
import { ExtensionsPage } from './pages/extensions/ExtensionsPage.tsx'
import { LifeMapPage } from './pages/extensions/LifeMapPage.tsx'
import { SelfiePage } from './pages/extensions/SelfiePage.tsx'
import { VoicePage } from './pages/extensions/VoicePage.tsx'
import type { ExtensionId, ExtensionReply, ExtensionState } from '../src/contracts/extensions.ts'
import { call as callExtension } from './api/transport.ts'
import { SharingHistoryPage } from './pages/sharing-history/SharingHistoryPage.tsx'
import { IntegrationsPage } from './pages/integrations/IntegrationsPage.tsx'
import { PlatformsPage } from './pages/platforms/PlatformsPage.tsx'
import { ConnectionAlertsPage } from './pages/platforms/ConnectionAlertsPage.tsx'
import { SecurityDiagnosticsPage } from './pages/security-diagnostics/SecurityDiagnosticsPage.tsx'
import { RuntimeLogsPage } from './pages/runtime-logs/RuntimeLogsPage.tsx'
import { TokenUsagePage } from './pages/token-usage/TokenUsagePage.tsx'
import { ResourceMonitorPage } from './pages/resource-monitor/ResourceMonitorPage.tsx'
import { CapabilitiesPage } from './pages/capabilities/CapabilitiesPage.tsx'
import { MemoryListPage } from './pages/memory-list/MemoryListPage.tsx'
import { MemoryTimelinePage } from './pages/memory-timeline/MemoryTimelinePage.tsx'
import { KnowledgePage } from './pages/knowledge/KnowledgePage.tsx'
import { NovelPage } from './pages/novel/NovelPage.tsx'
import { DiaryPage } from './pages/diary/DiaryPage.tsx'
import { PersonaSwitchPanel } from './pages/persona/PersonaSwitchPanel.tsx'
import { MemoryGraphPage } from './pages/memory-graph/MemoryGraphPage.tsx'
import type { MemoryPanelViewer } from '../src/contracts/providers/memory-panel.ts'
import type { KnowledgeFilterKey } from './components/memory-stats-model.ts'
import { ModelSettingsPage } from './pages/ModelSettingsPage.tsx'
import { VpnSettingsPage } from './pages/VpnSettingsPage.tsx'
import { createMemoryApi } from './api/memory.ts'
import { createPanelApi } from './api/companion.ts'
import { createKnowledgeApi } from './api/knowledge.ts'
import { AppearanceSection } from './components/AppearanceSection.tsx'
import { useAppearanceSettings } from './design-system/appearance/useAppearanceSettings.ts'
import type { AppearanceState } from './design-system/appearance/appearance.ts'
import { applyAppearance, DEFAULT_APPEARANCE, resolveAppearance } from './design-system/themes/presets.ts'

const NAV_GROUPS = [
  { key: 'overview', label: '总览', icon: 'overview', pages: [
    { key: 'overview', label: '总览' },
  ] },
  { key: 'persona', label: '角色', icon: 'persona', pages: [
    { key: 'persona', label: '人设' },
    { key: 'worldview', label: '世界观' },
    { key: 'novel', label: '设定提炼' },
    { key: 'relation', label: '亲密关系' },
    { key: 'growth', label: '陪伴成长' },
    { key: 'stickers', label: '表情包' },
    { key: 'storage', label: '文件存储' },
  ] },
  { key: 'life', label: '生活', icon: 'calendar', pages: [
    { key: 'life-calendar', label: '生活日程' },
    { key: 'life-projects', label: '生活项目' },
    { key: 'diary', label: '日记' },
    { key: 'sharing-history', label: '分享记录' },
  ] },
  { key: 'memory', label: '记忆', icon: 'memory', pages: [
    { key: 'memory-list', label: '记忆列表' },
    { key: 'memory-timeline', label: '记忆时间线' },
    { key: 'memory-graph', label: '记忆图谱' },
    { key: 'knowledge', label: '知识库' },
  ] },
  { key: 'connections', label: '连接', icon: 'integrations', pages: [
    { key: 'platforms', label: '平台' },
    { key: 'identities', label: '平台身份' },
    { key: 'integrations', label: '外部服务' },
    { key: 'connection-alerts', label: '掉线提醒' },
  ] },
  { key:'creative',label:'创作',icon:'projects',pages:[{key:'life-creative',label:'自主创作'}] },
  { key:'map',label:'地图',icon:'worldview',pages:[{key:'life-map',label:'生活地图'}] },
  { key:'selfie',label:'自拍',icon:'camera',pages:[{key:'life-selfie',label:'自拍与穿搭'}] },
  { key:'voice',label:'语音',icon:'voice',pages:[{key:'life-voice',label:'语音工作室'}] },
  { key: 'settings', label: '设置', icon: 'appearance', pages: [
    { key: 'capabilities', label: '通用能力' },
    { key: 'extensions', label: '扩展' },
    { key: 'models', label: '模型选择' },
    { key: 'vpn', label: 'VPN 与代理' },
    { key: 'token-usage', label: '模型用量' },
    { key: 'resource-monitor', label: '资源占用' },
    { key: 'appearance', label: '外观' },
    { key: 'security-diagnostics', label: '安全诊断' },
    { key: 'runtime-logs', label: '运行日志' },
  ] },
] as const

const sidebarItems = NAV_GROUPS.map(({ key, label, icon }) => ({
  key,
  label,
  icon: <span className="dshc-group-icon" data-group={key} aria-hidden="true">
    <span className="dshc-group-icon__fallback"><Icon name={icon} /></span>
  </span>,
}))

function WhaleBrooch() {
  return (
    <span className="dshc-brand__mark" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
        <path d="M2 8.5C4.2 8.5 5.8 9.5 7 11c1.3-1.8 3.1-2.6 5.3-2.4-.4 1.9-1.7 3.4-3.7 4.1 1 1.4 2.6 2.2 4.1 2.2 1.6 0 2.5-.8 2.9-2.1.6-1.8 2.1-2.9 3.9-2.9 1.8 0 3 1.3 3 3.1 0 4.2-3.7 6.6-7.9 6.6-4.6 0-7.9-2.8-8.9-6.7C3.7 12.4 2.4 10.8 2 8.5Z" />
        <path d="M19.5 7.3V5.2M17.6 7.5l-1.1-1.4M21.4 7.5l1.1-1.4" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      </svg>
    </span>
  )
}

const pagesByKey = new Map<string, (typeof NAV_GROUPS)[number]>()
for (const group of NAV_GROUPS) {
  for (const page of group.pages) pagesByKey.set(page.key, group)
}

/** 宿主 `theme` 服务的最小面（字段名待探针实测后定稿，§13.2 #1）。 */
export interface HostThemeService {
  getTheme?: () => unknown
  getMode?: () => 'light' | 'dark' | 'system'
  on?: (event: 'theme/change', listener: (snapshot: unknown) => void) => unknown
  off?: (event: 'theme/change', listener: (snapshot: unknown) => void) => unknown
}

/**
 * 从宿主主题快照里读出明暗。
 * 防御式解析：宿主字段名未定稿前，任何形状都不能让面板崩掉或白屏。
 */
export function readHostThemeMode(snapshot: unknown): 'light' | 'dark' | 'system' {
  if (typeof snapshot !== 'object' || snapshot === null) return 'system'
  const record = snapshot as Record<string, unknown>
  const preference = record.preference
  if (preference === 'light' || preference === 'dark' || preference === 'system') return preference
  const active = record.active
  if (typeof active === 'object' && active !== null) {
    const colorScheme = (active as Record<string, unknown>).colorScheme
    if (colorScheme === 'light' || colorScheme === 'dark') return colorScheme
  }
  const mode = record.mode
  if (mode === 'light' || mode === 'dark') return mode
  return 'system'
}

export interface ProbePanelProps {
  /** 宿主 CSS 文本（由注入方传入，避免面板自己依赖打包细节）。 */
  readonly css: string
  /** 宿主 theme 服务（可缺：缺了就走系统偏好）。 */
  readonly hostTheme?: HostThemeService
  /** 卸载时可验证的清理计数（探针用）。 */
  readonly onCleanupReport?: (report: { styles: number; portals: number; timers: number; listeners: number }) => void
}

export function ProbePanel({ css, hostTheme, onCleanupReport }: ProbePanelProps) {
  const rootRef = useRef<HTMLDivElement | null>(null)
  const contentRef = useRef<HTMLDivElement | null>(null)
  const portalRef = useRef<HTMLDivElement | null>(null)
  const [performanceLimited, setPerformanceLimited] = useState(false)

  useEffect(() => {
    // 资源计数（探针用）：让"卸载后无残留"变成数字而不是感觉。
    // 这是验收组 1「无残留定时器、注册或重复路由」的证据来源。
    const trace = ((globalThis as { __dshcTrace?: Record<string, unknown> }).__dshcTrace ??= {}) as {
      timers?: number
      listeners?: number
      rafs?: number
      observers?: number
      intervals?: number
      mounted?: boolean
      /* 卸载时间戳：给泄漏排查一个基准（mounted=false 之后多久算"残留"） */
      unmountedAt?: number
    }
    trace.timers = trace.timers ?? 0
    trace.intervals = trace.intervals ?? 0
    trace.mounted = true

    const disposeStyles = injectDesignSystemStyles(css)

    const perf = createPerfGuard({ onDegrade: () => setPerformanceLimited(true) })
    perf.start()
    trace.timers = (trace.timers ?? 0) + 1
    const stopTimer = globalThis.setTimeout(() => {
      perf.stop()
      trace.timers = Math.max(0, (trace.timers ?? 0) - 1)
    }, 1200)

    return () => {
      globalThis.clearTimeout(stopTimer)
      trace.timers = Math.max(0, (trace.timers ?? 0) - 1)
      perf.dispose()
      disposeStyles()
      trace.mounted = false
      trace.unmountedAt = Date.now()
      onCleanupReport?.({
        styles: document.querySelectorAll('style[data-plugin="dsh-companion"]').length,
        portals: document.querySelectorAll('#dshc-portal-root').length,
        timers: trace.timers ?? 0,
        listeners: trace.listeners ?? 0,
      })
    }
  }, [css, onCleanupReport])

  const [requestedPage, setActive] = useState('overview')
  const [extensionState,setExtensionState] = useState<ExtensionState|undefined>(undefined)
  const [extensionNotice,setExtensionNotice] = useState('')
  const [extensionBusy,setExtensionBusy] = useState(false)
  const visible=(group:{key:string})=>group.key==='creative'||group.key==='map'||group.key==='selfie'||group.key==='voice'
    ?extensionState?.[group.key]==='on':true
  const accessible=(key:string)=>visible(pagesByKey.get(key)??{key})
  const active=accessible(requestedPage)?requestedPage:'extensions'
  const activeGroup = pagesByKey.get(active) ?? NAV_GROUPS[0]
  const activePage = activeGroup.pages.find((page) => page.key === active) ?? activeGroup.pages[0]
  const navigate = (key: string) => {
    if (pagesByKey.has(key)) setActive(accessible(key)?key:'extensions')
  }
  const selectGroup = (key: string) => {
    const group = NAV_GROUPS.find((group) => group.key === key)
    if (group !== undefined) navigate(group.pages[0].key)
  }
  useEffect(() => {
    if (contentRef.current !== null) contentRef.current.scrollTop = 0
  }, [active])

  // CSRF 双提交的 cookie 那一半必须真读（服务端下发 `dsh_panel_csrf`）。
  const csrfToken = () => readCookie('dsh_panel_csrf')
  const appearanceTransport = useMemo(() => ({ kind: 'http' as const, csrfToken }), [])
  const extensionInFlight=useRef(false)
  const requestExtensions=async(action:string,id?:ExtensionId)=>{
    if(extensionInFlight.current)return
    extensionInFlight.current=true
    setExtensionBusy(true)
    try{
      const result=await callExtension<ExtensionReply>(appearanceTransport,'extensions',
        {action,id,revision:extensionState?.revision,confirm:action==='uninstall'})
      if(!result.ok){setExtensionNotice(result.reason);return}
      setExtensionState(result.state)
      setExtensionNotice('')
    }catch{setExtensionNotice('无法读取扩展，请使用已验证的主人会话并刷新。')}
    finally{extensionInFlight.current=false;setExtensionBusy(false)}
  }
  useEffect(()=>{
    void requestExtensions('view')
    const focus=()=>{void requestExtensions('view')}
    window.addEventListener('focus',focus)
    return ()=>window.removeEventListener('focus',focus)
  },[appearanceTransport])
  const { settings: appearanceSettings, update: persistAppearance } = useAppearanceSettings(appearanceTransport)
  const appearance: AppearanceState = appearanceSettings?.state ?? DEFAULT_APPEARANCE
  const [preferences, setPreferences] = useState(readSystemPreferences)
  const [device] = useState(readDeviceCapability)
  const [hostMode, setHostMode] = useState<'light' | 'dark' | 'system'>('system')

  useEffect(() => watchSystemPreferences(setPreferences), [])
  useEffect(() => {
    const readMode = (snapshot?: unknown) => {
      setHostMode(readHostThemeMode(snapshot ?? hostTheme?.getTheme?.() ?? { mode: hostTheme?.getMode?.() }))
    }
    readMode()
    const stopTheme = hostTheme?.on?.('theme/change', readMode)
    return () => {
      if (typeof stopTheme === 'function') stopTheme()
      else hostTheme?.off?.('theme/change', readMode)
    }
  }, [hostTheme])

  useEffect(() => {
    const root = rootRef.current
    if (root === null) return
    const glass = preferences.prefersReducedTransparency && appearance.glass === 'full' ? 'reduced' : appearance.glass
    const mode = resolveInitialMode({ glass: performanceLimited ? lowerTier(glass) : glass }, preferences, device)
    const resolved = resolveAppearance({
      ...appearance,
      glass: mode.glass,
      systemPrefersDark: hostMode === 'system' ? preferences.prefersDark : hostMode === 'dark',
      forceGradient: preferences.prefersReducedTransparency,
    })
    applyModeAttributes(root, { ...mode, theme: resolved.mode })
    applyAppearance(root, resolved)
  }, [appearance, device, hostMode, performanceLimited, preferences])

  const updateAppearance = (patch: Partial<AppearanceState>) => {
    if (patch.glass !== undefined) setPerformanceLimited(false)
    void persistAppearance(patch)
  }

  const memoryApi = useMemo(
    () => createMemoryApi({ kind: 'http', csrfToken }),
    [],
  )
  const [memoryViewer, setMemoryViewer] = useState<MemoryPanelViewer | undefined>(undefined)
  const memorySelection = { viewer: memoryViewer, setViewer: setMemoryViewer }
  const panelApi = useMemo(() => createPanelApi({ kind: 'http', csrfToken }), [])

  /*
   * 记忆 ↔ 知识 互链（B9，2026-12）：统计条「待升级」格与「相关知识」命中行
   * 都通过 `openKnowledge` 跳页；目标页挂载时用这份初始值预选 chip / 选中文档。
   * 页面切换会卸载重挂（`active === 'knowledge'` 条件渲染），所以同值重复跳
   * 也会在挂载时重新播种，不需要额外信号量。
   */
  const [knowledgeJump, setKnowledgeJump] = useState<{ readonly category?: KnowledgeFilterKey; readonly docId?: string }>({})
  const openKnowledge = (opts?: { readonly category?: KnowledgeFilterKey; readonly docId?: string }) => {
    setKnowledgeJump(opts ?? {})
    navigate('knowledge')
  }
  /*
   * 知识库（2026-11-09）：单独一个 api 对象。
   *
   * 不塞进 panelApi：两者生命周期不同 —— 人设是常驻的，知识库是按需检索的。
   * 而且知识库的 POST 端点（mount/toggle/remove/probe）都走 CSRF 双提交，
   * 单独一个对象能让"哪些会写盘"在代码上一眼可见。
   */
  const knowledgeApi = useMemo(() => createKnowledgeApi({ kind: 'http', csrfToken }), [csrfToken])

  /**
   * 现有身份 / 兴趣（给知识库页的「一键填充」做合并底稿）。
   *
   * 拉一次就够：这个页面用它的目的只是"保留提取不出的字段"
   * （`publicFacts` / `residencePlaceId` / `interestId` / `sharingPolicy`），
   * 不需要实时同步 —— 用户在人设页改完再回到这里点填充，会是新值。
   *
   * 失败静默：拿不到就当成"没有现有数据"，补丁会缺那几个字段，
   * 但**不会把现有内容清空**（`toPersonaPatch` 只写有内容的键）。
   */
  const [knowledgePersona, setKnowledgePersona] = useState<
    { identity?: Record<string, unknown>; interests?: readonly Record<string, unknown>[] } | undefined
  >(undefined)
  useEffect(() => {
    if (active !== 'knowledge') return
    let cancelled = false
    void panelApi
      .personaDetail()
      .then((detail) => {
        if (cancelled) return
        const identity = (detail as { identity?: unknown }).identity
        const interests = (detail as { interests?: unknown }).interests
        setKnowledgePersona({
          ...(typeof identity === 'object' && identity !== null ? { identity: identity as Record<string, unknown> } : {}),
          ...(Array.isArray(interests) ? { interests: interests as readonly Record<string, unknown>[] } : {}),
        })
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [active, panelApi])
  // PersonaPage 要的是 **transport**，不是 PanelApi 对象（后者没有 `kind`，会被判成"未配置数据层"）
  const personaTransport = useMemo(() => ({ kind: 'http' as const, csrfToken }), [])
  const personaApi = useMemo(() => createPersonaApi(personaTransport), [personaTransport])
  /** 生活引擎状态：从 providers/health 里取一行，日程页要用它区分"没排块"与"引擎没起来"。 */
  const [engineState, setEngineState] = useState<string | undefined>(undefined)
  useEffect(() => {
    let cancelled = false
    panelApi
      .personaSummary()
      .then(() => undefined)
      .catch(() => undefined)
    fetch('/dsh-companion/providers/health', { credentials: 'same-origin' })
      .then((res) => (res.ok ? res.json() : undefined))
      .then((body) => {
        if (cancelled || body === undefined) return
        const list = (body?.data ?? body) as { providerId?: string; id?: string; state?: string }[]
        /**
         * 匹配 `life-engine`，**不能只比全等**（2026-11-07 修复）。
         *
         * 服务端 `providers/health` 返回的 `providerId` 是**带命名空间的**
         * `companion.life-engine`（见 `src/index.ts` 里 `providerId: \`companion.${capability.id}\``），
         * 而这里原来写的是 `=== 'life-engine'` —— 永远匹配不上，
         * 于是日程页恒显示「生活引擎：未知」，即使引擎其实是 available。
         *
         * 这个 bug 的表现很误导：页面看起来"引擎没起来"，实际引擎好得很，
         * 只是状态没读到。用户看到「未知」会以为要排障，白折腾。
         *
         * 现在两种写法都认：精确 `life-engine`，或带前缀的 `companion.life-engine`。
         */
        const isLifeEngine = (id: string | undefined): boolean =>
          id === 'life-engine' || id === 'companion.life-engine' || (id ?? '').endsWith('.life-engine')
        const entry = Array.isArray(list)
          ? list.find((item) => isLifeEngine(item.providerId ?? item.id))
          : undefined
        setEngineState(entry?.state)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [panelApi])

  return (
    <div
      className="dshc-root dshc-shell"
      data-dshc-map={active==='life-map'?'active':undefined}
      ref={rootRef}
    >
      <div className="dshc-ambient" aria-hidden="true">
        <span className="dshc-ambient__blob dshc-ambient__blob--1" />
        <span className="dshc-ambient__blob dshc-ambient__blob--2" />
      </div>
      {/* 地图已有独立动效层，进入后释放背景鲸的资源和布局观察器。 */}
      {active !== 'life-map' ? <DotMatrixWhaleBackdrop pageKey={active} /> : null}
      {active !== 'life-map' ? <InteractiveWhaleBackdrop /> : null}
      <div className="dshc-content">
        <div className="dshc-shell__frame">
          <Sidebar label="陪伴底座导航" items={sidebarItems.filter(visible)} activeKey={activeGroup.key} onSelect={selectGroup}
            brand={<div className="dshc-brand"><WhaleBrooch /><strong>陪伴空间</strong></div>} />
          <nav className="dshc-shell__mobile-nav" aria-label="陪伴底座导航">
            <span className="dshc-brand"><WhaleBrooch /><strong>陪伴空间</strong></span>
            <select aria-label="切换页面" className="dshc-input" value={active} onChange={(event) => navigate(event.currentTarget.value)}>
              <option value="overview">总览</option>
              {NAV_GROUPS.slice(1).filter(visible).map((group) => (
                <optgroup key={group.key} label={group.label}>
                  {group.pages.map((page) => <option key={page.key} value={page.key}>{page.label}</option>)}
                </optgroup>
              ))}
            </select>
          </nav>
          <div className="dshc-grow dshc-stack dshc-shell__body" ref={contentRef}>
            <GuideScope>
            <header className={active === 'overview' ? 'dshc-shell__header dshc-overview-header' : 'dshc-shell__header'}>
              <h1>{active === 'overview' ? '今日概览' : activePage.label}</h1>
              {panelApi.versionStatus && panelApi.versionApply ?
                <VersionCheck visible={active === 'overview'} read={panelApi.versionStatus} apply={panelApi.versionApply} /> : null}
              <PageGuide key={active} page={active} title={active === 'overview' ? '今日概览' : activePage.label} />
            </header>
            {activeGroup.pages.length > 1 ? (
              <nav className="dshc-shell__subnav dshc-glass dshc-glass--1" aria-label={activeGroup.label + '页面'}>
                {activeGroup.pages.map((page) => (
                  <Button key={page.key} type="button" size="sm" variant="ghost" className="dshc-shell__subnav-item"
                    aria-current={page.key === active ? 'page' : undefined} onClick={() => navigate(page.key)}>
                    {page.label}
                  </Button>
                ))}
              </nav>
            ) : null}
            <div key={active} className="dshc-page-stage">
              {active === 'appearance' ? (
                <AppearanceSection settings={appearanceSettings} onUpdate={updateAppearance} />
              ) : null}
              {active !== 'appearance' && appearanceSettings?.warning !== undefined ? (
                <Notice kind="warn" variant="inline" title="外观">{appearanceSettings.warning}</Notice>
              ) : null}
              {active === 'overview' ? <OverviewPage api={memoryApi} transport={appearanceTransport} onNavigate={navigate} mapEnabled={extensionState?.map==='on'}/> : null}
              {active === 'persona' ? <PersonaPageV2 api={personaApi} /> : null}
              {active === 'worldview' ? <WorldviewPage api={personaApi} /> : null}
              {active === 'identities' ? <IdentitiesPage api={panelApi} /> : null}
              {active === 'relation' ? <RelationPage /> : null}
              {active === 'growth' ? <GrowthPage transport={personaTransport} /> : null}
              {active === 'stickers' ? <StickersPage transport={appearanceTransport} /> : null}
              {active === 'life-calendar' ? <LifeCalendarPage api={panelApi} engineState={engineState} /> : null}
              {active === 'extensions' ? <ExtensionsPage state={extensionState} notice={extensionNotice} busy={extensionBusy} send={requestExtensions} open={navigate}/> : null}
              {active === 'life-map' ? <LifeMapPage transport={appearanceTransport} revision={extensionState?.revision??0} open={navigate}/> : null}
              {active === 'life-selfie' ? <SelfiePage transport={appearanceTransport} revision={extensionState!.revision}/> : null}
              {active === 'life-voice' ? <VoicePage transport={appearanceTransport} revision={extensionState!.revision}/> : null}
              {active === 'life-projects' ? <LifeProjectsPage api={panelApi} {...(extensionState?.creative==='on'?{onOpenCreative:()=>navigate('life-creative')}:{})} /> : null}
              {active === 'life-creative' ? <CreativeWorksPage api={panelApi} /> : null}
              {active === 'sharing-history' ? <SharingHistoryPage api={panelApi} /> : null}
              {active === 'platforms' ? <PlatformsPage transport={appearanceTransport} /> : null}
              {active === 'integrations' ? <IntegrationsPage transport={appearanceTransport} /> : null}
              {active === 'connection-alerts' ? <ConnectionAlertsPage transport={appearanceTransport} /> : null}
              {active === 'capabilities' ? <CapabilitiesPage api={panelApi} onNavigate={navigate} /> : null}
              {active === 'models' ? <ModelSettingsPage /> : null}
              {active === 'vpn' ? <VpnSettingsPage transport={appearanceTransport} /> : null}
              {active === 'token-usage' ? <TokenUsagePage transport={appearanceTransport} /> : null}
              {active === 'resource-monitor' ? <ResourceMonitorPage api={panelApi} /> : null}
              {active === 'memory-list' ? <MemoryListPage api={memoryApi} selection={memorySelection} onOpenDiagnostics={() => navigate('security-diagnostics')} knowledgeApi={knowledgeApi} onOpenKnowledge={openKnowledge} /> : null}
              {active === 'memory-timeline' ? <MemoryTimelinePage api={memoryApi} selection={memorySelection} onNavigate={navigate} knowledgeApi={knowledgeApi} onOpenKnowledge={openKnowledge} /> : null}
              {/*
                * 图谱页（B6，2026-12）：补传 `selection`（此前是记忆组唯一没有
                * 查看范围选择的页面）与知识库联想通道。
                */}
              {active === 'memory-graph' ? <MemoryGraphPage api={memoryApi} selection={memorySelection} knowledgeApi={knowledgeApi} onOpenKnowledge={openKnowledge} /> : null}
              {/*
                * 知识库页（2026-11-09）。
                *
                * 传 `onSavePersona` 是为了「小说提取 → 一键填充」：提取结果要能直接
                * 写回人设，而不是让用户复制 JSON 再手贴。
                *
                * `existingPersona` 让补丁生成时能保留提取不出的字段
                * （`publicFacts` / `residencePlaceId` / `interestId` / `sharingPolicy`）——
                * 不传的话一键填充会把那些清空。
                *
                * v2（B9，2026-12）：`memoryApi` 只读驱动文档详情的「相关记忆」联想；
                * `initialCategory`/`initialDocId` 来自记忆页统计条与相关知识行的跳转。
                */}
              {active === 'knowledge' ? (
                <KnowledgePage
                  api={knowledgeApi}
                  onSavePersona={async (patch) => {
                    await panelApi.personaSave(patch)
                  }}
                  existingPersona={knowledgePersona}
                  initialCategory={knowledgeJump.category}
                  initialDocId={knowledgeJump.docId}
                  memoryApi={memoryApi}
                  onOpenMemory={() => navigate('memory-list')}
                />
              ) : null}
              {/*
                * 设定提炼（2026-11-09）。
                *
                * 和人设页共用同一个保存通道 —— 提炼出来的补丁最终要落到「人设」上，
                * 不该另开一条写路径。
                */}
              {active === 'novel' ? (
                <NovelPage
                  onSavePersona={async (patch) => {
                    await panelApi.personaSave(patch)
                  }}
                />
              ) : null}
              {/* 日记（2026-11-09）：每天一篇，按年月日收录，txt 存盘 */}
              {active === 'diary' ? <DiaryPage /> : null}
              {/* 换人设（2026-11-09）：先盘点、可导出、再初始化 */}
              {active === 'persona' ? <PersonaSwitchPanel /> : null}
              {active === 'security-diagnostics' ? <SecurityDiagnosticsPage api={memoryApi} /> : null}
              {active === 'runtime-logs' ? <RuntimeLogsPage transport={appearanceTransport} onNavigate={navigate} /> : null}
              {/* 文件存储（m114）：存储路径 + 配额可视化 + 带内嵌预览的文件浏览器 */}
              {active === 'storage' ? <FileStoragePage transport={appearanceTransport} /> : null}
            </div>
            </GuideScope>
            <div id="dshc-portal-root" ref={portalRef} className="dshc-root" aria-hidden="true" />
          </div>
        </div>
      </div>
    </div>
  )
}
