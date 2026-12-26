import { useEffect, useRef, useState } from 'react'
import { requestGrowth, type GrowthAction, type GrowthReview, type GrowthTopic, type GrowthView } from '../../api/growth.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { Button, Icon, Notice, Panel, useDshcId } from '../../design-system/components/index.ts'
import { GrowthLibrary } from './GrowthLibrary.tsx'

const switches = [
  ['recognition', '形象识别'], ['search', '联网查找'], ['review', '每日复盘'], ['topics', '话题跟进'],
] as const
const kinds = { question: '提问', promise: '承诺', share: '分享', followup: '跟进' }
const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })

type Controls = { busy: boolean; send: (action: GrowthAction) => Promise<boolean> }

function Reviews({ reviews, busy, send }: Controls & { reviews: GrowthReview[] }) {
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
  </Panel>
}

function TopicList({ topics, busy, send }: Controls & { topics: GrowthTopic[] }) {
  const open = topics.filter(item => item.status === 'open')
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
  const [view, setView] = useState<GrowthView | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const inFlight = useRef(false)
  const privacy = useDshcId('growth-privacy')

  // 每次操作都返回完整快照，串行提交，避免较早的回包覆盖后续操作。
  async function send(body: GrowthAction) {
    if (inFlight.current) return false
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      setView(await requestGrowth(transport, body))
      return true
    } catch (err) {
      setError(err instanceof Error ? err.message : '无法读取陪伴成长数据。')
      return false
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  useEffect(() => { void send({ action: 'view' }) }, [transport])

  return <section className="dshc-growth dshc-stack" aria-label="陪伴成长" aria-busy={busy}>
    {error && <Notice kind="danger">{error} <Button size="sm" disabled={busy}
      onClick={() => void send({ action: 'view' })}>重新读取</Button></Notice>}
    {!view && !error && <p role="status">正在读取陪伴成长…</p>}
    {view && <>
      <div className="dshc-growth-settings dshc-glass dshc-glass--1" role="group" aria-label="陪伴成长设置">
        <div className="dshc-growth-line">
          {switches.map(([key, label]) => <label key={key}>
            <input type="checkbox" role="switch" checked={view.settings[key]} disabled={busy}
              aria-describedby={key === 'search' ? privacy : undefined}
              onChange={event => void send({ action: 'settings', [key]: event.currentTarget.checked })}/>
            {label}
          </label>)}
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void send({ action: 'view' })}>刷新</Button>
        </div>
        <small id={privacy}><Icon name="security"/>遇到未知角色时，联网查找只用文字搜索公开角色的特征，不向搜索引擎发送图片。</small>
      </div>
      <GrowthLibrary refs={view.refs} send={send} busy={busy}/>
      <div className="dshc-growth-columns">
        <Reviews reviews={view.reviews} send={send} busy={busy}/>
        <TopicList topics={view.topics} send={send} busy={busy}/>
      </div>
    </>}
  </section>
}
