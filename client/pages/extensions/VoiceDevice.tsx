import {useId, useLayoutEffect, useRef, useState} from 'react'
import type {LabCapabilities, VoiceDeviceReport} from '../../../src/contracts/voice-lab.ts'
import {GuideDetail} from '../../components/PageGuide.tsx'
import {Button} from '../../design-system/components/index.ts'

type Operation = 'device' | 'install' | 'cancel' | 'helper'
type Props = {
  request: (op: Operation, fishy?: true) => Promise<VoiceDeviceReport | undefined>
  choose: (caps: LabCapabilities) => void
  disabled: boolean
  ready: boolean
  stamp: string
}
const MiB = 1024 ** 2
const GiB = 1024 ** 3
const bundleBytes = 197246479
const fishyBytes = 60464111
export const helperNotice = '已请求下载本地声线工坊.zip。解压后运行 python start.py，再保存本地服务地址和访问密钥。'

function size(bytes: number) {
  if (bytes >= GiB) return (bytes / GiB).toFixed(1) + ' GiB'
  if (bytes >= MiB) return (bytes / MiB).toFixed(1) + ' MiB'
  if (bytes >= 1024) return (bytes / 1024).toFixed(1) + ' KiB'
  return bytes + ' B'
}

function Hardware({report}: {report: VoiceDeviceReport}) {
  const {cpu, cores, ram, free, gpu, vram, vfree, disk} = report
  const model = vram >= 12 * GiB ? '1.7B' : vram >= 6 * GiB ? '0.6B' : ''
  return <>
    <dl className="dshc-device-stats">
      <div><dt>处理器</dt><dd>{cpu || '未知'}{cores > 0 && ' · ' + cores + ' 核'}</dd></div>
      <div><dt>空闲内存 / 总量</dt><dd>{size(free)} / {size(ram)}</dd></div>
      <div><dt>可用磁盘</dt><dd>{size(disk)}</dd></div>
      <div><dt>显卡</dt><dd>{gpu || '未检测到显卡'}</dd></div>
      {vram > 0 && <div><dt>空闲显存 / 总量</dt><dd>{size(vfree)} / {size(vram)}</dd></div>}
    </dl>
    {model && <small>可选配 Qwen3-TTS Base {model}，需自备权重并在工坊主机上安装。</small>}
  </>
}

function Progress({job, disabled, cancel}: {
  job: NonNullable<VoiceDeviceReport['job']>
  disabled: boolean
  cancel: () => void
}) {
  const percent = job.total > 0 ? Math.min(100, Math.floor(job.bytes * 100 / job.total)) : undefined
  return <div className="dshc-device-progress">
    <div className="dshc-device-row">
      <span role="status">正在下载 · {size(job.bytes)}{percent !== undefined && ' / ' + size(job.total) + ' · ' + percent + '%'}</span>
      <Button size="sm" disabled={disabled} onClick={cancel}>取消下载</Button>
    </div>
    <progress aria-label="语音模型下载进度" max={100} value={percent}/>
  </div>
}

