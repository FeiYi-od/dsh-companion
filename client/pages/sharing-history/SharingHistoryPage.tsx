/**
 * 分享记录页（重构版：顶部运行状态与 KPI + 筛选胶囊 + 液态玻璃时间轴流）
 */
import { useEffect, useState, type SyntheticEvent } from 'react'
import { Button, Icon, Input, Notice, Panel } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { PageShell } from '../PageShell.tsx'
import {
  PanelApiError,
  platformLabel,
  type PanelApi,
  type SharingHistoryModel,
  type SharingItemModel,
  type WatchQueueItemModel,
  type WatchQueueStatus,
  type WatchQueueViewModel,
} from '../../api/companion.ts'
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

// 旧版 replyAt 只说明后续有过对话，不能推断该话题得到回应。
function topicFeedback(item: SharingItemModel) {
  if (item.deliveredState !== 'acked') return undefined
  return item.feedback?.trim() || '未记录反馈'
}

const WATCH_PLATFORM_LABELS: Readonly<Record<string, string>> = {
  bilibili: 'B站',
  douyin: '抖音',
  zhihu: '知乎',
  web: '网页',
}

function watchPlatformName(platform: string): string {
  return WATCH_PLATFORM_LABELS[platform.toLowerCase()] ?? platformLabel(platform)
}

function watchStatusBadge(item: WatchQueueItemModel): { readonly label: string; readonly tone: string } {
  const map: Readonly<Record<WatchQueueStatus, { readonly label: string; readonly tone: string }>> = {
    queued: { label: '排队等空档', tone: 'empty' },
    scheduled: {
      label: item.scheduledForIso ? `已排入日程 ${fmtParts(item.scheduledForIso).time}` : '已排入日程',
      tone: 'info',
    },
    watching: { label: '正在观看', tone: 'info' },
    watched: { label: ['douyin','bilibili'].includes(item.platform) && !item.summary?.startsWith('【全程分段分析') ? '已有摘要' : '已看完', tone: 'ready' },
    failed: { label: '未完成', tone: 'error' },
  }
  return map[item.status] ?? { label: item.status, tone: 'empty' }
}

function extractDroppedLink(dataTransfer: DataTransfer): string {
  const uriList = dataTransfer.getData('text/uri-list')
  if (uriList) {
    const firstUri = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0 && !line.startsWith('#'))
    if (firstUri) return firstUri
  }
  return dataTransfer.getData('text/plain').trim()
}

function isWatchLink(raw: string): boolean {
  try {
    const url = new URL(raw)
    return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
      /(^|\.)(bilibili\.com|b23\.tv|douyin\.com|zhihu\.com)$/i.test(url.hostname)
  } catch {
    return false
  }
}

function formatError(error: unknown, fallback: string): string {
  if (error instanceof PanelApiError) return error.message
  if (error instanceof Error && error.message.length > 0) return error.message
  return fallback
}

interface WatchQueueSectionProps {
  readonly api?: PanelApi
  readonly refreshToken: number
}

