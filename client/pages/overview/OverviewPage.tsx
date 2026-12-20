import { WHALE_PLAY_HINT, WHALE_SWIM_EVENT, WHALE_SWIM_LABEL } from '../../design-system/components/InteractiveWhaleBackdrop.tsx'
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react'
import { Icon, Notice } from '../../design-system/components/index.ts'
import type { NavIconName } from '../../design-system/components/icons.tsx'
import type { MemoryApi } from '../../api/memory.ts'
import { call, type AnyTransport } from '../../api/transport.ts'
import { createPanelApi, type LifeBlock, type LifeCalendarModel, type SystemResourceSample } from '../../api/companion.ts'
import { MiniStarGalaxy } from '../memory-graph/MiniStarGalaxy.tsx'

export interface OverviewPageProps {
  readonly mapEnabled?: boolean
  readonly api?: MemoryApi
  readonly transport?: AnyTransport
  readonly onNavigate?: (key: string) => void
}

interface MemoryStats {
  readonly total: number
  readonly byStatus: Record<string, number>
  readonly byScope: Record<string, number>
}

interface RelationSummary {
  readonly ownerName?: string
  readonly friends: number
  readonly blocked: number
  readonly total: number
}

interface ProviderSummary {
  readonly healthy: number
  readonly degraded: number
  readonly unavailable: number
  readonly unknown: number
}

const EMPTY = '暂无数据'
const STATUS_LABELS = {
  active: '有效', disputed: '有争议', candidate: '候选', merged: '已合并',
  archived: '已归档', forgotten: '已遗忘', deleted: '已删除',
}
const SCOPE_LABELS = {
  'bot-autobiography': '自传', 'world-public': '世界公共', contact_private: '联系人私有',
  group_public: '群内公开', platform_interaction: '平台互动',
}
const MOOD_LABELS = {
  'low-key-anxious': '隐约焦虑', reserved: '内敛', calm: '平静', content: '满足', warm: '温暖',
}

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
const finiteNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined
const textValue = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() ? value.trim() : undefined

function numericEntries(value: unknown): Record<string, number> {
  return Object.fromEntries(Object.entries(asRecord(value)).filter((item): item is [string, number] => finiteNumber(item[1]) !== undefined))
}

function statsText(values: Record<string, number> | undefined, labels: Record<string, string>): string {
  if (values === undefined) return EMPTY
  return Object.entries(values)
    .map(([key, count]) => `${Object.hasOwn(labels, key) ? labels[key] : key} ${count}`)
    .join(' · ') || '暂无记录'
}

function worldClockOffset(now: LifeCalendarModel['now']): number | undefined {
  if (!now?.dateKey || !now.localTime || !now.engineNowIso) return undefined
  if (!/^\d{4}-\d{2}-\d{2}$/.test(now.dateKey) || !/^\d{2}:\d{2}$/.test(now.localTime)) return undefined
  // The API reports the same engine instant as a UTC timestamp and as a world date/clock pair.
  const world = Date.parse(`${now.dateKey}T${now.localTime}:00Z`)
  const utc = Date.parse(now.engineNowIso)
  const offset = world - Math.floor(utc / 60_000) * 60_000
  return Number.isFinite(offset) && Math.abs(offset) < 24 * 60 * 60_000 ? offset : undefined
}

function timelineRows(blocks: readonly LifeBlock[], offset: number | undefined) {
  return blocks.map((block) => {
    const dateTime = block.startedAt ?? block.startIso ?? undefined
    const timestamp = dateTime === undefined ? Number.NaN : Date.parse(dateTime)
    const hasTimezone = dateTime !== undefined && /(?:Z|[+-]\d{2}:?\d{2})$/i.test(dateTime)
    const displayTime = offset !== undefined && Number.isFinite(timestamp) && hasTimezone
      ? new Date(timestamp + offset).toISOString()
      : dateTime
    const parts = displayTime?.match(/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/)
    return {
      block,
      dateTime: parts ? dateTime : undefined,
      date: parts?.[1],
      time: parts?.[2] ?? '未记录',
      sortTime: Number.isFinite(timestamp) ? timestamp : Number.POSITIVE_INFINITY,
    }
  }).sort((first, second) => first.sortTime === second.sortTime ? 0 : first.sortTime - second.sortTime)
}

