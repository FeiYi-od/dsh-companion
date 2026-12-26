import { useMemo, useRef, useState } from 'react'
import { Button, Icon, Notice, Segmented, Slider } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { resolveLeisureWeights } from '../../../src/core/life/generation-settings.ts'
import { manualChapters, MAX_MANUAL_CHAPTERS, novelReadingMode } from '../../../src/core/life/novel-pace.ts'
import type { LifeBlock, LifeCalendarModel, LifeSchedulePreview, LifeScheduleSettings, PanelApi } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'
import { PageShell } from '../PageShell.tsx'
import { dayOf, pointOf, toRows, type ScheduleRow } from './calendar-rows.ts'

export interface LifeCalendarPageProps {
  readonly api?: PanelApi
  readonly engineState?: string
}

type Range = 'today' | 'week'

const noCalendar = (data: LifeCalendarModel) =>
  data.blocks.length === 0 && data.activities.length === 0 && data.now === undefined
    ? data.reason ?? '还没有日程或生活记录。'
    : undefined

const keepSettings = () => undefined
const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'UTC', month: 'long', day: 'numeric', weekday: 'short',
})

function dateLabel(date?: string) {
  if (date === undefined) return '日期待同步'
  const value = new Date(date + 'T12:00:00Z')
  return Number.isFinite(value.getTime()) ? dateFormat.format(value) : date
}

function nearbyDate(key: string, delta: number): string {
  const date = new Date(key + 'T12:00:00Z')
  date.setUTCDate(date.getUTCDate() + delta)
  return date.toISOString().slice(0, 10)
}

const timeOf = (iso?: string) => iso && iso.length >= 16 ? iso.slice(11, 16) : '—'

const REPLAN_TRIGGER_LABELS: Readonly<Record<NonNullable<LifeBlock['replanTrigger']>, string>> = {
  'owner-chat': '主人改期',
  'shared-link': '外链观看',
  disruption: '突发状况',
  whim: '突发奇想',
}

function ReplanTriggerIcon({ trigger }: { readonly trigger: NonNullable<LifeBlock['replanTrigger']> }) {
  const common = {
    viewBox: '0 0 16 16',
    width: 12,
    height: 12,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.5,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  }
  if (trigger === 'owner-chat') {
    return (
      <svg {...common}>
        <path d="M2.5 3.5h11v7.5H7L4 13.5V11H2.5z" />
      </svg>
    )
  }
  if (trigger === 'shared-link') {
    return (
      <svg {...common}>
        <path d="M6.5 9.5l3-3M5.3 7.2L4 8.5a2.4 2.4 0 003.4 3.4l1.3-1.3M10.7 8.8L12 7.5a2.4 2.4 0 00-3.4-3.4L7.3 5.4" />
      </svg>
    )
  }
  if (trigger === 'disruption') {
    return (
      <svg {...common}>
        <path d="M9 1.8L3.8 9h4l-.8 5.2L12.2 7h-4z" />
      </svg>
    )
  }
  return (
    <svg {...common}>
      <path d="M8 2l1.4 3.8L13.2 7.2 9.4 8.6 8 12.4 6.6 8.6 2.8 7.2l3.8-1.4z" />
    </svg>
  )
}

const RHYTHM = [
  { value: 'relaxed', label: '疏朗' },
  { value: 'balanced', label: '均衡' },
  { value: 'rich', label: '丰盈' },
] as const

const OPTIONS = [
  { key: 'sensoryDetails', title: '日常细节' },
  { key: 'enableStudy', title: '自主学习' },
  { key: 'rotateBrowsePlatforms', title: '自主轮换平台' },
  { key: 'allowPublicBrowsing', title: '浏览未接入平台', note: '未登录的站点只浏览公开内容，不代替账号登录、点赞或发言。需要开启网页读取。' },
  { key: 'enableBilibiliBrowsing', title: '浏览 B 站' },
  { key: 'enableZhihuBrowsing', title: '刷知乎' },
  { key: 'enableDouyinBrowsing', title: '刷抖音' },
  { key: 'enableXiaoheiheBrowsing', title: '刷小黑盒' },
  { key: 'enableTiebaBrowsing', title: '逛贴吧' },
  { key: 'enableNovelReading', title: '安排小说阅读' },
  { key: 'enableWorldEvents', title: '生活插曲', note: '允许世界里的小变化加入时间轴。' },
] as const

