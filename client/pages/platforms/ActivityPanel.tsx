import { useCallback, useEffect, useRef, useState } from 'react'
import { call, type AnyTransport } from '../../api/transport.ts'
import { Button } from '../../design-system/components/index.ts'
import { Toggle } from './BilibiliPanel.tsx'
import { ChannelMetric, ChannelSection, ChannelShell, ChannelStatus } from './ChannelPanelKit.tsx'

import { DouyinReplyLogin } from './DouyinReplyLogin.tsx'

type Site = 'zhihu' | 'douyin'
type ReplyStatus = {
  enabled:boolean;last:string;bound?:boolean;matched?:boolean;receivedAt?:string;delivery?:string;upgradeRequired?:boolean
}
const outcomes:Record<string,string>={waiting:'待处理',accepted:'处理中',draft:'已生成回复',sent:'平台已确认发送',
  failed:'发送失败',uncertain:'已提交，结果待核对',inbound:'已收件'}
type Activity = { title: string; url: string; source: string; at: string }
type Mark = Activity & { kind: 'like' | 'save'; actor: 'agent' | 'owner' }
type Library = { history: Activity[]; marks: Mark[]; auto: boolean }
type RecordItem = { kind: string; who?: string; text: string; at: string; ok?: boolean; reason?: string }
const upgradeRejected = (item?: RecordItem) => item?.ok === false && /check=10509\b/u.test(item.reason ?? '')
type Account = { uid?: string; uname?: string; loggedIn: boolean; relay?: boolean }
type Config = Record<string, boolean>
type Stats = { today: { inbound: number; outbound: number; failed: number }; config: Config }
const tabs = ['浏览记录', '点赞', '收藏', '最近对话', '评论记录'] as const
type Tab = typeof tabs[number]
const controls = {
  zhihu: [['dmEnabled', '监听私信'], ['commentEnabled', '监听创作评论'], ['noticeEnabled', '接收通知']],
  douyin: [['dmEnabled', '监听私信'], ['groupEnabled', '接收群聊'], ['groupMentionOnly', '群聊仅在被提及时接收']],
} as const
function readExport(value: unknown, site: Site): RecordItem[] {
  if (!value || typeof value !== 'object') throw Error()
  const data = value as Record<string, unknown>
  if (data.site !== site || !Array.isArray(data.items) || data.items.length > 5000) throw Error()
  const kinds: Record<string, string> = { 浏览: 'history', 点赞: 'like', 收藏: 'favorite', 评论: 'comment' }
  return data.items.map(raw => {
    const item = raw as Record<string, unknown>
    if (!item || typeof item.kind !== 'string' || typeof item.at !== 'string' || !Number.isFinite(Date.parse(item.at))) throw Error()
    const kind = kinds[item.kind] ?? item.kind
    if (!['history', 'like', 'favorite', 'comment'].includes(kind)) throw Error()
    const text = item.text ?? item.title
    if (typeof text !== 'string' || !text.trim() || text.length > 2000) throw Error()
    return { kind, at: new Date(item.at).toISOString(), text: text.trim(), who: '本地导入' }
  }).sort((a,b) => b.at.localeCompare(a.at))
}

function date(value: string) {
  return Number.isFinite(Date.parse(value)) ? new Date(value).toLocaleString('zh-CN', {
    month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }) : ''
}

