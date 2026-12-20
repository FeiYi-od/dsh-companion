import {useLayoutEffect, useMemo, useRef, useState} from 'react'
import {GuideDetail} from '../../components/PageGuide.tsx'
import {Button, Icon, Slider} from '../../design-system/components/index.ts'
import {decodeTrack, dryVocal, maxSeconds, mixRate, renderMix, type Clip, type MixSettings} from './singing-mix.ts'

type Props = {
  disabled: boolean
  onRender: (wav: Blob) => void
  onPlay: () => void
  onEdit?: () => void
  onVocal?: (wav: Blob) => Promise<Blob>
}
type Track = {name: string; audio: AudioBuffer}
type Part = 'vocal' | 'backing'
type Converted = Clip & {audio: AudioBuffer; adjustment: string}
const defaults = {vocal: 100, backing: 65, reverb: 0, fadeIn: 0, fadeOut: 0}
const seconds = (frames: number) => Math.ceil(frames * 1000 / mixRate) / 1000

// 固定数量的峰值用来画概览。调整选区和偏移时不重新扫描整首歌。
function Waveform({audio, total, offset, clip}: {
  audio: AudioBuffer; total: number; offset: number; clip: Clip | null
}) {
  const peaks = useMemo(() => {
    const data = audio.getChannelData(0)
    const result = new Float32Array(3000)
    for (let i = 0; i < data.length; i++) {
      const at = Math.floor(i * result.length / data.length)
      result[at] = Math.max(result[at]!, Math.abs(data[i]!))
    }
    return result
  }, [audio])
  const path = useMemo(() => {
    const index = (bar: number) => Math.floor((bar * total / 160 - offset) * peaks.length / audio.length)
    let bars = ''
    for (let i = 0; i < 160; i++) {
      let height = 0
      const end = Math.min(peaks.length, Math.max(index(i) + 1, index(i + 1)))
      for (let j = Math.max(0, index(i)); j < end; j++) height = Math.max(height, peaks[j]!)
      if (height) {
        const h = Math.max(1, Math.round(Math.sqrt(height) * 15))
        bars += `M${i * 3 + 1} ${16 - h}v${2 * h}`
      }
    }
    return bars
  }, [audio, peaks, total, offset])
  return <div className="dshc-mix-wave" aria-hidden="true" style={clip ? {
    '--mix-start': `${100 * clip.start / total}%`, '--mix-end': `${100 * clip.end / total}%`,
  } : undefined}>
    {clip && <span/>}
    <svg viewBox="0 0 480 32" preserveAspectRatio="none" width="100%" height="100%">
      <path d="M0 16H480" stroke="currentColor" opacity=".4"/>
      <path d={path} stroke="currentColor" strokeWidth="2"/>
    </svg>
  </div>
}

