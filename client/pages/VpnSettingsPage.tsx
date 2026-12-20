import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ExtensionReply } from '../../src/contracts/extensions.ts'
import type { VpnCheck, VpnMode, VpnSite, VpnView } from '../../src/contracts/vpn.ts'
import { call, PanelApiError, type AnyTransport } from '../api/transport.ts'
import { Button, Field, useDshcId } from '../design-system/components/index.ts'
import { BrandIcon } from '../design-system/components/BrandIcon.tsx'

const modes = {
  inherit: { label: '跟随既有网络', icon: <><circle cx="12" cy="12" r="9"/><ellipse cx="12" cy="12" rx="4" ry="9"/><path d="M3 12h18"/></> },
  direct: { label: '直连', icon: <><circle cx="5" cy="12" r="2"/><path d="M7 12h14m-6-6 6 6-6 6"/></> },
  custom: { label: '手动代理', icon: <><path d="M3 7h4m4 0h10M3 17h10m4 0h4"/><circle cx="9" cy="7" r="2"/><circle cx="15" cy="17" r="2"/></> },
  mihomo: { label: '内置 Clash', icon: <><rect x="6" y="6" width="12" height="12" rx="3"/><path d="M10 10h4v4h-4zM9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/></> },
}
const sites = {
  chatgpt: 'ChatGPT', gemini: 'Gemini', x: 'X', youtube: 'YouTube', bilibili: '哔哩哔哩海外版',
  tiktok: 'TikTok', scholar: 'Google 学术', arxiv: 'arXiv', pubmed: 'PubMed',
} satisfies Record<VpnSite, string>
const siteIcons = {
  chatgpt: Array.from({ length: 6 }, (_, i) => <path key={i} transform={`rotate(${i * 60} 12 12)`}
    d="M8.4 14.1V7.8a5.35 5.35 0 0 1 10.1-2.46" fill="none" stroke="currentColor" strokeWidth="1.8"/>),
  gemini: <path d="M12 0Q13 11 24 12Q13 13 12 24Q11 13 0 12Q11 11 12 0"/>,
  x: <path fillRule="evenodd" d="M2 2h6.3L14 9.6 20.5 2H23l-8 9.1L23 22h-6.3l-6.2-8.4L3.2 22H.8l8.6-9.9zm3.3 1.7 12.4 16.6h2L7.4 3.7z"/>,
  youtube: <path fillRule="evenodd" d="M1 12C1 4 1.8 4 12 4s11 0 11 8-.8 8-11 8S1 20 1 12Zm9-4v8l6.5-4z"/>,
  tiktok: <path d="M14 2h3a6 6 0 0 0 5 5v3.6a10 10 0 0 1-5-1.8v7a6.8 6.8 0 1 1-7-6.9v3.8a3.1 3.1 0 1 0 3.2 3.1V2Z"/>,
  scholar: <><path d="m0 10 12-9 12 9-12 9z"/><circle cx="12" cy="16" r="7" opacity=".66"/></>,
  arxiv: <path d="m4 2 7 8 7-7 2 2-6 7 7 9-3 1-7-8-6 7-2-2 6-7-7-8z"/>,
  pubmed: <path d="M2 4q6-1 9 2v15q-4-3-9-2zm20 0q-6-1-9 2v15q4-3 9-2z"/>,
}
const options = { auto: '自动换节点', tun: '隔离 TUN', system: '插件系统代理' }
type Option = keyof typeof options
type Flags = Record<Option, boolean>
const defaults: Flags = { auto: false, tun: false, system: false }
const results = { ok: '可访问', verify: '需要验证', denied: '访问受限', error: '连接失败' }
const phases = { idle: '已安装', installing: '安装中', starting: '启动中', running: '运行中', failed: '操作失败' }
const fileLimit = 1024 * 1024

type ImportSource = { source: 'file'; file: File } | { source: 'url' }
type Change =
  | { op: 'install' | 'refresh' }
  | ({ op: 'import'; confirm?: true } & ({ source: 'file'; file: File } | { source: 'url'; value: string }))
  | { op: 'measure'; selected: number }
  | { op: 'test'; mode: VpnMode; selected: number; proxy?: string; tun?: true }
  | ({ op: 'apply'; mode: VpnMode; selected: number; proxy?: string; confirm?: true } & Flags)
  | { op: 'clear'; confirm: true }
type Request = { op: 'view' } | (Change & { version: string })

function coreStatus(view: VpnView) {
  if (view.core === 'unsupported') return '当前平台不支持'
  if (view.core === 'missing' && view.phase === 'idle') return '未安装'
  return phases[view.phase]
}

function addressState(raw: string, kind: 'proxy' | 'subscription') {
  const value = raw.trim()
  if (!value) return 'empty'
  if (!/^https?:\/\/[^\s/\\]/i.test(value) || /[\s\\]/.test(value) || value.length > 2048) return 'invalid'
  try {
    const url = new URL(value)
    if (kind === 'subscription') return url.protocol === 'https:' && !url.port && !url.username && !url.password ? 'valid' : 'invalid'
    if (url.pathname !== '/' || url.search || url.hash) return 'invalid'
    return /[\p{Cc}]/u.test(decodeURIComponent(url.username + url.password)) ? 'invalid' : 'valid'
  } catch {
    return 'invalid'
  }
}

// 面板只显示摘要。即使错误说明里夹带了连接地址，也不把它写到页面上。
function summary(text: string) {
  return text.replace(/\S*:\/\/\S+|\S+:\S+@\S+|(?:password|token|secret)\s*[:=]\s*\S+/gi, '（已隐藏）')
}

// 只从显示名提取地区，不请求定位或图标服务。两字母标记在不支持旗帜的系统也能显示。
const regions: Record<string, RegExp> = {
  HK: /香港|港区|hong[\s-]*kong/i, TW: /台湾|台灣|台北|臺北|taiwan|taipei/i,
  JP: /日本|东京|東京|大阪|japan|tokyo|osaka/i, SG: /新加坡|狮城|獅城|singapore/i,
  US: /美国|美國|洛杉矶|西雅图|硅谷|纽约|圣何塞|united states|los angeles|seattle|new york|\bUSA\b/i,
  KR: /韩国|韓國|首尔|korea|seoul/i, GB: /英国|英國|伦敦|london|britain|\bUK\b/i,
  MO: /澳门|澳門|maca[uo]/i, CA: /加拿大|多伦多|温哥华|canada|toronto|vancouver/i,
  AU: /澳大利亚|澳洲|悉尼|australia|sydney/i, DE: /德国|德國|法兰克福|germany|frankfurt/i,
  FR: /法国|法國|巴黎|france|paris/i, NL: /荷兰|荷蘭|阿姆斯特丹|netherlands|amsterdam/i,
  IN: /印度(?!尼西亚)|india\b/i, ID: /印尼|印度尼西亚|indonesia/i, VN: /越南|vietnam/i,
  TH: /泰国|泰國|曼谷|thailand|bangkok/i, MY: /马来西亚|馬來西亞|malaysia/i,
  PH: /菲律宾|菲律賓|philippines/i, RU: /俄罗斯|俄羅斯|russia/i, TR: /土耳其|turkey/i,
  BR: /巴西|brazil/i, AR: /阿根廷|argentina/i, IT: /意大利|italy/i, ES: /西班牙|spain/i,
}
const regionNames = new Intl.DisplayNames('zh-CN', { type: 'region', style: 'short', fallback: 'none' })
const flag = /\p{Regional_Indicator}{2}/u
function describeNode(node: VpnView['nodes'][number], index: number) {
  const name = summary(node.name)
  const emoji = name.match(flag)?.[0]
  const code = emoji ? [...emoji].map(c => String.fromCharCode(c.codePointAt(0)! - 0x1f1e6 + 65)).join('')
    : Object.keys(regions).find(key => regions[key]!.test(name))
      ?? name.toUpperCase().match(/[A-Z]+/g)?.find(word => Object.hasOwn(regions, word))
  const region = code && regionNames.of(code)
  const protocol = summary(node.type).toUpperCase()
  const label = name.replace(flag, '').trim() || region || name
  const search = [name, code, region, protocol].join(' ').toLowerCase()
  return { index, label, code, region, protocol, search, ms: node.ms }
}

function NodeLabel({ node }: { node: ReturnType<typeof describeNode> }) {
  const { label, code, region, protocol, ms } = node
  return <>
    <span className="vpn-region" aria-hidden="true">{region ? code :
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6">{modes.inherit.icon}</svg>}
    </span>
    <span className="vpn-node-name">
      <bdi title={label}>{label}</bdi>
      <small>{region || '地区未知'} · <bdi>{protocol}</bdi></small>
    </span>
    <span className="vpn-time" data-state={ms === undefined ? undefined : ms < 0 ? 'error' : 'ok'}>
      {ms === undefined ? '未测' : ms < 0 ? '失败' : ms + ' ms'}
    </span>
  </>
}

function NodePicker({ nodes, selected, disabled, onSelect }: {
  nodes: VpnView['nodes']; selected: number; disabled: boolean; onSelect: (index: number) => void
}) {
  const listId = useDshcId('vpn-nodes')
  const trigger = useRef<HTMLButtonElement | null>(null)
  const menu = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [cursor, setCursor] = useState(0)
  const entries = useMemo(() => nodes.map(describeNode), [nodes])
  const words = query.trim().toLowerCase().split(/\s+/)
  const matches = entries.filter(node => words.every(word => node.search.includes(word)))
  const current = entries[selected]
  const active = matches[cursor]
  const activeId = active && listId + '-' + active.index

  function expand() {
    setQuery('')
    setCursor(current ? selected : 0)
    setOpen(true)
  }
  function close(index?: number) {
    if (index !== undefined && index !== selected) onSelect(index)
    setOpen(false)
    trigger.current?.focus({ preventScroll: true })
  }

  useEffect(() => {
    const popup = menu.current
    const button = trigger.current
    if (!open || !popup || !button) return
    popup.scrollIntoView({ block: 'nearest' })
    const dismiss = (event: Event) => {
      const path = event.composedPath()
      if (!path.includes(popup) && !path.includes(button)) setOpen(false)
    }
    document.addEventListener('pointerdown', dismiss, true)
    document.addEventListener('focusin', dismiss, true)
    return () => {
      document.removeEventListener('pointerdown', dismiss, true)
      document.removeEventListener('focusin', dismiss, true)
    }
  }, [open])
  useEffect(() => {
    if (open && activeId) menu.current?.querySelector('[data-active="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, activeId])

  return <div className="vpn-picker">
    <button className="vpn-node vpn-trigger" ref={trigger} type="button" role="combobox" aria-label="代理节点"
      aria-expanded={open} aria-controls={open ? listId : undefined} aria-describedby={listId + '-value'}
      disabled={disabled} onClick={() => open ? close() : expand()}
      onKeyDown={event => {
        if (open && event.key === 'Escape') { event.stopPropagation(); close() }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') { event.preventDefault(); expand() }
      }}>
      <span id={listId + '-value'} className="vpn-node-value">{current ? <NodeLabel node={current}/> : '请选择节点'}</span>
      <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
        <path d="m3 6 5 5 5-5"/>
      </svg>
    </button>
    {open && <div className="vpn-menu" ref={menu}>
      <div className="vpn-search">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true">
          <circle cx="10" cy="10" r="7"/><path d="m15 15 6 6"/>
        </svg>
        <input autoFocus={!window.matchMedia('(pointer: coarse)').matches} type="search"
          placeholder="搜索地区、名称或协议" aria-label="搜索节点"
          autoComplete="off" spellCheck={false} aria-controls={listId} aria-activedescendant={activeId}
          value={query} onChange={event => { setQuery(event.currentTarget.value); setCursor(0) }}
          onKeyDown={event => {
            if ((event as KeyboardEvent & { nativeEvent?: KeyboardEvent }).nativeEvent?.isComposing) return
            const { key } = event
            if (key === 'Escape') { event.preventDefault(); event.stopPropagation(); close() }
            if (key === 'Enter' && active) { event.preventDefault(); close(active.index) }
            const moves: Record<string, number> = { ArrowDown: 1, ArrowUp: -1, PageDown: 5, PageUp: -5 }
            if (matches.length && moves[key]) {
              event.preventDefault()
              setCursor(Math.max(0, Math.min(matches.length - 1, cursor + moves[key])))
            }
          }}/>
        <small role="status">{matches.length} / {nodes.length}</small>
      </div>
      <div id={listId} role="listbox" aria-label="节点列表" className="vpn-list dshc-scroll" tabIndex={-1}>
        {matches.map(node => <div key={node.index} id={listId + '-' + node.index} role="option"
          className="vpn-node" aria-selected={node.index === selected} data-active={node === active}
          onClick={() => close(node.index)}>
          <NodeLabel node={node}/>
          <span className="vpn-tick" aria-hidden="true">{node.index === selected && '✓'}</span>
        </div>)}
      </div>
      {!matches.length && <p role="status">未找到匹配的节点</p>}
    </div>}
  </div>
}

function SiteResults({ checks, testing }: { checks?: VpnCheck[]; testing: boolean }) {
  const panel = useRef<HTMLElement | null>(null)
  const wasTesting = useRef(false)
  useEffect(() => {
    // 仅在本页发起的测试完成后滚到结果，首次读取和切换模式不移动页面。
    if (wasTesting.current && checks) panel.current?.scrollIntoView({ block: 'nearest' })
    wasTesting.current = testing
  }, [testing, checks])

  return <section ref={panel} className="dshc-glass dshc-glass--2 vpn-panel" aria-label="官网连通性">
    <div className="vpn-row">
      <h2>站点连通性</h2>
      <small>匿名测试 · HTTPS 延迟</small>
    </div>
    <div className="vpn-sites" aria-live="polite" aria-busy={testing}>
      {(Object.keys(sites) as VpnSite[]).map(site => {
        const check = checks?.find(item => item.site === site)
        const detail = check && summary(check.detail)
        return <section key={site} className="vpn-site" aria-label={sites[site]} title={detail}>
          <span className="vpn-mark" data-site={site} aria-hidden="true">
            {site === 'bilibili' ? <BrandIcon brand="bilibili" size={22}/> :
              <svg width="21" height="21" viewBox="0 0 24 24" fill="currentColor">{siteIcons[site]}</svg>}
          </span>
          <h3>{sites[site]}</h3>
          <span className="vpn-time" data-state={check?.state}>
            {testing ? '测试中…' : check ? <>
              <span className={check.state === 'ok' && check.ms >= 0 ? 'dshc-sr-only' : undefined}>{results[check.state]}</span>
              <bdi className="dshc-sr-only">{detail}</bdi>
              {check.ms >= 0 && <span>{check.ms} ms</span>}
            </> : checks ? '未返回结果' : '未测试'}
          </span>
        </section>
      })}
    </div>
  </section>
}

function optionReason(view: VpnView, key: Option) {
  const reason = key === 'tun' ? view.tunReason : key === 'system' ? view.systemReason : undefined
  if (reason?.trim()) return summary(reason)
  if (view.core === 'unsupported' || typeof view[key] !== 'boolean') return '当前环境不支持'
  return ''
}

function ConfirmDialog({ action, onCancel, onConfirm }: {
  action: 'tun' | 'system' | 'replace'; onCancel: () => void; onConfirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement | null>(null)
  const title = useDshcId('vpn-confirm')
  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    const element = dialog.current!
    element.addEventListener('cancel', onCancel)
    return () => element.removeEventListener('cancel', onCancel)
  }, [onCancel])
  return <dialog ref={dialog} aria-labelledby={title} aria-describedby={title + '-body'}
    className="dshc-glass dshc-glass--3 vpn-confirm">
    <h2 id={title}>{action === 'replace' ? '更换当前订阅？' : '开启' + options[action] + '？'}</h2>
    <p id={title + '-body'}>{action === 'replace' ? '导入会替换现有订阅和节点，新配置将立即生效。'
      : action === 'system'
      ? '应用后，除网页生图外，插件的网页浏览、阅读与资讯也将使用代理。'
      : '试连或应用时，隔离 TUN 在独立网络空间内创建虚拟网卡，只接管插件流量。'}
      不修改宿主系统或其他 NAS 服务。</p>
    <div className="vpn-buttons">
      <Button onClick={onCancel}>取消</Button>
      <Button variant="primary" onClick={onConfirm}>{action === 'replace' ? '确认更换' : '确认开启'}</Button>
    </div>
  </dialog>
}

export function VpnSettingsPage({ transport }: { transport: AnyTransport }) {
  const [view, setView] = useState<VpnView | undefined>(undefined)
  const [mode, setMode] = useState<VpnMode>('inherit')
  const [selected, setSelected] = useState(0)
  const [draft, setDraft] = useState<Partial<Flags>>({})
  const [permission, setPermission] = useState<'tun' | 'system' | undefined>(undefined)
  const [replacing, setReplacing] = useState(false)
  const [pendingImport, setPendingImport] = useState<ImportSource | undefined>(undefined)
  const [checks, setChecks] = useState<VpnCheck[] | undefined>(undefined)
  const [busy, setBusy] = useState<Request['op'] | undefined>(undefined)
  const [polling, setPolling] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [confirming, setConfirming] = useState(false)
  const sequence = useRef(0)
  const group = useDshcId('vpn-mode')
  const picker = useRef<HTMLInputElement | null>(null)
  const proxy = useRef<HTMLInputElement | null>(null)
  const subscription = useRef<HTMLInputElement | null>(null)
  const [proxyState, setProxyState] = useState<ReturnType<typeof addressState>>('empty')
  const [urlState, setUrlState] = useState<ReturnType<typeof addressState>>('empty')

  // 敏感值仅保留在密码框中。测试后仍可应用同一地址，保存或离开模式时清空。
  function resetInputs() {
    if (proxy.current) proxy.current.value = ''
    if (subscription.current) subscription.current.value = ''
    setProxyState('empty')
    setUrlState('empty')
  }

  const request = useCallback(async (command: Request, poll = false) => {
    const id = ++sequence.current
    const { op } = command
    setBusy(op)
    setError('')
    if (!poll) {
      setNotice('')
      setConfirming(false)
      setPermission(undefined)
    }
    if (op === 'test') setChecks(undefined)
    try {
      let payload
      if (command.op === 'import' && command.source === 'file') {
        const { file, version } = command
        if (!/\.(ya?ml|json)$/i.test(file.name) || !file.size || file.size > fileLimit) {
          setError('请选择非空的 YAML 或 JSON 文件，大小不超过 1 MiB。')
          return
        }
        const value = await file.text()
        if (id !== sequence.current) return
        if (!value.trim()) {
          setError('文件内容为空，请重新选择。')
          return
        }
        payload = { op, version, source: 'file', value, ...(command.confirm && { confirm: true }) }
      } else {
        payload = command
      }
      const reply = await call<ExtensionReply>(transport, 'extensions', { action: 'vpn', ...payload })
      if (id !== sequence.current) return
      if (!reply.ok || !reply.vpn) {
        setError(!reply.ok && reply.reason ? summary(reply.reason) : '未收到网络设置，请重新读取。')
        return
      }
      const next = reply.vpn
      setView(next)
      setPolling(!!next.measuring || next.phase === 'installing' || next.phase === 'starting'
        || (op === 'install' && next.core === 'missing' && next.phase === 'idle'))

      // 仅首次读取、主动重读、应用或清除才能覆盖编辑中的选择。
      if ((op === 'view' && !poll) || op === 'apply' || op === 'clear') {
        setMode(next.mode)
        setSelected(next.selected)
        setDraft({})
        setReplacing(false)
        resetInputs()
      }
      if (op === 'import' || op === 'refresh') {
        setSelected(next.selected)
        setReplacing(false)
        resetInputs()
        if (next.mode === 'mihomo' && next.phase === 'running') {
          setNotice(op === 'import' ? '新配置已导入并生效。' : '订阅已更新并生效。')
        } else if (!next.message) setNotice(op === 'import' ? '已导入节点配置。' : '订阅已更新。')
      }
      if (op === 'apply') setNotice('已应用所选连接方式。')
      if (op === 'clear') setNotice('已清除代理、节点和订阅，恢复跟随既有网络。')
      if (op === 'test') setChecks(next.checks ?? [])
      else if (!poll && op !== 'apply' && op !== 'measure') setChecks(next.checks)
    } catch (cause) {
      if (id !== sequence.current) return
      if (cause instanceof PanelApiError && cause.code === 'CONFLICT_REVISION') {
        setError('设置已在别处更改，请重新读取后再操作。')
      } else {
        setError('无法确认操作结果，请重新读取网络设置。')
      }
    } finally {
      if (id === sequence.current) setBusy(undefined)
    }
  }, [transport])

  useEffect(() => {
    setView(undefined)
    setPolling(false)
    resetInputs()
    void request({ op: 'view' })
    return () => { sequence.current++ }
  }, [request])

  useEffect(() => {
    if (!polling || busy || error) return
    const timer = window.setTimeout(() => void request({ op: 'view' }, true), 1500)
    return () => window.clearTimeout(timer)
  }, [polling, busy, error, request, view])

  const problem = error && <div className="vpn-row vpn-error">
    <p role="alert">{error}</p>
    <Button size="sm" disabled={!!busy} onClick={() => void request({ op: 'view' }, polling)}>重新读取</Button>
  </div>
  if (!view) return <div className="dshc-vpn">
    <div className="dshc-glass dshc-glass--2 vpn-panel">{problem || <p role="status">正在读取网络设置…</p>}</div>
  </div>

  const measuring = busy === 'measure' || !!view.measuring
  const locked = !!busy || polling
  const editingBlocked = locked && !(view.measuring && (!busy || busy === 'view'))
  const activeCore = view.mode === 'mihomo' || view.phase === 'running' || view.phase === 'starting'
  const hasSource = view.subscription || view.nodes.length > 0
  const showSource = !hasSource || replacing
  const reasons = { auto: optionReason(view, 'auto'), tun: optionReason(view, 'tun'), system: optionReason(view, 'system') }
  const optionHints = {
    auto: '仅在节点不可用时择优切换',
    tun: '只接管插件流量，使用独立网络空间',
    system: '额外覆盖插件的网页浏览、阅读与资讯',
  }
  const keys = Object.keys(options) as Option[]
  const enabled = (key: Option) => !reasons[key] && (draft[key] ?? (view.mode === 'mihomo' && !!view[key]))
  const flags = mode === 'mihomo' ? { auto: enabled('auto'), tun: enabled('tun'), system: enabled('system') } : defaults
  const incomplete = (mode === 'custom' && (proxyState === 'invalid' || (!view.custom && proxyState === 'empty')))
    || (mode === 'mihomo' && (view.core !== 'installed' || !view.nodes[selected]))
  const changed = mode !== view.mode || (mode === 'mihomo' && (selected !== view.selected
    || keys.some(key => flags[key] !== !!view[key])))
    || (mode === 'custom' && proxyState !== 'empty')
  const descriptions = {
    inherit: view.inherited ? '沿用现有代理' : '沿用现有网络配置',
    direct: '不使用代理',
    custom: 'HTTP / HTTPS',
    mihomo: 'Mihomo · ' + coreStatus(view),
  }
  const activeNode = view.mode === 'mihomo' ? view.nodes[view.selected] : undefined
  const nodeName = activeNode && describeNode(activeNode, view.selected).label
  const stopping = activeCore && (mode === 'direct' || mode === 'inherit')
  const hint = stopping ? '应用后将停止内置核心，并关闭当前生图浏览器。'
    : mode === 'mihomo' && view.core === 'unsupported' ? '当前平台无法使用内置核心。'
    : incomplete ? '完成配置后即可测试或应用。'
    : changed ? '有未应用的更改 · 应用将关闭当前生图浏览器' : '应用将关闭当前生图浏览器'
  const progress = measuring ? '节点测速中，可继续编辑。' : busy === 'test' ? '正在测试所选网络…'
    : busy === 'import' ? '正在导入节点配置…' : ''

  function edit() {
    setNotice('')
    if (!polling) setError('')
    setConfirming(false)
    setChecks(undefined)
  }
  function toggle(key: Option, checked: boolean) {
    edit()
    setPermission(undefined)
    setDraft(previous => ({ ...previous, [key]: checked }))
  }
  function send(change: Change) {
    if (!view || locked) return
    void request({ ...change, version: view.version })
  }
  function connect(op: 'apply' | 'test') {
    const address = mode === 'custom' ? proxy.current?.value.trim() : ''
    const connection = { mode, selected, ...(address ? { proxy: address } : {}) }
    if (op === 'test') return send({ op, ...connection, ...(flags.tun && { tun: true }) })
    const confirmed = (flags.tun && draft.tun) || (flags.system && draft.system)
    send({ op, ...connection, ...flags, ...(confirmed ? { confirm: true } : {}) })
  }
  function importSource(source: ImportSource, confirmed = false) {
    if (activeCore && !confirmed) {
      setPendingImport(source)
      return
    }
    setPendingImport(undefined)
    const confirm = confirmed ? { confirm: true as const } : {}
    if (source.source === 'file') return send({ op: 'import', ...source, ...confirm })
    const value = subscription.current?.value.trim()
    if (value) send({ op: 'import', source: 'url', value, ...confirm })
  }

  return <section className="dshc-vpn" aria-label="VPN 与代理">
    <section className="dshc-glass dshc-glass--2 vpn-panel" aria-label="连接方式">
      <div className="vpn-row">
        <div className="vpn-copy">
          <h2>连接方式</h2>
          <p>默认仅网页生图，其他 NAS 服务不变。</p>
        </div>
        <span className="vpn-badge vpn-current" role="status">
          当前 · {modes[view.mode].label}{nodeName && <bdi title={nodeName}>/ {nodeName}</bdi>}
        </span>
      </div>
      <div className="vpn-modes" role="radiogroup" aria-label="连接方式">
        {(Object.keys(modes) as VpnMode[]).map(key => <label key={key} className="vpn-mode" data-selected={mode === key}>
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">{modes[key].icon}</svg>
          <strong>{modes[key].label}</strong>
          <small>{descriptions[key]}</small>
          <input type="radio" name={group} value={key} checked={mode === key} disabled={editingBlocked}
            onChange={() => { edit(); resetInputs(); setReplacing(false); setMode(key) }}/>
        </label>)}
      </div>

      {(mode === 'custom' || mode === 'mihomo') && typeof window !== 'undefined' &&
        window.location.protocol === 'http:' && !window.isSecureContext &&
        <p className="vpn-hint">当前面板使用明文 HTTP。建议通过 HTTPS 或 localhost 打开面板，再导入配置或填写凭据。</p>}
      {mode === 'custom' && <Field label="HTTP(S) 代理地址"
        hint={(view.custom ? '已保存地址，留空即可沿用。' : '') + '支持用户名和密码认证，已保存的凭据不会回显。'}
        error={proxyState === 'invalid' ? '请输入有效的 HTTP 或 HTTPS 代理地址，不含路径或查询参数。' : undefined}>
        {({ inputId, describedBy }) => <input id={inputId} aria-describedby={describedBy} className="dshc-input"
          ref={proxy} type="password" autoComplete="new-password" spellCheck={false} disabled={editingBlocked}
          placeholder={view.custom ? '留空沿用已保存地址' : 'http://proxy.example.com:8080'}
          onChange={event => { edit(); setProxyState(addressState(event.currentTarget.value, 'proxy')) }}/>}
      </Field>}

      {mode === 'mihomo' && <div className="vpn-core">
        <div className="vpn-row vpn-core-head">
          <div className="vpn-copy">
            <h3>Mihomo 核心 {view.coreVersion} · {coreStatus(view)}</h3>
            {view.core !== 'unsupported' && <small>{hasSource
              ? (view.subscription ? '订阅' : '本地配置') + ' · ' + view.nodes.length + ' 个节点'
                + (view.skipped > 0 ? '，已跳过 ' + view.skipped + ' 个' : '')
              : '插件不自带节点，请导入文件或订阅链接。'}</small>}
          </div>
          <div className="vpn-buttons">
            {view.core === 'missing' && <Button size="sm" disabled={locked} loading={busy === 'install'} onClick={() => send({ op: 'install' })}>
              {view.phase === 'installing' ? '正在安装…' : '安装核心'}
            </Button>}
            {view.core !== 'unsupported' && hasSource && <>
              {view.subscription && <Button size="sm" disabled={locked} loading={busy === 'refresh'}
                onClick={() => send({ op: 'refresh' })}>更新订阅</Button>}
              <Button size="sm" disabled={locked} aria-expanded={replacing}
                onClick={() => { resetInputs(); setReplacing(!replacing); setConfirming(false) }}>
                {replacing ? '收起' : '更换'}
              </Button>
            </>}
          </div>
        </div>
        {view.core !== 'unsupported' && <>
          {showSource && <div className="vpn-sources">
            <input ref={picker} type="file" hidden aria-label="节点配置文件" accept=".yaml,.yml,.json" disabled={locked}
              onChange={event => {
                const file = event.currentTarget.files?.[0]
                event.currentTarget.value = ''
                if (file) importSource({ source: 'file', file })
              }}/>
            <Button disabled={locked} onClick={() => picker.current?.click()}>导入文件</Button>
            <div className="vpn-source">
              <input ref={subscription} className="dshc-input" type="password" aria-label="HTTPS 订阅链接"
                autoComplete="new-password" spellCheck={false} placeholder="HTTPS 订阅链接" disabled={editingBlocked}
                onChange={event => {
                  if (!polling) setError('')
                  setNotice('')
                  setConfirming(false)
                  setUrlState(addressState(event.currentTarget.value, 'subscription'))
                }}/>
              <Button disabled={locked || urlState !== 'valid'}
                onClick={() => importSource({ source: 'url' })}>导入订阅</Button>
            </div>
            <small>YAML / JSON，最大 1 MiB{hasSource && ' · 导入将替换现有配置'}{activeCore && '，立即生效'}</small>
            {urlState === 'invalid' && <p role="alert">请输入完整的 HTTPS 订阅链接。仅支持标准端口，网址中不能含用户名或密码。</p>}
          </div>}
          {view.nodes.length > 0 && <div className="vpn-nodes">
            <NodePicker nodes={view.nodes} selected={selected} disabled={editingBlocked}
              onSelect={index => { edit(); setSelected(index) }}/>
            <Button className="vpn-measure" disabled={locked || incomplete} loading={measuring}
              onClick={() => send({ op: 'measure', selected })}>
              {!measuring && <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
                <path d="M4 18a10 10 0 1 1 16 0M12 14l5-6"/><circle cx="12" cy="14" r="1.5"/>
              </svg>}
              {measuring ? '测速中…' : '节点测速'}
            </Button>
          </div>}
        </>}
        <div className="vpn-options">
          {keys.map(key => <label className="vpn-option" key={key}>
            <strong>{options[key]}</strong>
            <input type="checkbox" role="switch" aria-label={options[key]} aria-describedby={group + '-' + key}
              checked={flags[key]} disabled={editingBlocked || !!reasons[key]}
              onChange={event => {
                if (key !== 'auto' && event.currentTarget.checked) setPermission(key)
                else toggle(key, event.currentTarget.checked)
              }}/>
            <small id={group + '-' + key}>{reasons[key] || optionHints[key]}</small>
          </label>)}
        </div>
      </div>}

      {view.message && (view.phase === 'failed' || (!notice && (view.phase !== 'idle' || (mode === 'mihomo' && !checks))))
        && <p role={view.phase === 'failed' ? 'alert' : 'status'}>{summary(view.message)}</p>}
      {problem}
      <div className="vpn-row vpn-actions">
        <p role="status">{progress || notice || hint}</p>
        <div className="vpn-buttons">
          <Button disabled={locked || incomplete} loading={busy === 'test'} onClick={() => connect('test')}>测试连接</Button>
          <Button variant="primary" disabled={locked || incomplete} loading={busy === 'apply'} onClick={() => connect('apply')}>应用设置</Button>
        </div>
      </div>
    </section>

    <SiteResults checks={checks} testing={busy === 'test'}/>
    {permission && !reasons[permission] && <ConfirmDialog action={permission}
      onCancel={() => setPermission(undefined)} onConfirm={() => toggle(permission, true)}/>}
    {pendingImport && <ConfirmDialog action="replace"
      onCancel={() => setPendingImport(undefined)} onConfirm={() => importSource(pendingImport, true)}/>}

    <div className="vpn-row vpn-reset">
      {confirming ? <>
        <p role="alert">将关闭生图浏览器，清除代理、节点和订阅，并恢复跟随既有网络。此操作无法撤销。</p>
        <div className="vpn-buttons">
          <Button onClick={() => setConfirming(false)}>取消</Button>
          <Button variant="danger" onClick={() => send({ op: 'clear', confirm: true })}>确认清除</Button>
        </div>
      </> : <>
        <p>代理凭据和订阅链接不会回显。</p>
        <Button variant="ghost" size="sm" disabled={locked} loading={busy === 'clear'} onClick={() => setConfirming(true)}>清除网络配置</Button>
      </>}
    </div>
  </section>
}
