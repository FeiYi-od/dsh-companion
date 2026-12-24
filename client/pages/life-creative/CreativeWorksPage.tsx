import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Icon, Notice, Panel } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { PageShell } from '../PageShell.tsx'
import type {
  CreativeArtifactKind,
  CreativeJobModel,
  CreativePlanSummary,
  CreativeWorkModel,
  CreativeWorksOverview,
  LifeActivityPulse,
  PanelApi,
} from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'

export interface CreativeWorksPageProps {
  readonly api?: PanelApi
}

const ARTIFACT_LABELS: Readonly<Record<CreativeArtifactKind, string>> = {
  fiction: '小说',
  essay: '随笔',
  cultivation: '修炼笔记',
  script: '小程序',
  game: '小游戏',
}

const STAGE_LABELS: Readonly<Record<string, string>> = {
  preparing: '准备创作资料',
  'calling-model': '模型正在写作',
  validating: '校验作品格式与安全边界',
  saving: '保存作品入库',
  done: '已完成',
  failed: '未通过/失败',
}

const TOKEN_PRESETS = [24_000, 64_000, 128_000, 192_000, 256_000] as const

const dateTimeFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })
const tokenFmt = new Intl.NumberFormat('zh-CN')

function fmtTime(iso?: string | null): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? dateTimeFmt.format(ms) : iso
}

function fmtDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '0 秒'
  const sec = Math.floor(ms / 1000)
  if (sec < 60) return `${sec} 秒`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return `${min} 分 ${rem} 秒`
}

function installment({ artifactKind, chapter, revision }: CreativeWorkModel): string {
  const unit = artifactKind === 'script' || artifactKind === 'game' ? '件'
    : artifactKind === 'essay' || artifactKind === 'cultivation' ? '篇' : '章'
  return revision && revision > 1 ? `第 ${chapter} ${unit} · 修订 ${revision}` : `第 ${chapter} ${unit}`
}

function sourceFilename(work: CreativeWorkModel, extension: 'mjs' | 'html'): string {
  const clean = (work.filename ?? work.title).normalize('NFKC')
    .split(/[\\/]/u).at(-1)?.replace(/\.[a-z\d]{1,6}$/iu, '')
    .replace(/[^\p{L}\p{N}._-]+/gu, '-').replace(/^[._-]+|[._-]+$/gu, '') ?? ''
  const base = Array.from(clean).slice(0, 64).join('').replace(/[._-]+$/u, '') || 'creative-work'
  const reserved = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(base)
  return `${reserved ? `work-${base}` : base}.${extension}`
}

export function LifePulseStrip({ pulse }: { readonly pulse: LifeActivityPulse }) {
  const cells = [
    { key: 'creative', name: '自主创作', item: pulse.creative, unit: '件成果' },
    { key: 'study', name: '自主学习', item: pulse.study, unit: '篇笔记' },
    { key: 'novel', name: '追更小说', item: pulse.novel, unit: '次阅读', extra: pulse.novel.shelfCount ? `书架 ${pulse.novel.shelfCount} 本` : undefined },
    { key: 'news', name: '网页看报', item: pulse.news, unit: '篇报道' },
    { key: 'bilibili', name: 'B 站浏览', item: pulse.bilibili, unit: '条视频' },
    { key: 'douyin', name: '抖音浏览', item: pulse.douyin, unit: '条视频' },
    { key: 'zhihu', name: '知乎阅读', item: pulse.zhihu, unit: '条内容' },
    { key: 'tieba', name: '贴吧浏览', item: pulse.tieba, unit: '篇帖子' },
    { key: 'xiaoheihe', name: '小黑盒浏览', item: pulse.xiaoheihe, unit: '条内容' },
  ]
  return (
    <section className="dshc-hub-pulse" aria-label="主动生活运行状态">
      <div className="dshc-hub-pulse__head">
        <h3>近期自主活动脉冲（近 7 天）</h3>
        <span className="dshc-read__meta">含今天在内的 7 个自然日 · 视频浏览量不代表完播量</span>
      </div>
      <div className="dshc-hub-pulse__grid">
        {cells.map(({ key, name, item, unit, extra }) => {
          const active = item.recentCount > 0
          return (
            <div key={key} className="dshc-hub-pulse__cell">
              <div className="dshc-hub-pulse__top">
                <span className="dshc-hub-pulse__name">{name}</span>
                <span className={`dshc-badge dshc-badge--${active ? 'ready' : 'empty'}`}>
                  {item.recentCount} {unit}
                </span>
              </div>
              <div className="dshc-hub-pulse__meta">
                {item.lastTitle
                  ? `最近：${item.lastTitle.slice(0, 28)}${item.lastTitle.length > 28 ? '…' : ''}`
                  : item.attempts ? '已尝试 ' + item.attempts + ' 次，暂无内容' : extra ?? '近 7 天暂无回执'}
              </div>
              <div className="dshc-hub-pulse__next">
                {item.nextAt ? `下次排期 · ${fmtTime(item.nextAt)}` : item.lastAt ? `上次完成 · ${fmtTime(item.lastAt)}` : '待排期'}
              </div>
            </div>
          )
        })}
      </div>
    </section>
  )
}

