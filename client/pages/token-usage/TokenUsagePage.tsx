import { useCallback, useEffect, useRef, useState } from 'react'
import { readTokenUsage, usageAccessDenied, type PriceSource, type TokenUsageDays, type TokenUsageModel, type TokenUsageSnapshot } from '../../api/token-usage.ts'
import { PanelApiError, type AnyTransport } from '../../api/transport.ts'
import { Button, Notice, Panel } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { FeatureUsage } from './ComputeUsage.tsx'
import { LiveCompute } from './LiveCompute.tsx'
import { dollars, number } from './format.ts'

const COST_SOURCE: Readonly<Record<PriceSource, string>> = {
  'mistral-list': '厂商标价',
  'opencode-reference': 'Go 参考价',
  'deepseek-peak': '峰时参考价',
  configured: '自定义价目',
}

const rate = (read: number, known: number) => known > 0 ? (read / known * 100).toFixed(1) + '%' : '—'

function modelMetrics(model: TokenUsageModel) {
  const measured = model.measuredCalls > 0
  return [
    ['实测 / 总请求', number(model.measuredCalls) + ' / ' + number(model.calls)],
    ['未缓存输入', measured ? number(model.inputTokens) : '—'],
    ['输出', measured ? number(model.outputTokens) : '—'],
    ['读缓存', model.cacheKnownInputTokens > 0 ? number(model.cacheReadTokens) : '—'],
    ['写缓存', measured ? number(model.cacheWriteTokens) : '—'],
    ['总 Token', measured ? number(model.totalTokens) : '—'],
    ['缓存命中率', rate(model.cacheReadTokens, model.cacheKnownInputTokens)],
  ] as const
}

function ModelName({ model }: { readonly model: TokenUsageModel }) {
  return <div className="dshc-token-usage__identity">
    <span className="dshc-token-usage__provider">{model.provider}</span>
    <strong className="dshc-token-usage__model">{model.model}</strong>
    {model.visionRoles?.length ? <span className="dshc-read__meta">
      {model.visionRoles.map(role => role === 'video' ? '视频理解' : role === 'vision' ? '图片识别' : '精细识图').join(' · ')}
      {model.imageInput === 'supported' ? ' · 支持图片' : model.imageInput === 'unknown' ? ' · 能力待确认' : ''}
    </span> : null}
    {model.imageInput === 'skipped' ?
      <span className="dshc-token-usage__warning">宿主未声明图片输入，识图时会跳过</span> : null}
  </div>
}

function ModelCost({ model }: { readonly model: TokenUsageModel }) {
  if (!model.calls) return <span className="dshc-read__meta">本期未调用</span>
  if (!model.measuredCalls) return <span className="dshc-read__meta">未上报用量</span>
  if (model.estimatedUsd === null) return <span className="dshc-read__meta">未估价</span>
  return <>{dollars(model.estimatedUsd)}{model.priceSource === null ? null : (
    <span className="dshc-token-usage__tag">{COST_SOURCE[model.priceSource]}</span>
  )}</>
}

function PriceList({ models }: { readonly models: readonly TokenUsageModel[] }) {
  if (!models.some(model => model.rates)) return null
  return <details className="dshc-token-usage__prices">
    <summary>查看参考单价（美元 / 百万 Token）</summary>
    {models.map(({ provider, model, rates, priceSource }) => rates ? (
      <div className="dshc-token-usage__price" key={provider + '/' + model}>
        <span>{provider} / {model}</span>
        <span>{priceSource ? COST_SOURCE[priceSource] : ''}</span>
        <span>输入 {dollars(rates.input)} · 输出 {dollars(rates.output)} · 读缓存 {dollars(rates.cacheRead)} · 写缓存 {rates.cacheWrite === undefined ? '—' : dollars(rates.cacheWrite)}</span>
      </div>
    ) : null)}
    <p className="dshc-read__meta">OpenCode Go 按渠道标价折算，订阅扣费以账单为准。DeepSeek Flash 的按日统计无法区分峰谷，采用峰时参考价。未公布写缓存价且有写入时不估价。</p>
  </details>
}

interface LoadState {
  readonly transport: AnyTransport
  readonly days: TokenUsageDays
  readonly pending: boolean
  readonly data?: TokenUsageSnapshot
  readonly error?: string
}

const deniedMessage = '访问权限已失效，请确认登录和查看权限后刷新。'

