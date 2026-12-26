import { useMemo, useState } from 'react'
import { GROWTH_CHANNELS, type GrowthRecent } from '../../api/growth.ts'
import { Button, Icon, Input, Panel } from '../../design-system/components/index.ts'

const sources = { user: '主人来信', assistant: '角色回复', share: '主动分享' } as const
const time = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const pageSize = 6

function localDay(at: number) {
  const date = new Date(at)
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-')
}

const initial = { platforms: [] as string[], source: '', day: '', keyword: '', page: 0 }

export function GrowthTimeline({ events }: { events: GrowthRecent[] }) {
  const [filters, setFilters] = useState(initial)
  const rows = useMemo(() => events.map(event => ({
    ...event, day: localDay(event.at),
    channel: event.platform ? GROWTH_CHANNELS[event.platform] ?? '未标注' : '未标注',
  })), [events])
  const platforms = [...new Set(rows.map(row => row.channel))]
  const days = [...new Set(rows.map(row => row.day))]
  const selected = filters.platforms.filter(value => platforms.includes(value))
  const day = days.includes(filters.day) ? filters.day : ''
  const query = filters.keyword.trim().normalize('NFKC').toLowerCase()
  const filtered = rows.filter(row =>
    (!selected.length || selected.includes(row.channel)) && (!day || row.day === day)
    && (!filters.source || row.role === filters.source) && row.text.normalize('NFKC').toLowerCase().includes(query))
  const pages = Math.ceil(filtered.length / pageSize)
  const page = Math.max(0, Math.min(filters.page, pages - 1))
  const visible = filtered.slice(page * pageSize, (page + 1) * pageSize)
  const active = !!(selected.length || day || filters.source || filters.keyword)
  const change = (patch: Partial<typeof initial>) => setFilters({ ...filters, page: 0, ...patch })

  return <Panel variant="glass" title="最近交流与分享" icon={<Icon name="sharing"/>} flush
    subtitle={<span aria-live="polite">{active ? filtered.length + ' / ' : ''}{rows.length} 条</span>}
    actions={active && <Button size="sm" variant="ghost" onClick={() => setFilters(initial)}>清除筛选</Button>}>
    {!rows.length ? <p className="dshc-growth-empty">暂无最近交流与分享</p> : <div className="dshc-growth-timeline">
      <div className="dshc-growth-filters">
        <Input type="search" aria-label="交流关键词" autoComplete="off" placeholder="搜索交流片段" maxLength={120}
          value={filters.keyword} onChange={event => change({ keyword: event.currentTarget.value })}/>
        <select className="dshc-input" aria-label="交流来源" value={filters.source}
          onChange={event => change({ source: event.currentTarget.value })}>
          <option value="">全部来源</option>
          {Object.entries(sources).map(([role, label]) => <option key={role} value={role}>{label}</option>)}
        </select>
        <select className="dshc-input" aria-label="交流日期" value={day}
          onChange={event => change({ day: event.currentTarget.value })}>
          <option value="">全部日期</option>
          {days.map(value => <option key={value} value={value}>{value}</option>)}
        </select>
      </div>
      <div className="dshc-growth-channels" role="group" aria-label="交流渠道（可多选）">
        <button type="button" aria-pressed={!selected.length} onClick={() => change({ platforms: [] })}>全部渠道</button>
        {platforms.map(channel => {
          const pressed = selected.includes(channel)
          return <button key={channel} type="button" aria-pressed={pressed}
            onClick={() => change({ platforms: pressed ? selected.filter(v => v !== channel) : [...selected, channel] })}>
            {channel}
          </button>
        })}
      </div>
      {!visible.length ? <p className="dshc-growth-empty">没有符合筛选条件的交流</p> :
        <ol className="dshc-growth-events" aria-label="交流时间线">
          {visible.map((row, index) => <li key={row.channel + ':' + row.role + ':' + row.id} data-role={row.role}>
            {visible[index - 1]?.day !== row.day && <strong className="dshc-growth-day">{row.day}</strong>}
            <div className="dshc-growth-event">
              <time dateTime={new Date(row.at).toISOString()}>{time.format(row.at)}</time>
              <strong>{sources[row.role]}</strong>
              <span>{row.channel}</span>
              <p>{row.text}</p>
            </div>
          </li>)}
        </ol>}
      {pages > 1 && <div className="dshc-growth-line">
        <Button size="sm" variant="ghost" disabled={!page} onClick={() => change({ page: page - 1 })}>较新</Button>
        <small aria-live="polite">第 {page + 1} / {pages} 页</small>
        <Button size="sm" variant="ghost" disabled={page + 1 >= pages} onClick={() => change({ page: page + 1 })}>较早</Button>
      </div>}
    </div>}
  </Panel>
}