export function VoiceDevice({request, choose, disabled, ready, stamp}: Props) {
  const installHint = useId()
  const [personalUse, setPersonalUse] = useState(false)
  const [report, setReport] = useState<VoiceDeviceReport | undefined>(undefined)
  const [busy, setBusy] = useState<Operation | ''>('')
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const sequence = useRef(0)
  const timer = useRef<number | undefined>(undefined)
  const callbacks = useRef({request, choose})
  useLayoutEffect(() => { callbacks.current = {request, choose} }, [request, choose])
  useLayoutEffect(() => {
    setReport(undefined)
    setPersonalUse(false)
    setBusy('')
    setError('')
    setNotice('')
    return () => {
      sequence.current++
      window.clearTimeout(timer.current)
    }
  }, [stamp, disabled, ready])

  // 自动保存资格只沿本次安装的轮询链传递。取消可打断正在等待响应的查询。
  async function run(action: Operation | 'poll', auto?: 'cpu' | 'fishy') {
    if (disabled || (!ready && action !== 'helper')) return
    if (action === 'install') {
      if (!report?.canInstall || busy || report.job?.state === 'downloading') return
      const includeFishy = personalUse && report.caps.fishy !== 1
      if (report.ready && !includeFishy) return
      auto = includeFishy ? 'fishy' : 'cpu'
    }
    const turn = ++sequence.current
    window.clearTimeout(timer.current)
    if (action !== 'poll') {
      setPersonalUse(false)
      setBusy(action)
      setNotice('')
      setError('')
    }
    try {
      // 只在本次明确同意的安装请求中带标志。旧工坊只接受原来的 CPU 请求。
      const result = action === 'install' && auto === 'fishy'
        ? await callbacks.current.request('install', true)
        : await callbacks.current.request(action === 'poll' ? 'device' : action)
      if (turn !== sequence.current) return
      if (action === 'helper') {
        setNotice(helperNotice)
        return
      }
      if (result?.status !== 'device') throw new Error('未收到设备报告，请检查工坊版本。')
      setReport(result)
      const {job} = result
      if (job?.state === 'downloading') {
        timer.current = window.setTimeout(() => {
          if (turn === sequence.current) void run('poll', job.id === 'cpu-zh' ? auto : undefined)
        }, 3000)
      } else if (auto && result.ready && (!job || (job.id === 'cpu-zh' && job.state === 'done'))) {
        if (auto === 'fishy' && result.caps.fishy !== 1) {
          setError('CPU 组合已就绪，尚未检测到鱼鱼酱。请更新工坊后重新检测，或先套用自带音色。')
        } else callbacks.current.choose(result.caps)
      } else if (auto && !job) {
        setNotice('未确认安装结果，请重新检测后核对。')
      } else if (action === 'cancel' && job?.state !== 'cancelled') {
        setNotice('已停止自动配置，请核对当前下载状态。')
      }
    } catch (reason) {
      if (turn !== sequence.current) return
      if (action !== 'helper') setReport(undefined)
      const message = reason instanceof Error ? reason.message : '工坊操作失败。'
      setError(message + (auto === 'fishy' ? ' 请重新检测设备。旧版工坊请先更新，或不勾选个人声线，仅安装 CPU 组合。'
        : action === 'helper' ? '' : ' 请重新检测设备。'))
    } finally {
      if (turn === sequence.current) setBusy('')
    }
  }

  const job = report?.job
  const downloading = job?.state === 'downloading'
  const locked = disabled || !!busy || downloading
  const caps = report?.caps
  const hasFishy = caps?.fishy === 1
  const installed = caps ? [
    (report?.ready || caps.vits) && ('VITS' + (caps.speakers && caps.fishy !== 1 ? ' · ' + caps.speakers + ' 种音色' : '')),
    (report?.ready || caps.paraformer) && 'Paraformer',
    caps.clone && 'Qwen3-TTS',
    caps.asr && !caps.paraformer && !report?.ready && 'faster-whisper',
  ].filter(Boolean).join('、') : ''
  return <section className="dshc-voice-device dshc-glass dshc-glass--2" aria-label="语音设备与模型">
    <div className="dshc-device-row">
      <h2>语音设备与模型</h2>
      <div className="dshc-device-actions">
        <Button size="sm" variant={ready ? 'secondary' : 'primary'} loading={busy === 'helper'}
          disabled={locked} onClick={() => void run('helper')}>获取工坊助手</Button>
        <Button size="sm" variant={ready ? 'primary' : 'secondary'} loading={busy === 'device'}
          disabled={locked || !ready} onClick={() => void run('device')}>检测设备和模型</Button>
      </div>
    </div>
    {!ready && <p>获取本地声线工坊.zip，在 NAS 或局域网电脑上解压并运行 python start.py。在「配置模型」启用「本机或局域网」，保存服务地址与访问密钥。模型和音色可先留空。</p>}
    <GuideDetail title="连接语音工坊">助手运行在实际处理语音的设备上。插件在 NAS、工坊在电脑时，请保存电脑的局域网服务地址。按助手说明启用模型安装目录并准备依赖，再检测设备和模型。</GuideDetail>
    <small>仅连接可信的本机或局域网工坊，请勿将服务和密钥公开到互联网。</small>
    {error && <p role="alert">{error}</p>}
    {notice && <small role="status">{notice}</small>}
    {report && <>
      <Hardware report={report}/>
      {hasFishy && <small>
        <strong>首选 · 鱼鱼酱（187）</strong>　免训练，支持 CPU 离线合成，仅限个人非商用。首次配置默认选用，保留已选音色。
      </small>}
      {installed && <div className="dshc-device-row">
        <strong>已安装 · {installed}</strong>
        <Button size="sm" variant="primary" disabled={locked} onClick={() => choose(report.caps)}>套用并保存</Button>
      </div>}
      {(!report.ready || !hasFishy) && !downloading && <div className="dshc-device-bundle">
        <div className="dshc-device-row">
          <strong>{report.ready ? '补装个人声线 · 鱼鱼酱（187）' : '推荐 · CPU 中文 VITS + Paraformer'}</strong>
          <span>下载约 {size(report.ready ? fishyBytes : bundleBytes + (personalUse ? fishyBytes : 0))}</span>
        </div>
        {report.ready ? <small>已有 CPU 组合。可在新版工坊目录运行 <code>python install_fishy.py --personal-use</code>，完成后重新检测。仅限个人非商用。</small>
          : <small>中文合成与识别，无需独显。建议空闲内存至少 1 GiB，可用磁盘至少 600 MiB。</small>}
        {!report.ready && (report.free < GiB || report.disk < 600 * MiB) &&
          <small role="alert">{report.free < GiB && '空闲内存低于建议值。'}{report.disk < 600 * MiB && '可用磁盘低于建议值。'}</small>}
        {report.canInstall ? <>
          {!hasFishy && <label id={installHint}>
            <input type="checkbox" checked={personalUse} disabled={locked} onChange={e => setPersonalUse(e.currentTarget.checked)}/>
            {' '}我同意仅供个人非商业使用，并安装免训练声线鱼鱼酱（187）
          </label>}
          <div className="dshc-device-actions">
            <Button size="sm" variant="primary" loading={busy === 'install'} disabled={locked || (report.ready && !personalUse)}
              aria-describedby={hasFishy ? undefined : installHint} onClick={() => void run('install')}>
              {report.ready ? '安装个人声线' : '下载并配置'}
            </Button>
            <small>{!report.ready && !hasFishy && '新版工坊勾选后会一并下载鱼鱼酱，未勾选只安装 CPU 组合。'}工坊设备将联网下载，完成后自动保存本地模型设置。</small>
          </div>
        </> : <small>工坊未开放一键安装。请检查安装目录是否启用、依赖是否齐全，以及现有模型选项是否兼容。</small>}
      </div>}
      {job?.state === 'downloading' && <Progress job={job} disabled={disabled || !!busy} cancel={() => void run('cancel')}/>}
      {job?.state === 'failed' && <p role="alert">下载失败。{job.reason}</p>}
      {job?.state === 'cancelled' && <small role="status">下载已取消。</small>}
      {job?.state === 'done' && !error && <small role="status">{report.ready ? '下载已完成。' : '下载已完成，CPU 组合尚未启用，请检查工坊后重新检测。'}</small>}
    </>}
  </section>
}
