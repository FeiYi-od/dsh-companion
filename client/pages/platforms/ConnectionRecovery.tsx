import {
  FAULTS, HEALTH_FEATURES, HEALTH_SERVICES, LEGACY_CODES, LEGACY_MODULES, RECOVERY_ACTIONS, RECOVERY_PHASES,
  type HealthPanel, type HealthSignal, type Incident, type PlatformWatchRecord, type ServiceName,
} from '../../api/platforms.ts'

const features = ['login', 'receive', 'send', 'receipt', 'browse'] as const
const states = { ok: '正常', failed: '失败', pending: '待确认', unknown: '未知' }
const services = Object.keys(HEALTH_SERVICES) as ServiceName[]
const pad = (value: number) => String(value).padStart(2, '0')

function Stamp({ at, compact = false }: { at: number; compact?: boolean }) {
  const date = new Date(at)
  const year = date.getFullYear()
  const local = pad(date.getMonth() + 1) + '-' + pad(date.getDate()) + ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
  const full = year + '-' + local + ':' + pad(date.getSeconds())
  return <time dateTime={date.toISOString()} title={full} aria-label={full}>
    {compact && year === new Date().getFullYear() ? local : year + '-' + local}
  </time>
}

function Signal({ signal }: { signal: HealthSignal | undefined }) {
  const state = signal?.state ?? 'unknown'
  return <span className="dshc-ca-signal" data-state={state}>
    <span>{states[state]}</span>
    {signal && <Stamp at={signal.at} compact/>}
  </span>
}

export function HealthMatrix({ panel, monitored }: {
  panel: HealthPanel; monitored: readonly PlatformWatchRecord[]
}) {
  const rows = services.filter(service => service !== 'model' && service !== 'sandbox' && (
    monitored.some(record => record.platform === service) || panel.signals.some(signal => signal.service === service)
    || panel.incidents.some(entry => entry.service === service)))
  const signal = (service: ServiceName, feature: HealthSignal['feature']) =>
    panel.signals.find(item => item.service === service && item.feature === feature)
  return <>
    <section className="dshc-ca-health" aria-label="平台健康矩阵">
      <div className="dshc-ca-section__head">
        <h3 className="dshc-ca-section__title">平台健康矩阵</h3>
        <span>最近一次实际记录 · 本机时间</span>
      </div>
      {rows.length ? <table aria-label="平台各功能最近状态">
        <thead><tr><th>平台</th>{features.map(key => <th key={key}>{HEALTH_FEATURES[key]}</th>)}</tr></thead>
        <tbody>{rows.map(service => <tr key={service}>
          <th>{HEALTH_SERVICES[service]}</th>
          {features.map(feature => <td key={feature}>
            <span className="dshc-ca-feature" aria-hidden="true">{HEALTH_FEATURES[feature]}</span>
            <Signal signal={signal(service, feature)}/>
          </td>)}
        </tr>)}</tbody>
      </table> : <p>暂无平台功能记录</p>}
    </section>
    <section className="dshc-ca-dependencies" aria-label="模型与沙箱">
      {(['model', 'sandbox'] as const).map(name => <div key={name}>
        <strong>{HEALTH_FEATURES[name]}</strong>
        <Signal signal={signal(name, name)}/>
      </div>)}
    </section>
  </>
}

function recommendation(entry: Incident) {
  if (entry.phase === 'recovered') return '已恢复，留意是否再次出现。'
  if (entry.service === 'model' || entry.kind === 'model') return '检查模型服务与已配置的备用模型。'
  if (entry.service === 'sandbox' || entry.kind === 'sandbox') return '查看沙箱运行记录，核对失败步骤后再复测。'
  if (entry.kind === 'auth') return '请到「连接」手动重新登录或授权。'
  if (entry.kind === 'limited') return '请等待平台解除限制，避免反复尝试。'
  if (entry.feature === 'receipt' || entry.feature === 'send') return '先在原会话核对送达情况，避免重复发送。'
  if (entry.phase === 'paused' || entry.action === 'manual') return '请手动检查平台连接和授权状态。'
  if (entry.kind === 'network') return '检查网络，恢复后刷新状态。'
  if (entry.kind === 'offline') return '检查平台是否在线，按平台提示重新连接。'
  return '查看操作历史和运行事件，核对最近一次失败。'
}

function FaultCard({ item }: { item: Incident }) {
  const { service, feature, kind, phase, action, firstAt, at, nextAt, attempts, recurrences, history } = item
  return <article className="dshc-ca-fault">
    <header>
      <h4>{HEALTH_SERVICES[service]} · {FAULTS[kind]}</h4>
      <span className="dshc-ca-phase" data-phase={phase}>{RECOVERY_PHASES[phase]}</span>
    </header>
    <div className="dshc-ca-impact">
      <span>影响{HEALTH_FEATURES[feature]}</span>
      <span>已尝试 {attempts} 次</span>
      <span>复发 {recurrences} 次</span>
    </div>
    <dl>
      <div><dt>首次发生</dt><dd><Stamp at={firstAt}/></dd></div>
      <div><dt>最近操作</dt><dd>{RECOVERY_ACTIONS[action]} · <Stamp at={at}/></dd></div>
      {phase !== 'recovered' && <div><dt>下次安排</dt><dd>{nextAt ? <Stamp at={nextAt}/> : '未安排'}</dd></div>}
    </dl>
    <p>{recommendation(item)}</p>
    {history.length > 0 && <details>
      <summary>操作历史（{history.length}）</summary>
      <ol>{history.map((event, index) => <li key={index}>
        <Stamp at={event.at}/>
        <span>{RECOVERY_ACTIONS[event.action]} · {RECOVERY_PHASES[event.phase]}</span>
      </li>)}</ol>
    </details>}
  </article>
}

function Cards({ items }: { items: Incident[] }) {
  return <div className="dshc-ca-faults">
    {items.map(item => <FaultCard key={[item.service, item.feature, item.kind, item.firstAt].join('-')} item={item}/>)}
  </div>
}

export function RecoveryRecords({ panel }: { panel: HealthPanel }) {
  const active = panel.incidents.filter(item => item.phase !== 'recovered')
  const recovered = panel.incidents.filter(item => item.phase === 'recovered')
  return <section className="dshc-ca-recovery dshc-glass dshc-glass--1" aria-label="故障与恢复">
    <div className="dshc-ca-section__head">
      <h3 className="dshc-ca-section__title">故障与恢复</h3>
      <span>未恢复 {panel.open} · 已恢复 {panel.resolved}</span>
    </div>
    {active.length ? <Cards items={active}/> : <p>{panel.open ? '暂无可展示的故障详情' : '暂无未恢复的故障记录'}</p>}
    {recovered.length > 0 && <details>
      <summary>近期已恢复（{recovered.length}）</summary>
      <Cards items={recovered}/>
    </details>}
    {panel.legacy?.length ? <details className="dshc-ca-legacy">
      <summary>历史遗留（{panel.legacyOpen}）</summary>
      <ul>{panel.legacy.map((item, index) => <li key={index}>
        <span>{LEGACY_MODULES[item.module]} · {LEGACY_CODES[item.code]} · {item.count} 次</span><Stamp at={item.at}/>
      </li>)}</ul>
    </details> : <p className="dshc-ca-legacy">历史遗留 {panel.legacyOpen} 项</p>}
  </section>
}
