import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { readRuntimeLogs, type LogCategory, type LogLevel, type LogQuery, type LogSnapshot, type RuntimeLog } from '../../api/runtime-logs.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { Button, Icon, Notice, Panel } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'

const LEVEL_LABELS: Readonly<Record<LogLevel, string>> = { info: '信息', warn: '警告', error: '错误' }
const CATEGORY_LABELS: Readonly<Record<LogCategory, string>> = {
  lifecycle: '启动与运行',
  channels: '消息通道',
  agent: '会话与任务',
  memory: '记忆与知识',
  life: '生活与日程',
  models: '模型与服务',
  panel: '面板接口',
  other: '其他',
}
const CATEGORY_LINKS: Partial<Record<LogCategory, { readonly page: string; readonly label: string }>> = {
  channels: { page: 'platforms', label: '查看平台连接' },
  models: { page: 'models', label: '查看模型设置' },
  memory: { page: 'security-diagnostics', label: '查看安全诊断' },
}
const REFRESH_INTERVAL_MS = 10_000
/** 距底部小于该像素数时视为「在底部」，自动滚动才不会打断正在阅读的人。 */
const FOLLOW_THRESHOLD_PX = 24

type CopyStatus = 'idle' | 'ok' | 'failed'

interface LogState {
  readonly query: LogQuery
  readonly pending: boolean
  readonly data?: LogSnapshot
  readonly updatedAt?: number
  readonly error?: string
}

function cannotRetry(code: string): boolean {
  return ['UNAUTHORIZED', 'UNAUTHENTICATED', 'FORBIDDEN_SCOPE', 'ROLE_TOO_LOW', 'NOT_FOUND', 'UNSUPPORTED_CAPABILITY'].includes(code)
}

function logErrorMessage(code: string): string {
  switch (code) {
    case 'UNAUTHORIZED':
    case 'UNAUTHENTICATED':
      return '请重新登录 DSH 后刷新。'
    case 'FORBIDDEN_SCOPE':
    case 'ROLE_TOO_LOW':
      return '请使用具备日志查看权限的 DSH 会话。'
    case 'NOT_FOUND':
    case 'UNSUPPORTED_CAPABILITY':
      return '当前宿主未提供运行日志查询，请检查陪伴插件版本。'
    default:
      return '请刷新重试。持续失败时可检查 DSH 连接和宿主运行状态。'
  }
}

/** 日志和复制输出使用保留毫秒的 UTC 时间。 */
function isoTime(time: string): string | undefined {
  const at = new Date(time)
  return Number.isNaN(at.valueOf()) ? undefined : at.toISOString()
}

function plainComponent(entry: RuntimeLog): string {
  return entry.component?.trim() || '-'
}

function plainCode(entry: RuntimeLog): string {
  return entry.code?.trim() || '-'
}

/**
 * 写入剪贴板：优先异步 Clipboard API，失败（飞牛多为普通 HTTP，
 * `navigator.clipboard` 不存在或 writeText 被拒）再走 `document.execCommand('copy')`。
 * 两条都失败返回 false，由调用方给出明确提示。
 */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard !== undefined && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // 继续走回退
  }
  return execCommandCopy(text)
}

function execCommandCopy(text: string): boolean {
  if (typeof document === 'undefined') return false
  const textarea = document.createElement('textarea')
  textarea.value = text
  textarea.setAttribute('readonly', '')
  textarea.setAttribute('aria-hidden', 'true')
  textarea.style.position = 'fixed'
  textarea.style.top = '0'
  textarea.style.left = '0'
  textarea.style.width = '1px'
  textarea.style.height = '1px'
  textarea.style.opacity = '0'
  textarea.style.pointerEvents = 'none'
  const active = document.activeElement instanceof HTMLElement ? document.activeElement : undefined
  document.body.appendChild(textarea)
  let copied = false
  try {
    textarea.focus({ preventScroll: true })
    textarea.select()
    textarea.setSelectionRange(0, text.length)
    copied = typeof document.execCommand === 'function' && document.execCommand('copy')
  } catch {
    copied = false
  } finally {
    textarea.remove()
    active?.focus({ preventScroll: true })
  }
  return copied
}