const LEISURE_OPTIONS = [
  { key: 'bilibili', label: '逛 B 站权重' },
  { key: 'zhihu', label: '刷知乎权重' },
  { key: 'douyin', label: '刷抖音权重' },
  { key: 'xiaoheihe', label: '刷小黑盒权重' },
  { key: 'tieba', label: '逛贴吧权重' },
  { key: 'novel', label: '上网看小说权重' },
  { key: 'news', label: '读新闻权重' },
  { key: 'offline', label: '离线休闲权重' },
] as const

const MOOD_LABELS = new Map([
  ['low-key-anxious', '有些焦虑'],
  ['reserved', '情绪偏低'],
  ['calm', '平静'],
  ['content', '惬意'],
  ['warm', '愉快'],
])

type PreviewBlock = LifeSchedulePreview['current']['blocks'][number]
type PreviewState =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly result: LifeSchedulePreview }
  | { readonly kind: 'error'; readonly message: string }

function sameSlot(previous: PreviewBlock, next: PreviewBlock): boolean {
  return previous.title === next.title && previous.kind === next.kind &&
    previous.startIso === next.startIso && previous.endIso === next.endIso &&
    previous.placeName === next.placeName && previous.description === next.description
}

function slotTime(slot: PreviewBlock, dateKey: string): string {
  const local = (iso: string) => (iso.slice(0, 10) === dateKey ? '' : iso.slice(5, 10) + ' ') + timeOf(iso)
  return local(slot.startIso) + '–' + local(slot.endIso)
}

function SchedulePreview({ result }: { readonly result: LifeSchedulePreview }) {
  const { dateKey, current, proposed } = result
  const before = new Map(current.blocks.map((block) => [block.blockId, block]))
  const after = new Map(proposed.blocks.map((block) => [block.blockId, block]))
  const changes = Array.from(new Set([...before.keys(), ...after.keys()])).flatMap((id) => {
    const old = before.get(id)
    const next = after.get(id)
    const slot = next ?? old
    if (slot === undefined || (old && next && sameSlot(old, next))) return []
    return [{ slot, old, next, label: old === undefined ? '新增' : next === undefined ? '移除' : '调整' }]
  }).sort((a, b) => pointOf(a.slot.startIso) - pointOf(b.slot.startIso))
  const worldChanged = current.worldEvents !== proposed.worldEvents
  return (
    <section className="dshc-calendar__preview" aria-label="次日日程预览">
      <header className="dshc-calendar__preview-head">
        <h4>{dateLabel(dateKey)}的日程预览</h4>
        <span>现有 {current.blocks.length} 段 · 草稿 {proposed.blocks.length} 段</span>
      </header>
      {worldChanged ? <p>生活插曲设置将{proposed.worldEvents ? '开启' : '关闭'}。</p> : null}
      {changes.length === 0 ? <p>{worldChanged ? '已排定的时段相同。' : '草稿与现有日程相同。'}</p> : (
        <ul className="dshc-calendar__preview-list">
          {changes.map(({ slot, old, next, label }) => {
            const oldTime = old === undefined ? undefined : slotTime(old, dateKey)
            const nextTime = slotTime(slot, dateKey)
            return (
              <li key={slot.blockId}>
                <div className="dshc-calendar__preview-item">
                  <span className="dshc-calendar__status" data-tone={next === undefined ? 'stopped' : 'plan'}>{label}</span>
                  <strong>{slot.title}</strong>
                </div>
                <p>{oldTime && oldTime !== nextTime ? oldTime + ' → ' : ''}{nextTime}{slot.placeName ? ' · ' + slot.placeName : ''}</p>
                {old && next && (old.title !== next.title || old.placeName !== next.placeName) ? (
                  <p>原安排 · {[old.title, old.placeName].filter(Boolean).join(' · ')}</p>
                ) : null}
                {slot.description ? <p>{slot.description}</p> : null}
              </li>
            )
          })}
        </ul>
      )}
    </section>
  )
}