export function ActivityPanel({ site, transport, onChanged, login, accountKey }: {
  site: Site; transport: AnyTransport; onChanged?: () => void; login?: () => void; accountKey?: string
}) {
  const dy = site === 'douyin'
  const name = dy ? '抖音' : '知乎'
  const [tab, setTab] = useState<Tab>('浏览记录')
  const [limit, setLimit] = useState(8)
  const [account, setAccount] = useState<Account | undefined>(undefined)
  const [web,setWeb] = useState<ReplyStatus|undefined>(undefined)
  const [checking,setChecking] = useState(false)
  const [library, setLibrary] = useState<Library | undefined>(undefined)
  const [stats, setStats] = useState<Stats | undefined>(undefined)
  const [records, setRecords] = useState<RecordItem[] | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [imported, setImported] = useState<RecordItem[]>([])
  const fileRevision = useRef(0)
  const accountId = accountKey ?? account?.uid
  useEffect(() => {
    setImported([])
    return () => { fileRevision.current++ }
  }, [site, transport, accountId])
  async function importRecords(file: File) {
    const revision = ++fileRevision.current
    try {
      if (file.size > 2 * 1024 * 1024) throw Error()
      const rows = readExport(JSON.parse(await file.text()), site)
      if (revision !== fileRevision.current) return
      setImported(rows)
      setError('')
    } catch {
      if (revision === fileRevision.current) setError('无法读取记录，请检查平台、文件大小和示例格式。')
    }
  }
  const request = useRef(0)
  const route = dy ? 'douyinProxy' : 'zhihuProxy'
  const send = useCallback(async <T,>(path: string, body?: unknown) => {
    const result = await call<T & { ok?: boolean }>(transport, route, {
      method: body === undefined ? 'GET' : 'POST', path, ...(body === undefined ? {} : { body }),
    })
    if (!result || result.ok === false) throw Error()
    return result
  }, [transport, route])
  const refresh = useCallback(async () => {
    const revision = ++request.current
    const [local, status, counts, recent, official] = await Promise.all([
      send<Library>('/agent/activity').catch(() => undefined),
      dy ? send<Account>('/state').catch(() => undefined) : undefined,
      send<Stats>('/stats').catch(() => undefined),
      send<{ items: RecordItem[] }>('/recent').catch(() => undefined),
      dy ? send<ReplyStatus>('/agent/web').catch(()=>undefined) : undefined,
    ])
    if (revision !== request.current) return
    setLibrary(local?.history && local.marks ? local : undefined)
    setStats(counts?.today && counts.config ? counts : undefined)
    setAccount(status)
    setWeb(official)
    setRecords(Array.isArray(recent?.items) ? recent.items.slice().reverse() : undefined)
  }, [send, dy])
  useEffect(() => {
    setRecords(undefined)
    setAccount(undefined)
    void refresh()
    const timer = setInterval(() => { if (!document.hidden) void refresh() }, 30_000)
    return () => { clearInterval(timer); request.current++ }
  }, [refresh, accountKey])
  async function update(path: string, body: unknown) {
    if (busy) return
    setBusy(true)
    setError('')
    request.current++
    try {
      await send(path, body)
      await refresh()
      if (path === '/relay' || path === '/logout') onChanged?.()
    } catch { setError('保存失败，请刷新确认通道状态和当前账号。') }
    finally { setBusy(false) }
  }
  const change = (kind: string, enabled: boolean, url?: string) => void update('/agent/activity', { kind, enabled, url })
  const marks = library?.marks ?? []
  const viewed = library?.history ?? []
  const local = tab === '浏览记录' ? viewed : marks.filter(m =>
    (tab === '点赞' && m.kind === 'like') || (tab === '收藏' && m.kind === 'save'))
  const platform = [...(records ?? []), ...imported].filter(r => tab === '最近对话' ? ['dm', 'group'].includes(r.kind) :
    tab === '评论记录' ? r.kind === 'comment' : tab === '点赞' ? r.kind === 'like' :
      tab === '收藏' ? r.kind === 'favorite' : r.kind === 'history').sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
  const chat = tab === '最近对话' || tab === '评论记录'
  const latestDmSend = dy ? records?.find(r => r.kind === 'dm' && typeof r.ok === 'boolean') : undefined
  const saved = (url: string, kind: string) => marks.some(m => m.url === url && m.kind === kind)
  const content = <div className="dshc-activity" data-site={site}>
    {dy ? <ChannelSection title="抖音账号" hint={account?.loggedIn ? account.uname || '已登录' : '扫码后可使用私信与群聊'}
      actions={<Button variant="ghost" size="sm" onClick={() => void refresh()}>刷新</Button>}>
      <div className="dshc-activity__line">
        <ChannelStatus tone={account?.loggedIn ? 'ok' : 'idle'} text={account?.loggedIn ? '已登录' : account ? '未登录' : '通道不可达'} />
        {account?.loggedIn ? <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => { if (window.confirm('退出当前抖音账号？')) void update('/logout', {}) }}>退出账号</Button>
          : <Button size="sm" onClick={login}>扫码登录抖音</Button>}
      </div>
      {account?.loggedIn && <div className="dshc-activity__line">
        <div aria-live="polite">
          {web?.bound!==undefined&&<strong>{!web.bound?'尚未绑定主人':web.matched?'主人已绑定 · 私信身份已匹配':'主人已绑定 · 等待匹配私信'}</strong>}
          <small>私信回发 · {checking?'验证面板已打开':!web?'状态不可用':!web.enabled?'待验证':web.last==='check'?'请重新验证':
            web.last==='uncertain'?'回执待核对':web.last==='verified'?'官网已验证':'已配置，发送时核对'}</small>
          {web?.receivedAt&&<small>最近收件 {date(web.receivedAt)} · {outcomes[web.delivery??'']??'处理中'}
            {web.upgradeRequired?'（10509，旧通道要求升级）':''}</small>}
        </div>
        {!checking&&<Button variant="ghost" size="sm" disabled={busy} onClick={()=>setChecking(true)}>验证私信回发</Button>}
      </div>}
      {checking && <DouyinReplyLogin transport={transport} close={()=>{setChecking(false);void refresh()}} />}
    </ChannelSection> : null}
    <ChannelSection title="消息与互动" hint="由陪伴插件统一处理对话，开关保存后生效">
      {stats ? <div className="dshc-bili-metrics">
        <ChannelMetric label="今日收到" value={stats.today.inbound} />
        <ChannelMetric label="今日发出" value={stats.today.outbound} tone="accent" />
        <ChannelMetric label="发送失败" value={stats.today.failed} tone={stats.today.failed ? 'warn' : 'idle'} />
      </div> : <p className="dshc-read__meta">暂时无法读取通道配置。</p>}
      <div className="dshc-bili-grid">
        {dy ? <Toggle label="自动回复" checked={!!account?.relay} disabled={busy || !account?.loggedIn}
          hint="仅对当前登录的抖音账号生效" onChange={enabled => void update('/relay', { uid: account?.uid, enabled })} /> : null}
        {stats ? controls[site].map(([key, label]) => <Toggle key={key} label={label} checked={stats.config[key] === true}
          disabled={busy || typeof stats.config[key] !== 'boolean' || (key === 'groupMentionOnly' && !stats.config.groupEnabled)}
          {...(key === 'commentEnabled' ? { hint: '需要知乎官方通道权限' } : {})}
          onChange={enabled => void update('/config', { [key]: enabled })} />) : null}
        {library ? <Toggle label="按兴趣标记" checked={library.auto} disabled={busy}
          hint="读完感兴趣的内容后在本地点赞，有较完整摘要时一并收藏。不会操作平台账号。"
          onChange={enabled => change('auto', enabled)} /> : null}
      </div>
      {dy && account?.loggedIn && upgradeRejected(latestDmSend) ? (
        <p role="status" className="dshc-read__meta">最近一次私信回发被抖音拒绝（10509）。接入组件需要适配新版抖音聊天，已收到的私信可在「最近对话」查看。</p>
      ) : null}
      {error ? <p role="alert">{error}</p> : null}
    </ChannelSection>
    <ChannelSection title={name + '活动'} hint="角色记录与平台收发分开显示"
      actions={<Button size="sm" variant="ghost" onClick={() => void refresh()}>刷新记录</Button>}>
      <div className="dshc-activity__tabs" role="group" aria-label={name + '活动分类'}>
        {tabs.map(label => <button key={label} type="button" aria-pressed={tab === label}
          onClick={() => { setTab(label); setLimit(8) }}>{label}</button>)}
      </div>
      {!chat ? <div>
        <h5>{tab === '浏览记录' ? 'Agent 已读' : '本地' + tab} · {local.length}</h5>
        {!library ? <p className="dshc-read__meta">暂时无法读取角色记录。</p> : local.length === 0 ?
          <p className="dshc-read__meta">{tab === '浏览记录' ? '读完分享链接或日程内容后，记录会出现在这里。' : '暂时没有标记，可以在浏览记录中添加。'}</p> : null}
        {local.slice(0, limit).map(item => <div className="dshc-activity__line" key={item.url}>
          <div><a href={item.url} target="_blank" rel="noopener noreferrer">{item.title}</a>
            <small>{'actor' in item ? item.actor === 'agent' ? 'Agent 兴趣标记' : '手动标记' : item.source} · {date(item.at)}</small></div>
          <div className="dshc-activity__actions">{(['like','save'] as const).map(kind => {
            const on = saved(item.url, kind)
            const label = kind === 'save' ? '收藏' : '点赞'
            return <button key={kind} type="button" aria-pressed={on} disabled={busy}
              title={(on ? '取消' : '') + '本地' + label} onClick={() => change(kind, !on, item.url)}>{on ? '已' : ''}{label}</button>
          })}</div>
        </div>)}
      </div> : null}
      <h5>平台记录 · {chat ? '近期收发' : name + '账号'}</h5>
      {records === undefined && !platform.length ? <p className="dshc-read__meta">通道记录暂不可用。</p> : platform.length === 0 ?
        <p className="dshc-read__meta">{!chat || (dy && tab === '评论记录') ?
          '当前通道未提供账号的' + tab + '历史。' : '暂无近期' + (tab === '最近对话' ? '对话' : '评论') + '。'}</p> : null}
      {platform.slice(0, limit).map((item, i) => <div key={item.at + i} className="dshc-activity__line">
        <div><small>{item.ok === true ? '已发出' : dy && upgradeRejected(item) ? '未发出 · 抖音要求升级（10509）' : item.ok === false ? '发送失败' : item.who || '收到'} · {date(item.at)}
          {item.kind === 'group' ? ' · 群聊' : ''}</small>{item.text}</div>
      </div>)}
      {Math.max(platform.length, local.length) > limit ? <Button size="sm" variant="ghost" onClick={() => setLimit(n => n + 12)}>查看更多</Button> : null}
      <details className="dshc-activity__advanced">
        <summary>从本机导入平台记录{imported.length ? ' · ' + imported.length + ' 条' : ''}</summary>
        <p className="dshc-read__meta">可将导出内容整理为以下 JSON，支持浏览、点赞、收藏和评论。文件最多 2 MiB、5000 条。仅在此页展示，关闭后清除，不上传。</p>
        <code style={{ display: 'block', overflowWrap: 'anywhere', marginBottom: 8 }}>
          {JSON.stringify({ site, items: [{ kind: '收藏', text: '作品标题', at: '2026-01-01T10:00:00+08:00' }] })}
        </code>
        <input type="file" accept=".json,application/json" aria-label="导入平台记录" style={{ maxWidth: '100%' }}
          onChange={event => {
            const file = event.currentTarget.files?.[0]
            event.currentTarget.value = ''
            if (file) void importRecords(file)
          }} />
        {imported.length ? <Button size="sm" variant="ghost" onClick={() => { fileRevision.current++; setImported([]) }}>清除导入</Button> : null}
      </details>
    </ChannelSection>
  </div>
  return dy ? <ChannelShell>{content}</ChannelShell> : content
}
