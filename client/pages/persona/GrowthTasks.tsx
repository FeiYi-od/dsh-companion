import { useCallback, useEffect, useRef, useState } from 'react'
import { TASK_STATES, type GrowthAction, type TaskAction, type TaskView } from '../../api/growth.ts'
import { Button, Icon, Panel } from '../../design-system/components/index.ts'

const kinds = { reminder: '提醒', video: '视频', summary: '总结', manual: '手动任务' }
const verbs = { cancel: '取消任务', retry: '重试', defer: '延期', confirm: '已自行处理' }
const confirmations = { cancel: '确认取消', retry: '确认重试', defer: '确认延期', confirm: '确认已处理' }
const minute = 60_000
const pageSize = 3
type Selection = { task: TaskView; op: TaskAction }

// 面板和执行端可能位于不同时区，显示和录入始终按任务时区互逆换算。
function wallTime(at: number, offset: number) {
  return new Date(at + offset * minute).toISOString().slice(0, 16)
}
function timezone(offset: number) {
  const value = Math.abs(offset)
  return 'UTC' + (offset < 0 ? '−' : '+') + String(Math.floor(value / 60)).padStart(2, '0')
    + ':' + String(value % 60).padStart(2, '0')
}

// 只发送单个视频定位信息。链接不加载、不预览，也不转发跟踪参数。
function videoLink(value: string) {
  if (value.length > 2048 || /[\s\\\p{C}#]|https?:\/\/.*https?:\/\//iu.test(value)) return
  let url: URL
  try { url = new URL(value) } catch { return }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return
  const { hostname, pathname, origin, searchParams } = url
  if (/^(?:www\.|m\.)?bilibili\.com$/u.test(hostname) && /^\/video\/BV[1-9A-HJ-NP-Za-km-z]{10}\/?$/u.test(pathname)) {
    const pages = searchParams.getAll('p')
    if (!pages.length) return origin + pathname
    if (pages.length === 1 && /^[1-9]\d{0,3}$/u.test(pages[0]!)) return origin + pathname + '?p=' + pages[0]
  }
  if ((hostname === 'b23.tv' && /^\/[\w-]{1,64}\/?$/u.test(pathname))
    || (hostname === 'v.douyin.com' && /^\/[\w-]{3,100}\/?$/u.test(pathname))) return origin + pathname
  if (!['douyin.com', 'www.douyin.com', 'm.douyin.com', 'www.iesdouyin.com'].includes(hostname)) return
  const direct = /^\/(?:share\/)?video\/(\d{6,24})\/?$/u.exec(pathname)?.[1]
  const modal = searchParams.getAll('modal_id')
  if (modal.length > 1 || (direct && modal.length && direct !== modal[0])) return
  const id = direct ?? modal[0]
  if (id && /^\d{6,24}$/u.test(id)) return 'https://www.douyin.com/video/' + id
}

function TaskDialog({ selection, offset, close, submit }: {
  selection: Selection
  offset: number
  close: () => void
  submit: (body: GrowthAction) => void
}) {
  const { task, op } = selection
  const dialog = useRef<HTMLDialogElement | null>(null)
  const [value, setValue] = useState('')
  const [invalid, setInvalid] = useState(false)
  const linkAllowed = op === 'retry' && task.status === 'waiting' && task.kind === 'video' && !task.result
  const timeLabel = task.result ? '新反馈时间' : '新执行时间'
  const minimum = () => Math.floor(Math.max(Date.now(), task.result ? task.reportAt : task.dueAt) / minute) * minute + minute
  const maximum = () => Date.now() + 366 * 24 * 60 * minute
  const confirm = () => {
    const { id, revision } = task
    if (linkAllowed && value.trim()) {
      const url = videoLink(value.trim())
      if (!url) return setInvalid(true)
      return submit({ action: 'task', id, revision, op: 'retry', url })
    }
    if (op !== 'defer') return submit({ action: 'task', id, revision, op })
    const dueAt = Date.parse(value + 'Z') - offset * minute
    if (!Number.isFinite(dueAt) || dueAt < minimum() || dueAt > maximum() || wallTime(dueAt, offset) !== value) {
      setInvalid(true)
      return
    }
    submit({ action: 'task', id, revision, op, dueAt })
  }
  useEffect(() => {
    const node = dialog.current
    if (!node) return
    node.addEventListener('cancel', close)
    node.showModal()
    return () => {
      node.removeEventListener('cancel', close)
      node.close()
    }
  }, [close])
  return <dialog ref={dialog} className="dshc-growth-dismiss" aria-label={verbs[op]}>
    <strong>{op === 'confirm' ? '确认已自行处理' : verbs[op]}「{task.title}」？</strong>
    {op === 'confirm' && <p>请主人核实这项任务已处理。插件只记录你的确认，不代执行，也不发送反馈。</p>}
    {op === 'defer' && <label className="dshc-task-date">
      {timeLabel}（{timezone(offset)}）
      <input className="dshc-input" type="datetime-local" aria-label={timeLabel}
        min={wallTime(minimum(), offset)} max={wallTime(maximum(), offset)} value={value}
        onChange={event => { setValue(event.currentTarget.value); setInvalid(false) }}/>
    </label>}
    {linkAllowed && <label className="dshc-task-date">
      B站或抖音视频链接（选填）
      <input className="dshc-input" type="url" inputMode="url" autoComplete="off" spellCheck={false}
        placeholder="粘贴单条视频链接" value={value} onChange={event => { setValue(event.currentTarget.value); setInvalid(false) }}/>
    </label>}
    {invalid && <p role="alert">{linkAllowed ? '请填写单条 B站或抖音 HTTPS 视频链接。'
      : '请选择晚于现在和原计划、且在未来一年内的时间。'}</p>}
    <div className="dshc-growth-line">
      <Button type="button" variant="ghost" onClick={close}>返回</Button>
      <Button type="button" variant={op === 'cancel' ? 'danger' : 'primary'} onClick={confirm}>
        {confirmations[op]}
      </Button>
    </div>
  </dialog>
}

function TaskRow({ task, offset, busy, choose }: {
  task: TaskView; offset: number; busy: boolean; choose: (selection: Selection) => void
}) {
  const { status, title, kind, attempts, sentAt, prerequisite, result, evidence, reason } = task
  const terminal = status === 'completed' || status === 'cancelled'
  const sending = status === 'running' && !!result
  const cancelOnly = status === 'running' || reason.includes('回执未确认')
  const date = (at: number) => wallTime(at, offset).replace('T', ' ')
  const details = [
    ['前置条件', prerequisite], ['执行结果', result], ['完成依据', evidence],
    [status === 'failed' ? '失败原因' : status === 'waiting' ? '等待原因' : '说明', reason],
  ] as const
  const action = (op: TaskAction) => <Button type="button" size="sm" variant={op === 'retry' || op === 'confirm' ? 'primary' : 'ghost'}
    disabled={busy} aria-haspopup="dialog" aria-label={verbs[op] + ' ' + title}
    onClick={() => choose({ task, op })}>{verbs[op]}</Button>
  return <li className="dshc-task-row">
    <div className="dshc-task-main">
      <div className="dshc-growth-line">
        <span className="dshc-growth-kind" data-status={status}>
          {sending ? '反馈发送中' : status === 'pending' && result ? '等待反馈' : TASK_STATES[status]}
        </span>
        <strong>{title}</strong>
      </div>
      <small>{kinds[kind]} · {kind !== 'manual' && <>已尝试 {attempts} 次 · </>}更新于 {date(task.updatedAt)}</small>
      <div className="dshc-task-times">
        <span><small>执行时间</small>{date(task.dueAt)}</span>
        {kind !== 'manual' && <span><small>反馈时间</small>{date(task.reportAt)}</span>}
      </div>
    </div>
    <dl className="dshc-task-details">
      {details.map(([label, text]) => text && <div key={label}><dt>{label}</dt><dd>{text}</dd></div>)}
      {sentAt !== undefined && <div><dt>反馈回执</dt><dd>已反馈 · {date(sentAt)}</dd></div>}
    </dl>
    {!terminal && !sending && <div className="dshc-growth-line dshc-task-actions">
      {!cancelOnly && action('defer')}
      {!cancelOnly && kind === 'manual' && status === 'waiting' && action('confirm')}
      {!cancelOnly && kind !== 'manual' && (status === 'waiting' || status === 'failed') && action('retry')}
      {action('cancel')}
    </div>}
  </li>
}

export function GrowthTasks({ tasks, enabled, offset, busy, send }: {
  tasks: TaskView[]
  enabled: boolean
  offset: number
  busy: boolean
  send: (body: GrowthAction) => Promise<boolean>
}) {
  const [filter, setFilter] = useState('')
  const [index, setIndex] = useState(0)
  const [selection, choose] = useState<Selection | null>(null)
  const close = useCallback(() => choose(null), [])
  const [receipt, setReceipt] = useState('')
  useEffect(() => {
    if (!receipt) return
    const timer = window.setTimeout(() => setReceipt(''), 6000)
    return () => window.clearTimeout(timer)
  }, [receipt])
  const filtered = filter ? tasks.filter(row => row.status === filter) : tasks
  const pages = Math.ceil(filtered.length / pageSize)
  const page = Math.max(0, Math.min(index, pages - 1))
  const rows = filtered.slice(page * pageSize, (page + 1) * pageSize)
  async function submit(body: GrowthAction) {
    close()
    setReceipt('')
    if (await send(body)) {
      if (body.action === 'task') setReceipt(body.op === 'confirm' ? '已提交手动确认' : verbs[body.op] + '请求已受理')
      if (body.action === 'taskSettings') setReceipt('自动执行设置已更新')
    }
  }
  return <Panel title="个人待办与承诺" icon={<Icon name="calendar"/>} variant="glass" flush
    subtitle={tasks.length + ' 项'}
    actions={<label className="dshc-task-toggle">
      <input type="checkbox" role="switch" checked={enabled} disabled={busy}
        onChange={event => void submit({ action: 'taskSettings', enabled: event.currentTarget.checked })}/>
      自动执行
    </label>}>
    <div className="dshc-task-board">
      <div className="dshc-growth-line dshc-task-bar">
        <select aria-label="任务状态" className="dshc-input" value={filter}
          onChange={event => { setFilter(event.currentTarget.value); setIndex(0) }}>
          <option value="">全部状态</option>
          {Object.entries(TASK_STATES).map(([key, label]) => <option value={key} key={key}>{label}</option>)}
        </select>
        <small>{timezone(offset)} · {enabled ? '每 30 秒刷新' : '自动执行已暂停'}</small>
        {receipt && <span role="status">{receipt}</span>}
      </div>
      {rows.length ? <ul aria-label="任务列表">
        {rows.map(task => <TaskRow task={task} key={task.id} offset={offset} busy={busy} choose={choose}/>)}
      </ul> : <p className="dshc-growth-empty">{filter ? '没有符合此状态的任务' : '暂无个人待办与承诺'}</p>}
      {pages > 1 && <div className="dshc-growth-line">
        <Button type="button" size="sm" variant="ghost" disabled={!page} onClick={() => setIndex(page - 1)}>上一页</Button>
        <small>{page + 1} / {pages} 页</small>
        <Button type="button" size="sm" variant="ghost" disabled={page + 1 >= pages} onClick={() => setIndex(page + 1)}>下一页</Button>
      </div>}
    </div>
    {selection && !busy && tasks.includes(selection.task) &&
      <TaskDialog selection={selection} offset={offset} close={close} submit={submit}/>}
  </Panel>
}