function CalendarSettings({ api, onSaved }: { api: PanelApi; onSaved: () => void }) {
  const settings = useResource(api.lifeScheduleSettings, keepSettings, 'schedule-settings')
  const [edits, setEdits] = useState<Partial<LifeScheduleSettings>>({})
  const [saved, setSaved] = useState<LifeScheduleSettings | undefined>(undefined)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [preview, setPreview] = useState<PreviewState | undefined>(undefined)
  const previewRequest = useRef(0)
  const data = settings.kind === 'ready' ? { ...(saved ?? settings.data), ...edits } : undefined
  const leisureWeights = resolveLeisureWeights(data?.leisureWeights)
  const mode = novelReadingMode(data ?? {})
  const dailyLeisureSlots = data?.dailyLeisureSlots ?? 2
  const studyDaysPerWeek = data?.studyDaysPerWeek ?? 5
  const socialFrequency = data?.socialFrequency ?? 5
  const canSave = api.saveLifeScheduleSettings !== undefined
  const dirty = Object.keys(edits).length > 0
  const previewing = preview?.kind === 'loading'

  function update(change: Partial<LifeScheduleSettings>) {
    previewRequest.current += 1
    setPreview(undefined)
    setEdits((previous) => ({ ...previous, ...change }))
    setMessage(undefined)
  }

  async function previewTomorrow() {
    if (!data || !api.previewLifeScheduleSettings || saving || previewing) return
    const request = ++previewRequest.current
    setPreview({ kind: 'loading' })
    try {
      const result = await api.previewLifeScheduleSettings(data)
      if (request === previewRequest.current) setPreview({ kind: 'ready', result })
    } catch (error: unknown) {
      if (request === previewRequest.current) setPreview({ kind: 'error',
        message: error instanceof Error ? error.message : '预览失败，请重试。' })
    }
  }

  async function save() {
    if (!data || !api.saveLifeScheduleSettings || !dirty || saving || previewing) return
    setSaving(true)
    setMessage(undefined)
    try {
      setSaved(await api.saveLifeScheduleSettings(data))
      setEdits({})
      setPreview(undefined)
      setFailed(false)
      setMessage('已保存，按角色所在时区从明天起生效。')
      onSaved()
    } catch (error: unknown) {
      setFailed(true)
      setMessage(error instanceof Error ? error.message : '保存失败，请重试。')
    } finally {
      setSaving(false)
    }
  }

  return (
    <section className="dshc-calendar__sheet dshc-glass dshc-glass--2" id="schedule-settings" aria-label="生成设置">
      <div className="dshc-calendar__sheet-head">
        <h3>生成设置</h3>
        <p>新设置按角色所在时区从明天起生效。</p>
      </div>
      {settings.kind === 'loading' ? <p role="status">正在读取设置…</p> : null}
      {settings.kind === 'error' ? <Notice variant="inline" kind="warn">{settings.message}</Notice> : null}
      {data ? (
        <form onSubmit={(event) => { event.preventDefault(); void save() }}>
          <fieldset disabled={!canSave || saving} className="dshc-calendar__settings-fields">
            <legend className="dshc-calendar__sr-only">生成偏好</legend>
            <div className="dshc-calendar__setting dshc-calendar__rhythm">
              <div><strong>生活节奏</strong></div>
              <Segmented as="radiogroup" label="生活节奏" value={data.rhythm} options={RHYTHM}
                onChange={(value) => update({ rhythm: value as LifeScheduleSettings['rhythm'] })} />
            </div>
            {OPTIONS.map((option) => {
              const { key, title } = option
              return (
                <label className="dshc-calendar__setting" key={key}>
                  <div><strong>{title}</strong>{'note' in option ? <span>{option.note}</span> : null}</div>
                  <input className="dshc-calendar__toggle" type="checkbox" role="switch" checked={key === 'enableNovelReading' ? data[key] !== false : data[key] === true}
                    onChange={(event) => update({ [key]: event.currentTarget.checked })} />
                </label>
              )
            })}
            <div className="dshc-calendar__weight-head">
              <h4>平台冲浪与看小说频率</h4>
              <GuideDetail title="休闲时段如何分配">关闭开关或将权重设为 0 可取消自动安排。开启轮换后，每天最多预留 1 个时段轮换平台，每天休闲 3 次及以上时最多预留 2 个。小说阅读也占用休闲时段。其余时段按兴趣和权重分配，聊到作品或加入待看单会暂时提高对应平台的权重。</GuideDetail>
              <GuideDetail title="小说追更">有空档时优先续读书架，联网寻书可读取公开小说正文和 TXT。自动模式按书长和本周阅读时段分配章数，长篇目标约一个月读完。手动模式固定每次章数。</GuideDetail>
            </div>
            {LEISURE_OPTIONS.map(({ key, label }) => (
              <div className="dshc-calendar__setting dshc-calendar__weight" key={key}>
                <Slider label={label} min={0} max={10} step={1} value={leisureWeights[key]}
                  onChange={(value) => update({ leisureWeights: { ...leisureWeights, [key]: value } })} />
              </div>
            ))}
            <div className="dshc-calendar__weight-head">
              <h4>细项频次与追更节奏</h4>
            </div>
            <div className="dshc-calendar__setting dshc-calendar__weight">
              <Slider label="每天冲浪/休闲次数" min={1} max={4} step={1} value={dailyLeisureSlots}
                onChange={(value) => update({ dailyLeisureSlots: value })} />
            </div>
            <div className="dshc-calendar__setting dshc-calendar__rhythm">
              <div><strong>小说阅读速度</strong>{mode === 'auto' ? <span>按本周阅读次数分章，长篇目标约一个月</span> : null}</div>
              <Segmented as="radiogroup" label="小说阅读速度" value={mode}
                options={[{ value: 'auto', label: '自动' }, { value: 'manual', label: '手动' }]}
                onChange={(value) => update({ novelReadingMode: value === 'manual' ? 'manual' : 'auto' })} />
            </div>
            {mode === 'manual' ? (
              <div className="dshc-calendar__setting dshc-calendar__weight">
                <Slider label="每次阅读章数" min={1} max={MAX_MANUAL_CHAPTERS} step={1} value={manualChapters(data.novelChaptersPerSession)}
                  onChange={(value) => update({ novelChaptersPerSession: value })} />
              </div>
            ) : null}
            <div className="dshc-calendar__setting dshc-calendar__weight">
              <Slider label="每周自主学习天数" min={0} max={7} step={1} value={studyDaysPerWeek}
                onChange={(value) => update({ studyDaysPerWeek: value })} />
            </div>
            <div className="dshc-calendar__setting dshc-calendar__weight">
              <Slider label="社交串门频率" min={0} max={10} step={1} value={socialFrequency}
                onChange={(value) => update({ socialFrequency: value })} />
            </div>
          </fieldset>
          <div className="dshc-calendar__save">
            <span role={failed && message ? 'alert' : 'status'} data-error={failed && message ? true : undefined}>
              {message ?? (canSave ? '' : '当前只可查看生成设置。')}
            </span>
            {api.previewLifeScheduleSettings ? (
              <Button type="button" disabled={saving || previewing} onClick={() => { void previewTomorrow() }}>
                {previewing ? '正在预览…' : '预览明天'}
              </Button>
            ) : null}
            <Button variant="primary" disabled={!dirty || !canSave || saving || previewing} type="submit">
              {saving ? '正在保存…' : '保存设置'}
            </Button>
          </div>
          {preview?.kind === 'error' ? <Notice variant="inline" kind="warn">{preview.message}</Notice> : null}
          {preview?.kind === 'ready' ? <SchedulePreview result={preview.result} /> : null}
        </form>
      ) : null}
    </section>
  )
}

