import {useEffect,useRef,useState} from 'react'
import type {AnyTransport} from '../../api/transport.ts'
import {Button,Textarea} from '../../design-system/components/index.ts'
import {VoiceLab} from './VoiceLab.tsx'
import {ReadAloud} from './ReadAloud.tsx'
import {useMediaEngine} from './MediaEngine.tsx'
import {audioAccept,audioExtension,inputAudio,microphoneIssue,recordAudio} from './voice-audio.ts'
import {useSystemSpeech} from './voice-speech.ts'

type Task='speak'|'transcribe'
type Recording='requesting'|'recording'|'stopping'
const sample='你好呀，今天过得怎么样？忙了一天，记得给自己留一点休息的时间。'

function AudioPreview({blob,label,download=false}:{blob:Blob;label:string;download?:boolean}){
  const player=useRef<HTMLAudioElement|null>(null)
  const [url,setUrl]=useState('')
  const [error,setError]=useState(false)
  useEffect(()=>{
    const audio=player.current
    const src=URL.createObjectURL(blob)
    setError(false)
    setUrl(src)
    return ()=>{
      audio?.pause()
      URL.revokeObjectURL(src)
    }
  },[blob])
  return <div className="dshc-voice-player">
    <audio ref={player} aria-label={label} src={url||undefined} controls preload="metadata" onError={()=>setError(true)}/>
    {download?<a href={url||undefined} download={'语音合成.'+audioExtension(blob)}>下载音频</a>:null}
    {error?<small role="alert">浏览器无法播放这段音频，{download?'可下载后使用其他播放器打开。':'请检查文件或更换音频格式。'}</small>:null}
  </div>
}

function RecordingTime(){
  const [seconds,setSeconds]=useState(0)
  useEffect(()=>{
    const start=Date.now()
    const timer=window.setInterval(()=>setSeconds(Math.floor((Date.now()-start)/1000)),1000)
    return ()=>window.clearInterval(timer)
  },[])
  return <span className="dshc-voice-recording">录音中 {Math.floor(seconds/60)}:{String(seconds%60).padStart(2,'0')}</span>
}

