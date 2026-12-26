import { useState } from 'react'
import type { PanelApi } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'
import type { QuickCapabilities, QuickCapability, RuntimeCheck, RuntimeCheckReport, ShareFrequency } from '../../../src/contracts/providers/panel-capabilities.ts'
import { Button, Icon, Notice } from '../../design-system/components/index.ts'
import { LanguagePanel } from './LanguagePanel.tsx'
import { PageShell } from '../PageShell.tsx'

const CONTROLS = [
  { key: 'mergeReplies', title: '连续消息合并回复', detail: '阅读和思考时，等同一个人说完再一起回复。开始打字后收到的消息留到下一轮。' },
  { key: 'qqTyping', title: 'QQ 私聊输入提示', detail: '回复准备期间显示正在输入。' },
  { key: 'proactiveShare', title: '主动消息', detail: '关闭后不再主动发独立消息，但仍会继续日常浏览、学习并在聊天中自然回应。' },
  { key: 'lifeStudy', title: '日程自主学习', detail: '为阅读和整理资料预留时段。次日生效。' },
  { key: 'lifeEvents', title: '生活插曲', detail: '为日常加入符合世界观的变化。次日生效。' },
  { key: 'webRead', title: '读取公开网页', detail: '允许 Agent 阅读公网网页。' },
  { key: 'onlineStudy', title: '后台联网学习', detail: '在允许读取网页时，主动查阅和收录资料。' },
  { key: 'languageLearning', title: '语言自我学习', detail: '从交流与作品中学习说话和写作习惯。关闭时暂停并隐藏记录。' },
] as const

const TARGET_LABEL: Readonly<Record<RuntimeCheck['target'], string>> = {
  owner: '主人 QQ 私聊绑定',
  'qq-channel': 'QQ 接入',
  life: '生活引擎',
  snapshot: '日志快照',
  clock: '生活时钟',
}
const STATUS_LABEL: Readonly<Record<RuntimeCheck['status'], string>> = {
  healthy: '正常',
  repaired: '已修复',
  blocked: '待处理',
  unavailable: '不可用',
}

