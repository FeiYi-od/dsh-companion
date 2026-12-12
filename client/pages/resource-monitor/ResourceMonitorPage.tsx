import { useCallback, useEffect, useMemo, useState } from 'react'
import { Button, Icon, Notice, Panel } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import { createPanelApi, type PanelApi, type SystemResourceSample, type SystemResourcesSnapshot } from '../../api/companion.ts'
import type { AnyTransport } from '../../api/transport.ts'

export interface ResourceMonitorPageProps {
  readonly api?: PanelApi
  readonly transport?: AnyTransport
}

function fmtBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 0) return '—'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kib = bytes / 1024
  if (kib < 1024) return `${kib.toFixed(1)} KiB`
  const mib = kib / 1024
  if (mib < 1024) return `${mib.toFixed(mib >= 100 ? 0 : 1)} MiB`
  return `${(mib / 1024).toFixed(2)} GiB`
}

function fmtPct(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return `${value.toFixed(1)}%`
}

function fmtUptime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) return '—'
  const days = Math.floor(sec / 86_400)
  const hours = Math.floor((sec % 86_400) / 3_600)
  const mins = Math.floor((sec % 3_600) / 60)
  if (days > 0) return `${days} 天 ${hours} 小时 ${mins} 分`
  if (hours > 0) return `${hours} 小时 ${mins} 分`
  return `${mins} 分 ${Math.floor(sec % 60)} 秒`
}

function SparkChart({
  title,
  subtitle,
  unit,
  series,
  maxOverride,
}: {
  readonly title: string
  readonly subtitle: string
  readonly unit: string
  readonly series: readonly { readonly label: string; readonly values: readonly number[]; readonly tone: 'primary' | 'secondary' }[]
  readonly maxOverride?: number
}) {
  const width = 480
  const height = 148
  const padX = 14
  const padTop = 14
  const padBottom = 22
  const innerW = width - padX * 2
  const innerH = height - padTop - padBottom

  const allValues = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v))
  const maxVal = maxOverride ?? Math.max(10, ...allValues) * 1.15

  const buildPath = (values: readonly number[]): string => {
    if (values.length === 0) return ''
    if (values.length === 1) {
      const first = values[0] ?? 0
      const y = padTop + innerH - Math.min(1, Math.max(0, first / maxVal)) * innerH
      return `M ${padX} ${y.toFixed(1)} L ${(padX + innerW).toFixed(1)} ${y.toFixed(1)}`
    }
    return values
      .map((val, idx) => {
        const x = padX + (idx / (values.length - 1)) * innerW
        const y = padTop + innerH - Math.min(1, Math.max(0, val / maxVal)) * innerH
        return `${idx === 0 ? 'M' : 'L'} ${x.toFixed(1)} ${y.toFixed(1)}`
      })
      .join(' ')
  }

  return (
    <article className="dshc-res-chart">
      <div className="dshc-res-chart__head">
        <div>
          <strong>{title}</strong>
          <span className="dshc-read__meta">{subtitle}</span>
        </div>
        <div className="dshc-res-chart__legend">
          {series.map((s) => {
            const latest = s.values.at(-1)
            return (
              <span key={s.label} className="dshc-res-legend-item" data-tone={s.tone}>
                <span className="dshc-res-legend-dot" aria-hidden="true" />
                {s.label}：{latest === undefined ? '—' : `${latest.toFixed(1)}${unit}`}
              </span>
            )
          })}
        </div>
      </div>

      <svg className="dshc-res-svg" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={title}>
        {[0, 0.5, 1].map((ratio) => {
          const y = padTop + innerH * ratio
          const labelVal = maxVal * (1 - ratio)
          return (
            <g key={ratio}>
              <line x1={padX} y1={y} x2={padX + innerW} y2={y} className="dshc-res-gridline" />
              <text x={padX} y={y - 3} className="dshc-res-axis-text">
                {labelVal >= 100 ? Math.round(labelVal) : labelVal.toFixed(0)}{unit}
              </text>
            </g>
          )
        })}
        {series.map((s) => {
          const d = buildPath(s.values)
          if (!d) return null
          return <path key={s.label} d={d} fill="none" className="dshc-res-line" data-tone={s.tone} />
        })}
      </svg>
    </article>
  )
}

function summarizeGpu(sample: SystemResourceSample): { readonly headline: string; readonly sub: string } {
  if (!sample.gpu.available) {
    return { headline: '未检出 / 无指标', sub: sample.gpu.reason }
  }
  const primary = sample.gpu.devices[0]
  if (!primary) return { headline: '未检出', sub: '无可用 GPU 设备' }
  if (primary.utilizationPercent !== undefined) {
    const vram = primary.memoryUsedBytes !== undefined && primary.memoryTotalBytes !== undefined
      ? ` · 显存 ${fmtBytes(primary.memoryUsedBytes)} / ${fmtBytes(primary.memoryTotalBytes)}`
      : ''
    const temp = primary.temperatureC !== undefined ? ` · ${primary.temperatureC}°C` : ''
    return { headline: `${primary.utilizationPercent.toFixed(0)}%`, sub: `${primary.name}${vram}${temp}` }
  }
  if (primary.currentFrequencyMhz !== undefined) {
    const max = primary.maxFrequencyMhz !== undefined ? ` / ${primary.maxFrequencyMhz} MHz` : ''
    return { headline: `${primary.currentFrequencyMhz} MHz`, sub: `${primary.name}（DRM 核显实时频率${max}）` }
  }
  return { headline: '在线', sub: primary.name }
}