export function VoicePage({transport,revision}:{transport:AnyTransport;revision:number}){
  const engine=useMediaEngine(transport,revision,'voice')
  const speech=useSystemSpeech()
  const [preview,setPreview]=useState(sample)
  const [text,setText]=useState('')
  const [input,setInput]=useState<{audio:Blob;name:string}|undefined>(undefined)
  const [result,setResult]=useState('')
  const [output,setOutput]=useState<Blob|undefined>(undefined)
  const [readError,setReadError]=useState('')
  const [speakError,setSpeakError]=useState('')
  const [recording,setRecording]=useState<Recording|undefined>(undefined)
  const [task,setTask]=useState<Task|undefined>(undefined)
  const request=useRef<{cancel:()=>void}|undefined>(undefined)
  const capture=useRef<ReturnType<typeof recordAudio>|undefined>(undefined)
  const picker=useRef<HTMLInputElement|null>(null)
  const page=useRef<HTMLDivElement|null>(null)
  const speaking=speech.state!=='idle'
  const unavailable=microphoneIssue()
  const busy=!!task||engine.busy||!!recording
  const length=text.trim().length

  function pausePlayers(except?:EventTarget|null){
    page.current?.querySelectorAll('audio').forEach(audio=>{if(audio!==except)audio.pause()})
  }
  function discard(){
    capture.current?.cancel()
    capture.current=undefined
    setRecording(undefined)
  }
  function cancel(){
    const job=request.current
    request.current=undefined
    setTask(undefined)
    job?.cancel()
  }
  useEffect(()=>{
    const host=page.current
    function play(event:Event){
      speech.stop()
      pausePlayers(event.target)
    }
    function leave(){
      discard()
      cancel()
      pausePlayers()
      speech.stop()
    }
    host?.addEventListener('play',play,true)
    window.addEventListener('pagehide',leave)
    return ()=>{
      host?.removeEventListener('play',play,true)
      window.removeEventListener('pagehide',leave)
      capture.current?.cancel()
      capture.current=undefined
      const job=request.current
      request.current=undefined
      job?.cancel()
    }
  },[])

  function choose(file:File){
    setReadError('')
    setResult('')
    try{setInput({audio:inputAudio(file,file.name),name:file.name})}
    catch(error){
      setInput(undefined)
      setReadError(error instanceof Error?error.message:'文件读取失败，请重新选择。')
    }
  }
  function record(){
    if(busy||capture.current||unavailable)return
    speech.stop()
    pausePlayers()
    setRecording('requesting')
    setReadError('')
    capture.current=recordAudio(
      ()=>setRecording('recording'),
      audio=>{
        discard()
        setResult('')
        setInput({audio,name:'麦克风录音'})
      },
      message=>{discard();setReadError(message)},
    )
  }

  // 取消后即使引擎的旧 Promise 较晚返回，也不能覆盖下一次操作。
  async function run(kind:Task){
    if(!engine.ready||busy||request.current)return
    if(kind==='speak'?(!engine.canSpeak||!length||length>1000):(!engine.canRead||!input))return
    const job={cancel:engine.cancel}
    request.current=job
    setTask(kind)
    const report=kind==='speak'?setSpeakError:setReadError
    report('')
    try{
      if(kind==='speak'){
        setOutput(undefined)
        const audio=await engine.speak(text.trim())
        if(!audio.size)throw new Error('模型没有返回音频，请检查合成模型和音色。')
        if(request.current===job)setOutput(audio)
      }else if(input){
        setResult('')
        const transcript=await engine.transcribe(input.audio)
        if(!transcript.trim())throw new Error('没有识别到语音，请检查录音音量或更换文件。')
        if(request.current===job)setResult(transcript)
      }
    }catch(error){
      if(request.current===job)report(error instanceof Error?error.message:'操作失败，请检查模型设置后重试。')
    }finally{
      if(request.current===job){request.current=undefined;setTask(undefined)}
    }
  }
  function compose(value:string){
    setText(value)
    setSpeakError('')
    setOutput(undefined)
  }

  return <div className="dshc-voice" ref={page}>
    <section className="dshc-voice-card" aria-label="本机语音">
      <div className="dshc-voice-bar">
        <h2>
          <svg aria-hidden="true" viewBox="0 0 32 32" width="32" height="32" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <path d="M4 14v4m5-9v14m5-18v22m5-16v10m5-13v16m5-10v4"/>
          </svg>
          本机语音
        </h2>
        <span className="dshc-voice-status dshc-read-status" role="status" data-playing={speaking}>
          {speaking?speech.state==='paused'?'已暂停':'正在朗读':speech.finished?'朗读完成':'系统音色 · 无需模型'}
        </span>
      </div>
      <ReadAloud speech={speech} text={preview} onChange={setPreview} recording={!!recording} pausePlayers={pausePlayers}/>
    </section>

    {engine.settings}
    <VoiceLab engine={engine} source={input?.audio} disabled={busy||engine.dirty||engine.saving}
      onPlay={()=>{speech.stop();pausePlayers()}} Player={AudioPreview}/>
    {!engine.ready&&!task?<p role="status">使用识别和合成前，请检查上方的模型设置和本次授权。</p>:null}
    {engine.route?<small>最近使用的渠道 · {engine.route}</small>:null}
    <div className="dshc-voice-columns">
      <section className="dshc-voice-card" aria-label="语音识别">
        <h2>语音识别</h2>
        <p>支持 WebM、MP3、WAV、OGG、MP4、M4A，最大 8 MiB。点击开始识别后才会提交音频。</p>
        <input ref={picker} hidden type="file" aria-label="选择音频文件" accept={audioAccept} disabled={busy}
          onChange={event=>{
            const file=event.target.files?.[0]
            event.target.value=''
            if(file)choose(file)
          }}/>
        <div className="dshc-voice-row">
          {recording?<>
            {recording==='recording'?<>
              <RecordingTime/>
              <Button onClick={()=>{setRecording('stopping');capture.current?.stop()}}>停止录音</Button>
            </>:<span role="status">{recording==='requesting'?'等待麦克风授权…':'正在保存录音…'}</span>}
            <Button variant="ghost" onClick={discard}>取消录音</Button>
          </>:<>
            <Button disabled={busy} onClick={()=>picker.current?.click()}>选择文件</Button>
            <Button disabled={busy||!!unavailable} onClick={record}>开始录音</Button>
          </>}
        </div>
        {unavailable?<small>{unavailable}</small>:null}
        {engine.ready&&!engine.canRead&&!busy?<small>请在上方配置识别模型或确认本次授权。</small>:null}
        {input&&!recording?<>
          <div className="dshc-voice-bar">
            <small>{input.name} · {Math.ceil(input.audio.size/1024)} KiB</small>
            <Button variant="ghost" size="sm" disabled={busy}
              onClick={()=>{setInput(undefined);setResult('');setReadError('')}}>移除</Button>
          </div>
          <AudioPreview blob={input.audio} label="待识别音频"/>
        </>:null}
        {readError?<p role="alert">{readError}</p>:null}
        <div className="dshc-voice-row">
          <Button variant="primary" loading={task==='transcribe'} disabled={!engine.canRead||busy||!input}
            onClick={()=>void run('transcribe')}>{task==='transcribe'?'正在识别':'开始识别'}</Button>
          {task==='transcribe'?<Button onClick={cancel}>取消识别</Button>:null}
        </div>
        {result?<div className="dshc-voice-fields">
          <label>识别结果<Textarea aria-label="识别结果" readOnly rows={3} value={result}/></label>
          <Button size="sm" disabled={busy} onClick={()=>compose(result)}>填入合成文本</Button>
        </div>:null}
      </section>
      <section className="dshc-voice-card" aria-label="模型合成">
        <div className="dshc-voice-bar">
          <h2>模型合成</h2>
          <Button variant="ghost" size="sm" disabled={!preview.trim()||busy} onClick={()=>compose(preview)}>使用试听文本</Button>
        </div>
        {engine.quickVoices?.length?<div className="dshc-voice-shortcuts">
          <small>点击声线即保存到对应路线。语音回复仅限已验证主人私聊，使用本地声线。外部 API 仍需逐次授权。</small>
          {engine.quickVoices.map(group=><div key={group.route} role="group" aria-label={group.label+'常用声线'}>
            <strong>{group.label}</strong>
            <div className="dshc-voice-row">{group.items.map(item=>
              <Button size="sm" key={item.name} aria-pressed={item.active} disabled={busy||engine.saving||item.active}
                title={item.model+' · '+item.voice} onClick={item.apply}>{item.name} · {item.speed}×</Button>
            )}</div>
          </div>)}
        </div>:null}
        <label>合成文本
          <Textarea aria-label="合成文本" rows={4} disabled={task==='speak'} value={text} placeholder="输入要合成的文字，最多 1000 字"
            onChange={event=>compose(event.target.value)}/>
        </label>
        {engine.ready&&!engine.canSpeak&&!busy?<small>请在上方配置合成模型或确认本次授权。</small>:null}
        <div className="dshc-voice-bar">
          <div className="dshc-voice-row">
            <Button variant="primary" loading={task==='speak'} disabled={!engine.canSpeak||busy||!length||length>1000}
              onClick={()=>void run('speak')}>{task==='speak'?'正在合成':'合成语音'}</Button>
            {task==='speak'?<Button onClick={cancel}>取消合成</Button>:null}
          </div>
          <small role={length>1000?'alert':undefined}>{length>1000?'请缩短文本 · ':''}{length} / 1000</small>
        </div>
        {speakError?<p role="alert">{speakError}</p>:null}
        {output&&!recording?<AudioPreview blob={output} label="模型合成试听" download/>:null}
      </section>
    </div>
  </div>
}
