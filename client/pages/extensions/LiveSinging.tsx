import {useEffect, useRef, useState, type ReactElement} from 'react'
import {scoreSeconds, validateScore, type SingingScore} from '../../../src/contracts/singing-score.ts'
import type {LabCommand, VoiceLibrary} from '../../../src/contracts/voice-lab.ts'
import {Button, Textarea} from '../../design-system/components/index.ts'

type Props = {
  library: VoiceLibrary
  disabled: boolean
  perform: (command: LabCommand) => Promise<VoiceLibrary | Blob | undefined>
  Player: (props: {blob: Blob; label: string; download?: boolean}) => ReactElement
}
const blank = {title: '', lyrics: '', bpm: '100', numbered: '', midi: ''}
const example = {
  title: '晚风与星光', lyrics: '晚风吹过小山坡，星光落在我手中。', bpm: '100',
  numbered: '1 2 3 5 | 6 5 3 -\n5 3 2 3 | 2 2 1 -',
  midi: '60/1 62/1 64/1 67/1 69/1 67/1 64/2\n67/1 64/1 62/1 64/1 62/1 62/1 60/2',
}
const scale = [60, 62, 64, 65, 67, 69, 71]
type Format = 'numbered' | 'midi'

function readNotes(text: string, format: Format): SingingScore['notes'] {
  if (text.length > 1024) throw Error('乐谱输入过长，请保留 48 个音符以内的片段。')
  const input = text.normalize('NFKC').replace(/[|,]/gu, ' ').trim()
  if (!input) return []
  if (format === 'midi') return input.split(/\s+/u).map(token => {
    const match = /^(\d+)(?:[/:](\d*\.?\d+))?$/u.exec(token)
    if (!match) throw Error('用空格分隔 MIDI 音符，如 60/1 62/0.5 64/2。')
    return {midi: Number(match[1]), beats: Number(match[2] ?? 1)}
  })
  const notes: SingingScore['notes'] = []
  for (const digit of input.replace(/\s/gu, '')) {
    if (digit === '-') {
      const last = notes.at(-1)
      if (!last) throw Error('延音符 - 要放在音符后面。')
      last.beats++
    } else {
      const midi = scale[Number(digit) - 1]
      if (midi === undefined) throw Error('简谱请用 1 到 7 表示音高，用 - 延长一拍。')
      notes.push({midi, beats: 1})
    }
  }
  return notes
}

function checkDraft(draft: typeof blank, format: Format, library: VoiceLibrary) {
  let counts = ''
  try {
    const notes = readNotes(draft[format], format)
    const letters = draft.lyrics.match(/[\p{Unified_Ideograph}〇]/gu)?.length ?? 0
    counts = letters + ' 字 · ' + notes.length + ' 音'
    const score = validateScore({title: draft.title, lyrics: draft.lyrics, bpm: Number(draft.bpm), notes})
    if (library.scores?.some(item => item.title === score.title)) throw Error('已有同名乐谱，请换个歌名。')
    return {score, counts: counts + ' · 约 ' + scoreSeconds(score).toFixed(1) + ' 秒', issue: ''}
  } catch (error) {
    return {score: undefined, counts, issue: error instanceof Error ? error.message : '请检查乐谱。'}
  }
}