function formatReplanPillText(replanReason?: string, replacedTitle?: string): string {
  if (replanReason) {
    if (replanReason.includes('原计划')) return replanReason
    if (replacedTitle) return `原计划「${replacedTitle}」已更改 · ${replanReason}`
    return `临时改期 · ${replanReason}`
  }
  return replacedTitle ? `原计划「${replacedTitle}」已更改` : '临时改期'
}

function ReplanPill({ trigger, reason, replacedTitle }: {
  readonly trigger?: LifeBlock['replanTrigger']
  readonly reason?: string
  readonly replacedTitle?: string
}) {
  if (!reason && !replacedTitle) return null
  const triggerLabel = trigger ? REPLAN_TRIGGER_LABELS[trigger] : undefined
  return (
    <span className="dshc-calendar__replan-pill" data-trigger={trigger}>
      {trigger && triggerLabel ? (
        <span className="dshc-calendar__replan-trigger">
          <ReplanTriggerIcon trigger={trigger} />
          {triggerLabel}
        </span>
      ) : null}
      <span>{formatReplanPillText(reason, replacedTitle)}</span>
    </span>
  )
}

function TimelineRow({ row }: { row: ScheduleRow }) {
  return (
    <li className="dshc-calendar__row" data-tone={row.tone} aria-current={row.tone === 'active' ? 'time' : undefined}>
      <div className="dshc-calendar__time">
        <time dateTime={row.start}>{timeOf(row.start)}</time>
        {row.end ? <time dateTime={row.end}>{timeOf(row.end)}</time> : null}
      </div>
      <span className="dshc-calendar__dot" aria-hidden="true" />
      <div className="dshc-calendar__event">
        <h4>{row.title}</h4>
        {!row.isPlannedSkeleton && row.description ? <p>{row.description}</p> : null}
        {row.sources?.length ? <ul className="dshc-calendar__video-sources" aria-label="浏览来源">
          {row.sources.map(({ title, url }) => <li key={url}>
            <button type="button" onClick={() => window.open(url, '_blank', 'noopener,noreferrer')}>{title}</button>
          </li>)}
        </ul> : null}
        <div className="dshc-calendar__event-meta">
          <span className="dshc-calendar__status" data-tone={row.tone}>{row.status}</span>
          <ReplanPill trigger={row.replanTrigger} reason={row.replanReason} replacedTitle={row.replacedTitle} />
          {row.place ? <span>{row.isPlannedSkeleton ? `预计 · ${row.place}` : row.place}</span> : null}
        </div>
      </div>
    </li>
  )
}

