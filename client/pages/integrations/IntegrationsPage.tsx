import { useState } from 'react'
import { conflictReport, providerReport } from '../../api/diagnostics.ts'
import { call, type AnyTransport } from '../../api/transport.ts'
import { useResource } from '../../api/use-resource.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { Button, Panel } from '../../design-system/components/index.ts'
import { DiagnosticResult } from '../diagnostics-shared.tsx'
import { PageShell } from '../PageShell.tsx'

export interface IntegrationsPageProps {
  readonly transport?: AnyTransport
}

export function IntegrationsPage({ transport }: IntegrationsPageProps) {
  const [refresh, setRefresh] = useState(0)
  const providers = useResource(
    transport === undefined ? undefined : () => call(transport, 'providersHealth').then(providerReport),
    (items) => items.length === 0 ? '宿主没有报告已注册的 Provider 或运行能力。' : undefined,
    String(refresh),
  )
  const conflicts = useResource(
    transport === undefined ? undefined : () => call(transport, 'providersConflicts').then(conflictReport),
    (items) => items.length === 0 ? '宿主目前没有报告冲突。' : undefined,
    String(refresh),
  )

  return (
    <PageShell
      title="扩展与 Provider"
      purpose="已接入的宿主模块与当前状态。"
      dataSource="Provider 健康与冲突查询"
      {...(transport === undefined ? { dataState: 'unconfigured' } : {})}
      actions={<Button variant="secondary" size="sm" disabled={transport === undefined} onClick={() => setRefresh((value) => value + 1)}>刷新</Button>}
    >
      {transport === undefined ? null : (
        <>
          <Panel title="Provider 与运行能力" variant="read" actions={<Button variant="secondary" size="sm" disabled>切换权威 Provider</Button>}>
            <div className="dshc-stack">
              <p className="dshc-read__meta">当前部署只提供状态查询，暂不支持在面板切换权威 Provider。</p>
              <DiagnosticResult state={providers} emptyIllustration={<EmptyArt id="worldview" />}>
                {(items) => (
                  <div className="dshc-scroll-x" tabIndex={0} role="region" aria-label="Provider 与运行能力">
                    <table className="dshc-table">
                      <thead><tr><th scope="col">标识</th><th scope="col">状态</th><th scope="col">详细信息</th></tr></thead>
                      <tbody>
                        {items.map((item, i) => (
                          <tr key={i}>
                            <td>{item.id}</td><td>{item.state}</td>
                            <td>{item.hasReason ? '宿主有详细记录，请查阅 DSH 日志。' : '—'}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </DiagnosticResult>
            </div>
          </Panel>
          <Panel title="冲突" variant="read">
            <DiagnosticResult state={conflicts}>
              {(items) => (
                <ul>
                  {items.map((item, i) => <li key={i}>{item.key} · {item.parties.length ? item.parties.join('、') : '涉及的 Provider 未公开'}</li>)}
                </ul>
              )}
            </DiagnosticResult>
          </Panel>
        </>
      )}
    </PageShell>
  )
}