function ScoreEditor({library, disabled, save}: Pick<Props, 'library' | 'disabled'> & {
  save: (score: SingingScore) => Promise<boolean>
}) {
  const [draft, setDraft] = useState(blank)
  const [format, setFormat] = useState<Format>('numbered')
  const [consent, setConsent] = useState(false)
  const details = useRef<HTMLDetailsElement | null>(null)
  const {score, counts, issue} = checkDraft(draft, format, library)
  function edit(fields: Partial<typeof blank>) {
    setDraft({...draft, ...fields})
    setConsent(false)
  }
  async function submit() {
    if (!disabled && score && consent && await save(score)) {
      setDraft(blank)
      setConsent(false)
      if (details.current) details.current.open = false
    }
  }
  return <details className="dshc-score-editor" ref={details}>
    <summary>自备简谱</summary>
    <div className="dshc-voice-fields">
      <div className="dshc-voice-bar">
        <small>2 至 48 个汉字，一字一音，忽略标点和空白。演唱时长 1 至 48 秒。</small>
        <Button size="sm" disabled={disabled} onClick={() => edit(example)}>填入示例</Button>
      </div>
      <div className="dshc-score-meta">
        <label>歌名<input type="text" maxLength={48} disabled={disabled} value={draft.title}
          onChange={e => edit({title: e.target.value})}/></label>
        <label>速度（BPM）<input className="dshc-input" type="number" min={50} max={180}
          disabled={disabled} value={draft.bpm} onChange={e => edit({bpm: e.target.value})}/></label>
        <label>记谱方式<select disabled={disabled} value={format}
          onChange={e => { setFormat(e.target.value as Format); setConsent(false) }}>
          <option value="numbered">数字简谱</option><option value="midi">MIDI 音高 / 拍值</option>
        </select></label>
      </div>
      <div className="dshc-voice-columns">
        <label>中文歌词<Textarea rows={3} value={draft.lyrics} disabled={disabled}
          placeholder="晚风吹过小山坡" onChange={e => edit({lyrics: e.target.value})}/></label>
        <label>{format === 'numbered' ? '简谱' : 'MIDI 音符'}
          <Textarea rows={3} disabled={disabled} value={draft[format]}
            placeholder={format === 'numbered' ? '1 2 3 5 | 6 5 3 -' : '60/1 62/0.5 64/2'}
            onChange={e => edit({[format]: e.target.value})}/>
        </label>
      </div>
      <small>{format === 'numbered'
        ? '1 至 7 对应 C 大调，每个数字唱一拍。- 延长一拍，如 5 - 唱两拍。可连写，用 | 分小节。'
        : '粘贴 MIDI 数字，用空格分隔。音高 48 至 84，拍值 0.25 至 4，省略为一拍。如 60 62/0.5 64/2。'}</small>
      <div className="dshc-voice-row" aria-live="polite">
        <strong>{counts}</strong>
        {draft !== blank && issue && <small role="alert">{issue}</small>}
      </div>
      <div className="dshc-voice-bar">
        <label><input type="checkbox" disabled={disabled || !score} checked={consent}
          onChange={e => setConsent(e.target.checked)}/> 我有权使用这些词曲，同意保存并用于现场演唱</label>
        <Button variant="primary" disabled={disabled || !consent || !score} onClick={submit}>保存乐谱</Button>
      </div>
    </div>
  </details>
}

function Waiting({start}: {start: number}) {
  const [seconds, setSeconds] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 1000)
    return () => window.clearInterval(timer)
  }, [start])
  return <small className="dshc-voice-time">正在演唱 · 已用 {seconds} 秒，可能需要一分钟</small>
}

