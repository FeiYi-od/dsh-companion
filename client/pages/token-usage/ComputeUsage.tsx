import type { ComputeFeature, ComputeSnapshot, ComputeTask } from '../../../src/contracts/compute.ts'
import { Panel } from '../../design-system/components/index.ts'
import { dollars, number } from './format.ts'

const names: Record<ComputeTask, string> = {
  chat: '聊天', proactive: '主动分享', memory: '记忆', review: '复盘', schedule: '日程',
  vision: '图片识别', video: '视频理解', asr: '语音识别', tts: '语音合成', image: '图片生成',
  writing: '写作', repair: '自动修复', other: '其他',
}
const tiers = { compact: '精简', balanced: '平衡', performance: '性能' }
const memory = (mib: number) => mib < 1024 ? number(mib) + ' MiB' : number(Math.round(mib / 1024 * 10) / 10) + ' GiB'
const duration = (ms: number) => ms < 1000 ? number(ms) + ' ms' : number(Math.round(ms / 10) / 100) + ' 秒'
const pair = (a: number, b: number) => number(a) + ' / ' + number(b)

function Meter({ title, value, detail }: { title: string; value: number | null; detail: string }) {
  const percent = value === null ? null : Math.min(100, Math.max(0, Math.round(value)))
  return <div className="dshc-compute__meter">
    <span className="dshc-compute__ring">
      <svg viewBox="0 0 60 60" aria-hidden="true">
        <circle cx="30" cy="30" r="26" />
        {percent === null ? null : <circle cx="30" cy="30" r="26" pathLength="100"
          strokeDasharray={String(percent) + ' 100'} transform="rotate(-90 30 30)" />}
      </svg>
      <b>{percent === null ? '—' : percent + '%'}</b>
    </span>
    <span><strong>{title}</strong><small>{detail}</small></span>
  </div>
}

function MemoryMeter({ title, free, total }: { title: string; free: number | null; total: number | null }) {
  const known = free !== null && total !== null && total > 0
  return <Meter title={title} value={known ? (1 - free / total) * 100 : null}
    detail={known ? '可用 ' + memory(free) + ' / ' + memory(total)
      : total ? '共 ' + memory(total) : free !== null ? '可用 ' + memory(free) : '暂无数据'} />
}

function QueueTable({ queue, routes }: Pick<ComputeSnapshot, 'queue' | 'routes'>) {
  const active = queue.rows.filter(r => r.running || r.waiting || r.completed || r.failed)
    .sort((a, b) => b.running - a.running || b.waiting - a.waiting || b.failed - a.failed)
  const other = routes.filter(r => !active.some(row => row.task === r.task))
  return <>
    {active.length ? <table className="dshc-compute__table" aria-label="队列与路由">
      <thead><tr><th scope="col">功能 / 首选模型</th><th scope="col">运行 / 排队</th><th scope="col">完成 / 失败</th>
        <th scope="col">平均等待</th><th scope="col">平均耗时</th></tr></thead>
      <tbody>{active.map(row => {
        const sampled = row.completed + row.failed > 0
        const model = routes.find(r => r.task === row.task)?.model
        return <tr key={row.task}>
          <th scope="row">{names[row.task]}{model ? <small><span className="dshc-compute__mobile-label">首选模型 </span>{model}</small> : null}</th>
          <td data-label="运行 / 排队">{pair(row.running, row.waiting)}</td>
          <td data-label="完成 / 失败">{number(row.completed)} / <span className={row.failed ? 'dshc-compute__warn' : ''}>{number(row.failed)}</span></td>
          <td data-label="平均等待">{sampled ? duration(row.avgWaitMs) : '—'}</td>
          <td data-label="平均耗时">{sampled ? duration(row.avgMs) : '—'}</td>
        </tr>
      })}</tbody>
    </table> : null}
    {other.length ? <details className="dshc-compute__routes" open={!active.length && other.length <= 4}>
      <summary>{active.length ? '其他功能的首选模型' : '首选模型'}（{other.length}）</summary>
      <dl>{other.map(({ task, model }) => <div key={task}><dt>{names[task]}</dt><dd>{model || '—'}</dd></div>)}</dl>
    </details> : null}
  </>
}

export function ComputeUsage({ snapshot, status }: { snapshot: ComputeSnapshot; status: string }) {
  const { budget: b, queue, routes } = snapshot
  return <Panel title="当前算力" variant="read" subtitle={status}>
    <div className="dshc-compute__glass">
      <div className="dshc-compute__headline">
        <strong>{tiers[b.tier]}档</strong>
        <span className="dshc-compute__status" data-pressure={b.pressure}>{b.pressure ? '资源紧张' : '负载正常'}</span>
        <span>数据库页缓存 {number(b.cacheMiB)} MiB</span>
      </div>
      <div className="dshc-compute__meters">
        <Meter title="CPU 占用" value={b.cpuPercent} detail={number(b.cpuCores) + ' 核'} />
        <MemoryMeter title="内存占用" free={b.availableMiB} total={b.totalMiB} />
        <MemoryMeter title="显存占用" free={b.gpuFreeMiB} total={b.gpuTotalMiB} />
      </div>
      <dl className="dshc-compute__limits">
        <div><dt>运行 / 并发</dt><dd>{pair(queue.running, b.parallel)}</dd></div>
        <div><dt>排队中</dt><dd>{number(queue.waiting)}</dd></div>
        <div><dt>GPU 槽位</dt><dd aria-label={`已用 ${queue.gpuRunning} 个，共 ${b.gpuSlots} 个`}>{pair(queue.gpuRunning, b.gpuSlots)}</dd></div>
      </dl>
    </div>
    <QueueTable queue={queue} routes={routes} />
  </Panel>
}

export function FeatureUsage({ features }: { features: readonly ComputeFeature[] }) {
  const rows = [...features].sort((a, b) => (b.costUsd ?? -1) - (a.costUsd ?? -1) || b.calls - a.calls)
  const unknown = rows.reduce((sum, row) => sum + row.unpricedCalls, 0)
  const peak = rows[0]?.costUsd
  return <Panel title="功能用量" variant="read">
    {!rows.length ? <p className="dshc-read__meta">所选时段暂无功能用量记录。</p> : <>
      {unknown > 0 ? <p className="dshc-compute__note">有 {number(unknown)} 次请求未估价，金额仅含已知费用。</p> : null}
      <table className="dshc-compute__table" aria-label="功能用量">
        <thead><tr><th scope="col">功能</th><th scope="col">请求次数</th><th scope="col">输入 / 输出</th>
          <th scope="col">读缓存 / 写缓存</th><th scope="col">估算金额</th></tr></thead>
        <tbody>{rows.map(row => <tr key={row.task}>
          <th scope="row">{names[row.task]}
            {peak && row.costUsd !== null ? <span aria-hidden="true" className="dshc-compute__track">
              <span style={{ width: String(row.costUsd / peak * 100) + '%' }} /></span> : null}
          </th>
          <td data-label="请求次数">{number(row.calls)}</td>
          <td data-label="输入 / 输出">{pair(row.input, row.output)}</td>
          <td data-label="读缓存 / 写缓存">{pair(row.cacheRead, row.cacheWrite)}</td>
          <td data-label="估算金额">
            {row.costUsd !== null ? <strong>{dollars(row.costUsd)}</strong> : row.unpricedCalls === 0 ? '未估价' : null}
            {row.unpricedCalls > 0 ? <small className="dshc-compute__warn">{number(row.unpricedCalls)} 次未估价</small> : null}
          </td>
        </tr>)}</tbody>
      </table>
    </>}
  </Panel>
}