/** 把当前筛选的“这一页”整理成可直接贴给 AI 的纯文本。 */
function buildPageText(items: readonly RuntimeLog[], level: LogLevel | undefined, category: LogCategory | undefined, search: string, pageText: string): string {
  const lines = [
    '陪伴插件 · 运行日志（已脱敏，不含聊天正文）',
    `筛选：级别=${level === undefined ? '全部级别' : LEVEL_LABELS[level]} · 分类=${category === undefined ? '全部分类' : CATEGORY_LABELS[category]}${search ? ` · 已应用搜索条件` : ''}`,
    `${pageText}，共 ${items.length} 条，时间从旧到新。`,
    '格式：[时间] [级别] [组件] [错误码] 消息',
    '',
  ]
  for (const entry of items) {
    const time = isoTime(entry.time) ?? entry.time
    const suffix = entry.hint ? `｜提示：${entry.hint}` : ''
    lines.push(`[${time}] [${LEVEL_LABELS[entry.level]}] [${plainComponent(entry)}] [${plainCode(entry)}] ${entry.message}${suffix}`)
  }
  return `${lines.join('\n')}\n`
}

function LogLine({ entry, focus }: { readonly entry: RuntimeLog; readonly focus: (key: string) => void }) {
  const iso = isoTime(entry.time)
  const local = Number.isNaN(new Date(entry.time).valueOf()) ? '时间未知' : new Date(entry.time).toLocaleString('zh-CN', { hour12: false })
  return (
    <div className="dshc-runtime-logs__line" data-level={entry.level}>
      <div className="dshc-runtime-logs__line-text" title={entry.hint}>
        <time className="dshc-runtime-logs__time" dateTime={iso} title={local}>
          [{iso ? new Date(iso).toLocaleTimeString('zh-CN', { hour12: false }) + iso.slice(19,23) : entry.time}]
        </time>{' '}
        <span className="dshc-runtime-logs__severity" data-level={entry.level} title={LEVEL_LABELS[entry.level]}>
          [{LEVEL_LABELS[entry.level]}]
        </span>{' '}
        <span className="dshc-runtime-logs__component" data-empty={entry.component ? undefined : true}>
          [{plainComponent(entry)}]
        </span>{' '}
        <span className="dshc-runtime-logs__code" data-empty={entry.code ? undefined : true}>
          [{plainCode(entry)}]
        </span>{' '}
        {entry.trace ? <button className="dshc-runtime-logs__trace" title="只看这条消息的处理过程"
          onClick={() => focus(entry.trace!)}>#{entry.trace}</button> : null}
        <span className="dshc-runtime-logs__message">{entry.message}</span>
        {entry.body ? <div className="dshc-runtime-logs__body"><strong>{
          entry.code === 'DM_INBOUND' ? '来信' : entry.code === 'DM_QUOTE' ? '引用原文' :
          entry.code === 'DM_DRAFT' ? '草稿' : entry.code === 'DM_SENT' ? '已发出' : '尝试发送'
        }</strong>　{entry.body}</div> : null}
        <span className="dshc-sr-only">　{CATEGORY_LABELS[entry.category]}</span>
      </div>
    </div>
  )
}

export function RuntimeLogsPage({ transport, onNavigate }: {
  readonly transport: AnyTransport
  readonly onNavigate: (page: string) => void
}) {
  const [level, setLevel] = useState<LogLevel | undefined>(undefined)
  const [category, setCategory] = useState<LogCategory | undefined>(undefined)
  const [draft, setDraft] = useState('')
  const [search, setSearch] = useState('')
  const [cursors, setCursors] = useState<readonly number[]>([])
  const [auto, setAuto] = useState(true)
  const [flow, setFlow] = useState(false)
  const [details, setDetails] = useState(false)
  const focus = (key: string) => {
    setCursors([])
    setSearch(key)
    setDraft(key)
    setLevel(undefined)
    setCategory(undefined)
    setFollow(true)
  }
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<LogState | undefined>(undefined)
  const [follow, setFollow] = useState(true)
  const [copyStatus, setCopyStatus] = useState<CopyStatus>('idle')
  const [copyFallbackText, setCopyFallbackText] = useState('')

  const regionRef = useRef<HTMLDivElement | null>(null)
  const copyFallbackRef = useRef<HTMLTextAreaElement | null>(null)

  const before = cursors.at(-1)
  const query = useMemo<LogQuery>(() => ({ level, category, q: search || undefined, before,
    ...(flow ? { flow:'1' as const } : {}), ...(flow && details ? { details:'1' as const } : {}) }),
  [level, category, search, before, flow, details])

  useEffect(() => {
    let cancelled = false
    let inFlight = false
    let stopPolling = false
    async function refresh() {
      if (inFlight) return
      inFlight = true
      setState((previous) => previous?.query === query ? { ...previous, pending: true } : { query, pending: true })
      try {
        const data = await readRuntimeLogs(transport, query)
        if (!cancelled) setState({ query, data, pending: false, updatedAt: Date.now() })
      } catch (error) {
        const code = error instanceof PanelApiError ? error.code : 'UNKNOWN'
        stopPolling = cannotRetry(code)
        if (!cancelled) {
          setState((previous) => ({
            ...(previous?.query === query && !stopPolling ? previous : { query }),
            error: code,
            pending: false,
          }))
        }
      } finally {
        inFlight = false
      }
    }

    void refresh()
    const timer = auto && before === undefined ? window.setInterval(() => {
      if (!stopPolling && !document.hidden) void refresh()
    }, flow ? 2500 : REFRESH_INTERVAL_MS) : undefined
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearInterval(timer)
    }
  }, [transport, query, revision, auto, before, flow])

  const current = state?.query === query ? state : undefined
  const data = current?.data
  const pending = current?.pending ?? true
  const updatedAt = current?.updatedAt
  const error = current?.error
  const nextBefore = data?.nextBefore
  const link = category === undefined ? undefined : CATEGORY_LINKS[category]
  const hasFilters = level !== undefined || category !== undefined || search !== ''
  const items = useMemo<readonly RuntimeLog[]>(() => data?.items.slice().reverse() ?? [], [data])
  const latestPage = before === undefined

  /** 换筛选 / 换页 / 手动刷新后清掉复制结果，避免旧提示对应新内容。 */
  useEffect(() => {
    setCopyStatus('idle')
    setCopyFallbackText('')
  }, [query, revision])

  useEffect(() => {
    setFollow(true)
  }, [query])

  /** 复制彻底失败时把焦点和选区放到可手动复制的文本框上。 */
  useLayoutEffect(() => {
    if (copyStatus !== 'failed') return
    const node = copyFallbackRef.current
    if (node === null) return
    node.focus({ preventScroll: true })
    node.select()
    node.setSelectionRange(0, node.value.length)
  }, [copyStatus, copyFallbackText])

  /*
   * 自动滚动：本页内容变长（首屏到达 / 轮询带进新日志）或重新启用时贴到最新。
   * 关闭后不动滚动位置；轮询时若用户仍停在底部，新内容到达后继续贴在底部。
   * 轮询 pending 阶段不换数据，旧内容保持。
   */
  useLayoutEffect(() => {
    if (!follow) return
    const region = regionRef.current
    if (region === null) return
    region.scrollTop = region.scrollHeight
  }, [follow, items])

  useEffect(() => {
    const region = regionRef.current
    if (region === null || !follow) return
    const pauseOnScroll = () => {
      if (region.scrollHeight - region.scrollTop - region.clientHeight > FOLLOW_THRESHOLD_PX) setFollow(false)
    }
    region.addEventListener('scroll', pauseOnScroll, { passive: true })
    return () => region.removeEventListener('scroll', pauseOnScroll)
  }, [follow])

  function setAutoScroll(enabled: boolean) {
    setFollow(enabled)
    if (enabled) {
      const region = regionRef.current
      if (region !== null) region.scrollTop = region.scrollHeight
    }
  }

  const pageText = `第 ${cursors.length + 1} 页${latestPage ? '（最新）' : ''}`
  const copyText = useMemo(
    () => buildPageText(items, level, category, search, pageText),
    [items, level, category, search, pageText],
  )

  async function handleCopy() {
    if (items.length === 0) {
      setCopyStatus('failed')
      setCopyFallbackText('')
      return
    }
    const ok = await writeClipboard(copyText)
    if (ok) {
      setCopyStatus('ok')
      setCopyFallbackText('')
      return
    }
    // 两条路都失败：把整理好的文本放进可选文本框，并给出明确提示。
    setCopyFallbackText(copyText)
    setCopyStatus('failed')
  }

  const copyMessage = copyStatus === 'ok'
    ? `已复制${pageText}共 ${items.length} 条运行日志。`
    : copyStatus === 'failed'
      ? items.length === 0
        ? '当前页没有可复制的日志。'
        : '自动复制失败：下方已显示本页文本，请全选后手动复制（Ctrl+C 或长按复制）。'
      : ''

  return (
    <section className="dshc-runtime-logs dshc-stack" aria-label="运行日志">
      <Panel title="筛选" variant="read">
        <div className="dshc-runtime-logs__views">
          <div role="group" aria-label="日志视图">
            {(['运行事件','消息与连接'] as const).map((label,i) =>
              <button key={label} type="button" aria-pressed={flow === (i === 1)} onClick={() => {
                setFlow(i === 1); setDetails(false); focus(''); setCopyFallbackText(''); setCopyStatus('idle')
              }}>{label}</button>)}
          </div>
          {flow ? <label className="dshc-runtime-logs__auto">
            <input type="checkbox" checked={details} onChange={e => { setCursors([]); setDetails(e.currentTarget.checked) }} />
            显示收发正文与引用
          </label> : null}
        </div>
        {flow ? <div className="dshc-runtime-logs__sites">
          {['全部','抖音','B 站','QQ','微信','知乎','小黑盒','贴吧'].map((s,i) =>
            <button key={s} type="button" aria-pressed={search === (i ? s : '')} onClick={() => focus(i ? s : '')}>{s}</button>)}
        </div> : null}
        <form className="dshc-runtime-logs__filters" onSubmit={(event) => {
          event.preventDefault()
          setCursors([])
          setSearch(draft.trim())
        }}>
          <label className="dshc-runtime-logs__control">
            <span>级别</span>
            <select aria-label="级别" className="dshc-input" value={level ?? ''} onChange={(event) => {
              setCursors([])
              setLevel((event.currentTarget.value || undefined) as LogLevel | undefined)
            }}>
              <option value="">全部级别</option>
              {(Object.keys(LEVEL_LABELS) as LogLevel[]).map((key) => (
                <option key={key} value={key}>{LEVEL_LABELS[key]}{data ? `（${data.byLevel[key] ?? 0}）` : ''}</option>
              ))}
            </select>
          </label>
          <label className="dshc-runtime-logs__control">
            <span>分类</span>
            <select aria-label="分类" className="dshc-input" value={category ?? ''} onChange={(event) => {
              setCursors([])
              setCategory((event.currentTarget.value || undefined) as LogCategory | undefined)
            }}>
              <option value="">全部分类</option>
              {(Object.keys(CATEGORY_LABELS) as LogCategory[]).map((key) => (
                <option key={key} value={key}>{CATEGORY_LABELS[key]}{data ? `（${data.byCategory[key] ?? 0}）` : ''}</option>
              ))}
            </select>
          </label>
          <label className="dshc-runtime-logs__control dshc-runtime-logs__search">
            <span>搜索日志</span>
            <input type="search" className="dshc-input" value={draft} onChange={(event) => setDraft(event.currentTarget.value.slice(0, 120))} placeholder="内容、组件或错误码" />
          </label>
          <div className="dshc-runtime-logs__filter-actions">
            <Button type="submit" variant="primary">搜索</Button>
            {hasFilters || draft !== '' ? (
              <Button variant="ghost" onClick={() => {
                setCursors([])
                setLevel(undefined)
                setCategory(undefined)
                setDraft('')
                setSearch('')
              }}>重置筛选</Button>
            ) : null}
          </div>
        </form>
      </Panel>
      <Panel title="日志记录" variant="read" icon={<Icon name="logs" />}>
        <div className="dshc-runtime-logs__toolbar">
          <p className="dshc-runtime-logs__source dshc-read__meta">
            <span>来源 · 陪伴插件</span>
            {data ? <span>保留 {data.retained} / {data.capacity} 条</span> : null}
            {data?.persistent === false ? <span>仅保留本次运行记录</span> : null}
            {updatedAt === undefined ? null : <span>更新于 {new Date(updatedAt).toLocaleTimeString('zh-CN', { hour12: false })}</span>}
            {pending && data !== undefined ? <span>同步中…</span> : null}
          </p>
          <div className="dshc-runtime-logs__actions">
            {link ? <Button variant="ghost" size="sm" onClick={() => onNavigate(link.page)}>{link.label}</Button> : null}
            <label className="dshc-runtime-logs__auto">
              <input type="checkbox" checked={auto && before === undefined} disabled={before !== undefined} onChange={(event) => setAuto(event.currentTarget.checked)} />
              自动刷新（{flow ? '2.5' : '10'} 秒）
            </label>
            <Button variant="secondary" size="sm" loading={pending} onClick={() => setRevision((value) => value + 1)}>刷新</Button>
          </div>
        </div>
        {error === undefined ? null : (
          <Notice kind="warn" variant="inline" title="读取失败">
            {logErrorMessage(error)}{data === undefined ? '' : ' 当前显示上次读取的结果。'}
          </Notice>
        )}
        <p className="dshc-runtime-logs__privacy dshc-read__meta">
          {flow ? '仅主人可见，保留最近 24 小时内最多 500 条事件。正文最多 1,200 字，隐藏常见敏感信息，复制日志时不带正文。' :
            '此视图只显示脱敏的运行事件。'}
        </p>
        <GuideDetail title="同一编号下有哪些记录">可按处理顺序核对来信、引用、消息合并、模型调用、工具执行、回复草稿和平台回执。</GuideDetail>
        <div className="dshc-runtime-logs__console">
          <div className="dshc-runtime-logs__console-bar">
            <span className="dshc-runtime-logs__console-title">
              <span aria-hidden="true">›_</span> 终端
              {data ? <span className="dshc-read__meta">· 本页 {items.length} 行</span> : null}
            </span>
            <div className="dshc-runtime-logs__console-actions">
              <label className="dshc-runtime-logs__auto">
                <input
                  type="checkbox"
                  role="switch"
                  aria-label="自动滚动到最新"
                  checked={follow}
                  onChange={(event) => setAutoScroll(event.currentTarget.checked)}
                />
                自动滚动
              </label>
              <Button variant="secondary" size="sm" disabled={items.length === 0} onClick={() => { void handleCopy() }}>复制本页</Button>
              <Button variant="ghost" size="sm" disabled={latestPage || pending} onClick={() => {
                setCursors([])
                setAutoScroll(true)
              }}>最新</Button>
            </div>
          </div>
          <div className="dshc-runtime-logs__console-meta dshc-read__meta">
            <span>{pageText}</span>
            <span>{hasFilters ? '筛选结果 · 按时间从旧到新' : '按时间从旧到新'}</span>
            {follow ? <span>自动滚动开</span> : (
              <button type="button" className="dshc-runtime-logs__linkbtn" onClick={() => setAutoScroll(true)}>已暂停滚动 · 回到最新</button>
            )}
          </div>
          <div
            className="dshc-runtime-logs__viewport"
            ref={regionRef}
            role="region"
            aria-label="运行日志终端"
            tabIndex={0}
            data-follow={follow ? 'true' : 'false'}
          >
            {items.length === 0 ? (
              <p className="dshc-runtime-logs__empty" role="status">
                {data === undefined ? (pending ? '正在读取运行日志…' : '') : hasFilters ? '没有符合筛选条件的日志。' : '暂无运行日志。'}
              </p>
            ) : (
              <ol className="dshc-runtime-logs__entries" aria-label="运行日志记录">
                {items.map((entry) => (
                  <li key={entry.id} className="dshc-runtime-logs__entry">
                    <LogLine entry={entry} focus={focus} />
                  </li>
                ))}
              </ol>
            )}
          </div>
          <span className="dshc-sr-only" aria-live="polite" aria-atomic="true" id="dshc-runtime-logs-copy-live">
            {copyStatus === 'idle' ? '' : copyMessage}
          </span>
          {copyStatus !== 'ok' ? null : (
            <p className="dshc-runtime-logs__copy-ok" role="status">{copyMessage}</p>
          )}
          {copyStatus !== 'failed' ? null : (
            <div className="dshc-runtime-logs__copy-fallback">
              <p className="dshc-runtime-logs__copy-warn" role="alert">{copyMessage}</p>
              {copyFallbackText === '' ? null : (
                <textarea
                  ref={copyFallbackRef}
                  className="dshc-runtime-logs__copy-text"
                  readOnly
                  spellCheck={false}
                  aria-label="本页日志文本（请手动复制）"
                  value={copyFallbackText}
                  onFocus={(event) => { if (event.currentTarget instanceof HTMLTextAreaElement) event.currentTarget.select() }}
                />
              )}
            </div>
          )}
        </div>
        {before === undefined && nextBefore === undefined ? null : (
          <nav className="dshc-runtime-logs__pagination" aria-label="日志分页">
            <Button size="sm" variant="secondary" disabled={before === undefined || pending} onClick={() => setCursors((value) => value.slice(0, -1))}>较新</Button>
            <span className="dshc-read__meta">第 {cursors.length + 1} 页</span>
            <Button size="sm" variant="secondary" disabled={nextBefore === undefined || pending} onClick={() => {
              if (nextBefore !== undefined) setCursors((value) => [...value, nextBefore])
            }}>较旧</Button>
          </nav>
        )}
      </Panel>
    </section>
  )
}
