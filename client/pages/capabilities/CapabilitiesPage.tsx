import { useState } from 'react'
import type { PanelApi } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'
import type { QuickCapabilities, QuickCapability, RuntimeCheck, RuntimeCheckReport, SharePreview } from '../../../src/contracts/providers/panel-capabilities.ts'
import { Button, Icon, Notice } from '../../design-system/components/index.ts'
import { LanguagePanel } from './LanguagePanel.tsx'
import { PageShell } from '../PageShell.tsx'

const CONTROLS = [
  { key: 'mergeReplies', title: '连续消息合并回复', detail: '阅读和思考时，等同一个人说完再一起回复。开始打字后收到的消息留到下一轮。' },
  { key: 'qqTyping', title: 'QQ 私聊输入提示', detail: '回复准备期间显示正在输入。' },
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

const localTime = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})

function shareTime(at?: number) {
  if (typeof at !== 'number' || at <= 0) return null
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return null
  return <time dateTime={date.toISOString()} title="本机时间">{localTime.format(date)}</time>
}

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function countItems(counts: Readonly<Record<string, number>> | undefined, minCount: 0 | 1) {
  if (!counts || typeof counts !== 'object' || Array.isArray(counts)) return undefined
  const entries = Object.entries(counts)
  const visible = entries.filter(([label, count]) => label.trim() && isCount(count) && count >= minCount)
  // 仅空表或有效的全零统计能表示暂无拦截记录。
  if (!visible.length && entries.some(([, count]) => count !== 0)) return undefined
  return visible.map(([label, count]) => <span key={label}>{label} <b>{count}</b></span>)
}

function ShareDiagnostics({ preview }: { readonly preview: SharePreview }) {
  // 分类可能重叠。只展示宿主给出的去重总数，不从分类或暂存数推算。
  const { candidates, lastDecision } = preview
  const categories = countItems(preview.breakdown, 0) ?? []
  const blocks = countItems(preview.blocks, 1)
  const reason = typeof lastDecision?.reason === 'string' ? lastDecision.reason.trim() : ''
  const hasCandidates = isCount(candidates) || categories.length > 0
  if (!hasCandidates && !blocks && !reason) return null
  return <dl className="dshc-share-monitor__diagnostics">
    {hasCandidates && <div>
      <dt>本轮候选</dt>
      <dd>
        {isCount(candidates) && <strong>{candidates} 条（去重后）</strong>}
        {categories}
      </dd>
    </div>}
    {blocks && <div>
      <dt>拦截原因</dt>
      <dd>{blocks.length ? blocks : '暂无拦截记录'}</dd>
    </div>}
    {reason && <div>
      <dt>最近一次决策</dt>
      <dd>{shareTime(lastDecision?.at)}<span>{reason}</span></dd>
    </div>}
  </dl>
}

function ShareMonitor({ preview, enabled }: { preview?: SharePreview; enabled: boolean }) {
  // 旧版快照没有意愿值，不能把缺失的指标当成 0。
  if (!preview || !Number.isFinite(preview.desire) || !Array.isArray(preview.interests)) {
    return <p>暂时没有分享状态，可稍后再试算。</p>
  }
  const desire = Math.round(Math.min(100, Math.max(0, preview.desire)))
  const topics = [...new Set(preview.interests.filter(topic => typeof topic === 'string' && topic.trim()))]
  const lastSent = shareTime(preview.lastSentAt)
  return <div className="dshc-share-monitor__summary">
    <div className="dshc-share-monitor__desire">
      <div className="dshc-quick__doctor-header">
        <span>分享意愿</span>
        <strong>{desire}%</strong>
      </div>
      <div role="meter" aria-label="分享意愿" aria-valuenow={desire} aria-valuemin={0} aria-valuemax={100}>
        <span style={{ width: desire + '%' }} />
      </div>
      <small>{preview.day}
        {isCount(preview.used) && <> · 当日已分享 {preview.used} 次</>}
        {isCount(preview.pending) && <> · 暂存 {preview.pending} 条</>}
      </small>
      {lastSent && <small>上次主动联系 {lastSent}</small>}
    </div>
    <div className="dshc-share-monitor__context">
      <div className="dshc-quick__actions">
        <strong>{enabled ? preview.state : '主动消息已关闭'}</strong>
        {enabled && <p>{preview.reason || '暂无变化原因'}</p>}
      </div>
      <div className="dshc-quick__actions">
        <small>近期常聊</small>
        {topics.length ? topics.map(topic => <span key={topic}>{topic}</span>) : <small>暂无话题</small>}
      </div>
    </div>
    <ShareDiagnostics preview={preview} />
  </div>
}

