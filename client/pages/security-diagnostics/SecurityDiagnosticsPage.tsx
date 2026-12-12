import { useState } from 'react'
import { receiptReport, securityReport } from '../../api/diagnostics.ts'
import type { MemoryApi } from '../../api/memory.ts'
import { useResource } from '../../api/use-resource.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { Button, Notice, Panel } from '../../design-system/components/index.ts'
import { DiagnosticResult, DiagnosticTime } from '../diagnostics-shared.tsx'
import { PageShell } from '../PageShell.tsx'

function CandidateTable({ title, items, emptyText }: {
  readonly title: string
  readonly items: readonly { readonly at: string | undefined; readonly reason: string }[]
  readonly emptyText: string
}) {
  if (items.length === 0) return <p className="dshc-read__meta">{emptyText}</p>
  return (
    <div className="dshc-scroll-x" tabIndex={0} role="region" aria-label={title}>
      <table className="dshc-table">
        <thead><tr><th scope="col">时间</th><th scope="col">原因</th></tr></thead>
        <tbody>
          {items.map((item, i) => (
            <tr key={i}><td><DiagnosticTime value={item.at} /></td><td>{item.reason}</td></tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

export function SecurityDiagnosticsPage({ api }: {
  readonly api?: Pick<MemoryApi, 'diagnostics' | 'egressReceipts'>
}) {
  const [refresh, setRefresh] = useState(0)
  const [uncertainOnly, setUncertainOnly] = useState(false)
  const diagnostics = useResource(
    api === undefined ? undefined : () => api.diagnostics().then(securityReport),
    () => undefined,
    String(refresh),
  )
  const receipts = useResource(
    api === undefined ? undefined : () => api.egressReceipts({ uncertainOnly }).then(receiptReport),
    (data) => !data.supported ? '当前部署没有提供出站回执查询。'
      : data.items.length === 0 ? (uncertainOnly ? '没有待核实的回执。' : '暂无出站回执。') : undefined,
    `${refresh}:${uncertainOnly}`,
  )

  return (
    <PageShell
      title="安全与诊断"
      purpose="记忆过滤、索引健康与外发记录。"
      dataSource="记忆诊断与出站回执"
      {...(api === undefined ? { dataState: 'unconfigured' } : {})}
      actions={<Button variant="secondary" size="sm" disabled={api === undefined} onClick={() => setRefresh((value) => value + 1)}>刷新</Button>}
    >
      {api === undefined ? null : (
        <>
          <Notice kind="info" variant="inline" title="只读诊断">
            记录只显示时间、状态和归类后的原因。消息正文、凭据、账号和文件路径不会在此展示。
          </Notice>
          <Panel title="记忆诊断" variant="read">
            <DiagnosticResult state={diagnostics}>
              {(data) => (
                <div className="dshc-stack">
                  <div>
                    <h3>索引健康</h3>
                    <p className="dshc-read__body">{data.index.label}</p>
                    <p className="dshc-read__meta">检测时间 <DiagnosticTime value={data.index.at} /></p>
                  </div>
                  <div>
                    <h3>近期拒绝</h3>
                    <CandidateTable title="近期拒绝" items={data.rejected} emptyText="暂无拒绝记录。" />
                  </div>
                  <div>
                    <h3>隔离候选</h3>
                    <CandidateTable title="隔离候选" items={data.quarantined} emptyText="暂无隔离候选。" />
                  </div>
                </div>
              )}
            </DiagnosticResult>
          </Panel>
          <Panel title="出站回执" variant="read">
            <div className="dshc-stack">
              <label className="dshc-row">
                <input type="checkbox" checked={uncertainOnly} onChange={(event) => setUncertainOnly(event.currentTarget.checked)} />
                仅显示结果待核实
              </label>
              <p className="dshc-read__meta">结果待核实的消息可能已经发出，核实前请勿重复发送。</p>
              <DiagnosticResult state={receipts} emptyIllustration={uncertainOnly ? undefined : <EmptyArt id="security-ok" />}>
                {({ items }) => (
                  <div className="dshc-scroll-x" tabIndex={0} role="region" aria-label="最近出站回执">
                    <table className="dshc-table">
                      <thead><tr>
                        <th scope="col">更新于</th><th scope="col">通道</th><th scope="col">状态</th>
                        <th scope="col">协议返回码</th><th scope="col">尝试次数</th>
                      </tr></thead>
                      <tbody>
                        {items.map((item, i) => (
                          <tr key={i}>
                            <td><DiagnosticTime value={item.at} /></td>
                            <td>{item.channel}</td>
                            <td>{item.state}{item.uncertainty === '' ? null : <div className="dshc-read__meta">{item.uncertainty}</div>}</td>
                            <td>{item.retcode ?? '—'}</td>
                            <td>{item.attempts ?? '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </DiagnosticResult>
            </div>
          </Panel>
        </>
      )}
    </PageShell>
  )
}
