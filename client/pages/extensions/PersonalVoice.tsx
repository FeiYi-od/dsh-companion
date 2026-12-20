import {useEffect, useRef, useState} from 'react'
import type {VoiceLibrary} from '../../../src/contracts/voice-lab.ts'
import {GuideDetail} from '../../components/PageGuide.tsx'
import {Button, Textarea} from '../../design-system/components/index.ts'
import {preparePersonalVoice} from './personal-voice-audio.ts'
import {audioAccept} from './voice-audio.ts'

type Props = {
  library: VoiceLibrary
  disabled: boolean
  clone: boolean
  source?: Blob | undefined
  save: (audio: Blob, transcript: string) => Promise<void>
  toggle: (enabled: boolean) => Promise<void>
  remove: () => Promise<void>
}
type Choice = {id: number; blob: Blob; filename?: string}
type Task = 'save' | 'toggle' | 'remove'

function VoiceDraft({choice, disabled, saving, replace, clear, submit}: {
  choice: Choice
  disabled: boolean
  saving: boolean
  replace: boolean
  clear: () => void
  submit: (audio: Blob, transcript: string) => void
}) {
  const [clip, setClip] = useState<{audio: Blob; seconds: number} | null>(null)
  const [error, setError] = useState('')
  const [text, setText] = useState('')
  const [consent, setConsent] = useState(false)
  const player = useRef<HTMLAudioElement | null>(null)

  useEffect(() => {
    const job = new AbortController()
    preparePersonalVoice(choice.blob, job.signal, choice.filename).then(result => {
      if (!job.signal.aborted) setClip(result)
    }, reason => {
      if (!job.signal.aborted) setError(reason instanceof Error ? reason.message : '转换失败，请更换录音。')
    })
    return () => job.abort()
  }, [choice])

  useEffect(() => {
    const audio = player.current
    if (!clip || !audio) return
    const url = URL.createObjectURL(clip.audio)
    audio.src = url
    return () => {
      audio.pause()
      audio.removeAttribute('src')
      audio.load()
      URL.revokeObjectURL(url)
    }
  }, [clip])

  if (!clip) return <div className="dshc-voice-bar">
    {error ? <p role="alert">{error}</p> : <small role="status">正在本地转换录音…</small>}
    <Button variant="ghost" size="sm" disabled={disabled} onClick={clear}>{error ? '清除' : '取消转换'}</Button>
  </div>

  const transcript = text.trim()
  const textIssue = transcript.length > 500 ? '参考文本最多 500 字。'
    : /\p{Cc}/u.test(transcript.replace(/[\r\n\t]/gu, '')) ? '请移除参考文本中的控制字符。' : ''
  const canSave = !disabled && consent && !!transcript && !textIssue
  return <>
    <div className="dshc-voice-columns">
      <div className="dshc-voice-player">
        <div className="dshc-voice-bar">
          <strong>转换试听 · {clip.seconds.toFixed(1)} 秒</strong>
          <Button size="sm" variant="ghost" disabled={disabled} onClick={clear}>移除录音</Button>
        </div>
        <small><bdi>{choice.filename ?? '识别栏录音'}</bdi> · 24 kHz 单声道 WAV</small>
        <audio ref={player} controls preload="metadata" aria-label="转换后的声线录音"
          onError={() => setError('浏览器无法播放转换后的录音，请更换音频。')}/>
        {error && <small role="alert">{error}</small>}
      </div>
      <div className="dshc-voice-fields">
        <label>
          <span className="dshc-voice-bar">参考文本（必填）
            <small role={textIssue ? 'alert' : undefined}>{textIssue || transcript.length + ' / 500'}</small>
          </span>
          <Textarea aria-label="参考文本" required rows={3} disabled={disabled} value={text} aria-invalid={!!textIssue}
            placeholder="逐字填写录音中说的话" onChange={event => setText(event.target.value)}/>
        </label>
        {replace && <small>替换会覆盖原录音和参考文本，新声线需重新启用。</small>}
      </div>
    </div>
    <div className="dshc-voice-bar">
      <label className="dshc-personal-consent">
        <input type="checkbox" checked={consent} disabled={disabled}
          onChange={event => setConsent(event.target.checked)}/>
        我确认这是我自己的声音，或已获说话人明确授权使用其音色。
      </label>
      <Button variant="primary" disabled={!canSave} loading={saving}
        onClick={() => { if (canSave) submit(clip.audio, transcript) }}>
        {saving ? '正在保存' : replace ? '替换已存声线' : '保存声线'}
      </Button>
    </div>
  </>
}