function TrackRow({part, track, total, offset, clip, volume, disabled, onVolume, onFile}: {
  part: Part; track: Track | null; total: number; offset: number; clip: Clip | null
  volume: number; disabled: boolean; onVolume: (value: number) => void; onFile: (file: File | null) => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const vocal = part === 'vocal'
  const name = vocal ? '干声' : '伴奏'
  return <div className="dshc-mix-track" data-part={part}>
    <div className="dshc-mix-row">
      <input hidden type="file" ref={input} aria-label={name + '文件'} disabled={disabled}
        accept="audio/*,.wav,.mp3,.flac,.m4a,.ogg,.webm" onChange={event => {
          const file = event.currentTarget.files?.[0]
          event.currentTarget.value = ''
          if (file) onFile(file)
        }}/>
      <Button size="sm" disabled={disabled} onClick={() => input.current?.click()}>
        {vocal ? <Icon name="voice"/> :
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" aria-hidden="true">
            <path d="M9 17V6l12-3v12M9 10l12-3"/><ellipse cx="6" cy="17" rx="3" ry="2.6"/><ellipse cx="18" cy="15" rx="3" ry="2.6"/>
          </svg>}
        {track ? '更换' : '导入'}{name}
      </Button>
      {track && <Button variant="icon" size="sm" label={'移除' + name} title={'移除' + name}
        disabled={disabled} onClick={() => onFile(null)}>
        <svg width="16" height="16" viewBox="0 0 16 16" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
          <path d="M4 4l8 8m0-8-8 8"/>
        </svg>
      </Button>}
    </div>
    {track ? <div className="dshc-mix-source">
      <div><span title={track.name}>{track.name}</span><span>{seconds(track.audio.length)} 秒</span></div>
      <Waveform audio={track.audio} total={total} offset={offset} clip={clip}/>
    </div> : <small>{vocal ? '必选 · 不含伴奏的人声' : '可选 · 留空可单独制作人声'}</small>}
    <Slider label={vocal ? '人声音量' : '伴奏音量'} value={volume} max={150} unit="%"
      disabled={disabled || !track} onChange={onVolume}/>
  </div>
}

export function SingingMix({disabled, onRender, onPlay, onVocal, onEdit}: Props) {
  const [vocal, setVocal] = useState<Track | null>(null)
  const [backing, setBacking] = useState<Track | null>(null)
  const [converted, setConverted] = useState<Converted | null>(null)
  const [start, setStart] = useState('0')
  const [end, setEnd] = useState('0')
  const [offset, setOffset] = useState('0')
  const [settings, setSettings] = useState(defaults)
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [ready, setReady] = useState(false)
  const active = useRef<AbortController | null>(null)
  useLayoutEffect(() => () => active.current?.abort(), [])

  const locked = disabled || !!busy
  const total = vocal?.audio.length ?? backing?.audio.length ?? 0
  const first = converted?.start ?? 0
  const last = converted?.end ?? total
  const left = Math.round(Number(start) * mixRate)
  const right = Math.min(last, Math.round(Number(end) * mixRate))
  const clip = vocal && start && end && left >= first && right > left && Number(end) <= seconds(last)
    ? {start: left, end: right} : null
  const offsetMs = Number(offset)
  const offsetValid = !!offset && Number.isInteger(offsetMs) && Math.abs(offsetMs) <= maxSeconds * 1000
  const shift = offsetValid ? Math.round(offsetMs * mixRate / 1000) : 0
  const invalid = vocal && !clip
    ? `请在 ${seconds(first)} 至 ${seconds(last)} 秒内选择片段，结束时间须晚于开始时间。`
    : !offsetValid ? '伴奏偏移请填写 ±300000 以内的整数毫秒。' : ''

  function edited() {
    onEdit?.()
    setReady(false)
    setError('')
  }

  // 同一时间只允许一个解码、转换或渲染任务。外层转换可能令 disabled 变为 true。
  async function run(label: string, job: (signal: AbortSignal) => Promise<void>) {
    if (disabled || active.current) return
    const controller = new AbortController()
    active.current = controller
    setBusy(label)
    setError('')
    try {
      await job(controller.signal)
    } catch (reason) {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : '音频处理失败，请重试。')
    } finally {
      if (!controller.signal.aborted) {
        active.current = null
        setBusy('')
      }
    }
  }

  function changeTrack(part: Part, file: File | null) {
    void run('正在读取音轨…', async signal => {
      const track = file ? {name: file.name, audio: await decodeTrack(file, signal)} : null
      signal.throwIfAborted()
      edited()
      if (part === 'vocal') {
        setVocal(track)
        setConverted(null)
        setStart('0')
        setEnd(String(Math.min(50, seconds(track?.audio.length ?? 0))))
      } else {
        setBacking(track)
        setOffset('0')
      }
    })
  }

  function convert() {
    if (!vocal || !clip || !onVocal || converted) return
    void run('正在转换歌声音色…', async signal => {
      const result = await onVocal(dryVocal(vocal.audio, clip))
      const decoded = await decodeTrack(result, signal)
      signal.throwIfAborted()
      const frames = clip.end - clip.start
      let audio = decoded
      let adjustment = ''
      if (decoded.length !== frames) {
        // 保留模型的原速和起点。只保留这次选区需要的样本，波形和成品一致。
        audio = new AudioBuffer({numberOfChannels: 1, length: frames, sampleRate: mixRate})
        audio.getChannelData(0).set(decoded.getChannelData(0).subarray(0, frames))
        adjustment = decoded.length < frames ? '转换结果较短，已在末尾补静音。' : '转换结果较长，已截去超出部分。'
      }
      setConverted({...clip, audio, adjustment})
      edited()
    })
  }

  function mix() {
    if (!vocal || !clip || invalid) return
    void run('正在生成混音…', async signal => {
      const params: MixSettings = {...settings, offsetMs}
      const wav = await renderMix(converted?.audio ?? vocal.audio, backing?.audio ?? null, clip, params, converted?.start)
      signal.throwIfAborted()
      onRender(wav)
      setReady(true)
    })
  }

  function adjust(key: keyof typeof settings, value: number) {
    edited()
    setSettings(prev => ({...prev, [key]: value}))
  }

  return <section className="dshc-mix dshc-glass dshc-glass--2" aria-label="双轨混音">
    <div className="dshc-mix-bar">
      <h2>
        <svg width="21" height="21" viewBox="0 0 24 24" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M2 10v4m4-8v12m4-15v18m4-13v8m4-11v14m4-9v4"/>
        </svg>
        双轨混音
      </h2>
      <span className="dshc-mix-format">WAV · 24 kHz · 单声道 PCM16</span>
    </div>
    <p>请只导入本人有权使用的干声和伴奏。混音在浏览器本地完成，每轨限 5 分钟、48 MiB。</p>
    <GuideDetail title="裁剪与对齐">波形高亮处为输出片段，起止时间以原干声为准。伴奏抢拍时填正数，慢拍时填负数。混响只加在人声上，淡入淡出作用于整段混音。音量过高时会等比例降低两轨音量，避免削波。</GuideDetail>
    <div className="dshc-mix-tracks">
      <TrackRow part="vocal" track={converted && vocal ? {name: '已转换 · ' + vocal.name, audio: converted.audio} : vocal}
        clip={clip} total={total} offset={first} volume={settings.vocal} disabled={locked}
        onFile={file => changeTrack('vocal', file)} onVolume={value => adjust('vocal', value)}/>
      <TrackRow part="backing" track={backing} clip={clip} total={total} offset={shift} volume={settings.backing}
        disabled={locked} onFile={file => changeTrack('backing', file)} onVolume={value => adjust('backing', value)}/>
    </div>
    {vocal && <>
      <div className="dshc-mix-bar">
        <strong>裁剪片段{clip && ` · ${seconds(clip.end - clip.start)} 秒`}</strong>
        <small>QQ / 微信短歌建议 5–50 秒</small>
      </div>
      <div className="dshc-mix-fields">
        <label>开始（秒）
          <input className="dshc-input" type="number" step="0.001" min={seconds(first)} max={seconds(last)} disabled={locked}
            value={start} onChange={event => { edited(); setStart(event.currentTarget.value) }}/>
        </label>
        <label>结束（秒）
          <input className="dshc-input" type="number" step="0.001" min={seconds(first)} max={seconds(last)} disabled={locked}
            value={end} onChange={event => { edited(); setEnd(event.currentTarget.value) }}/>
        </label>
        <label>伴奏偏移（毫秒）
          <input className="dshc-input" type="number" step="1" min={-maxSeconds * 1000} max={maxSeconds * 1000}
            placeholder="0" disabled={locked || !backing} value={offset}
            onChange={event => { edited(); setOffset(event.currentTarget.value) }}/>
        </label>
      </div>
      <div className="dshc-mix-bar">
        <div className="dshc-mix-row">
          {[30, 50].map(n => last - first >= n * mixRate &&
            <Button key={n} size="sm" disabled={locked || !start || left < first || left + n * mixRate > last}
              onClick={() => { edited(); setEnd(String(seconds(left + n * mixRate))) }}>取 {n} 秒</Button>)}
          <Button size="sm" disabled={locked} onClick={() => {
            edited()
            setStart(String(seconds(first)))
            setEnd(String(seconds(last)))
          }}>全段</Button>
        </div>
        <small>负值提前，正值延后</small>
      </div>
      <div className="dshc-mix-fields">
        <Slider label="人声混响" unit="%" value={settings.reverb} disabled={locked} onChange={value => adjust('reverb', value)}/>
        <Slider label="淡入" unit=" 秒" max={5} step={0.1} value={settings.fadeIn} disabled={locked} onChange={value => adjust('fadeIn', value)}/>
        <Slider label="淡出" unit=" 秒" max={5} step={0.1} value={settings.fadeOut} disabled={locked} onChange={value => adjust('fadeOut', value)}/>
      </div>
    </>}
    {(onVocal || converted) && <div className="dshc-mix-row">
      {onVocal && <Button size="sm" disabled={locked || !clip || !!converted} onClick={convert}>用本地歌声音色转换</Button>}
      {converted ? <>
        <Button size="sm" disabled={locked} onClick={() => { edited(); setConverted(null) }}>还原干声</Button>
        <small>已转换 {seconds(first)}–{seconds(last)} 秒，扩大选区请先还原。</small>
        {converted.adjustment && <small>{converted.adjustment}</small>}
      </> : <small>只将所选干声交给本地模型，不含伴奏和效果。</small>}
    </div>}
    {invalid && <p role="alert">{invalid}</p>}
    {backing && clip && !invalid && (shift >= clip.end || shift + backing.audio.length <= clip.start) &&
      <p role="alert">伴奏与所选片段没有重叠，成品将不含伴奏。</p>}
    {error && <p role="alert">{error}</p>}
    <div className="dshc-mix-bar">
      <div className="dshc-mix-row">
        <Button variant="primary" disabled={locked || !clip || !!invalid} onClick={mix}>生成混音</Button>
        <Button disabled={locked || !ready} onClick={() => onPlay()}>试听成品</Button>
      </div>
      <small role="status">{busy || (ready ? '已生成混音' : '')}</small>
    </div>
  </section>
}
