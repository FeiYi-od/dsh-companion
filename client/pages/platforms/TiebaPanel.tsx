import { useEffect, useState } from 'react'
import { call, type AnyTransport } from '../../api/transport.ts'
import { Button, Field, Input, Notice } from '../../design-system/components/index.ts'
import { ChannelSection, ChannelShell, ChannelStatus } from './ChannelPanelKit.tsx'

type Mode = 'read' | 'manual' | 'mentions'
interface State {
  mode: Mode; enabled: boolean; interval: number; saved: boolean; loggedIn: boolean; uid?: string; uname?: string
  lastError: string; lastPoll: number; nextPoll: number
}
interface Row {
  tid: string; pid: string; title: string; text: string; senderName: string; floor?: number; kind?: string
}
interface Result { items: Row[]; more?: boolean; title?: string; tid?: string }
interface View { path: '/forum' | '/posts' | '/recent'; value: string; page: number; result: Result }
const fallback: AnyTransport = { kind: 'http' }
const nameOfMode = { read: '只读', manual: '手动回帖', mentions: '由陪伴角色回复新提及' }
const line = { display: 'flex', alignItems: 'center', flexWrap: 'wrap' as const, gap: 'var(--dshc-s-3)' }

export function TiebaPanel({ transport = fallback, onChanged }: {
  transport: AnyTransport | undefined; onChanged: () => void
}) {
  const [state, setState] = useState<State | undefined>(undefined)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [note, setNote] = useState('')
  const [cookie, setCookie] = useState('')
  const [search, setSearch] = useState('')
  const [view, setView] = useState<View | undefined>(undefined)
  const [list, setList] = useState<View | undefined>(undefined)
  const [reply, setReply] = useState('')
  const [mode, setMode] = useState<Mode>('read')
  const [interval, setIntervalSeconds] = useState('300')
  const [enabled, setEnabled] = useState(true)
  const [confirm, setConfirm] = useState(false)
  const [approve, setApprove] = useState(false)

  async function api<T>(path: string, body?: object, query?: object): Promise<T> {
    const data = await call<T & { ok?: boolean; reason?: string }>(transport, 'tiebaProxy',
      { path, method: body ? 'POST' : 'GET', body, query })
    if (data.ok === false) throw new Error(data.reason || '贴吧请求失败')
    return data
  }
  function show(next: State) {
    setState(next)
    setMode(next.mode)
    setEnabled(next.enabled)
    setIntervalSeconds(String(next.interval))
    setApprove(false)
    setConfirm(false)
  }
  useEffect(() => {
    let mounted = true
    void api<State>('/state').then(value => { if (mounted) show(value) })
      .catch(() => { if (mounted) setError('无法读取贴吧状态，请核对主人会话和通道服务。') })
    return () => { mounted = false }
  }, [transport])
  async function run(task: () => Promise<void>) {
    if (busy) return
    setBusy(true)
    setNote('')
    setError('')
    try { await task() }
    catch (e) { setError(e instanceof Error ? e.message : '操作未完成，请重新检查通道') }
    finally { setBusy(false) }
  }
  function account(path: string, data?: object) {
    setCookie('')
    void run(async () => {
      const next = await api<State>(path, data)
      if (state?.uid !== next.uid || path === '/logout' || path === '/login/cookie') {
        setView(undefined)
        setList(undefined)
        setReply('')
      }
      show(next)
      onChanged()
      if (path === '/login/cookie') setNote('账号已验证，首次同步只展示历史通知。')
    })
  }
  function read(path: View['path'], value = '', page = 1) {
    setConfirm(false)
    setReply('')
    void run(async () => {
      const result = await api<Result>(path, undefined, { [path === '/forum' ? 'forum' : 'tid']: value, page })
      if (!Array.isArray(result.items)) throw new Error('本页数据不可用')
      const next = { path, value, page, result }
      setView(next)
      if (path !== '/posts') setList(next)
    })
  }
  const thread = view?.path === '/posts' ? view.value : undefined
  const accountName = state?.uname || state?.uid
  return (
    <ChannelShell>
      <ChannelSection title="百度贴吧" hint="未登录也可以按吧名浏览，或直接打开公开帖子。"
        actions={<Button size="sm" disabled={busy} onClick={() => account('/state')}>刷新状态</Button>}>
        <ChannelStatus tone={state?.loggedIn ? 'ok' : state?.saved ? 'warn' : 'idle'}
          text={state?.loggedIn ? String(accountName) + ' · ' + nameOfMode[state.mode] :
            state?.saved ? '等待验证账号' : state ? '访客阅读' : '等待通道响应'} />
        {error && <Notice kind="danger" variant="inline">{error}</Notice>}
        {note && <Notice kind="info" variant="inline">{note}</Notice>}
        {state?.lastError && <Notice kind="warn" variant="inline">{state.lastError}</Notice>}
        <form style={line} onSubmit={e => {
          e.preventDefault()
          const term = search.trim()
          const tid = /^(?:https:\/\/tieba\.baidu\.com\/p\/)?([1-9]\d{0,18})(?:[?#].*)?$/u.exec(term)?.[1]
          if (tid) read('/posts',tid)
          else read('/forum',term)
        }}>
          <Input style={{ flex: '1 1 14rem', minWidth: 0 }} aria-label="吧名、帖子编号或链接" placeholder="吧名、帖子编号或链接"
            value={search} onChange={e => setSearch(e.currentTarget.value.slice(0,256))} />
          <Button size="sm" type="submit" variant="primary" disabled={busy || !search.trim()}>打开</Button>
          {state?.loggedIn && <Button size="sm" disabled={busy} onClick={() => read('/recent')}>回复与提及</Button>}
        </form>
        {view && <>
          <div style={line}>
            {thread && list && <Button size="sm" disabled={busy} onClick={() => { setView(list); setConfirm(false); setReply('') }}>返回列表</Button>}
            <strong>{thread ? view.result.title || '帖子 ' + thread : view.path === '/forum' ? view.value + '吧' : '回复与提及'}</strong>
            {thread && <a href={'https://tieba.baidu.com/p/' + thread} target="_blank" rel="noreferrer">原帖 ↗</a>}
          </div>
          <div style={{maxHeight:'24rem',overflow:'auto',overflowWrap:'anywhere'}}>
            {!view.result.items.length && <p>暂无内容</p>}
            {view.result.items.map((row,i) => <article key={row.pid + '-' + i}
              style={{paddingBlock:'var(--dshc-s-3)', borderBottom:'1px solid var(--lg-border)'}}>
              <div style={line}>
                {thread ? <strong>{row.floor || i + 1} 楼</strong> :
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => read('/posts',row.tid)}>
                    {row.title?.slice(0,40) || (row.kind === 'mention' ? '@ 提及' : '查看原帖')}
                  </Button>}
                <small>{row.senderName}</small>
              </div>
              <p style={{whiteSpace:'pre-wrap'}}>{thread ? row.text : row.text.slice(0,140)}</p>
            </article>)}
          </div>
          {view.path !== '/recent' && <div style={line}>
            <Button size="sm" disabled={busy || view.page <= 1} onClick={() => read(view.path,view.value,view.page - 1)}>上一页</Button>
            第 {view.page} 页
            <Button size="sm" disabled={busy || !view.result.more || view.page >= 100} onClick={() => read(view.path,view.value,view.page + 1)}>下一页</Button>
          </div>}
          {thread && state?.loggedIn && state.mode !== 'read' && <>
            <Field label="公开回复" hint="回复将发布在主题帖内，所有人可见。">
              {({inputId}) => <textarea className="dshc-input" id={inputId} disabled={busy} value={reply}
                onChange={e => { setReply(e.currentTarget.value.slice(0,400)); setConfirm(false) }} />}
            </Field>
            {confirm && <p>将使用 {accountName} 回复主题 {thread}。请核对上面的内容。</p>}
            <Button disabled={busy || reply.trim().length < 4} variant={confirm ? 'danger' : 'secondary'}
              onClick={() => {
                if (!confirm) { setConfirm(true); return }
                setConfirm(false)
                void run(async () => {
                  await api('/send',{uid:state.uid, text:reply, conversation:'tieba:thread:' + thread, confirm:true})
                  setReply('')
                  setNote('贴吧已接收回复，请在原帖核对。')
                })
              }}>{confirm ? '确认公开发布' : '预览回复'}</Button>
          </>}
        </>}
      </ChannelSection>
      <ChannelSection title="账号与收件" hint="仅使用本人账号。请通过可信的 HTTPS 或本机面板操作，凭据仅保存到通道私有目录。">
        {state?.saved && <div style={line}>
          <Button size="sm" disabled={busy} onClick={() => account('/poll',{})}>同步通知</Button>
          <Button size="sm" disabled={busy} onClick={() => account('/logout',{})}>退出并清除本地账号</Button>
          <small>{state.lastPoll ? '最近同步 ' + new Date(state.lastPoll).toLocaleString() : '尚未同步'}</small>
        </div>}
        {!state?.loggedIn && <>
          <Field label="贴吧 Cookie" hint="填写本人 BDUSS，可附带 STOKEN。提交后清空输入框。">
            {({inputId}) => <Input type="password" id={inputId} autoComplete="off" value={cookie}
              disabled={busy} onChange={e => setCookie(e.currentTarget.value)} />}
          </Field>
          <Button size="sm" disabled={busy || !cookie.trim()} onClick={() => account('/login/cookie',{cookie})}>验证并登录</Button>
        </>}
        {state?.loggedIn && <>
          <div style={line}>
            <label><input type="checkbox" checked={enabled} onChange={e => setEnabled(e.currentTarget.checked)} /> 定时接收回复与提及</label>
            <label>间隔（秒） <input className="dshc-input" style={{width:'7rem'}} type="number" min={120} max={3600}
              value={interval} onChange={e => setIntervalSeconds(e.currentTarget.value)} /></label>
          </div>
          <select className="dshc-input" aria-label="贴吧回复模式" value={mode}
            onChange={e => { setMode(e.currentTarget.value as Mode); setApprove(false) }}>
            {(['read','manual','mentions'] as const).map(key => <option key={key} value={key}>{nameOfMode[key]}</option>)}
          </select>
          <small>首次同步只显示已有通知。两次回帖至少相隔 2 分钟，每 24 小时最多 5 次。</small>
          {mode === 'mentions' && state.mode !== mode && <label>
            <input type="checkbox" checked={approve} onChange={e => setApprove(e.currentTarget.checked)} />
            我允许陪伴角色处理新的 @ 提及，并以此账号在原帖公开回复。
          </label>}
          <Button variant="primary" size="sm" disabled={busy || (mode === 'mentions' && mode !== state.mode && !approve)}
            onClick={() => account('/config',{uid:state.uid, interval:Number(interval), enabled, mode, approve})}>保存收件设置</Button>
        </>}
      </ChannelSection>
    </ChannelShell>
  )
}