function WatchQueueSection({ api, refreshToken }: WatchQueueSectionProps) {
  const [queue, setQueue] = useState<WatchQueueViewModel | undefined>(undefined)
  const [queueLoading, setQueueLoading] = useState(false)
  const [queueError, setQueueError] = useState<string | undefined>(undefined)
  const [linkText, setLinkText] = useState('')
  const [noteText, setNoteText] = useState('')
  const [isDragging, setIsDragging] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [revision, setRevision] = useState(0)
  const [retrying, setRetrying] = useState(false)
  const [removingId, setRemovingId] = useState<string | undefined>(undefined)
  const [feedback, setFeedback] = useState<{ readonly tone: 'ok' | 'error'; readonly text: string } | undefined>(undefined)

  useEffect(() => {
    const load = api?.sharingWatchQueue
    if (!load) {
      setQueue(undefined)
      return
    }
    let cancelled = false
    setQueueLoading(true)
    setQueueError(undefined)
    void load()
      .then((view) => {
        if (!cancelled) setQueue(view)
      })
      .catch((error: unknown) => {
        if (!cancelled) setQueueError(formatError(error, '读取待看清单失败'))
      })
      .finally(() => {
        if (!cancelled) setQueueLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [api, refreshToken, revision])

  useEffect(() => {
    if (!queue?.items.some(item => ['douyin','bilibili'].includes(item.platform) && item.status === 'watching') || queueError) return
    const timer = setTimeout(() => setRevision(n => n + 1), 3500)
    return () => clearTimeout(timer)
  }, [queue, queueError])

  async function retry(queueId: string, next = false) {
    if (retrying || !api?.addSharingWatchLink) return
    setRetrying(true)
    setFeedback(undefined)
    try {
      setQueue(await api.addSharingWatchLink(next?{nextId:queueId}:{ retryId: queueId }))
    } catch (error) {
      setFeedback({ tone: 'error', text: formatError(error, next?'暂时找不到可核对的下一集。':'重试失败，请刷新后再试。') })
    } finally {
      setRetrying(false)
    }
  }

  async function submitLink(rawText: string, rawNote: string) {
    const trimmedText = rawText.trim()
    const trimmedNote = rawNote.trim()
    if (!trimmedText) {
      setFeedback({ tone: 'error', text: '请先粘贴链接或分享口令，或直接拖入卡片。' })
      return
    }
    const add = api?.addSharingWatchLink
    if (!add) {
      setFeedback({ tone: 'error', text: '当前面板未连接待看清单写入接口。' })
      return
    }
    setSubmitting(true)
    setFeedback(undefined)
    try {
      const next = await add({
        text: trimmedText,
        ...(trimmedNote ? { note: trimmedNote } : {}),
      })
      setQueue(next)
      setLinkText('')
      setNoteText('')
      setFeedback({ tone: 'ok', text: '已加入待看单，她会在合适空档去看。' })
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: formatError(error, '加入待看单失败，请检查链接后重试。') })
    } finally {
      setSubmitting(false)
    }
  }

  function handleFormSubmit(event: SyntheticEvent<Element>) {
    event.preventDefault()
    void submitLink(linkText, noteText)
  }

  function handleDragOver(event: globalThis.DragEvent) {
    event.preventDefault()
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy'
    if (!isDragging) setIsDragging(true)
  }

  function handleDragLeave(event: globalThis.DragEvent) {
    const current = event.currentTarget instanceof Node ? event.currentTarget : null
    if (!current || !current.contains(event.relatedTarget as Node | null)) {
      setIsDragging(false)
    }
  }

  function handleDrop(event: globalThis.DragEvent) {
    event.preventDefault()
    setIsDragging(false)
    const dropped = event.dataTransfer ? extractDroppedLink(event.dataTransfer) : ''
    if (!dropped) {
      setFeedback({ tone: 'error', text: '没有从拖拽内容里读到可用链接或口令。' })
      return
    }
    setLinkText(dropped)
    if (api?.addSharingWatchLink && !submitting) {
      void submitLink(dropped, noteText)
    }
  }

  async function handleRemove(queueId: string) {
    const remove = api?.removeSharingWatchLink
    if (!remove) return
    setRemovingId(queueId)
    setFeedback(undefined)
    try {
      const next = await remove(queueId)
      setQueue(next)
    } catch (error: unknown) {
      setFeedback({ tone: 'error', text: formatError(error, '移除待看条目失败。') })
    } finally {
      setRemovingId(undefined)
    }
  }

  const items = queue?.items ?? []
  const stats = queue?.stats

  return (
    <section className="dshc-watch-card dshc-glass dshc-glass--2" aria-label="丢个链接给她看">
      <div className="dshc-watch-card__head">
        <h3 className="dshc-watch-card__title">
          <Icon name="sharing" size={18} />
          丢个链接给她看
        </h3>
        {stats ? (
          <div className="dshc-watch-stats">
            <span className="dshc-badge dshc-badge--empty">待看 {stats.queued + stats.scheduled + stats.watching}</span>
            <span className="dshc-badge dshc-badge--ready">已看 {stats.watched}</span>
            {stats.failed > 0 ? <span className="dshc-badge dshc-badge--error">失败 {stats.failed}</span> : null}
          </div>
        ) : null}
      </div>

      <div
        className="dshc-watch-dropzone"
        data-dragging={isDragging ? 'true' : undefined}
        onDragEnter={handleDragOver}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <GuideDetail title="看完之后">她会把看过的内容归档到知识库，再和你聊感想。</GuideDetail>

        <form className="dshc-watch-form" onSubmit={handleFormSubmit}>
          <div className="dshc-watch-form__row">
            <Input
              aria-label="分享链接或口令"
              value={linkText}
              disabled={submitting}
              placeholder="拖入或粘贴链接、抖音分享口令"
              onChange={(event) => {
                setLinkText(event.currentTarget.value)
                if (feedback) setFeedback(undefined)
              }}
            />
            <Input
              aria-label="附言（可选）"
              value={noteText}
              disabled={submitting}
              placeholder="附言（可选）"
              onChange={(event) => setNoteText(event.currentTarget.value)}
            />
            <Button
              type="submit"
              variant="primary"
              loading={submitting}
              disabled={!api?.addSharingWatchLink || !linkText.trim()}
            >
              加入待看单
            </Button>
          </div>
          {feedback ? (
            <p className="dshc-watch-form__feedback" data-tone={feedback.tone} role={feedback.tone === 'error' ? 'alert' : 'status'}>
              {feedback.text}
            </p>
          ) : null}
        </form>
      </div>

      <div className="dshc-watch-list-wrap">
        <div className="dshc-watch-list-wrap__head">
          <h4>待看与已看清单（{items.length}）</h4>
          {queueLoading ? <span className="dshc-read__meta">正在同步清单…</span> : null}
        </div>

        {queueError ? (
          <Notice kind="warn" variant="inline" title="待看清单读取失败">
            {queueError}
          </Notice>
        ) : null}

        {!queueError && items.length === 0 ? (
          <p className="dshc-read__meta">
            {queue?.reason ?? '待看清单为空。'}
          </p>
        ) : null}

        {items.length > 0 ? (
          <ul className="dshc-watch-list">
            {items.map((item) => {
              const badge = watchStatusBadge(item)
              const title = item.resolvedTitle ?? item.titleHint
              const safeUrl = isWatchLink(item.url)
              const displayTitle = title && title !== item.url ? title : safeUrl ? item.url : '待看内容'
              return (
                <li key={item.queueId} className="dshc-watch-item">
                  <div className="dshc-watch-item__main">
                    <div className="dshc-watch-item__top">
                      <span className="dshc-watch-item__platform">{watchPlatformName(item.platform)}</span>
                      <span className="dshc-watch-item__title">{displayTitle}</span>
                    </div>
                    {safeUrl && displayTitle !== item.url ? (
                      <a className="dshc-watch-item__link" href={item.url} target="_blank" rel="noopener noreferrer">
                        {item.url}
                      </a>
                    ) : null}
                    {item.senderNote ? <p className="dshc-watch-item__note">附言：{item.senderNote}</p> : null}
                    {item.summary ? <p className="dshc-watch-item__summary">{item.summary}</p> : null}
                    {item.status === 'failed' && item.errorReason ? (
                      <p className="dshc-watch-item__error">原因：{item.errorReason}</p>
                    ) : null}
                  </div>
                  <div className="dshc-watch-item__actions">
                    <span className={`dshc-badge dshc-badge--${badge.tone}`}>{badge.label}</span>
                    {['douyin','bilibili'].includes(item.platform) && item.status==='watched' && api?.addSharingWatchLink ? (
                      <Button size="sm" variant="secondary" disabled={retrying||queueLoading||submitting||!!removingId}
                        onClick={()=>{void retry(item.queueId,true)}}>看下一集</Button>
                    ):null}
                    {['douyin','bilibili'].includes(item.platform) && (item.status === 'failed' ||
                      (item.status==='watched' && !item.summary?.startsWith('【全程分段分析'))) && api?.addSharingWatchLink ? (
                      <Button size="sm" variant="secondary" disabled={retrying || queueLoading || submitting || !!removingId}
                        onClick={() => { void retry(item.queueId) }}>完整观看</Button>
                    ) : null}
                    {api?.removeSharingWatchLink ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        loading={removingId === item.queueId}
                        disabled={removingId !== undefined}
                        onClick={() => { void handleRemove(item.queueId) }}
                      >
                        移除
                      </Button>
                    ) : null}
                  </div>
                </li>
              )
            })}
          </ul>
        ) : null}
      </div>
    </section>
  )
}