function Overview({ data, current, viewDay, planSize, dateIsToday }: {
  readonly data?: LifeCalendarModel
  readonly current?: ScheduleRow
  readonly viewDay?: string
  readonly planSize?: number
  readonly dateIsToday: boolean
}) {
  const now = dateIsToday ? data?.now : undefined
  const body = dateIsToday ? data?.body : undefined
  const energy = typeof body?.energy === 'number' && Number.isFinite(body.energy) ? Math.round(body.energy) : undefined
  const facts = [
    { title: '天气', value: data?.weather },
    { title: '地点', value: now?.placeName },
    { title: '心情', value: body?.mood ? MOOD_LABELS.get(body.mood) ?? body.mood : undefined },
    { title: '计划时段', value: planSize === undefined ? undefined : planSize + ' 个' },
  ]
  const nextTime = now?.nextBlockAtIso
  const statusHeadline = current?.title ?? now?.activity
  const currentReplanReason = now?.replanReason ?? current?.replanReason
  const currentReplanTrigger = now?.replanTrigger ?? current?.replanTrigger
  const currentReplacedTitle = now?.replacedTitle ?? current?.replacedTitle
  return (
    <aside className="dshc-calendar__summary" aria-label="日程概况">
      <section className="dshc-calendar__card dshc-glass dshc-glass--2 dshc-calendar__snapshot">
        <div className="dshc-calendar__snapshot-art" aria-hidden="true" />
        <header className="dshc-calendar__section-head">
          <h3>{dateIsToday ? '今日' : '当日概况'}</h3>
          {now?.localTime ? <span className="dshc-calendar__clock">{now.localTime}</span> : null}
        </header>
        <p className="dshc-calendar__date">{dateLabel(viewDay)}</p>
        <dl className="dshc-calendar__facts">
          {facts.map(({ title, value }) => value ? (
            <div key={title}><dt>{title}</dt><dd>{value}</dd></div>
          ) : null)}
        </dl>
      </section>
      {dateIsToday ? (
        <section className="dshc-calendar__card dshc-glass dshc-glass--2 dshc-calendar__current">
          <header className="dshc-calendar__section-head">
            <h3>当前</h3>
            {current ? <span className="dshc-calendar__status" data-tone="active">{current.status}</span> : null}
          </header>
          {current?.start ? <p className="dshc-calendar__current-time">{timeOf(current.start)}{current.end ? '–' + timeOf(current.end) : ''}</p> : null}
          <p className="dshc-calendar__current-title">{statusHeadline || '暂无进行中的活动'}</p>
          {current?.description ? <p className="dshc-calendar__current-desc">{current.description}</p> : null}
          {currentReplanReason || currentReplacedTitle ? (
            <div className="dshc-calendar__current-replan">
              <ReplanPill
                trigger={currentReplanTrigger}
                reason={currentReplanReason}
                replacedTitle={currentReplacedTitle}
              />
            </div>
          ) : null}
          {now?.nextBlockTitle ? (
            <p className="dshc-calendar__next">
              <span>接下来</span> {nextTime ? timeOf(nextTime) + ' ' : ''}{now.nextBlockTitle}
            </p>
          ) : null}
          {energy === undefined ? null : (
            <div className="dshc-calendar__energy">
              <div><span>精力</span><strong>{energy} / 100</strong></div>
              <progress className="dshc-sr-only" aria-label="精力" value={energy} max={100} />
              <div className="dshc-liquid-meter" aria-hidden="true">
                <span className="dshc-liquid-meter__fill" style={{ inlineSize: `${Math.max(0, Math.min(100, energy))}%` }} />
              </div>
            </div>
          )}
          {typeof body?.sleepDebtMin === 'number' ? (
            <dl className="dshc-calendar__facts dshc-calendar__body">
              <div><dt>睡眠债</dt><dd>{Math.round(body.sleepDebtMin)} 分钟</dd></div>
            </dl>
          ) : null}
        </section>
      ) : null}
    </aside>
  )
}

