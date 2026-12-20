import { useCallback, useEffect, useRef, useState } from 'react'
import { languageGroups, type LanguageChange, type LanguageLevel, type LanguageMonitor, type LanguageRow } from '../../../src/contracts/providers/language-learning.ts'
import { Button, Notice, Segmented } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'

const groups = { owner: '主人交流', people: '熟人与群聊', books: '小说与漫画', screen: '动漫与影视' }
const states = { observing: '观察中', growing: '加深中', steady: '保持中', fading: '淡出中' }
const modes = { speech: '口语', writing: '写作' }
const labels = { intensity: ['轻微', '自然', '明显'], speed: ['较慢', '标准', '较快'] }
const date = (ms?: number) => ms ? new Date(ms).toLocaleDateString('zh-CN', { month: 'short', day: 'numeric' }) : '暂无'

function SourceRow({ source: s, apply }: { source: LanguageRow; apply: (action: LanguageChange) => void }) {
  const [expanded, setExpanded] = useState(false)
  const speech = s.habits.filter(h => h.mode === 'speech').length
  const writing = s.habits.length - speech
  const work = ['book', 'comic', 'video'].includes(s.kind)
  return (
    <li>
      <div className="dshc-language__summary">
        <strong>{s.label}</strong>
        <p>{states[s.status]} · 接触 {s.days} 天{speech ? ' · 口语 ' + speech : ''}{writing ? ' · 写作 ' + writing : ''}</p>
      </div>
      <div className="dshc-quick__actions">
        <progress aria-label={s.label + '影响指数'} value={s.index} max={100} />
        <strong>{s.index}</strong>
        <Button variant="ghost" size="sm" aria-expanded={expanded} aria-label={s.label + '详情'}
          onClick={() => setExpanded(!expanded)}>{expanded ? '收起' : '详情'}</Button>
      </div>
      {expanded ? <div className="dshc-language__detail">
        <p>最近接触 {date(s.lastAt)} · 最近加深 {date(s.lastGain)} · 最近采用 {date(s.lastUse)}</p>
        <p>近 7 天指数　{s.trend.join(' → ')}{s.fadeDays !== undefined ? ' · 预计 ' + s.fadeDays + ' 天后淡出' : ''}</p>
        {s.habits.map(h => <div key={h.id} className="dshc-quick__doctor-header">
          <span>{modes[h.mode]} · {h.label}</span>
          <div className="dshc-quick__actions">
            <Button size="sm" variant="ghost" onClick={() => apply({ action: 'reduce', source: s.id, habit: h.id })}>
              {h.reduced ? '恢复频率' : '少用一点'}</Button>
            <Button size="sm" variant="ghost" onClick={() => apply({ action: 'ban', source: s.id, habit: h.id })}>别再用</Button>
          </div>
        </div>)}
        <div className="dshc-quick__actions">
          {work ? <>
            <Button size="sm" onClick={() => apply({ action: 'hold', source: s.id })}>等更新 21 天</Button>
            {s.status !== 'fading' ? <Button size="sm" onClick={() => apply({ action: 'end', source: s.id })}>已结束</Button> : null}
          </> : null}
          <Button size="sm" variant="ghost" onClick={() => {
            if (window.confirm('忘掉这个来源的所有学习记录？已禁用的习惯会保留。')) apply({ action: 'forget', source: s.id })
          }}>忘掉这个来源</Button>
        </div>
      </div> : null}
    </li>
  )
}

