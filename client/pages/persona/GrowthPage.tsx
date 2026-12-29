import { useEffect, useRef, useState } from 'react'
import { requestGrowth, type Adjustment, type GrowthAction, type GrowthReview, type GrowthTopic, type GrowthView } from '../../api/growth.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { Button, Icon, Notice, Panel, useDshcId } from '../../design-system/components/index.ts'
import { GrowthLibrary } from './GrowthLibrary.tsx'
import { BehaviorAdjustments, GrowthArchive } from './GrowthLearning.tsx'
import { GrowthTimeline } from './GrowthTimeline.tsx'
import { GrowthTasks } from './GrowthTasks.tsx'

const switches = [
  ['recognition', '形象识别'], ['search', '联网查找'], ['review', '每日复盘'], ['topics', '话题跟进'],
] as const
const kinds = {
  question: '提问', promise: '承诺', followup: '跟进', conversation: '未完对话',
} satisfies Record<Exclude<GrowthTopic['kind'], 'share'>, string>
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

type Controls = { busy: boolean; send: (action: GrowthAction) => Promise<boolean> }

function Reviews({ reviews, adjustments, busy, send }: Controls & { reviews: GrowthReview[]; adjustments: Adjustment[] | undefined }) {
  const [day, setDay] = useState('')
  const days = [...reviews].sort((a, b) => b.day.localeCompare(a.day))
  const review = days.find(item => item.day === day) ?? days[0]
  return <Panel variant="glass" title="每日复盘" icon={<Icon name="knowledge"/>} flush
    actions={review && <select aria-label="复盘日期" className="dshc-input" value={review.day}
      onChange={event => setDay(event.currentTarget.value)}>
      {days.map(item => <option key={item.day} value={item.day}>{item.day}</option>)}
    </select>}>
    {!review ? <p className="dshc-growth-empty">暂无复盘记录</p> : <article className="dshc-growth-review">
      <div className="dshc-growth-line">
        <small>{review.source === 'model' ? '模型复盘' : '规则复盘'} · {review.active ? '生效中' : '未生效'}</small>
        {review.active && <Button variant="ghost" size="sm" disabled={busy}
          onClick={() => void send({ action: 'dismissReview', day: review.day })}>停用这次复盘</Button>}
      </div>
      {review.summary && <p>{review.summary}</p>}
      {([['发现', review.findings], ['建议', review.guidance]] as const).map(([title, entries]) =>
        entries.length > 0 && <div key={title}>
          <strong>{title}</strong>
          <ul>{entries.map((text, index) => <li key={index}>{text}</li>)}</ul>
        </div>)}
    </article>}
    {adjustments && <BehaviorAdjustments items={adjustments} busy={busy}
      dismiss={id => void send({ action: 'dismissAdjustment', id })}/>}
  </Panel>
}

function TopicList({ topics, busy, send }: Controls & { topics: GrowthTopic[] }) {
  const open = topics.filter((item): item is GrowthTopic & { kind: keyof typeof kinds } =>
    item.status === 'open' && Object.hasOwn(kinds, item.kind))
  return <Panel variant="glass" title="未完成的话题与承诺" icon={<Icon name="memory"/>} flush subtitle={open.length + ' 条'}>
    {!open.length ? <p className="dshc-growth-empty">暂无未完成的话题或承诺</p> : <ul className="dshc-growth-topics">
      {open.map(topic => <li key={topic.id}>
        <div className="dshc-growth-line">
          <span className="dshc-growth-kind" data-kind={topic.kind}>{kinds[topic.kind]}</span>
          <small>记录于 {localTime.format(topic.createdAt)}</small>
        </div>
        <p>{topic.text}</p>
        <div className="dshc-growth-line">
          {topic.dueAt !== undefined && <small>到期 {localTime.format(topic.dueAt)}</small>}
          <div className="dshc-grow"/>
          <Button size="sm" variant="ghost" disabled={busy}
            onClick={() => void send({ action: 'dismiss', id: topic.id })}>忽略</Button>
          <Button size="sm" disabled={busy}
            onClick={() => void send({ action: 'done', id: topic.id })}>完成</Button>
        </div>
      </li>)}
    </ul>}
  </Panel>
}