export function ResourceMonitorPage({ api, transport }: ResourceMonitorPageProps) {
  const resolvedApi = useMemo(() => api ?? (transport ? createPanelApi(transport) : undefined), [api, transport])
  const [snapshot, setSnapshot] = useState<SystemResourcesSnapshot | undefined>(undefined)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | undefined>(undefined)
  const [autoRefresh, setAutoRefresh] = useState(true)

  const pull = useCallback(async (silent = false) => {
    if (!resolvedApi?.systemResources) {
      setLoading(false)
      setError('当前宿主未装配资源监视接口。')
      return
    }
    if (!silent) setLoading(true)
    try {
      const next = await resolvedApi.systemResources()
      setSnapshot(next)
      setError(undefined)
    } catch (err) {
      setError(err instanceof Error ? err.message : '读取资源监视数据失败。')
    } finally {
      setLoading(false)
    }
  }, [resolvedApi])

  useEffect(() => {
    void pull(false)
  }, [pull])

  useEffect(() => {
    if (!autoRefresh) return
    const timer = setInterval(() => {
      void pull(true)
    }, 5_000)
    return () => clearInterval(timer)
  }, [autoRefresh, pull])

  const current = snapshot?.current
  const history = snapshot?.history ?? []
  const gpuSummary = current ? summarizeGpu(current) : undefined

  const procCpuSeries = history.map((s) => Math.max(0, Math.min(100, s.process.cpuNormalizedPercent)))
  const hostCpuSeries = history.map((s) => Math.max(0, Math.min(100, s.system.systemCpuPercent ?? 0)))
  const rssMbSeries = history.map((s) => s.process.rssBytes / (1024 * 1024))
  const heapMbSeries = history.map((s) => s.process.heapUsedBytes / (1024 * 1024))

  return (
    <PageShell
      title="资源占用监视"
      purpose="实时查看陪伴插件及宿主进程占用的 CPU、内存、GPU 与运行健康指标，便于评估硬件负载与性能调优。"
      dataSource="system/resources"
      dataState={resolvedApi?.systemResources ? (loading && !snapshot ? 'loading' : error && !snapshot ? 'error' : 'ready') : 'unconfigured'}
      actions={
        <div className="dshc-row" style={{ flexWrap: 'wrap' }}>
          <Button
            variant={autoRefresh ? 'primary' : 'ghost'}
            size="sm"
            aria-pressed={autoRefresh}
            onClick={() => setAutoRefresh((v) => !v)}
          >
            {autoRefresh ? '自动刷新：开（5s）' : '自动刷新：关'}
          </Button>
          <Button variant="ghost" size="sm" loading={loading} onClick={() => void pull(false)}>
            立即刷新
          </Button>
        </div>
      }
    >
      <div className="dshc-res-page">
        {error ? (
          <Notice kind="danger" variant="inline" title="读取资源监视失败">
            {error}
          </Notice>
        ) : null}

        {loading && !current ? (
          <Panel title="硬件资源采样" variant="plain" state="loading">
            <div className="dshc-skeleton" data-dshc-size="block" />
          </Panel>
        ) : null}

        {current ? (
          <>
            <div className="dshc-hub-kpis">
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">插件进程 CPU（总核占比）</span>
                <strong className="dshc-hub-kpi__value">{fmtPct(current.process.cpuNormalizedPercent)}</strong>
                <span className="dshc-hub-kpi__sub">
                  单核口径 {fmtPct(current.process.cpuPercent)} · 宿主机总 CPU {fmtPct(current.system.systemCpuPercent)}
                </span>
              </div>

              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">插件进程内存（RSS）</span>
                <strong className="dshc-hub-kpi__value">{fmtBytes(current.process.rssBytes)}</strong>
                <span className="dshc-hub-kpi__sub">
                  V8 堆 {fmtBytes(current.process.heapUsedBytes)} / {fmtBytes(current.process.heapTotalBytes)} · 宿主机已用 {fmtPct(current.system.memUsedPercent)}
                </span>
              </div>

              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">GPU 硬件状态</span>
                <strong className="dshc-hub-kpi__value" style={{ fontSize: '1.15rem' }}>
                  {gpuSummary?.headline ?? '—'}
                </strong>
                <span className="dshc-hub-kpi__sub">{gpuSummary?.sub ?? '—'}</span>
              </div>

              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">事件循环与运行态</span>
                <strong className="dshc-hub-kpi__value" style={{ fontSize: '1.15rem' }}>
                  {current.process.eventLoopLagMs.toFixed(1)} ms
                </strong>
                <span className="dshc-hub-kpi__sub">
                  已运行 {fmtUptime(current.process.uptimeSec)} · 数据库 {fmtBytes(current.process.dbBytes)}
                </span>
              </div>
            </div>

            <div className="dshc-res-charts">
              <SparkChart
                title="CPU 占用趋势（近 5 分钟）"
                subtitle={`共 ${history.length} 个采样点 · ${current.system.cpuCores} 核`}
                unit="%"
                maxOverride={100}
                series={[
                  { label: '插件进程', values: procCpuSeries, tone: 'primary' },
                  { label: '宿主机总计', values: hostCpuSeries, tone: 'secondary' },
                ]}
              />
              <SparkChart
                title="内存占用趋势（近 5 分钟）"
                subtitle="Node RSS 常驻集与 V8 Heap 对比"
                unit=" MiB"
                series={[
                  { label: '进程 RSS', values: rssMbSeries, tone: 'primary' },
                  { label: 'V8 堆已用', values: heapMbSeries, tone: 'secondary' },
                ]}
              />
            </div>

            <div className="dshc-res-specs">
              <Panel icon={<Icon name="overview" />} title="进程与数据库明细" variant="read" subtitle={`PID ${current.process.pid}`}>
                <table className="dshc-table">
                  <tbody>
                    <tr><td>进程 PID / 连续运行时长</td><td>{current.process.pid} · {fmtUptime(current.process.uptimeSec)}</td></tr>
                    <tr><td>插件 CPU（归一化 / 单核）</td><td>{fmtPct(current.process.cpuNormalizedPercent)} / {fmtPct(current.process.cpuPercent)}</td></tr>
                    <tr><td>RSS 常驻内存</td><td>{fmtBytes(current.process.rssBytes)}</td></tr>
                    <tr><td>V8 堆内存（已用 / 总分配）</td><td>{fmtBytes(current.process.heapUsedBytes)} / {fmtBytes(current.process.heapTotalBytes)}</td></tr>
                    <tr><td>原生缓冲 External</td><td>{fmtBytes(current.process.externalBytes)}</td></tr>
                    <tr><td>事件循环延迟</td><td>{current.process.eventLoopLagMs.toFixed(2)} ms</td></tr>
                    <tr><td>companion.db 体积</td><td>{fmtBytes(current.process.dbBytes)}</td></tr>
                  </tbody>
                </table>
              </Panel>

              <Panel icon={<Icon name="security" />} title="宿主机与 GPU 硬件明细" variant="read" subtitle={`${current.system.platform} / ${current.system.arch}`}>
                <table className="dshc-table">
                  <tbody>
                    <tr><td>CPU 型号与核心数</td><td>{current.system.cpuModel ?? '未知'}（{current.system.cpuCores} 核）</td></tr>
                    <tr><td>宿主机 CPU 与负载（1/5/15m）</td><td>{fmtPct(current.system.systemCpuPercent)} · {current.system.loadAvg1m.toFixed(2)} / {current.system.loadAvg5m.toFixed(2)} / {current.system.loadAvg15m.toFixed(2)}</td></tr>
                    <tr><td>宿主机内存（已用 / 总量）</td><td>{fmtBytes(current.system.memUsedBytes)} / {fmtBytes(current.system.memTotalBytes)}（{fmtPct(current.system.memUsedPercent)}）</td></tr>
                    <tr><td>可用内存</td><td>{fmtBytes(current.system.memFreeBytes)}</td></tr>
                    {current.gpu.available ? (
                      current.gpu.devices.map((dev) => (
                        <tr key={dev.name}>
                          <td>GPU · {dev.name}</td>
                          <td>
                            {[
                              dev.utilizationPercent !== undefined ? `占用 ${dev.utilizationPercent.toFixed(0)}%` : undefined,
                              dev.currentFrequencyMhz !== undefined ? `频率 ${dev.currentFrequencyMhz}${dev.maxFrequencyMhz ? `/${dev.maxFrequencyMhz}` : ''} MHz` : undefined,
                              dev.memoryUsedBytes !== undefined && dev.memoryTotalBytes !== undefined ? `显存 ${fmtBytes(dev.memoryUsedBytes)}/${fmtBytes(dev.memoryTotalBytes)}` : undefined,
                              dev.temperatureC !== undefined ? `${dev.temperatureC}°C` : undefined,
                            ].filter(Boolean).join(' · ') || '已检出'}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr><td>GPU 探测状态</td><td>未检出可用指标（{current.gpu.reason}）</td></tr>
                    )}
                  </tbody>
                </table>
              </Panel>
            </div>
          </>
        ) : null}
      </div>
    </PageShell>
  )
}
