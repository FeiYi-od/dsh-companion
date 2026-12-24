import { useEffect, useRef, useState } from 'react'
import { PanelApiError } from '../../api/transport.ts'
import { Button } from '../../design-system/components/index.ts'
import { formatDisplayVersion, type VersionStatus } from '../../../src/contracts/providers/version.ts'

function formatUpdatedAt(iso: string | undefined): string | undefined {
  if (!iso) return undefined
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return undefined
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const labels = {
  checking: '正在检查 GitHub 版本…',
  current: '已更新至最新版本',
  ahead: '当前版本高于 GitHub 正式版',
  downloading: '正在下载并校验新版…',
  ready: '新版已下载并通过 SHA-256 校验',
  applying: '正在更新并重启服务，请稍候…',
  failed: '版本检查失败',
}

export function VersionCheck({ read, apply, visible }: {
  visible: boolean
  read: (refresh?: boolean) => Promise<VersionStatus>
  apply: (version: string) => Promise<VersionStatus>
}) {
  const [status, setStatus] = useState<VersionStatus | undefined>(undefined)
  const [error, setError] = useState('')
  const [forbidden, setForbidden] = useState(false)
  const [busy, setBusy] = useState(false)
  const run = useRef<(action: 'check' | 'apply', version?: string) => void>(() => {})
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false, pending = false, restarting = 0
    const request = async (action?: 'check' | 'apply', version?: string) => {
      if (pending || stopped || (document.hidden && !action)) return
      pending = true
      clearTimeout(timer)
      if (action) setBusy(true)
      let delay = 30 * 60_000
      try {
        const next = action === 'apply' && version ? await apply(version) : await read(action === 'check')
        if (stopped) return
        if (next.phase === 'applying') restarting ||= Date.now()
        else restarting = 0
        setForbidden(false)
        setError('')
        setStatus(next)
        if (['checking', 'downloading', 'applying'].includes(next.phase)) delay = restarting ? 2000 : 1200
      } catch (err) {
        if (stopped) return
        setForbidden(err instanceof PanelApiError && err.code === 'FORBIDDEN_SCOPE')
        if (restarting && Date.now() - restarting < 240_000) delay = 2500
        else {
          restarting = 0
          setError('无法确认服务状态，请重新检查或刷新面板。')
          setStatus(undefined)
        }
      } finally {
        pending = false
        if (!stopped) {
          setBusy(false)
          timer = setTimeout(() => { void request() }, delay)
        }
      }
    }
    run.current = request
    const resume = () => { if (!document.hidden) void request() }
    document.addEventListener('visibilitychange', resume)
    resume()
    return () => {
      stopped = true
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', resume)
    }
  }, [read, apply])

  if (!visible || forbidden) return null
  const phase = status?.phase ?? 'checking'
  const ready = phase === 'ready'
  const working = busy || (!error && ['checking', 'downloading', 'applying'].includes(phase))
  const currentDisplay = status?.current ? formatDisplayVersion(status.current) : undefined
  const latestDisplay = status?.latest ? formatDisplayVersion(status.latest) : undefined
  const currentUpdated = formatUpdatedAt(status?.updatedAt)
  const latestUpdated = formatUpdatedAt(status?.latestUpdatedAt)
  const noteParts = [
    currentUpdated ? `当前版本更新于 ${currentUpdated}` : undefined,
    latestUpdated && latestDisplay && latestDisplay !== currentDisplay ? `最新版发布于 ${latestUpdated}` : undefined,
    status?.checkedAt ? `上次检查 ${new Date(status.checkedAt).toLocaleTimeString()}` : undefined,
  ].filter(Boolean)
  const note = noteParts.length > 0 ? noteParts.join(' · ') : undefined
  return (
    <section className="dshc-version" aria-label="版本更新" data-phase={error ? 'failed' : phase}>
      <div className="dshc-version__text" title={note}>
        <span role="status">
          {currentDisplay && <span className="dshc-version__number">v{currentDisplay}</span>}
          {currentUpdated && <span className="dshc-version__updated"> · 更新于 {currentUpdated}</span>}
          <span> · {error || status?.message || labels[phase]}</span>
          {latestDisplay && latestDisplay !== currentDisplay ? ` · v${latestDisplay}${latestUpdated ? `（${latestUpdated.slice(0, 10)}）` : ''}` : ''}
        </span>
        {ready && <small>{status?.canApply ? '更新会重启服务，请先保存编辑。' : '此部署未启用一键安装。'}
          <a href="https://github.com/FeiYi-od/dsh-companion/releases/latest" rel="noopener noreferrer" target="_blank">发布说明</a>
        </small>}
      </div>
      {ready && status?.canApply ?
        <Button variant="primary" size="sm" disabled={busy} onClick={() => run.current('apply', status.latest)}>一键更新</Button> :
        <Button variant="ghost" size="sm" disabled={working} onClick={() => run.current('check')}>
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M20 10a8.2 8.2 0 1 0-.9 6M20 4v6h-6" />
          </svg>
          检查更新
        </Button>}
    </section>
  )
}