function CreativePlanCard({
  plan,
  activeJob,
  submitting,
  canRun,
  onRun,
}: {
  readonly plan: CreativePlanSummary
  readonly activeJob: CreativeJobModel | undefined
  readonly submitting: boolean
  readonly canRun: boolean
  readonly onRun: (mode: 'next' | 'continue') => void
}) {
  const total = Math.max(1, plan.outline.length)
  const pct = Math.min(100, Math.round((plan.completedChapters / total) * 100))
  const busy = submitting || activeJob !== undefined
  return (
    <article className="dshc-proj-card">
      <div className="dshc-proj-card__head">
        <div>
          <div className="dshc-proj-card__tags" style={{ marginBlockEnd: '6px' }}>
            <span className="dshc-proj-tag" data-tone="creative">{ARTIFACT_LABELS[plan.artifactKind]}</span>
            <span className="dshc-proj-tag">{plan.format}</span>
            {activeJob ? (
              <span className="dshc-badge dshc-badge--ready">
                {STAGE_LABELS[activeJob.stage] ?? '运行中'}
              </span>
            ) : null}
          </div>
          <h3 className="dshc-proj-card__title">{plan.title}</h3>
        </div>
        {canRun ? (
          <div className="dshc-row" style={{ flexWrap: 'wrap', gap: '6px' }}>
            {plan.completedChapters > 0 ? (
              <Button variant="secondary" size="sm" disabled={busy} onClick={() => onRun('continue')}>
                {busy ? '创作中…' : '继续打磨当前稿'}
              </Button>
            ) : null}
            <Button variant="primary" size="sm" loading={busy} onClick={() => onRun('next')}>
              {busy ? '后台写作中…' : plan.completedChapters > 0 ? '开启新一期' : '立即创作一期'}
            </Button>
          </div>
        ) : null}
      </div>

      {plan.purpose ? <p className="dshc-read__meta" style={{ margin: 0 }}>{plan.purpose}</p> : null}

      <div className="dshc-proj-progress">
        <div className="dshc-proj-progress__row">
          <span>每周 {plan.sessionsPerWeek} 次 · 每次 {plan.sessionMinutes} 分钟{plan.nextScheduledAt ? ` · 下次 ${fmtTime(plan.nextScheduledAt)}` : ''}</span>
          <strong>{plan.completedChapters} / {total} 期（{pct}%）</strong>
        </div>
        <div className="dshc-proj-progress__track">
          <div className="dshc-proj-progress__fill" style={{ inlineSize: `${pct}%` }} />
        </div>
      </div>

      {plan.outline.length > 0 ? (
        <ul className="dshc-proj-milestones">
          {plan.outline.map((step, index) => (
            <li key={`${plan.projectId}-${index}`} data-done={plan.completedChapters > index ? 'true' : 'false'}>
              <span className="dshc-proj-dot" aria-hidden="true" />
              <span>第 {index + 1} 期：{step}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </article>
  )
}

function stripMarkdownFence(raw: string): string {
  const trimmed = raw.trim()
  const match = /^`{3,}[a-zA-Z0-9_-]*\s*\n([\s\S]*?)\n`{3,}\s*$/u.exec(trimmed)
  return match?.[1] ? match[1].trim() : trimmed
}

/** 为单文件 JS 小程序生成离线安全沙箱运行页面（零外链，拦截 console 输出与导出函数）。 */
function buildScriptRunnerHtml(rawCode: string, title: string): string {
  const code = stripMarkdownFence(rawCode)
  const exportedNames: string[] = []
  const runnable = code.replace(
    /^([ \t]*)export\s+(?:default\s+)?(async\s+function|function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gmu,
    (_m, indent: string, kw: string, name: string) => {
      exportedNames.push(name)
      return `${indent}${kw} ${name}`
    },
  )
  const escapedTitle = title.replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch] ?? ch))
  const encodedCode = JSON.stringify(runnable)
  const encodedExports = JSON.stringify(exportedNames)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
<title>${escapedTitle}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 14px 16px; font: 13px/1.65 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: #0f172a; color: #e2e8f0; }
  .head { display: flex; align-items: center; justify-content: space-between; padding-bottom: 10px; margin-bottom: 10px; border-bottom: 1px solid rgba(148,163,184,.25); font-family: system-ui, sans-serif; }
  .badge { font-size: 11px; padding: 2px 8px; border-radius: 999px; background: rgba(56,189,248,.16); color: #7dd3fc; }
  .line { padding: 4px 8px; border-radius: 6px; margin-bottom: 4px; white-space: pre-wrap; word-break: break-word; background: rgba(30,41,59,.7); }
  .warn { color: #fbbf24; background: rgba(245,158,11,.12); }
  .err { color: #f87171; background: rgba(239,68,68,.14); }
  .ok { color: #34d399; font-size: 12px; margin-top: 10px; font-family: system-ui, sans-serif; }
  .exports { margin-top: 10px; padding: 8px 10px; border-radius: 8px; background: rgba(59,130,246,.12); color: #bfdbfe; font-size: 12px; font-family: system-ui, sans-serif; }
</style>
</head>
<body>
<div class="head"><strong>${escapedTitle} · 沙箱运行输出</strong><span class="badge">离线安全沙箱</span></div>
<div id="out"></div>
<script>
(function(){
  const out = document.getElementById('out');
  const format = (v) => {
    if (typeof v === 'string') return v;
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  };
  let count = 0;
  const push = (cls, args) => {
    count++;
    const div = document.createElement('div');
    div.className = 'line' + (cls ? ' ' + cls : '');
    div.textContent = Array.from(args).map(format).join(' ');
    out.appendChild(div);
  };
  const console = {
    log: (...a) => push('', a),
    info: (...a) => push('', a),
    warn: (...a) => push('warn', a),
    error: (...a) => push('err', a),
    table: (d) => push('', [d]),
  };
  const exportsList = ${encodedExports};
  const code = ${encodedCode};
  try {
    const fn = new Function('console', '"use strict";\\n' + code);
    fn(console);
    if (count === 0) {
      push('', ['脚本执行完毕（未产生 console 输出，可查看下方导出或源码）。']);
    }
    if (exportsList.length > 0) {
      const box = document.createElement('div');
      box.className = 'exports';
      box.textContent = '已导出接口：' + exportsList.join('、');
      out.appendChild(box);
    }
    const ok = document.createElement('div');
    ok.className = 'ok';
    ok.textContent = '✓ 沙箱试跑成功（共输出 ' + count + ' 条记录）';
    out.appendChild(ok);
  } catch (e) {
    push('err', ['运行出错：' + (e && e.message ? e.message : String(e))]);
  }
})();
</script>
</body>
</html>`
}

function CreativeWorkReader({ work }: { readonly work: CreativeWorkModel }) {
  const [message, setMessage] = useState('')
  const isInteractive = work.artifactKind === 'game' || work.artifactKind === 'script'
  const [previewMode, setPreviewMode] = useState<'preview' | 'source'>(isInteractive ? 'preview' : 'source')
  const [runSeed, setRunSeed] = useState(0)
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md')
  const extension = work.artifactKind === 'script' ? 'mjs' : work.artifactKind === 'game' ? 'html' : undefined
  const label = extension === undefined ? '正文' : '源码'
  const cleanBody = stripMarkdownFence(work.body)
  const charCount = cleanBody.replace(/\s+/gu, '').length
  const readMinutes = Math.max(1, Math.round(charCount / 450))
  const paragraphs = extension === undefined
    ? cleanBody.split(/\n{2,}|\n/u).map((p) => p.trim()).filter(Boolean)
    : []
  const planMeta = [
    ...(work.tokenBudget === undefined ? [] : [`单次上限 ${tokenFmt.format(work.tokenBudget)} Token`]),
    ...(work.reservedTokens === undefined ? [] : [`本次预留 ${tokenFmt.format(work.reservedTokens)} Token`]),
  ]

  useEffect(() => {
    setPreviewMode(work.artifactKind === 'game' || work.artifactKind === 'script' ? 'preview' : 'source')
    setRunSeed(0)
    setMessage('')
  }, [work.workId, work.artifactKind])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(cleanBody)
      setMessage(`${label}已复制到剪贴板。`)
    } catch {
      setMessage(`剪贴板不可用，可以手动选中${label}后复制。`)
    }
  }

  const download = (suffix: 'mjs' | 'html') => {
    const url = URL.createObjectURL(new Blob([cleanBody], { type: 'application/octet-stream' }))
    const link = document.createElement('a')
    link.href = url
    link.download = sourceFilename(work, suffix)
    try {
      document.body.append(link)
      link.click()
    } finally {
      link.remove()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    }
  }

  return (
    <article className="dshc-creative-reader">
      <div className="dshc-row dshc-page__head">
        <div className="dshc-grow">
          <div className="dshc-proj-card__tags" style={{ marginBlockEnd: '6px' }}>
            {work.artifactKind ? <span className="dshc-proj-tag" data-tone="creative">{ARTIFACT_LABELS[work.artifactKind]}</span> : null}
            <span className="dshc-proj-tag">{work.projectTitle} · {installment(work)}</span>
            {extension === undefined ? (
              <span className="dshc-proj-tag">{tokenFmt.format(charCount)} 字 · 约 {readMinutes} 分钟读完</span>
            ) : null}
          </div>
          <h3 className="dshc-panel__title">{work.title}</h3>
          <p className="dshc-read__meta" style={{ margin: '4px 0 0' }}>
            创作于 <time dateTime={work.createdAt}>{fmtTime(work.createdAt)}</time>
            {work.model ? ` · 模型 ${work.model}` : ''}
            {planMeta.length > 0 ? ` · ${planMeta.join(' · ')}` : ''}
          </p>
        </div>
        <div className="dshc-row" style={{ flexWrap: 'wrap', gap: '6px' }}>
          {isInteractive ? (
            <>
              <Button
                variant={previewMode === 'preview' ? 'primary' : 'secondary'}
                size="sm"
                onClick={() => setPreviewMode((m) => (m === 'preview' ? 'source' : 'preview'))}
              >
                {previewMode === 'preview' ? '查看源码' : work.artifactKind === 'game' ? '沙箱试玩' : '沙箱试跑'}
              </Button>
              {previewMode === 'preview' ? (
                <Button variant="ghost" size="sm" onClick={() => setRunSeed((n) => n + 1)}>
                  {work.artifactKind === 'game' ? '重新开始' : '重新运行'}
                </Button>
              ) : null}
            </>
          ) : (
            <div className="dshc-row" style={{ gap: '4px' }} role="group" aria-label="阅读字号">
              {(['sm', 'md', 'lg'] as const).map((sz) => (
                <Button key={sz} variant={fontSize === sz ? 'secondary' : 'ghost'} size="sm" onClick={() => setFontSize(sz)}>
                  {sz === 'sm' ? '小字' : sz === 'md' ? '中字' : '大字'}
                </Button>
              ))}
            </div>
          )}
          <Button variant="ghost" size="sm" onClick={() => void copy()}>复制{label}</Button>
          {extension ? (
            <Button variant="secondary" size="sm" onClick={() => download(extension)}>下载 .{extension}</Button>
          ) : null}
        </div>
      </div>

      {message ? <span role="status" className="dshc-read__meta">{message}</span> : null}

      {work.artifactKind === 'game' && previewMode === 'preview' ? (
        <iframe
          key={`${work.workId}-game-${runSeed}`}
          className="dshc-creative-sandbox dshc-creative-sandbox--game"
          title={`${work.title} 离线小游戏预览`}
          sandbox="allow-scripts"
          srcDoc={cleanBody}
        />
      ) : work.artifactKind === 'script' && previewMode === 'preview' ? (
        <iframe
          key={`${work.workId}-script-${runSeed}`}
          className="dshc-creative-sandbox dshc-creative-sandbox--script"
          title={`${work.title} 小程序沙箱试跑`}
          sandbox="allow-scripts"
          srcDoc={buildScriptRunnerHtml(cleanBody, work.title)}
        />
      ) : extension === undefined ? (
        <div className={`dshc-creative-prose dshc-creative-prose--${fontSize}`}>
          {paragraphs.map((para, idx) => (
            <p key={idx}>{para}</p>
          ))}
        </div>
      ) : (
        <pre tabIndex={0} aria-label={`${ARTIFACT_LABELS[work.artifactKind ?? 'script']}源码`} className="dshc-creative-code">
          <code>{cleanBody}</code>
        </pre>
      )}
    </article>
  )
}

export function CreativeWorksPage({ api }: CreativeWorksPageProps) {
  const [revision, setRevision] = useState(0)
  const [liveData, setLiveData] = useState<CreativeWorksOverview | undefined>(undefined)
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined)
  const [submittingProjectId, setSubmittingProjectId] = useState<string | undefined>(undefined)
  const [runNotice, setRunNotice] = useState<{ readonly kind: 'info' | 'danger'; readonly text: string } | undefined>(undefined)
  const [tokenInput, setTokenInput] = useState<string>('64000')
  const [savingBudget, setSavingBudget] = useState(false)
  const [tickNow, setTickNow] = useState(() => Date.now())
  const seenJobStates = useRef<Map<string, string>>(new Map())
  const refreshing = useRef<symbol | undefined>(undefined)

  const loader = api?.lifeCreativeOverview
    ? () => api.lifeCreativeOverview!(30)
    : api?.lifeCreativeWorks
      ? async (): Promise<CreativeWorksOverview> => ({
          items: await api.lifeCreativeWorks!(30),
          plans: [],
        })
      : undefined

  const state = useResource<CreativeWorksOverview>(loader, () => undefined, `creative-overview:${revision}`)
  const data = liveData ?? (state.kind === 'ready' ? state.data : undefined)

  useEffect(() => {
    if (state.kind === 'ready') {
      setLiveData(state.data)
      if (state.data.settings) setTokenInput(String(state.data.settings.perRunTokenLimit))
      for (const job of [...(state.data.activeJobs ?? []), ...(state.data.recentJobs ?? [])]) {
        if (!seenJobStates.current.has(job.jobId)) {
          seenJobStates.current.set(job.jobId, job.status)
        }
      }
    }
  }, [state])

  const silentRefresh = useCallback(async (afterSubmit = false) => {
    if (!api?.lifeCreativeOverview || (refreshing.current && !afterSubmit)) return
    const request = Symbol()
    refreshing.current = request
    try {
      if (api.lifeCreativeJobs) {
        const jobs = await api.lifeCreativeJobs()
        if (refreshing.current !== request) return
        const running = new Set(jobs.activeJobs.map(job => job.jobId))
        const finished = jobs.recentJobs.some(job =>
          job.status !== 'running' && seenJobStates.current.get(job.jobId) === 'running')
        if (running.size > 0 && !finished) {
          for (const id of running) seenJobStates.current.set(id, 'running')
          setLiveData(previous => previous ? { ...previous, ...jobs } : previous)
          return
        }
        // 完成后再读作品。读取失败时保留原任务，下一次轮询还能重试。
      }
      const next = await api.lifeCreativeOverview(30)
      if (refreshing.current !== request) return
      setLiveData(next)
      for (const job of next.recentJobs ?? []) {
        const prev = seenJobStates.current.get(job.jobId)
        if (prev === 'running' && job.status !== 'running') {
          if (job.status === 'succeeded') {
            if (job.workId) setSelectedId(job.workId)
            setRunNotice({
              kind: 'info',
              text: `已完成创作《${job.projectTitle}》（${job.mode === 'continue' ? '续写打磨' : '新一期'}${job.tokensUsed ? `，消耗 ${tokenFmt.format(job.tokensUsed)} Token` : ''}）。`,
            })
          } else {
            setRunNotice({
              kind: 'danger',
              text: `《${job.projectTitle}》创作未完成：${job.errorReason ?? '模型未返回合规作品，请检查下方任务日志。'}`,
            })
          }
        }
        seenJobStates.current.set(job.jobId, job.status)
      }
      for (const job of next.activeJobs ?? []) {
        seenJobStates.current.set(job.jobId, job.status)
      }
    } catch {
      // 静默轮询失败不打断界面
    } finally {
      if (refreshing.current === request) refreshing.current = undefined
    }
  }, [api])

  const activeJobs = data?.activeJobs ?? []
  const recentJobs = data?.recentJobs ?? []
  const [showHistory,setShowHistory]=useState(false)
  const lastGood = new Map<string,string>()
  for (const job of recentJobs) if (job.status==='succeeded' && job.startedAt>(lastGood.get(job.projectId)??'')) lastGood.set(job.projectId,job.startedAt)
  const visibleJobs=recentJobs.filter(job=>job.status!=='failed'||job.startedAt>=(lastGood.get(job.projectId)??''))
  const oldCount=recentJobs.length-visibleJobs.length
  const hasActiveJobs = activeJobs.length > 0

  // 后台有任务运行时每 3 秒自动刷新进度，切页回来自动恢复轮询
  useEffect(() => {
    if (!hasActiveJobs || !api?.lifeCreativeOverview) return
    const poll = setInterval(() => {
      void silentRefresh()
    }, 3000)
    const clock = setInterval(() => {
      setTickNow(Date.now())
    }, 1000)
    return () => {
      clearInterval(poll)
      clearInterval(clock)
    }
  }, [hasActiveJobs, api, silentRefresh])

  const triggerRun = async (projectId?: string, mode: 'next' | 'continue' = 'next') => {
    if (!api?.runLifeCreative || submittingProjectId !== undefined) return
    setSubmittingProjectId(projectId ?? '__default__')
    setRunNotice(undefined)
    try {
      const outcome = await api.runLifeCreative({ projectId, mode, async: true })
      if (outcome.ok && outcome.state === 'running' && outcome.job) {
        const job = outcome.job
        seenJobStates.current.set(job.jobId, 'running')
        // 直接使用已确认的任务启动轮询，首次拉取概览失败也能继续同步。
        setLiveData((previous) => {
          const current = previous ?? data
          if (!current) return current
          return { ...current, activeJobs: [job, ...(current.activeJobs ?? []).filter((j) => j.projectId !== job.projectId)] }
        })
        setRunNotice({
          kind: 'info',
          text: `《${job.projectTitle}》正在后台运行（${job.mode === 'continue' ? '继续打磨当前稿' : '创作新一期'}，单次上限 ${tokenFmt.format(job.tokenLimit)} Token）。`,
        })
        void silentRefresh(true)
      } else if (outcome.ok && outcome.work) {
        setSelectedId(outcome.work.workId)
        setRunNotice({ kind: 'info', text: `已完成创作《${outcome.work.title}》（${outcome.work.projectTitle}）` })
        setRevision((r) => r + 1)
      } else {
        setRunNotice({ kind: 'danger', text: outcome.reason ?? '本次创作未能启动，请检查写作模型配置或稍后重试。' })
      }
    } catch (error) {
      setRunNotice({ kind: 'danger', text: error instanceof Error ? error.message : '触发创作失败，请稍后重试。' })
    } finally {
      setSubmittingProjectId(undefined)
    }
  }

  const saveBudget = async (value?: number) => {
    if (!api?.saveLifeCreativeSettings) return
    const min = data?.settings?.minPerRunTokenLimit ?? 4_000
    const max = data?.settings?.maxPerRunTokenLimit ?? 256_000
    const parsed = value ?? Number(tokenInput)
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      setRunNotice({ kind: 'danger', text: `单次运行 Token 上限需为 ${tokenFmt.format(min)} 至 ${tokenFmt.format(max)} 之间的整数。` })
      return
    }
    setSavingBudget(true)
    setRunNotice(undefined)
    try {
      const saved = await api.saveLifeCreativeSettings(parsed)
      setTokenInput(String(saved.perRunTokenLimit))
      setLiveData((prev) => (prev ? { ...prev, settings: saved } : prev))
      setRunNotice({ kind: 'info', text: `单次创作 Token 上限已更新为 ${tokenFmt.format(saved.perRunTokenLimit)}（不限制总创作与续写次数）。` })
    } catch (error) {
      setRunNotice({ kind: 'danger', text: error instanceof Error ? error.message : '保存上限失败。' })
    } finally {
      setSavingBudget(false)
    }
  }

  const selected = data?.items.find((w) => w.workId === selectedId) ?? data?.items[0]
  const nextCreativeAt = data?.plans.map((p) => p.nextScheduledAt).filter((v): v is string => v !== undefined).sort()[0]

  return (
    <PageShell
      title="自主创作"
      purpose="她按创作计划自主完成的小说、随笔、单文件小程序与离线小游戏。复杂作品支持跨天、跨周不限次数持续续写。"
      dataSource="life/creative-works"
      dataState={api ? state.kind : 'unconfigured'}
      actions={
        <div className="dshc-row" style={{ flexWrap: 'wrap' }}>
          {api?.runLifeCreative && (data?.plans.length ?? 0) > 0 ? (
            <Button
              variant="primary"
              size="sm"
              loading={submittingProjectId !== undefined}
              disabled={hasActiveJobs}
              onClick={() => void triggerRun(data?.plans[0]?.projectId, 'next')}
            >
              {hasActiveJobs ? `后台创作中（${activeJobs.length}）` : submittingProjectId !== undefined ? '启动中…' : '立即试写一期'}
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" loading={state.kind === 'loading'} onClick={() => {
            if (hasActiveJobs) void silentRefresh()
            else setRevision((r) => r + 1)
          }}>
            刷新
          </Button>
        </div>
      }
    >
      <div className="dshc-life-hub">
        {runNotice ? (
          <Notice kind={runNotice.kind} variant="inline" title={runNotice.kind === 'info' ? '创作状态' : '创作提示'}>
            {runNotice.text}
          </Notice>
        ) : null}

        {hasActiveJobs ? (
          <section className="dshc-creative-live" aria-label="后台正在运行的创作任务" role="status">
            <div className="dshc-creative-live__head">
              <strong>后台创作任务运行中（{activeJobs.length}）</strong>
              <span className="dshc-read__meta">切走页面或刷新浏览器仍会继续执行，每 3 秒自动同步进度</span>
            </div>
            <div className="dshc-stack" style={{ gap: '8px' }}>
              {activeJobs.map((job) => {
                const startMs = Date.parse(job.startedAt)
                const elapsed = Number.isFinite(startMs) ? Math.max(job.elapsedMs, tickNow - startMs) : job.elapsedMs
                return (
                  <div key={job.jobId} className="dshc-creative-live__row">
                    <div>
                      <strong>{job.projectTitle}</strong>
                      <span className="dshc-badge dshc-badge--ready" style={{ marginInlineStart: '8px' }}>
                        {STAGE_LABELS[job.stage] ?? job.stage}
                      </span>
                      <span className="dshc-proj-tag" style={{ marginInlineStart: '6px' }}>
                        {job.mode === 'continue' ? '继续打磨当前稿' : '创作新一期'}
                      </span>
                    </div>
                    <div className="dshc-read__meta">
                      已耗时 {fmtDuration(elapsed)}
                      {job.model ? ` · 模型 ${job.model}` : ''}
                      {` · 单次上限 ${tokenFmt.format(job.tokenLimit)} Token`}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        ) : null}

        {state.kind === 'loading' && !data ? (
          <Panel title="自主创作" variant="plain" state="loading">
            <div className="dshc-skeleton" data-dshc-size="block" />
          </Panel>
        ) : null}

        {state.kind === 'error' ? (
          <Notice kind="danger" variant="inline" title={`读取失败（${state.code}）`}>
            {state.message}
            <div className="dshc-read__meta">{state.hint}</div>
          </Notice>
        ) : null}

        {data ? (
          <>
            <div className="dshc-hub-kpis">
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">创作计划</span>
                <strong className="dshc-hub-kpi__value">{data.plans.length} 项</strong>
                <span className="dshc-hub-kpi__sub">
                  {data.plans.length > 0 ? data.plans.map((p) => p.title).join(' · ') : '尚未配置创作计划'}
                </span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">最近作品与修订</span>
                <strong className="dshc-hub-kpi__value">{data.items.length} 件</strong>
                <span className="dshc-hub-kpi__sub">
                  {data.items[0] ? `最新：${data.items[0].title}` : '暂无作品'}
                </span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">单次运行预算上限</span>
                <strong className="dshc-hub-kpi__value">
                  {tokenFmt.format(data.settings?.perRunTokenLimit ?? 64_000)}
                </strong>
                <span className="dshc-hub-kpi__sub">仅限单次消耗 · 同一项目不限续写次数</span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">写作模型路由</span>
                <strong className="dshc-hub-kpi__value" style={{ fontSize: '0.96rem' }}>
                  {data.writingModel ?? '未配置'}
                </strong>
                <span className="dshc-hub-kpi__sub">
                  {nextCreativeAt ? `下次自动排期 · ${fmtTime(nextCreativeAt)}` : '已自动继承备选兜底通道'}
                </span>
              </div>
            </div>

            {api?.saveLifeCreativeSettings ? (
              <section className="dshc-creative-budget" aria-label="单次创作 Token 上限设置">
                <div className="dshc-creative-budget__info">
                  <strong>单次运行 Token 上限</strong>
                  <span className="dshc-read__meta">
                    每次创作可用 4,000–256,000 Token，包含提示词、输出与重试。单次输出仍受作品类型、模型及渠道限制。
                  </span>
                </div>
                <div className="dshc-creative-budget__controls">
                  {TOKEN_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      variant={(data.settings?.perRunTokenLimit ?? 64_000) === preset ? 'primary' : 'ghost'}
                      size="sm"
                      disabled={savingBudget}
                      onClick={() => void saveBudget(preset)}
                    >
                      {tokenFmt.format(preset)}
                    </Button>
                  ))}
                  <input
                    type="number"
                    className="dshc-input dshc-creative-budget__input"
                    aria-label="自定义单次 Token 上限"
                    min={data.settings?.minPerRunTokenLimit ?? 4_000}
                    max={data.settings?.maxPerRunTokenLimit ?? 256_000}
                    step={1}
                    value={tokenInput}
                    onChange={(event) => setTokenInput(event.currentTarget.value)}
                  />
                  <Button variant="secondary" size="sm" loading={savingBudget} onClick={() => void saveBudget()}>
                    保存上限
                  </Button>
                </div>
              </section>
            ) : null}

            {data.plans.length > 0 ? (
              <section className="dshc-stack" aria-label="创作计划与进度">
                <div className="dshc-creative-plans">
                  {data.plans.map((plan) => (
                    <CreativePlanCard
                      key={plan.projectId}
                      plan={plan}
                      canRun={api?.runLifeCreative !== undefined}
                      activeJob={activeJobs.find((j) => j.projectId === plan.projectId)}
                      submitting={submittingProjectId === plan.projectId}
                      onRun={(mode) => void triggerRun(plan.projectId, mode)}
                    />
                  ))}
                </div>
              </section>
            ) : null}

            {data.items.length === 0 ? (
              <Panel icon={<Icon name="projects" />} title="作品陈列架" variant="read">
                <div className="dshc-empty">
                  <EmptyArt id="life-calendar" />
                  <div>
                    <strong>还没有完成的作品</strong>
                    {nextCreativeAt ? <p className="dshc-read__meta" style={{ margin: '6px 0 0' }}>下次创作 · {fmtTime(nextCreativeAt)}</p> : null}
                  </div>
                </div>
              </Panel>
            ) : (
              <section className="dshc-creative-stage" aria-label="作品书架与阅读器">
                <div className="dshc-creative-shelf" role="list" aria-label="作品列表">
                  <div className="dshc-hub-pulse__top" style={{ paddingInline: '4px', marginBlockEnd: '4px' }}>
                    <span className="dshc-hub-pulse__name">作品陈列架（{data.items.length}）</span>
                  </div>
                  {data.items.map((work) => (
                    <button
                      key={work.workId}
                      type="button"
                      className="dshc-creative-shelf__item"
                      aria-current={selected?.workId === work.workId ? 'true' : undefined}
                      onClick={() => setSelectedId(work.workId)}
                    >
                      <div className="dshc-hub-pulse__top">
                        <strong style={{ fontSize: '0.88rem' }}>{work.title}</strong>
                        {work.artifactKind ? (
                          <span className="dshc-proj-tag" data-tone="creative">{ARTIFACT_LABELS[work.artifactKind]}</span>
                        ) : null}
                      </div>
                      <span className="dshc-read__meta">
                        {work.projectTitle} · {installment(work)} · {fmtTime(work.createdAt)}
                      </span>
                    </button>
                  ))}
                </div>

                {selected ? <CreativeWorkReader key={selected.workId} work={selected} /> : null}
              </section>
            )}

            {recentJobs.length > 0 ? (
              <Panel
                icon={<Icon name="logs" />}
                title={`最近创作任务记录（${recentJobs.length}）`}
                variant="read"
              >
                <div className="dshc-share-list">
                  {oldCount>0?<Button size="sm" variant="ghost" aria-expanded={showHistory} onClick={()=>setShowHistory(v=>!v)}>
                    {showHistory?'收起':'展开'}后来已有成功作品的历史失败记录（{oldCount}）
                  </Button>:null}
                  {(showHistory?recentJobs:visibleJobs).map((job) => (
                    <div key={job.jobId} className="dshc-share-row">
                      <div className="dshc-share-row__time">
                        <strong>{fmtTime(job.startedAt)}</strong>
                        <span>{fmtDuration(job.elapsedMs)}</span>
                      </div>
                      <div className="dshc-share-row__body">
                        <p className="dshc-share-row__preview">
                          <strong>{job.projectTitle}</strong>
                          {' · '}
                          {job.mode === 'continue' ? '继续打磨当前稿' : '创作新一期'}
                          {job.model ? ` · ${job.model}` : ''}
                        </p>
                        <div className="dshc-share-row__meta">
                          <span className="dshc-proj-tag">
                            {job.tokensUsed !== null
                              ? `用量 ${tokenFmt.format(job.tokensUsed)} / 上限 ${tokenFmt.format(job.tokenLimit)}`
                              : `单次上限 ${tokenFmt.format(job.tokenLimit)} Token`}
                          </span>
                          <span>阶段：{STAGE_LABELS[job.stage] ?? job.stage}</span>
                          {job.errorReason ? <span className="dshc-creative-job-err">原因：{job.errorReason}</span> : null}
                        </div>
                      </div>
                      <div className="dshc-share-row__right">
                        <span className={`dshc-badge dshc-badge--${job.status === 'succeeded' ? 'ready' : job.status === 'failed' ? 'danger' : 'ready'}`}>
                          {job.status === 'succeeded' ? '已完成' : job.status === 'failed' ? '未完成' : '运行中'}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </Panel>
            ) : null}
          </>
        ) : null}
      </div>
    </PageShell>
  )
}