export function SharingHistoryPage({ api }: SharingHistoryPageProps) {
  const [revision, setRevision] = useState(0)
  const [stateFilter, setStateFilter] = useState<StateFilter>('all')
  const [kindFilter, setKindFilter] = useState<KindFilter>('all')
  const [feedbackFilter, setFeedbackFilter] = useState('')

  const state = useResource<SharingHistoryModel>(
    api ? () => api.sharingHistory(60) : undefined,
    sharingIsEmpty,
    `sharing:${revision}`,
  )

  const data = state.kind === 'ready' ? state.data : undefined
  const items = data?.items ?? []
  const feedbackOptions = [...new Set(items.map(topicFeedback).filter((v): v is string => !!v))]
  const selectedFeedback = feedbackOptions.includes(feedbackFilter) ? feedbackFilter : ''
  const filtered = items.filter(
    (item) => matchesState(item, stateFilter) && (kindFilter === 'all' || item.shareKind === kindFilter)
      && (!selectedFeedback || topicFeedback(item) === selectedFeedback),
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
          <>
            <WatchQueueSection api={api} refreshToken={revision} />
            <Panel icon={<Icon name="sharing" />} title="今日分享" variant="read">
              <div className="dshc-empty"><EmptyArt id="sharing" />{state.reason}</div>
            </Panel>
          </>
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
                <strong className="dshc-hub-kpi__value">{data.today?.replied === undefined ? '—' : data.today.replied + ' 次'}</strong>
                <span className="dshc-hub-kpi__sub">按话题记录反馈，未回应不代表不喜欢</span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">累计已送达</span>
                <strong className="dshc-hub-kpi__value">{ackedCount} / {totalCount}</strong>
                <span className="dshc-hub-kpi__sub">
                  {failedCount > 0 ? `待核对或失败 ${failedCount} 条` : ackedCount === totalCount ? '全部确认送达' : '仍有消息待送达'}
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

            <WatchQueueSection api={api} refreshToken={revision} />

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
                    onClick={() => { setStateFilter(key); if (key === 'other') setFeedbackFilter('') }}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {feedbackOptions.length > 0 && <select className="dshc-input dshc-share-feedback-filter" aria-label="按话题反馈筛选"
                value={selectedFeedback} onChange={event => {
                  setFeedbackFilter(event.currentTarget.value)
                  if (stateFilter === 'other') setStateFilter('all')
                }}>
                <option value="">全部反馈</option>
                {feedbackOptions.map(label => <option key={label} value={label}>{label}</option>)}
              </select>}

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
              </div>

              {filtered.length === 0 ? (
                <p className="dshc-read__meta" style={{ margin: '12px 0' }}>当前筛选条件下没有匹配的分享记录。</p>
              ) : (
                <ul className="dshc-share-list">
                  {filtered.map((item) => {
                    const { day, time } = fmtParts(item.sentAt)
                    const delivery = DELIVERY_LABELS[item.deliveredState ?? ''] ?? { label: item.deliveredState ?? '未确认', tone: 'empty' as const }
                    const feedback = topicFeedback(item)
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
                          {feedback && feedback !== delivery.label && <span className="dshc-share-feedback" data-known={!!item.feedback?.trim()}>
                            {feedback}
                          </span>}
                          {feedback && item.replyAt && <span className="dshc-read__meta">
                            后续对话 · {reply.day} {reply.time}
                          </span>}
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