export function TokenUsagePage({ transport }: { readonly transport: AnyTransport }) {
  const [days, setDays] = useState<TokenUsageDays>(1)
  const [revision, setRevision] = useState(0)
  const [state, setState] = useState<LoadState | undefined>(undefined)
  // 切换统计范围时旧面板会卸载，仍需等它的在途请求结束才能再发下一次。
  const busy = useRef(false)
  const onDenied = useCallback((source: NonNullable<TokenUsageSnapshot['compute']>) => {
    setState(previous => previous?.data?.compute === source
      ? { transport: previous.transport, days: previous.days, pending: false, error: deniedMessage }
      : previous)
  }, [])

  useEffect(() => {
    let active = true
    setState((previous) => previous?.transport === transport && previous.days === days && previous.data !== undefined
      ? { transport, days, pending: true, data: previous.data }
      : { transport, days, pending: true })
    readTokenUsage(transport, days).then((data) => {
      if (active) setState({ transport, days, data, pending: false })
    }).catch((error: unknown) => {
      if (!active) return
      if (usageAccessDenied(error)) {
        setState({ transport, days, pending: false, error: deniedMessage })
        return
      }
      const message = error instanceof PanelApiError ? error.message : '无法读取模型用量。'
      setState((previous) => ({ ...previous, transport, days, pending: false, error: message }))
    })
    return () => { active = false }
  }, [transport, days, revision])

  const current = state?.transport === transport && state.days === days ? state : undefined
  const data = current?.data
  const models = data?.models ?? []
  const totals = models.reduce((sum, model) => ({
    tokens: sum.tokens + model.totalTokens,
    read: sum.read + model.cacheReadTokens,
    known: sum.known + model.cacheKnownInputTokens,
    measured: sum.measured + model.measuredCalls,
    calls: sum.calls + model.calls,
    priced: sum.priced + (model.estimatedUsd === null ? 0 : 1),
    price: sum.price + (model.estimatedUsd ?? 0),
  }), { tokens: 0, read: 0, known: 0, measured: 0, calls: 0, priced: 0, price: 0 })

  return (
    <section aria-label="模型用量" className="dshc-token-usage dshc-stack">
      <Panel title="用量概览" variant="read">
        <GuideDetail title="模型用量如何统计">识图和视频标签表示当前配置。同一模型的各项用途合并统计，备用模型按实际调用计入。</GuideDetail>
        <div className="dshc-token-usage__filters">
          <label>
            <span className="dshc-read__meta">统计范围</span>{' '}
            <select aria-label="统计范围" className="dshc-input" value={days} onChange={(event) => {
              const value = event.currentTarget.value
              setDays(value === '30' ? 30 : value === '7' ? 7 : 1)
            }}>
              <option value={1}>今日（UTC）</option>
              <option value={7}>最近 7 天</option>
              <option value={30}>最近 30 天</option>
            </select>
          </label>
          <Button variant="secondary" size="sm" disabled={current?.pending ?? true} onClick={() => setRevision((value) => value + 1)}>刷新</Button>
        </div>
        {data === undefined ? null : <p className="dshc-read__meta dshc-token-usage__meta">{data.since} 至 {data.until}（UTC）</p>}
        {current?.error === undefined ? null : (
          <Notice kind={data === undefined ? 'danger' : 'warn'} variant="inline" title="读取用量失败">
            {current.error}{data === undefined ? '' : ' 当前显示上次读取的结果。'}
          </Notice>
        )}
        {data === undefined ? (
          current?.error === undefined ? <p role="status">正在读取用量…</p> : null
        ) : (
          <dl className="dshc-token-usage__stats">
            <div className="dshc-token-usage__stat"><dt>总 Token</dt><dd>{totals.measured === 0 ? '—' : number(totals.tokens)}</dd><span className="dshc-read__meta">实测 {number(totals.measured)} / {number(totals.calls)} 次请求</span></div>
            <div className="dshc-token-usage__stat"><dt>缓存命中率</dt><dd>{rate(totals.read, totals.known)}</dd><span className="dshc-read__meta">{totals.known > 0 ? number(totals.read) + ' / ' + number(totals.known) + ' 已知输入' : '暂无缓存数据'}</span></div>
            <div className="dshc-token-usage__stat"><dt>已知费用估算</dt><dd>{totals.priced === 0 ? '未估价' : dollars(totals.price)}</dd><span className="dshc-read__meta">{totals.priced} / {models.filter(m => m.calls > 0).length} 个已调用模型有估价</span></div>
          </dl>
        )}
      </Panel>

      {data?.compute ? <LiveCompute initial={data.compute} transport={transport} busy={busy}
        enabled={!current?.pending && !current?.error} onDenied={onDenied} /> : null}
      {data?.features ? <FeatureUsage features={data.features} /> : null}
      {data === undefined ? null : <Panel title="模型明细" variant="read">
        {models.length === 0 ? <p className="dshc-read__meta">这个区间还没有记录。用量从插件升级后开始采集。</p> : <>
          <div className="dshc-token-usage__table-wrap">
            <table className="dshc-table dshc-token-usage__table">
              <thead><tr>
                <th scope="col">服务商 / 模型</th>
                {modelMetrics(models[0]!).map(([label]) => <th scope="col" key={label}>{label}</th>)}
                <th scope="col">估算金额</th>
              </tr></thead>
              <tbody>{models.map((model) => <tr key={model.provider + '/' + model.model}>
                <th scope="row"><ModelName model={model} /></th>
                {modelMetrics(model).map(([label, value]) => <td key={label}>{value}</td>)}
                <td><ModelCost model={model} /></td>
              </tr>)}</tbody>
            </table>
          </div>
          <ul className="dshc-token-usage__cards">{models.map((model) => <li key={model.provider + '/' + model.model} className="dshc-token-usage__card">
            <div className="dshc-token-usage__card-head">
              <ModelName model={model} />
              <span className="dshc-token-usage__usd"><ModelCost model={model} /></span>
            </div>
            <dl className="dshc-token-usage__facts">{modelMetrics(model).map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}</dl>
          </li>)}</ul>
          <p className="dshc-token-usage__note dshc-read__meta">金额和缓存命中率只使用服务商已上报的数据。</p>
          <PriceList models={models} />
        </>}
      </Panel>}
    </section>
  )
}