export function LifeCalendarPage({ api, engineState }: LifeCalendarPageProps) {
  const [range, setRange] = useState<Range>('today')
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const state = useResource<LifeCalendarModel>(api ? () => api.lifeCalendar(range, selected) : undefined,
    noCalendar, ['calendar', range, selected ?? 'today', refresh].join(':'))
  const data = state.kind === 'ready' ? state.data : undefined
  const rows = useMemo(() => data === undefined ? [] : toRows(data), [data])
  const today = data?.now?.dateKey
  const viewDay = selected ?? data?.dateKey ?? today ?? rows[0]?.day
  const focusRows = rows.filter((row) => row.day === viewDay || row.day === undefined)
  const plans = data?.blocks.filter((block) => dayOf(block) === viewDay || dayOf(block) === undefined)
  const current = focusRows.find((row) => row.status === '正在进行' || row.status === '进行中') ?? focusRows.find((row) => row.tone === 'active')
  const dateIsToday = viewDay === undefined || viewDay === today || (today === undefined && selected === undefined)
  const days = Array.from(new Set([
    ...(data?.dateKeys ?? []), ...rows.flatMap((row) => row.day === undefined ? [] : [row.day]),
  ])).sort()
  const sectionDays = range === 'week' ? days : [viewDay]
  const knownDays = range === 'week' && days.length > 1
  const hasSettings = api?.lifeScheduleSettings !== undefined
  const canChooseDate = viewDay !== undefined && /^\d{4}-\d{2}-\d{2}$/u.test(viewDay)

  return (
    <PageShell title="生活日程" hideTitle purpose="她此刻的步调，与今天接下来的安排。"
      dataSource="" dataState={api ? state.kind : 'unconfigured'}
      blockedReason="日程服务还没有接入。">
      <div className="dshc-calendar">
        <div className="dshc-calendar__toolbar">
          <div className="dshc-calendar__date-nav" aria-label="选择日期">
            <Button size="sm" data-calendar-arrow="" aria-label={range === 'week' ? '上一周' : '前一天'} disabled={!canChooseDate}
              onClick={() => canChooseDate && setSelected(nearbyDate(viewDay, range === 'week' ? -7 : -1))}>‹</Button>
            <input aria-label="查看日期" className="dshc-calendar__date-input" type="date"
              value={viewDay ?? ''} disabled={!api} onChange={(event) => setSelected(event.currentTarget.value || undefined)} />
            <Button size="sm" data-calendar-arrow="" aria-label={range === 'week' ? '下一周' : '后一天'} disabled={!canChooseDate}
              onClick={() => canChooseDate && setSelected(nearbyDate(viewDay, range === 'week' ? 7 : 1))}>›</Button>
            {selected !== undefined ? <Button size="sm" variant="ghost"
              onClick={() => { setRange('today'); setSelected(undefined) }}>回到今天</Button> : null}
          </div>
          <div className="dshc-calendar__actions">
            <Segmented label="日程范围" value={range} onChange={(value) => setRange(value as Range)}
              options={[{ value: 'today', label: '单日' }, { value: 'week', label: '整周' }]} />
            {hasSettings ? <Button aria-controls={settingsOpen ? 'schedule-settings' : undefined}
              aria-expanded={settingsOpen} onClick={() => setSettingsOpen((open) => !open)}>生成设置</Button> : null}
          </div>
        </div>

        {settingsOpen && hasSettings ? <CalendarSettings api={api} onSaved={() => setRefresh((count) => count + 1)} /> : null}

        {state.kind === 'error' ? (
          <Notice kind="danger" variant="inline" title="日程读取失败">
            {state.message}
            <Button size="sm" variant="ghost" onClick={() => setRefresh((count) => count + 1)}>重试</Button>
          </Notice>
        ) : null}
        {state.kind === 'loading' ? <p className="dshc-calendar__loading" role="status">正在读取日程…</p> : null}

        <div className="dshc-calendar__layout" aria-busy={state.kind === 'loading'}>
          {data ? <Overview data={data} current={current} viewDay={viewDay} planSize={plans?.length} dateIsToday={dateIsToday} /> : null}
          <section className="dshc-calendar__card dshc-glass dshc-glass--2 dshc-calendar__timeline" aria-labelledby="schedule-timeline">
            <header className="dshc-calendar__section-head">
              <h3 id="schedule-timeline"><Icon name="calendar" size={19} />生活时间轴</h3>
              {data && rows.length > 0 ? <span className="dshc-calendar__timeline-count">{rows.length} 个时段</span> : null}
            </header>
            {data && rows.length > 0 ? (
              <div className="dshc-calendar__timeline-body">
                {sectionDays.map((day) => {
                  const dayRows = range === 'week' && knownDays
                    ? rows.filter((row) => row.day === day || (row.day === undefined && day === sectionDays[0]))
                    : rows
                  return (
                    <div key={day ?? 'undated'} className="dshc-calendar__group">
                      {knownDays ? (
                        <div className="dshc-calendar__group-head">
                          <h4>{dateLabel(day)}{day === today ? <span>今天</span> : null}</h4>
                          {day ? <Button size="sm" variant="ghost" aria-label={'查看' + dateLabel(day)}
                            onClick={() => { setSelected(day); setRange('today') }}>查看当天</Button> : null}
                        </div>
                      ) : null}
                      {dayRows.length ? (
                        <ol className="dshc-calendar__rows" aria-label={knownDays ? dateLabel(day) : '日程时段'}>
                          {dayRows.map((row) => <TimelineRow row={row} key={row.id} />)}
                        </ol>
                      ) : <p className="dshc-calendar__quiet">当天还没有日程记录。</p>}
                    </div>
                  )
                })}
              </div>
            ) : null}
            {state.kind === 'empty' || (data && rows.length === 0) ? (
              <div className="dshc-empty dshc-calendar__empty">
                <EmptyArt id="life-calendar" />
                <p>{state.kind === 'empty' ? state.reason : data?.reason ?? '暂时没有日程记录。'}</p>
                {engineState !== undefined && engineState !== 'available' ? <small>生活引擎当前不可用。</small> : null}
              </div>
            ) : null}
            {state.kind === 'loading' ? <div className="dshc-calendar__timeline-body" aria-hidden="true"><div className="dshc-skeleton" data-dshc-size="block" /></div> : null}
          </section>
        </div>
      </div>
    </PageShell>
  )
}