export function LanguagePanel({ read, save }: {
  read: () => Promise<LanguageMonitor>; save: (action: LanguageChange) => Promise<LanguageMonitor>
}) {
  const [data, setData] = useState<LanguageMonitor | undefined>(undefined)
  const [fault, setFault] = useState(false)
  const [all, setAll] = useState(false)
  const [settings, setSettings] = useState(false)
  const [saving, setSaving] = useState(false)
  const seq = useRef(0)
  const writing = useRef(false)
  const request = useCallback(async (action?: LanguageChange) => {
    if (writing.current) return
    const id = ++seq.current
    if (action) { writing.current = true; setSaving(true) }
    try {
      const result = await (action ? save(action) : read())
      if (seq.current === id) { setData(result); setFault(false) }
    } catch {
      if (seq.current === id) { setFault(true); setData(undefined) }
    } finally {
      if (action) { writing.current = false; setSaving(false) }
    }
  }, [read, save])
  useEffect(() => {
    const refresh = () => { if (!document.hidden) void request() }
    refresh()
    const interval = window.setInterval(refresh, 60_000)
    document.addEventListener('visibilitychange', refresh)
    return () => { seq.current++; window.clearInterval(interval); document.removeEventListener('visibilitychange', refresh) }
  }, [request])
  const rows = data?.sources ?? []
  return (
    <section className="dshc-quick__doctor dshc-glass--2 dshc-language" aria-labelledby="dshc-influence" aria-busy={saving}>
      <div className="dshc-quick__doctor-header">
        <div>
          <h2 id="dshc-influence">语言影响</h2>
          <p>影响指数 0–100{data ? ' · 性格倾向 ' + data.inclination : ''}</p>
        </div>
        <div className="dshc-quick__actions">
          {rows.length > 3 ? <Button variant="ghost" aria-expanded={all} onClick={() => setAll(!all)}>
            {all ? '收起列表' : '查看全部（' + rows.length + '）'}</Button> : null}
          <Button onClick={() => setSettings(!settings)} aria-expanded={settings} disabled={!data}>学习设置</Button>
        </div>
      </div>
      {fault ? <Notice variant="inline" kind="warn">暂时无法读取或保存学习记录。<Button size="sm" onClick={() => void request()}>重试</Button></Notice> : null}
      <GuideDetail title="影响指数如何变化">各来源独立计算，主人交流的权重最高。接触越多，影响越深，停止接触后才会逐渐淡出。</GuideDetail>
      {settings && data ? <div className="dshc-language__detail">
        <div className="dshc-quick__grid">
          {languageGroups.map(group => <label key={group} className="dshc-quick__doctor-header">
            {groups[group]}
            <input type="checkbox" role="switch" disabled={saving} checked={data.settings.groups[group]}
              onChange={e => void request({ action: 'group', group, enabled: e.currentTarget.checked })} />
          </label>)}
        </div>
        {(['intensity', 'speed'] as const).map(key => {
          const label = key === 'intensity' ? '模仿强度' : '淡出速度'
          return <div key={key} className="dshc-quick__doctor-header">
            <span>{label}</span>
            <Segmented label={label} size="sm" as="radiogroup" loading={saving}
              options={labels[key].map((label, i) => ({ value: String(i + 1), label }))}
              value={String(data.settings[key])} onChange={v => void request({ action: key, value: Number(v) as LanguageLevel })} />
          </div>
        })}
        <div className="dshc-quick__actions">
          <Button variant="ghost" size="sm" disabled={saving} onClick={() => {
            if (window.confirm('清空当前角色与世界的学习记录？禁用项会保留，无法撤销。')) void request({ action: 'clear' })
          }}>清空学习记录</Button>
          {data.bans ? <Button variant="ghost" size="sm" disabled={saving} onClick={() => {
            if (window.confirm('允许重新学习所有已禁用的习惯？')) void request({ action: 'resetBans' })
          }}>重置禁用项（{data.bans}）</Button> : null}
        </div>
      </div> : null}
      {data ? rows.length ? <ul aria-label="影响来源">
        {(all ? rows : rows.slice(0, 3)).map(row => <SourceRow key={row.id} source={row} apply={action => void request(action)} />)}
      </ul> : <p>{Object.values(data.settings.groups).some(Boolean) ? '还在熟悉大家的说话方式。' : '所有学习来源均已暂停。'}</p>
        : !fault ? <p role="status">正在读取语言影响…</p> : null}
    </section>
  )
}