export function PersonalVoice({library, disabled, clone, source, save, toggle, remove}: Props) {
  const {sample, version} = library
  const picker = useRef<HTMLInputElement | null>(null)
  const sequence = useRef(0)
  const submitting = useRef(false)
  const [choice, setChoice] = useState<Choice | null>(null)
  const [task, setTask] = useState<Task | null>(null)
  const [confirmVersion, setConfirmVersion] = useState<string | null>(null)
  const busy = disabled || !!task
  const confirming = !!sample && confirmVersion === version
  const expired = choice && choice.filename === undefined && choice.blob !== source

  // 识别栏重录或清空时，不能让原录音的授权沿用到下一段。独立上传的文件不受影响。
  useEffect(() => { if (expired) setChoice(null) }, [expired])
  useEffect(() => { setConfirmVersion(null) }, [version, disabled])

  async function run(action: Task, perform: () => Promise<void>) {
    if (busy || submitting.current) return
    submitting.current = true
    setConfirmVersion(null)
    setTask(action)
    try {
      await perform()
      if (action === 'save') setChoice(null)
    } catch {
      // 上层展示服务端错误。保留草稿，由用户决定是否重试。
    } finally {
      submitting.current = false
      setTask(null)
    }
  }

  return <section className="dshc-voice-card dshc-personal-voice" aria-label="授权声线">
    <div className="dshc-voice-bar">
      <div className="dshc-voice-row">
        <h2>授权声线</h2>
        <span className="dshc-voice-status" data-playing={sample?.enabled} role="status">
          {sample ? (sample.enabled ? '已启用' : '已关闭') + ' · ' + sample.seconds.toFixed(1) + ' 秒' : '未保存'}
        </span>
      </div>
      {sample && !confirming && <div className="dshc-voice-row">
        <Button size="sm" disabled={busy || (!clone && !sample.enabled)} loading={task === 'toggle'}
          onClick={() => { if (sample.enabled || clone) void run('toggle', () => toggle(!sample.enabled)) }}>
          {sample.enabled ? '关闭声线' : '启用声线'}
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} loading={task === 'remove'}
          onClick={() => setConfirmVersion(version)}>删除声线</Button>
      </div>}
    </div>
    {confirming && <div className="dshc-voice-bar dshc-personal-delete" role="group" aria-label="确认删除声线">
      <p role="alert">确定从 NAS 删除已存录音和参考文本？删除后无法恢复。</p>
      <div className="dshc-voice-row">
        <Button size="sm" onClick={() => setConfirmVersion(null)}>取消</Button>
        <Button size="sm" variant="danger" disabled={busy} onClick={() => void run('remove', remove)}>确认删除</Button>
      </div>
    </div>}
    <div className="dshc-personal-notice">
      <p>仅限本人或已获明确授权的音色。保存前须填写与录音一致的参考文本。</p>
      <p>录音和参考文本仅保存在 NAS。启用后，当前私有本地服务会收到录音，不发送给外部 API。</p>
      {!clone && <p role="status">尚未检测到可用的克隆服务，可先导入和保存，暂时无法启用。</p>}
    </div>
    <GuideDetail title="准备声线录音">在安静环境中自然说完一两句话，避免背景音乐和多人对话。可在语音识别栏录音后直接选用，无需先识别。转换后先试听，再按实际读音填写参考文本。</GuideDetail>
    <input ref={picker} hidden type="file" aria-label="选择声线录音" accept={audioAccept} disabled={busy || confirming}
      onChange={event => {
        const file = event.target.files?.[0]
        event.target.value = ''
        if (file && !busy && !confirming) setChoice({id: ++sequence.current, blob: file, filename: file.name})
      }}/>
    <div className="dshc-voice-row">
      <Button disabled={busy || confirming} onClick={() => picker.current?.click()}>上传录音</Button>
      <Button disabled={busy || confirming || !source}
        onClick={() => { if (source) setChoice({id: ++sequence.current, blob: source}) }}>使用识别栏录音</Button>
      <small>3～15 秒 · 最大 8 MiB</small>
    </div>
    {choice && !expired && <VoiceDraft key={choice.id} choice={choice} disabled={busy || confirming}
      saving={task === 'save'} replace={!!sample} clear={() => setChoice(null)}
      submit={(audio, transcript) => void run('save', () => save(audio, transcript))}/>}
  </section>
}
