import { useEffect, useRef, useState } from 'react'
import { Button } from '../../design-system/components/index.ts'
import type { VersionStatus } from '../../../src/contracts/providers/version.ts'

const labels = {
  checking: '正在检查 GitHub 版本…',
  current: '已更新至最新版本',
  ahead: '当前版本高于 GitHub 正式版',
  downloading: '正在下载并校验新版…',
  ready: '新版已下载并通过 SHA-256 校验',
  applying: '正在更新并重启服务，请稍候…',
  failed: '版本检查失败',
}

export function VersionCard({ read, apply }: {
  read: (refresh?: boolean) => Promise<VersionStatus>
  apply: (version: string) => Promise<VersionStatus>
}) {
  const [status, setStatus] = useState<VersionStatus | undefined>(undefined)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const run = useRef<(action: 'check' | 'apply', version?: string) => void>(() => {})
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false, pending = false, restarting = 0
    const request = async (action?: 'check' | 'apply', version?: string) => {
      if (pending || stopped) return
      pending = true
      clearTimeout(timer)
      if (action) setBusy(true)
      let delay = 30 * 60_000
      try {
        const next = action === 'apply' && version ? await apply(version) : await read(action === 'check')
        if (stopped) return
        if (next.phase === 'applying') restarting ||= Date.now()
        else restarting = 0
        setError('')
        setStatus(next)
        if (['checking', 'downloading', 'applying'].includes(next.phase)) delay = restarting ? 2000 : 1200
      } catch {
        if (stopped) return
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
    void request()
    return () => { stopped = true; clearTimeout(timer) }
  }, [read, apply])

  const phase = status?.phase ?? 'checking'
  const ready = phase === 'ready'
  const working = busy || (!error && ['checking', 'downloading', 'applying'].includes(phase))
  return (
    <section className="dshc-quick__intro dshc-glass--2" aria-labelledby="dshc-version-title">
      <div style={{ flex: '1 1 16rem', minWidth: 0 }}>
        <h2 id="dshc-version-title">版本更新{status?.current ? ' · v' + status.current : ''}</h2>
        <p role="status">{error || status?.message || labels[phase]}
          {status?.latest && status.latest !== status.current ? ' · v' + status.latest : ''}
        </p>
        {ready && <p>{status?.canApply ? '更新会短暂重启宿主服务，请先保存编辑。' : '此部署未启用一键安装。'}
          {' '}<a href="https://github.com/FeiYi-od/dsh-companion/releases/latest" rel="noopener noreferrer" target="_blank">查看发布说明</a>
        </p>}
      </div>
      <Button variant="ghost" disabled={working} onClick={() => run.current('check')}>检查更新</Button>
      {ready && status?.canApply && <Button variant="primary" disabled={busy}
        onClick={() => run.current('apply', status.latest)}>一键更新</Button>}
    </section>
  )
}