export function GrowthPage({ transport }: { transport: AnyTransport }) {
  const [snapshot, setSnapshot] = useState<{ transport: AnyTransport; view: GrowthView } | null>(null)
  const view = snapshot?.transport === transport ? snapshot.view : null
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef<{ background: boolean } | null>(null)
  const root = useRef<HTMLElement | null>(null)
  const privacy = useDshcId('growth-privacy')

  // 写入串行。用户操作优先于定时读取，丢弃已被取代的旧回包。
  async function send(body: GrowthAction, background = false) {
    if (inFlight.current && (background || !inFlight.current.background)) return false
    const request = { background }
    inFlight.current = request
    if (!background) {
      if (body.action === 'view') setSnapshot(null)
      setBusy(true)
      setError('')
    }
    try {
      const next = await requestGrowth(transport, body)
      if (inFlight.current !== request) return false
      setSnapshot({ transport, view: next })
      return true
    } catch (err) {
      if (inFlight.current !== request) return false
      const denied = err instanceof PanelApiError && ['UNAUTHORIZED', 'FORBIDDEN_SCOPE', 'ROLE_TOO_LOW', 'CSRF_FAILED'].includes(err.code)
      const message = err instanceof Error ? err.message : ''
      const changed = /(?:角色|人设|世界|身份|权限|授权|会话)(?:已)?(?:切换|变|更换|过期|失效|撤销)|解绑|未绑定|未授权|无权|权限不足|仅(?:限|允许)?(?:授权)?主人|非主人|访客|群聊/u.test(message)
      if (denied || changed) {
        setSnapshot(null)
        setError(body.action === 'dismissAdjustment' ? '访问权限已变化，请重新读取。'
          : message.includes('角色已切换') ? '角色已切换，请重新读取。' : '权限已失效，请重新读取。')
      } else if (body.action === 'dismissAdjustment') {
        setSnapshot(null)
        setError('未能确认撤销结果，请重新读取后核对。')
      } else if (body.action === 'task' || body.action === 'taskSettings' || background) {
        setSnapshot(null)
        setError(background ? '任务更新中断，请重新读取。'
          : '任务状态可能已变化，请重新读取后核对操作结果。')
      } else {
        setError(message || '无法读取陪伴成长数据。')
      }
      return false
    } finally {
      if (inFlight.current === request) {
        inFlight.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    void send({ action: 'view' })
    return () => { inFlight.current = null }
  }, [transport])

  const hasTasks = view?.tasks !== undefined
  useEffect(() => {
    if (!hasTasks || error) return
    const refresh = () => {
      if (!document.hidden && !root.current?.querySelector('dialog[open], form')) void send({ action: 'view' }, true)
    }
    const timer = window.setInterval(refresh, 30_000)
    document.addEventListener('visibilitychange', refresh)
    return () => {
      window.clearInterval(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [transport, hasTasks, error])

  return <section ref={root} className="dshc-growth dshc-stack" aria-label="陪伴成长" aria-busy={busy}>
    {error && <Notice kind="danger">{error} <Button size="sm" disabled={busy}
      onClick={() => void send({ action: 'view' })}>重新读取</Button></Notice>}
    {!view && !error && <p role="status">正在读取陪伴成长…</p>}
    {view && <>
      <div className="dshc-growth-settings dshc-glass dshc-glass--1" role="group" aria-label="陪伴成长设置">
        <div className="dshc-growth-line">
          {switches.map(([key, label]) => <label key={key}>
            <input type="checkbox" role="switch" checked={view.settings[key]} disabled={busy}
              {...(key === 'search' ? { 'aria-describedby': privacy } : {})}
              onChange={event => void send({ action: 'settings', [key]: event.currentTarget.checked })}/>
            {label}
          </label>)}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send({ action: 'view' })}>刷新</Button>
        </div>
        <small id={privacy}><Icon name="security"/>联网查找只用公开的文字特征检索虚构角色，不向搜索引擎发送图片或聊天记录。</small>
      </div>
      {view.tasks && view.taskEnabled !== undefined && view.taskOffset !== undefined &&
        <GrowthTasks tasks={view.tasks} enabled={view.taskEnabled} offset={view.taskOffset} busy={busy} send={send}/>}
      <div className="dshc-growth-columns">
        <div className="dshc-growth-aside">
          {view.archive && <GrowthArchive archive={view.archive}/>}
          {view.settings.topics
            ? <GrowthTimeline events={view.recent ?? []}/>
            : <Panel variant="glass" title="最近交流与分享" icon={<Icon name="sharing"/>} flush>
                <p className="dshc-growth-empty">话题跟进已关闭</p>
              </Panel>}
        </div>
        <div className="dshc-growth-aside">
          <TopicList topics={view.topics} send={send} busy={busy}/>
          <Reviews reviews={view.reviews} adjustments={view.adjustments} send={send} busy={busy}/>
        </div>
      </div>
      <GrowthLibrary refs={view.refs} send={send} busy={busy}/>
    </>}
  </section>
}
