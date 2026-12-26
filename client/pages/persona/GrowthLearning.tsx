import { useCallback, useEffect, useRef, useState } from 'react'
import type { Adjustment, ArchiveOverview } from '../../api/growth.ts'
import { Button, Icon, Panel } from '../../design-system/components/index.ts'

const number = new Intl.NumberFormat('zh-CN')
const updated = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' })
const statusLabels: Record<Adjustment['status'], string> = {
  observing: '观察中', trial: '试行中', kept: '已保留', weakened: '已减弱', revoked: '已撤销',
}

export function GrowthArchive({ archive }: { archive: ArchiveOverview }) {
  const [day, setDay] = useState('')
  const { days, events, earliest, latest, recent } = archive
  const active = recent.find(row => row.day === day) ?? recent[0]
  const showYear = recent.some(row => row.day.slice(0, 4) !== recent[0]?.day.slice(0, 4))
  const period = earliest && latest ? earliest === latest ? earliest : earliest + ' 至 ' + latest
    : earliest ? earliest + ' 起' : latest ? '截至 ' + latest : ''
  return <Panel title="长期记忆概览" variant="glass" icon={<Icon name="calendar"/>} flush>
    <div className="dshc-growth-archive">
      <div className="dshc-growth-totals">
        <div><small>记忆总量</small><strong>{number.format(events)} 条</strong></div>
        <div><small>活动日</small><strong>{number.format(days)} 天</strong></div>
        {period && <div><small>记录跨度</small><span>{period}</span></div>}
      </div>
      {active ? <>
        <div className="dshc-growth-days" role="group" aria-label="最近活动日">
          {recent.map(row => <button key={row.day} type="button" aria-label={row.day}
            aria-pressed={row.day === active.day} onClick={() => setDay(row.day)}>
            {showYear && <span>{row.day.slice(0, 4)}</span>}
            {row.day.slice(5).replace('-', '/')}
          </button>)}
        </div>
        <div className="dshc-growth-summary" aria-live="polite">
          <div className="dshc-growth-line">
            <strong>{active.day}</strong>
            <small>{number.format(active.count)} 条记录</small>
          </div>
          <p>{active.summary || '暂无可展示的摘要'}</p>
        </div>
      </> : <p className="dshc-growth-empty">{events ? '暂无可展示的摘要' : '暂无长期记忆记录'}</p>}
    </div>
  </Panel>
}

function ConfirmDismiss({ item, cancel, confirm }: {
  item: Adjustment
  cancel: () => void
  confirm: () => void
}) {
  const dialog = useRef<HTMLDialogElement | null>(null)
  useEffect(() => {
    const node = dialog.current
    if (!node) return
    node.addEventListener('cancel', cancel)
    node.showModal()
    return () => {
      node.removeEventListener('cancel', cancel)
      node.close()
    }
  }, [cancel])
  return <dialog ref={dialog} className="dshc-growth-dismiss" aria-label="撤销行为调整">
    <strong>撤销「{item.label}」？</strong>
    {item.action && <p>{item.action}</p>}
    <div className="dshc-growth-line">
      <Button type="button" variant="ghost" onClick={cancel}>取消</Button>
      <Button type="button" variant="danger" onClick={confirm}>确认撤销</Button>
    </div>
  </dialog>
}

export function BehaviorAdjustments({ items, busy, dismiss }: {
  items: Adjustment[]
  busy: boolean
  dismiss: (id: string) => void
}) {
  const [target, setTarget] = useState<Adjustment | null>(null)
  const cancel = useCallback(() => setTarget(null), [])
  // 确认仅对打开弹窗时的快照有效。新回包即使包含相同 ID，也不能沿用旧确认。
  const selected = target && items.includes(target) && target.status !== 'revoked' ? target : null
  return <section className="dshc-growth-adjustments" aria-label="行为调整">
    <h3>行为调整</h3>
    {!items.length ? <p className="dshc-growth-empty">暂无行为调整</p> : <ul>
      {items.map(item => <li key={item.id}>
        <div className="dshc-growth-line">
          <strong>{item.label}</strong>
          <span className="dshc-growth-kind" data-status={item.status}>{statusLabels[item.status]}</span>
        </div>
        {item.action && <p>{item.action}</p>}
        {item.reason && <small>{item.reason}</small>}
        <div className="dshc-growth-line">
          <small>{number.format(item.evidence)} 条依据 · {updated.format(item.updatedAt)}</small>
          {item.status !== 'revoked' && <Button type="button" variant="ghost" size="sm" disabled={busy}
            aria-haspopup="dialog" aria-label={'撤销 ' + item.label} onClick={() => setTarget(item)}>撤销</Button>}
        </div>
      </li>)}
    </ul>}
    {selected && !busy && <ConfirmDismiss item={selected} cancel={cancel}
      confirm={() => { setTarget(null); dismiss(selected.id) }}/>}
  </section>
}
