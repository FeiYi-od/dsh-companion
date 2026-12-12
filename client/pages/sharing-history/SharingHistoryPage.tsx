/**
 * 分享记录页（重构版：顶部运行状态与 KPI + 筛选胶囊 + 液态玻璃时间轴流）
 */
import { useState } from 'react'
import { Button, Icon, Notice, Panel } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { PageShell } from '../PageShell.tsx'
import { platformLabel, type PanelApi, type SharingHistoryModel, type SharingItemModel } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'

export interface SharingHistoryPageProps {
  readonly api?: PanelApi
}

type StateFilter = 'all' | 'acked' | 'other'
type KindFilter = 'all' | 'discovery' | 'life' | 'loop' | 'novel'

const SHARE_KIND_LABELS: Readonly<Record<Exclude<KindFilter, 'all'>, string>> = {
  discovery: '发现见闻',
  life: '日常动态',
  loop: '挂念心事',
  novel: '小说追更',
}

const DELIVERY_LABELS: Readonly<Record<string, { readonly label: string; readonly tone: 'ready' | 'error' | 'empty' }>> = {
  acked: { label: '已送达', tone: 'ready' },
  queued: { label: '排队中', tone: 'empty' },
  sending: { label: '发送中', tone: 'empty' },
  uncertain: { label: '待核对', tone: 'error' },
  failed: { label: '发送失败', tone: 'error' },
}

const dayFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit' })
const timeFmt = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

function fmtParts(iso?: string): { readonly day: string; readonly time: string } {
  if (!iso) return { day: '—', time: '' }
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return { day: iso.slice(5, 10), time: iso.slice(11, 16) }
  return { day: dayFmt.format(ms), time: timeFmt.format(ms) }
}

const sharingIsEmpty = (data: SharingHistoryModel): string | undefined =>
  data.items.length === 0 ? (data.reason ?? '还没有主动分享记录') : undefined

function matchesState(item: SharingItemModel, filter: StateFilter): boolean {
  if (filter === 'all') return true
  if (filter === 'acked') return item.deliveredState === 'acked'
  return item.deliveredState !== 'acked'
}