export function CapabilitiesPage({ api, onNavigate }: { readonly api?: PanelApi; readonly onNavigate: (page: string) => void }) {
  const state = useResource(api?.quickCapabilities, () => undefined, 'quick-capabilities')
  const [saved, setSaved] = useState<QuickCapabilities | undefined>(undefined)
  const [busy, setBusy] = useState<QuickCapability | 'check' | 'repair' | undefined>(undefined)
  const [report, setReport] = useState<RuntimeCheckReport | undefined>(undefined)
  const [repairResult, setRepairResult] = useState<RuntimeCheckReport | undefined>(undefined)
  const [message, setMessage] = useState('')
  const [fault, setFault] = useState('')
  const [copyText, setCopyText] = useState('')
  const settings = saved ?? (state.kind === 'ready' ? state.data : undefined)
  const preview = settings?.proactiveShare?.preview
  const canRepair = report?.results.some(({ target, status }) =>
    (target === 'snapshot' || target === 'clock') && status === 'blocked') === true

  async function update(key: QuickCapability, enabled: boolean, frequency?: ShareFrequency) {
    if (busy !== undefined || api?.saveQuickCapability === undefined) return
    setBusy(key)
    setFault('')
    setMessage('')
    try {
      setSaved(await api.saveQuickCapability({ key, enabled, ...(frequency ? { frequency } : {}) }))
      setMessage('设置已保存。')
    } catch (error) {
      setFault(error instanceof Error ? error.message : '保存失败，请重试。')
    } finally {
      setBusy(undefined)
    }
  }

  async function dryRun() {
    if (busy || !api?.quickCapabilities) return
    setBusy('proactiveShare')
    setFault('')
    setMessage('')
    try {
      setSaved(await api.quickCapabilities())
      setMessage('已按当前日程和分享记录试算，未发送消息。')
    } catch {
      setFault('暂时无法试算，请稍后重试。')
    } finally {
      setBusy(undefined)
    }
  }

  async function run(action: 'check' | 'repair') {
    if (busy !== undefined || api?.inspectRuntime === undefined) return
    setBusy(action)
    setMessage('')
    setFault('')
    setCopyText('')
    setRepairResult(undefined)
    try {
      if (action === 'repair' && api.repairRuntime !== undefined) setRepairResult(await api.repairRuntime())
      setReport(await api.inspectRuntime())
    } catch (error) {
      setFault(error instanceof Error ? error.message : '自检失败，请重试。')
    } finally {
      setBusy(undefined)
    }
  }

  async function copyReport() {
    if (!report) return
    const lines = report.results.map(({ target, status, hint }) => [TARGET_LABEL[target], STATUS_LABEL[status], hint]
      .filter(Boolean).join(' · '))
    const content = ['陪伴空间运行自检', ...lines].join('\n')
    try {
      await navigator.clipboard.writeText(content)
      setMessage('自检报告已复制。')
    } catch {
      setCopyText(content)
    }
  }

  return (
    <PageShell title="通用能力" hideTitle purpose="" dataSource="" dataState={api ? state.kind : 'unconfigured'}
      blockedReason="通用设置需要已验证的 DSH 管理会话。">
      <div className="dshc-quick">
        <section className="dshc-quick__intro dshc-glass--2" aria-labelledby="dshc-quick-title">
          <span className="dshc-group-icon" data-group="settings" aria-hidden="true">
            <span className="dshc-group-icon__fallback"><Icon name="appearance" /></span>
          </span>
          <div>
            <h2 id="dshc-quick-title">常用设置</h2>
          </div>
          <Button variant="ghost" onClick={() => onNavigate('models')}>写作与视觉模型</Button>
        </section>
        {state.kind === 'loading' && api ? <p role="status">正在读取设置…</p> : null}
        {state.kind === 'error' && api ? <Notice variant="inline" kind="warn">{state.message}</Notice> : null}
        {fault ? <Notice variant="inline" kind="danger">{fault}</Notice> : null}
        {message ? <p role="status">{message}</p> : null}
        {settings ? (
          <div className="dshc-quick__grid">
            {CONTROLS.map(({ key, title, detail }) => {
              const setting = settings[key]
              if (!setting) return null
              const desc = 'dshc-quick-' + key
              return (
                <label key={key} className="dshc-quick__control dshc-glass--2">
                  <span><strong>{title}</strong><small id={desc}>
                    {setting.available ? detail : '当前部署尚未接入这项能力。'}
                  </small></span>
                  <input
                    type="checkbox" role="switch" aria-label={title} aria-describedby={desc} checked={setting.enabled}
                    disabled={!setting.available || api?.saveQuickCapability === undefined || busy !== undefined}
                    onChange={(event) => { void update(key, event.currentTarget.checked) }}
                  />
                </label>
              )
            })}
          </div>
        ) : null}
        {settings && preview && (
          <section className="dshc-quick__doctor dshc-glass--2" aria-labelledby="dshc-share-frequency">
            <div className="dshc-quick__doctor-header">
              <h2 id="dshc-share-frequency">主动分享频次</h2>
              <Button disabled={!!busy || !api?.quickCapabilities} onClick={() => { void dryRun() }}>试算，不发送</Button>
            </div>
            <div className="dshc-quick__actions">
              <label>每天最多 <select value={preview.dailyLimit} disabled={!!busy || !api?.saveQuickCapability}
                onChange={event => { void update('proactiveShare', settings.proactiveShare.enabled, {
                  dailyLimit: Number(event.currentTarget.value), intervalHours: preview.intervalHours,
                }) }}>
                {[1, 2].map(n => <option key={n} value={n}>{n} 条</option>)}
              </select></label>
              <label>至少间隔 <select value={preview.intervalHours} disabled={!!busy || !api?.saveQuickCapability}
                onChange={event => { void update('proactiveShare', settings.proactiveShare.enabled, {
                  dailyLimit: preview.dailyLimit, intervalHours: Number(event.currentTarget.value),
                }) }}>
                {Array.from({ length: 21 }, (_, i) => i + 4).map(n => <option key={n} value={n}>{n} 小时</option>)}
              </select></label>
            </div>
            <p>按角色当地日期计算，所有平台合计。只分享与主人兴趣或私聊话题相关的新内容，没有合适的就跳过。一次未回应至少等 24 小时，连续两次至少等 48 小时。</p>
            <p role="status">{preview.day} 已占用 {preview.used} 条额度。{preview.reason}</p>
          </section>
        )}
        {settings?.languageLearning?.enabled && settings.languageLearning.available && busy !== 'languageLearning' &&
          api?.languageMonitor && api.languageChange ? <LanguagePanel read={api.languageMonitor} save={api.languageChange} /> : null}
        {settings && api?.inspectRuntime ? (
          <section className="dshc-quick__doctor dshc-glass--2" aria-labelledby="dshc-quick-doctor">
            <div className="dshc-quick__doctor-header">
              <div>
                <h2 id="dshc-quick-doctor">运行自检</h2>
              </div>
              <div className="dshc-quick__actions">
                <Button variant="primary" disabled={busy !== undefined} onClick={() => { void run('check') }}>
                  {busy === 'check' ? '检查中…' : '开始自检'}
                </Button>
                {api.repairRuntime && canRepair ? (
                  <Button disabled={busy !== undefined} onClick={() => { void run('repair') }}>
                    {busy === 'repair' ? '修复中…' : '修复可恢复项'}
                  </Button>
                ) : null}
                {report ? <Button variant="ghost" onClick={() => { void copyReport() }}>复制报告</Button> : null}
              </div>
            </div>
            {report ? (
              <ul aria-label="自检结果">
                {report.results.map(({ target, status, hint }) => (
                  <li key={target}>
                    <strong>{TARGET_LABEL[target]}</strong>
                    <span data-status={status}>{STATUS_LABEL[status]}</span>
                    {hint ? <p>{hint}</p> : null}
                  </li>
                ))}
              </ul>
            ) : null}
            {repairResult ? (
              <p role="status">{repairResult.results.map(({ target, status }) =>
                TARGET_LABEL[target] + ' · ' + STATUS_LABEL[status]).join('，')}</p>
            ) : null}
            {copyText ? (
              <textarea aria-label="自检报告文本" rows={6} readOnly value={copyText}
                onFocus={(event) => (event.currentTarget as HTMLTextAreaElement).select()} />
            ) : null}
            <div className="dshc-quick__actions">
              <Button variant="ghost" onClick={() => onNavigate('runtime-logs')}>运行日志</Button>
              <Button variant="ghost" onClick={() => onNavigate('security-diagnostics')}>安全诊断</Button>
            </div>
          </section>
        ) : null}
      </div>
    </PageShell>
  )
}