export function CapabilitiesPage({ api, onNavigate }: { readonly api?: PanelApi; readonly onNavigate: (page: string) => void }) {
  const state = useResource(api?.quickCapabilities, () => undefined, 'quick-capabilities')
  const [saved, setSaved] = useState<QuickCapabilities | undefined>(undefined)
  const [busy, setBusy] = useState<QuickCapability | 'check' | 'repair' | 'preview' | undefined>(undefined)
  const [report, setReport] = useState<RuntimeCheckReport | undefined>(undefined)
  const [repairResult, setRepairResult] = useState<RuntimeCheckReport | undefined>(undefined)
  const [message, setMessage] = useState('')
  const [fault, setFault] = useState('')
  const [copyText, setCopyText] = useState('')
  const settings = saved ?? (state.kind === 'ready' ? state.data : undefined)
  const sharing = settings?.proactiveShare
  const canRepair = report?.results.some(({ target, status }) =>
    (target === 'snapshot' || target === 'clock') && status === 'blocked') === true

  async function update(key: QuickCapability, enabled: boolean) {
    if (busy !== undefined || api?.saveQuickCapability === undefined) return
    setBusy(key)
    setFault('')
    setMessage('')
    try {
      setSaved(await api.saveQuickCapability({ key, enabled }))
      setMessage('设置已保存。')
    } catch (error) {
      setFault(error instanceof Error ? error.message : '保存失败，请重试。')
    } finally {
      setBusy(undefined)
    }
  }

  async function dryRun() {
    if (busy || !api?.quickCapabilities) return
    setBusy('preview')
    setFault('')
    setMessage('')
    try {
      setSaved(await api.quickCapabilities())
      setMessage('试算完成，未发送消息。')
    } catch {
      setFault('试算失败，仍显示上次的状态。请稍后重试。')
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
        {sharing && (
          <section className="dshc-quick__doctor dshc-share-monitor dshc-glass--2" aria-labelledby="dshc-share-title">
            <div className="dshc-quick__doctor-header">
              <h2 id="dshc-share-title"><Icon name="sharing" size={18} />自适应分享</h2>
              <label className="dshc-quick__actions">主动消息
                <input type="checkbox" role="switch" checked={sharing.enabled} aria-describedby="dshc-share-note"
                  disabled={!sharing.available || !api?.saveQuickCapability || !!busy}
                  onChange={event => void update('proactiveShare', event.currentTarget.checked)} />
              </label>
            </div>
            {sharing.available && <ShareMonitor preview={sharing.preview} enabled={sharing.enabled} />}
            <div className="dshc-quick__doctor-header">
              <small id="dshc-share-note">{!sharing.available ? '当前部署尚未接入主动消息。'
                : sharing.enabled ? '她会根据话题和回应选择时机，有候选也可能暂不发送。'
                  : '她仍会浏览、学习和正常回复，不会主动发起新对话。'}</small>
              <div className="dshc-quick__actions">
                <Button size="sm" variant="ghost" onClick={() => onNavigate('sharing-history')}>分享记录</Button>
                <Button size="sm" loading={busy === 'preview'} disabled={!!busy || !sharing.available || !api?.quickCapabilities}
                  onClick={() => void dryRun()}>试算，不发送</Button>
              </div>
            </div>
          </section>
        )}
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