export function SharingHistoryPage({ api }: SharingHistoryPageProps) {
  const [revision, setRevision] = useState(0)
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')

  const state = useResource<SharingHistoryModel>(
    api ? () => api.sharingHistory(60) : undefined,
    sharingIsEmpty,
    `sharing:${revision}`,
  )

  const data = state.kind === 'ready' ? state.data : undefined
  const items = data?.items ?? []
  const filtered = items.filter(
    (item) => matchesState(item, stateFilter) && (kindFilter === 'all' || item.shareKind === kindFilter),
  )

  const totalCount = data?.summary?.total ?? items.length
  const ackedCount = data?.summary?.acked ?? items.filter((i) => i.deliveredState === 'acked').length
  const failedCount = data?.summary?.failed ?? items.filter((i) => i.deliveredState === 'failed' || i.deliveredState === 'uncertain').length

  return (
    <PageShell
      title="分享记录"
      purpose="她主动向你递来的每一次生活见闻、近况与回响。"
      dataSource="sharing/history"
      dataState={api ? state.kind : 'unconfigured'}
      actions={
        <Button variant="ghost" size="sm" loading={state.kind === 'loading'} onClick={() => setRevision((r) => r + 1)}>
          刷新
        </Button>
      }
    >
      <div className="dshc-life-hub">
        {state.kind === 'loading' ? (
          <Panel title="分享记录" variant="plain" state="loading">
            <div className="dshc-skeleton" data-dshc-size="block" />
          </Panel>
        ) : null}

        {state.kind === 'error' ? (
          <Notice kind="danger" variant="inline" title={`读取失败（${state.code}）`}>
            {state.message}
            <div className="dshc-read__meta">{state.hint}</div>
          </Notice>
        ) : null}

        {state.kind === 'empty' ? (
          <Panel icon={<Icon name="sharing" />} title="今日分享" variant="read" subtitle="事件 → 投递 → 回应">
            <div className="dshc-empty"><EmptyArt id="sharing" />{state.reason}</div>
            <p className="dshc-read__meta">
              这条原因来自后端运行态：当她触发主动分享且满足冷却与作息窗口时，投递回执会实时记录在这里。
            </p>
          </Panel>
        ) : null}

        {data ? (
          <>
            <div className="dshc-hub-kpis">
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">今日主动分享</span>
                <strong className="dshc-hub-kpi__value">{data.today?.count ?? 0} 条</strong>
                <span className="dshc-hub-kpi__sub">今日成功送达 {data.today?.deliveries ?? 0} 次</span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">今日收到回应</span>
                <strong className="dshc-hub-kpi__value">{data.today?.replied ?? 0} 次</strong>
                <span className="dshc-hub-kpi__sub">24 小时内产生后续对话记为已回应</span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">累计已送达</span>
                <strong className="dshc-hub-kpi__value">{ackedCount} / {totalCount}</strong>
                <span className="dshc-hub-kpi__sub">
                  {failedCount > 0 ? `待核对或失败 ${failedCount} 条` : '历史投递全部正常确认'}
                </span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">出站通道状态</span>
                <strong className="dshc-hub-kpi__value" style={{ fontSize: '1.05rem' }}>
                  {data.summary?.outboundReady === false ? '仅队列模式' : '运行正常'}
                </strong>
                <span className="dshc-hub-kpi__sub">
                  {data.summary?.outboundReady === false ? '未接入发送通道，仅落本地队列' : '主动调度器与出站队列已连接'}
                </span>
              </div>
            </div>

            <div className="dshc-hub-filters">
              <div className="dshc-hub-pills" role="group" aria-label="按投递状态筛选">
                {([
                  ['all', `全部 (${items.length})`],
                  ['acked', `已送达 (${items.filter((i) => i.deliveredState === 'acked').length})`],
                  ['other', `待发或异常 (${items.filter((i) => i.deliveredState !== 'acked').length})`],
                ] as const).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    className="dshc-hub-pill"
                    aria-pressed={stateFilter === key}
                    onClick={() => setStateFilter(key)}
                  >
                    {label}
                  </button>
                ))}
              </div>

              <div className="dshc-hub-pills" role="group" aria-label="按分享类型筛选">
                {(['all', 'discovery', 'life', 'loop', 'novel'] as const).map((key) => {
                  const count = key === 'all' ? items.length : items.filter((i) => i.shareKind === key).length
                  if (key !== 'all' && count === 0) return null
                  return (
                    <button
                      key={key}
                      type="button"
                      className="dshc-hub-pill"
                      aria-pressed={kindFilter === key}
                      onClick={() => setKindFilter(key)}
                    >
                      {key === 'all' ? '全部类型' : `${SHARE_KIND_LABELS[key]} (${count})`}
                    </button>
                  )
                })}
              </div>
            </div>

            <section className="dshc-share-feed" aria-label="分享明细时间轴">
              <div className="dshc-hub-pulse__head">
                <h3>分享明细（{filtered.length}）</h3>
                <span className="dshc-read__meta">按发送时间倒序排列，最新主动消息在最上方</span>
              </div>

              {filtered.length === 0 ? (
                <p className="dshc-read__meta" style={{ margin: '12px 0' }}>当前筛选条件下没有匹配的分享记录。</p>
              ) : (
                <ul className="dshc-share-list">
                  {filtered.map((item) => {
                    const { day, time } = fmtParts(item.sentAt)
                    const delivery = DELIVERY_LABELS[item.deliveredState ?? ''] ?? { label: item.deliveredState ?? '未确认', tone: 'empty' as const }
                    const reply = fmtParts(item.replyAt)
                    return (
                      <li key={`${item.eventId}-${item.sentAt ?? ''}`} className="dshc-share-item">
                        <div className="dshc-share-item__time">
                          <strong>{day} {time}</strong>
                          <span>{item.channel ? platformLabel(item.channel) : '默认通道'}</span>
                        </div>

                        <div className="dshc-share-item__body">
                          <p className="dshc-share-item__preview">{item.contentPreview}</p>
                          <div className="dshc-share-item__meta">
                            {item.shareKind ? (
                              <span className="dshc-proj-tag" data-tone={item.shareKind === 'discovery' ? 'creative' : item.shareKind === 'loop' ? 'loop' : undefined}>
                                {SHARE_KIND_LABELS[item.shareKind]}
                              </span>
                            ) : null}
                            <span>发送给：{item.contactName ?? '主人'}</span>
                            {item.attempts && item.attempts > 1 ? <span>尝试 {item.attempts} 次</span> : null}
                            {item.note ? <span>备注：{item.note}</span> : null}
                          </div>
                        </div>

                        <div className="dshc-share-item__status">
                          <span className={`dshc-badge dshc-badge--${delivery.tone}`}>{delivery.label}</span>
                          <span className="dshc-read__meta">
                            {item.replyAt ? `已回应 · ${reply.day} ${reply.time}` : '等待回响'}
                          </span>
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </>
        ) : null}
      </div>
    </PageShell>
  )
}