export function LiveSinging({library, disabled, perform, Player}: Props) {
  const [title, setTitle] = useState('小星星')
  const [byName, setByName] = useState('')
  const [confirm, setConfirm] = useState(false)
  const [start, setStart] = useState<number | undefined>(undefined)
  const [clip, setClip] = useState<{audio: Blob; elapsed: string; title: string} | undefined>(undefined)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const scores = library.scores ?? []
  const selected = scores.find(item => item.title === title) ?? scores[0]
  const singing = library.singing ?? {qq: false, wechat: false}
  useEffect(() => {
    setClip(undefined)
    setConfirm(false)
    setError('')
  }, [library, title, byName])

  async function run(command: LabCommand) {
    setError('')
    setNotice('')
    setConfirm(false)
    const now = performance.now()
    if (command.op === 'sing-preview') {
      setClip(undefined)
      setStart(now)
    }
    try {
      const result = await perform(command)
      if (!result) return false
      if (result instanceof Blob) {
        setClip({audio: result, title: command.op==='sing-preview'?command.title:title, elapsed: ((performance.now() - now) / 1000).toFixed(1)})
      } else if (command.op === 'save-score') {
        setTitle(command.score.title)
        setNotice('已保存《' + command.score.title + '》，可以现场试唱了。')
      } else if (command.op === 'remove-score') {
        setTitle('小星星')
        setNotice('已删除《' + command.title + '》。')
      }
      return true
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '操作失败，请刷新资料后重试。')
      return false
    } finally {
      if (command.op === 'sing-preview') setStart(undefined)
    }
  }
  return <section className="dshc-live dshc-lab-stack" aria-label="现场演唱">
    <div className="dshc-voice-bar">
      <h2><svg aria-hidden="true" viewBox="0 0 24 24" width="22" height="22" stroke="currentColor" strokeWidth="2" fill="none">
        <path d="M9 17V6l12-3v11M9 10l12-3"/><ellipse cx="6" cy="18" rx="3" ry="2.5"/><ellipse cx="18" cy="15" rx="3" ry="2.5"/>
      </svg>现场演唱</h2>
      <small>每次试唱或点歌，角色都会用当前声线重新演唱。</small>
    </div>
    {selected ? <>
      <div className="dshc-voice-row dshc-score-picker">
        <select aria-label="选择乐谱" value={selected.title} disabled={disabled}
          onChange={e => { setTitle(e.target.value); setNotice('') }}>
          {scores.map(item => <option key={item.title} value={item.title}>
            {item.title} · {item.builtin ? '内置' : '自备'} · {Number(item.seconds.toFixed(1))} 秒
          </option>)}
        </select>
        <Button variant="primary" disabled={disabled} loading={start !== undefined}
          onClick={() => void run({op: 'sing-preview', title: selected.title})}>现场试唱</Button>
        {!selected.builtin && (confirm ? <>
          <Button variant="danger" disabled={disabled}
            onClick={() => void run({op: 'remove-score', title: selected.title})}>确认删除</Button>
          <Button disabled={disabled} onClick={() => setConfirm(false)}>取消</Button>
        </> : <Button variant="ghost" disabled={disabled} onClick={() => setConfirm(true)}>删除乐谱</Button>)}
      </div>
      <details>
        <summary>按歌名试唱</summary>
        <div className="dshc-lab-stack">
          <small>没有现成乐谱时，用已配置的对话模型临时编一句中文短谱。只提交歌名，可能产生模型费用，词曲可能与原版有出入。</small>
          <div className="dshc-voice-row">
            <input type="text" className="dshc-input" aria-label="试唱歌名" placeholder="输入中文歌名" maxLength={48} value={byName}
              disabled={disabled} onChange={e=>setByName(e.currentTarget.value)}/>
            <Button disabled={disabled||!byName.trim()} onClick={()=>void run({op:'sing-preview',title:byName.trim()})}>按歌名试唱</Button>
          </div>
        </div>
      </details>
      {start !== undefined && <Waiting start={start}/>}
      {clip && <div className="dshc-voice-player">
        <small role="status">《{clip.title}》试唱完成 · 耗时 {clip.elapsed} 秒</small>
        <Player label={clip.title + '现场试唱'} blob={clip.audio} download/>
      </div>}
    </> : <p>{library.scores ? '请先添加自备简谱。' : '当前版本未提供乐谱，请更新插件并刷新资料。'}</p>}
    {library.scores && <>
      <div className="dshc-voice-bar dshc-live-chat">
        <div>
          <strong>现场点歌</strong>
          <small>仅限已绑定的主人私聊，需在对应平台开启「自主发语音」。{selected && '试试「给我唱一首《' + selected.title + '》」。'}</small>
        </div>
        <div className="dshc-voice-row">
          {(['qq', 'wechat'] as const).map(channel => <label key={channel}>
            {channel === 'qq' ? 'QQ' : '微信'}
            <input type="checkbox" role="switch" disabled={disabled} checked={singing[channel]}
              aria-label={(channel === 'qq' ? 'QQ' : '微信') + '现场点歌'}
              onChange={e => void run({op: 'singing', ...singing, [channel]: e.target.checked})}/>
          </label>)}
        </div>
      </div>
      <ScoreEditor library={library} disabled={disabled} save={score => run({op: 'save-score', score, consent: true})}/>
    </>}
    {notice && <small role="status">{notice}</small>}
    {error && <p role="alert">{error}</p>}
  </section>
}