// The engine appends its scheduling metrics to generated titles; keep that exact suffix out of the reading view.
const readableActivity = (text: string): string =>
  text.replace(/\s*[（(]effort:\d+(?:\.\d+)?\s+social:\d+(?:\.\d+)?[）)]\s*$/, '').trim()

function OverviewCard({ title, icon, className, header, children }: {
  readonly title: string
  readonly icon: NavIconName
  readonly className?: string
  readonly header?: ReactNode
  readonly children: ReactNode
}) {
  const titleId = useId()
  return (
    <section className={className ? `dshc-overview__card ${className}` : 'dshc-overview__card'} aria-labelledby={titleId}>
      <header className="dshc-overview__head">
        <h2 className="dshc-overview__heading" id={titleId}><Icon name={icon} />{title}</h2>
        {header ? <div className="dshc-overview__head-meta">{header}</div> : null}
      </header>
      {children}
    </section>
  )
}

function DetailRow({ label, value }: { readonly label: string; readonly value: string }) {
  return <div className="dshc-overview__detail"><dt>{label}</dt><dd>{value}</dd></div>
}

export function OverviewPage({ api, transport, onNavigate, mapEnabled }: OverviewPageProps) {
  const panelApi = useMemo(() => transport === undefined ? undefined : createPanelApi(transport), [transport])
  const [life, setLife] = useState<LifeCalendarModel | undefined>(undefined)
  const [lifeFailed, setLifeFailed] = useState(false)
  const [stats, setStats] = useState<MemoryStats | undefined>(undefined)
  const [statsFailed, setStatsFailed] = useState(false)
  const [contacts, setContacts] = useState<number | undefined>(undefined)
  const [relation, setRelation] = useState<RelationSummary | undefined>(undefined)
  const [providers, setProviders] = useState<ProviderSummary | undefined>(undefined)
  const [resources, setResources] = useState<SystemResourceSample | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setLife(undefined)
    setLifeFailed(false)
    setStats(undefined)
    setStatsFailed(false)
    setContacts(undefined)
    setRelation(undefined)
    setProviders(undefined)
    setResources(undefined)

    if (panelApi !== undefined) {
      void panelApi.lifeCalendar('today')
        .then((model) => { if (!cancelled) setLife(model) })
        .catch(() => { if (!cancelled) setLifeFailed(true) })
      void panelApi.identityContacts()
        .then((list) => { if (!cancelled) setContacts(list.length) })
        .catch(() => undefined)
      void panelApi.systemResources?.()
        .then((snap) => { if (!cancelled) setResources(snap.current) })
        .catch(() => undefined)
    }

    if (transport !== undefined) {
      void call(transport, 'relationList')
        .then((raw) => {
          if (cancelled) return
          const result = asRecord(raw)
          if (!Array.isArray(result.items)) return
          const items = result.items.map(asRecord)
          const owner = items.find((item) => item.tier === 'owner')
          setRelation({
            ownerName: typeof owner?.displayName === 'string' ? owner.displayName : undefined,
            friends: items.filter((item) => item.tier === 'friend').length,
            blocked: items.filter((item) => item.tier === 'blocked').length,
            total: items.length,
          })
        })
        .catch(() => undefined)

      void call(transport, 'providersHealth')
        .then((raw) => {
          if (cancelled) return
          const collection = Array.isArray(raw) ? raw : asRecord(raw).items
          if (!Array.isArray(collection)) return
          const summary = { healthy: 0, degraded: 0, unavailable: 0, unknown: 0 }
          for (const entry of collection) {
            const item = asRecord(entry)
            const state = item.state ?? item.health
            if (state === 'healthy' || state === 'available' || state === 'ok' || state === 'up') {
              summary.healthy += 1
            } else if (state === 'degraded' || state === 'degraded-ok') {
              summary.degraded += 1
            } else if (state === 'unavailable' || state === 'disabled' || state === 'down') {
              summary.unavailable += 1
            } else {
              summary.unknown += 1
            }
          }
          setProviders(summary)
        })
        .catch(() => undefined)
    }

    if (api !== undefined) {
      void api.stats()
        .then((raw) => {
          if (cancelled) return
          const record = asRecord(raw)
          const byStatus = numericEntries(record.byStatus ?? record.by_status)
          const byScope = numericEntries(record.byScope ?? record.by_scope)
          const total = finiteNumber(record.total) ?? Object.values(byStatus).reduce((sum, count) => sum + count, 0)
          setStats({ total, byStatus, byScope })
        })
        .catch(() => { if (!cancelled) setStatsFailed(true) })
    }

    return () => { cancelled = true }
  }, [api, panelApi, transport])

  const activities = life?.activities ?? []
  const blocks = life?.blocks ?? []
  const localTime = life?.now?.localTime?.replace(/^(\d{4}-\d{2}-\d{2})T/, '$1 ')
  const date = life?.now?.dateKey ?? localTime?.match(/^\d{4}-\d{2}-\d{2}/)?.[0]
  const offset = worldClockOffset(life?.now)
  const activityRows = timelineRows(activities, offset)
  // The calendar's activity log can include entries outside today's planned blocks.
  const dayActivities = date === undefined ? activityRows : activityRows.filter((row) => row.date === date)
  const showPlan = dayActivities.length === 0 && blocks.length > 0
  const timeline = showPlan ? timelineRows(blocks, offset) : dayActivities
  const showDate = new Set(timeline.map((row) => row.date).filter(Boolean)).size > 1
  const energy = finiteNumber(life?.body?.energy)
  const sleepDebt = finiteNumber(life?.body?.sleepDebtMin)
  // The calendar body includes an optional mood label in newer DSH builds.
  const mood = textValue(asRecord(life?.body).mood)
  const moodLabel = mood === undefined ? EMPTY : Object.hasOwn(MOOD_LABELS, mood) ? MOOD_LABELS[mood as keyof typeof MOOD_LABELS] : mood
  const currentActivity = textValue(life?.now?.activity)
  const engineNow = Date.parse(life?.now?.engineNowIso ?? '')
  const latestActivity = activityRows.findLast((row) => Number.isFinite(row.sortTime) && (!Number.isFinite(engineNow) || row.sortTime <= engineNow))
  const people = contacts ?? relation?.total

  const failed = [lifeFailed ? '生活日程' : '', statsFailed ? '记忆统计' : ''].filter(Boolean)
  const timelineMessage = lifeFailed ? '未能读取生活日程' : life === undefined ? EMPTY : (life.reason ?? '还没有活动记录')
  const link = (destination: string, label: string) => onNavigate === undefined ? null : (
    <button type="button" className="dshc-overview__link" onClick={() => onNavigate(destination)}>{label}</button>
  )

  const heroTitle = currentActivity ?? (latestActivity ? readableActivity(latestActivity.block.title) : undefined) ?? '陪伴引擎运行中'
  const heroSubtitle = [date, life?.now?.placeName].filter(Boolean).join(' · ') || '此刻的日常与状态'

  return (
    <div className="dshc-overview">
      <section className="dshc-overview__hero dshc-glass dshc-glass--2" aria-label="实时概览">
        <div className="dshc-overview__hero-art" aria-hidden="true" />
        <button type="button" className="dshc-overview__whale dshc-focus-inset" aria-label={WHALE_SWIM_LABEL}
          title={WHALE_PLAY_HINT} aria-description={WHALE_PLAY_HINT} aria-keyshortcuts="ArrowUp"
          onClick={(event) => window.dispatchEvent(new CustomEvent(WHALE_SWIM_EVENT, {
            detail: event.currentTarget.closest('.dshc-shell'),
          }))}><span aria-hidden="true" className="dshc-whale-berth" /></button>
        <div className="dshc-overview__hero-body">
          <div className="dshc-overview__hero-copy">
            <p className="dshc-overview__hero-eyebrow">{heroSubtitle}</p>
            <h2 className="dshc-overview__hero-title">{heroTitle}</h2>
            <div className="dshc-overview__hero-pills">
              <span className="dshc-overview__pill">心情 · {moodLabel}</span>
              <span className="dshc-overview__pill">体力 · {energy === undefined ? EMPTY : `${energy}/100`}</span>
              <span className="dshc-overview__pill">今日日程 · {life === undefined ? EMPTY : `${blocks.length} 段`}</span>
              {stats === undefined ? null : <span className="dshc-overview__pill">记忆 · {stats.total} 条</span>}
            </div>
          </div>
          {onNavigate === undefined ? null : (
            <div className="dshc-overview__hero-actions">
              {link('life-calendar', '查看日程')}
              {mapEnabled?link('life-map','生活地图'):null}
              {link('sharing-history', '分享记录')}
            </div>
          )}
        </div>
      </section>

      <div className="dshc-overview__columns">
        <div className="dshc-overview__side dshc-overview__side--state">
          <OverviewCard title="今日" icon="calendar" header={date}>
            <dl className="dshc-overview__details dshc-overview__details--tiles">
              <DetailRow label="地点" value={life?.now?.placeName ?? EMPTY} />
              <DetailRow label="心情" value={moodLabel} />
              <DetailRow label="日程" value={life === undefined ? EMPTY : `${blocks.length} 个时段`} />
              <DetailRow label="睡眠债" value={sleepDebt === undefined ? EMPTY : `${sleepDebt} 分钟`} />
            </dl>
          </OverviewCard>

          <OverviewCard title="当前" icon="overview">
            <div className="dshc-overview__focus">
              <p className="dshc-overview__focus-label">当前活动</p>
              <p className="dshc-overview__focus-title">
                {currentActivity ?? (life?.now === undefined ? EMPTY : '暂无进行中的活动')}
              </p>
            </div>
            <div className="dshc-overview__energy">
              <div className="dshc-overview__energy-label"><span>体力</span><strong>{energy === undefined ? EMPTY : `${energy} / 100`}</strong></div>
              {energy === undefined ? null : (
                <>
                  <progress className="dshc-overview__progress dshc-sr-only" max={100} value={energy} aria-label="当前体力" />
                  <div className="dshc-liquid-meter" aria-hidden="true">
                    <span className="dshc-liquid-meter__fill" style={{ inlineSize: `${Math.max(0, Math.min(100, energy))}%` }} />
                  </div>
                </>
              )}
            </div>
            <dl className="dshc-overview__details dshc-overview__details--tiles">
              <DetailRow label="本地时间" value={localTime ?? EMPTY} />
              <DetailRow label="位置" value={life?.now?.placeName ?? EMPTY} />
            </dl>
          </OverviewCard>

          <OverviewCard
            title="记忆星图"
            icon="memory"
            className="dshc-overview__starcard"
            header={link('memory-graph', '完整图谱')}
          >
            <MiniStarGalaxy
              api={api}
              totalCount={stats?.total}
              onOpenGraph={onNavigate === undefined ? undefined : () => onNavigate('memory-graph')}
            />
          </OverviewCard>
        </div>

        <OverviewCard
          title="时间轴"
          icon="calendar"
          className="dshc-overview__main"
          header={(
            <>
              {life === undefined ? null : <span>{showPlan ? '日程安排' : '活动记录'} · {timeline.length} 条</span>}
              {link('life-calendar', '完整日程')}
            </>
          )}
        >
          {timeline.length === 0 ? <p className="dshc-overview__empty">{timelineMessage}</p> : (
            <ol className="dshc-overview__timeline" role="list">
              {timeline.map(({ block, dateTime, date, time }, index) => {
                const title = readableActivity(block.title) || '未命名活动'
                const note = block.note === undefined ? '' : readableActivity(block.note)
                return (
                  <li key={`${block.blockId}:${index}`} className="dshc-overview__activity">
                    {dateTime === undefined ? <span className="dshc-overview__time">{time}</span> : (
                      <time className="dshc-overview__time" dateTime={dateTime}>
                        {time}
                        {showDate ? <span className="dshc-overview__date">{date?.slice(5)}</span> : null}
                      </time>
                    )}
                    <div className="dshc-overview__activity-content">
                      <p>{title}</p>
                      {note && note !== title ? <span>{note}</span> : null}
                      {block.place ? <span>{block.place}</span> : null}
                    </div>
                  </li>
                )
              })}
            </ol>
          )}
        </OverviewCard>

        <div className="dshc-overview__side dshc-overview__side--signals">
          <OverviewCard title="动态与记忆" icon="memory" header={link('memory-list', '记忆列表')}>
            {latestActivity === undefined ? null : (
              <div className="dshc-overview__focus">
                <p className="dshc-overview__focus-label">最近活动 · {latestActivity.date} {latestActivity.time}</p>
                <p className="dshc-overview__focus-title">{readableActivity(latestActivity.block.title) || '未命名活动'}</p>
              </div>
            )}
            <dl className="dshc-overview__details">
              <DetailRow label="记忆总数" value={stats === undefined ? EMPTY : `${stats.total} 条`} />
              <DetailRow label="状态" value={statsText(stats?.byStatus, STATUS_LABELS)} />
              <DetailRow label="分区" value={statsText(stats?.byScope, SCOPE_LABELS)} />
              <DetailRow label="联系人" value={people === undefined ? EMPTY : `${people} 人`} />
              {relation === undefined ? null : (
                <>
                  <DetailRow label="主人" value={relation.ownerName ?? '未设置'} />
                  <DetailRow label="关系分布" value={`朋友 ${relation.friends} · 拉黑 ${relation.blocked}`} />
                </>
              )}
            </dl>
            {onNavigate === undefined ? null : (
              <div className="dshc-overview__card-footer">
                {link('relation', '亲密关系')}
                {link('sharing-history', '分享记录')}
              </div>
            )}
          </OverviewCard>

          <OverviewCard title="运行能力" icon="integrations" header={link('integrations', '查看扩展')}>
            {providers === undefined ? <p className="dshc-overview__empty">{EMPTY}</p> : (
              <dl className="dshc-overview__details">
                <DetailRow label="可用" value={`${providers.healthy} 项`} />
                <DetailRow label="降级" value={`${providers.degraded} 项`} />
                <DetailRow label="不可用" value={`${providers.unavailable} 项`} />
                {providers.unknown > 0 ? <DetailRow label="状态未知" value={`${providers.unknown} 项`} /> : null}
              </dl>
            )}
          </OverviewCard>

          <OverviewCard title="资源占用" icon="security" header={link('resource-monitor', '详细监视')}>
            {resources === undefined ? <p className="dshc-overview__empty">{EMPTY}</p> : (
              <dl className="dshc-overview__details">
                <DetailRow
                  label="插件 CPU"
                  value={`${resources.process.cpuNormalizedPercent.toFixed(1)}%（宿主机 ${resources.system.systemCpuPercent === null ? '—' : `${resources.system.systemCpuPercent.toFixed(1)}%`}）`}
                />
                <DetailRow
                  label="插件内存"
                  value={`${(resources.process.rssBytes / (1024 * 1024)).toFixed(0)} MiB（堆 ${(resources.process.heapUsedBytes / (1024 * 1024)).toFixed(0)} MiB）`}
                />
                <DetailRow
                  label="宿主机内存"
                  value={`${(resources.system.memUsedBytes / (1024 ** 3)).toFixed(1)} / ${(resources.system.memTotalBytes / (1024 ** 3)).toFixed(1)} GiB`}
                />
                <DetailRow
                  label="GPU"
                  value={
                    resources.gpu.available && resources.gpu.devices[0]
                      ? resources.gpu.devices[0].utilizationPercent !== undefined
                        ? `${resources.gpu.devices[0].name} · ${resources.gpu.devices[0].utilizationPercent.toFixed(0)}%`
                        : resources.gpu.devices[0].currentFrequencyMhz !== undefined
                          ? `${resources.gpu.devices[0].name} · ${resources.gpu.devices[0].currentFrequencyMhz} MHz`
                          : resources.gpu.devices[0].name
                      : '未检出 / 无指标'
                  }
                />
              </dl>
            )}
          </OverviewCard>
        </div>
      </div>

      {failed.length === 0 ? null : <Notice kind="warn" variant="inline" title="部分数据读取失败">{failed.join('、')}</Notice>}
    </div>
  )
}
