import {useEffect,useRef,useState} from 'react'
import type {AnyTransport} from '../../api/transport.ts'
import {Button,Slider,Textarea} from '../../design-system/components/index.ts'
import {VoiceLab} from './VoiceLab.tsx'
import {useMediaEngine} from './MediaEngine.tsx'
import {audioAccept,audioExtension,inputAudio,microphoneIssue,recordAudio} from './voice-audio.ts'

type Task='speak'|'transcribe'
type Recording='requesting'|'recording'|'stopping'
const sample='主人，你回来啦？想听听我今天的故事吗？'
const cosyLanguages='中文、英语、日语、韩语、德语、西班牙语、法语、意大利语、俄语'

function AudioPreview({blob,label,download=false,autoPlay=false}:{blob:Blob;label:string;download?:boolean;autoPlay?:boolean}){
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
    <audio ref={player} aria-label={label} src={url||undefined} controls autoPlay={autoPlay} preload="metadata" onError={()=>setError(true)}/>
    {download?<a href={url||undefined} download={'语音合成.'+audioExtension(blob)}>下载音频</a>:null}
    {error?<small role="alert">浏览器无法播放这段音频，{download?'可下载后使用其他播放器打开。':'请检查文件或更换音频格式。'}</small>:null}
  </div>
}

function Elapsed({recording=false}:{recording?:boolean}){
  const [seconds,setSeconds]=useState(0)
  useEffect(()=>{
    const start=Date.now()
    const timer=window.setInterval(()=>setSeconds(Math.floor((Date.now()-start)/1000)),1000)
    return ()=>window.clearInterval(timer)
  },[])
  return <span className={recording?'dshc-voice-recording':'dshc-voice-time'}>{recording?'录音中 ':''}{Math.floor(seconds/60)}:{String(seconds%60).padStart(2,'0')}</span>
}

export function VoicePage({transport,revision}:{transport:AnyTransport;revision:number}){
  const engine=useMediaEngine(transport,revision,'voice')
  const [text,setText]=useState(sample)
  const [input,setInput]=useState<{audio:Blob;name:string}|undefined>(undefined)
  const [result,setResult]=useState('')
  const [output,setOutput]=useState<Blob|undefined>(undefined)
  const [readError,setReadError]=useState('')
  const [inspect,setInspect]=useState(false)
  const [dragging,setDragging]=useState(false)
  const [speakError,setSpeakError]=useState('')
  const [recording,setRecording]=useState<Recording|undefined>(undefined)
  const [task,setTask]=useState<Task|undefined>(undefined)
  const request=useRef<{cancel:()=>void}|undefined>(undefined)
  const capture=useRef<ReturnType<typeof recordAudio>|undefined>(undefined)
  const picker=useRef<HTMLInputElement|null>(null)
  const page=useRef<HTMLDivElement|null>(null)
  const unavailable=microphoneIssue()
  const busy=!!task||engine.busy||!!recording
  const length=text.trim().length
  const limit=engine.fishVoice?115:1000
  const speed=engine.speedControl
  const target=speed?.target??engine.local
  const voice=engine.fishVoice?'大肥鱼 · 3 号':target?.enabled&&target.model?target.voice:''
  const cosy=target?.model==='cosyvoice3'
  const speedLock=busy||engine.saving||speed?.blocked
  useEffect(()=>{setOutput(undefined);setSpeakError('')},[engine.version])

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
      pausePlayers(event.target)
    }
    function leave(){
      discard()
      cancel()
      pausePlayers()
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
    if(kind==='speak'?(!engine.canSpeak||!length||length>limit):(!engine.canRead||!input))return
    pausePlayers()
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
    <section className="dshc-voice-card dshc-voice-demo" aria-label="声音试听">
      <div className="dshc-voice-bar">
        <div className="dshc-voice-row">
          <h2>
            <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
              <path d="M2 10v4m4-8v12m4-16v20m4-14v8m4-11v14m4-9v4"/>
            </svg>
            {voice||'声音试听'}
          </h2>
          {voice?<span className="dshc-voice-status">{engine.fishVoice?'默认声线':speed?.route==='api'?'外部 API':'本地声线'} · {target.speed??1}×</span>:null}
        </div>
        <Button size="sm" aria-expanded={inspect} disabled={!!recording||task==='transcribe'}
          onClick={()=>setInspect(!inspect)}>识别自检</Button>
      </div>
      <div className={voice?'dshc-voice-studio':'dshc-voice-fields'}>
        {voice?<div className="dshc-voice-tuning">
          <div className="dshc-voice-language">
            <strong>{cosy?'CosyVoice3':target.model} · 适用语言</strong>
            <small>{cosy?'完整模型支持'+cosyLanguages+'。':'语言支持未知，请以当前模型和声线的说明为准。'}</small>
            {cosy?<small>{engine.fishVoice?'NAS 备用仅支持中文短句，试听最多 '+limit+' 字。':''}实际支持取决于服务和声线，请先试听。</small>:null}
          </div>
          {speed?<div className="dshc-voice-rate">
            <Slider label="语速" value={speed.value} min={.5} max={2} step={.01} unit="×"
              disabled={speedLock} onChange={speed.change}/>
            <div className="dshc-voice-row">
              <Button size="sm" disabled={speedLock||!speed.changed}
                loading={engine.saving&&speed.changed} onClick={speed.save}>保存语速</Button>
              {speed.changed?<Button size="sm" variant="ghost" disabled={speedLock}
                onClick={()=>speed.change(target.speed??1)}>还原</Button>:null}
              {speed.message?<small role={speed.changed?'alert':'status'}>{speed.message}</small>:
                <small>{speed.blocked?'请先在配置模型中保存或放弃更改。':engine.saving&&speed.changed?'正在保存…':
                  speed.changed?'尚未保存':speed.route==='local'?'用于试听和主人私聊':'仅用于外部 API 试听'}</small>}
            </div>
          </div>:null}
        </div>:null}
        <div className="dshc-voice-fields">
          <label>想让她说什么？
            <Textarea aria-label="合成文本" rows={4} disabled={task==='speak'} value={text} placeholder="输入一句想听的话"
              onChange={event=>compose(event.target.value)}/>
          </label>
          <div className="dshc-voice-bar">
            <div className="dshc-voice-row">
              <Button variant="primary" loading={task==='speak'} disabled={!engine.canSpeak||busy||!length||length>limit}
                onClick={()=>void run('speak')}>{task==='speak'?'正在合成':'生成并试听'}</Button>
              {task==='speak'?<><Elapsed/><Button onClick={cancel}>取消合成</Button></>:
                <Button variant="ghost" size="sm" disabled={busy} onClick={()=>compose(sample)}>恢复示例</Button>}
            </div>
            <small role={length>limit?'alert':undefined}>{length>limit?'请缩短文本 · ':''}{length} / {limit}</small>
          </div>
          {!engine.canSpeak&&!busy&&!engine.saving&&!engine.dirty?<small>请在「配置模型」中设置合成模型和音色，或授权本次使用外部服务。</small>:null}
          {speakError?<div>
            <p role="alert">{speakError}</p>
            {engine.fishVoice?<small>未切换声线。请检查 3 号语音服务，或用「恢复示例」试一句中文短句。</small>:null}
          </div>:null}
          {output?<div hidden={!!recording}><AudioPreview blob={output} label="模型合成试听" download autoPlay/></div>:null}
        </div>
      </div>
      {!engine.fishVoice&&engine.quickVoices?.length?<div className="dshc-voice-shortcuts">
        <small>点击声线即保存到对应路线。主人私聊使用本地声线，外部 API 仍需逐次授权。</small>
        {engine.quickVoices.map(group=><div key={group.route} role="group" aria-label={group.label+'常用声线'}>
          <strong>{group.label}</strong>
          <div className="dshc-voice-row">{group.items.map(item=>
            <Button size="sm" key={item.name} aria-pressed={item.active} disabled={busy||engine.saving||item.active}
              title={item.model+' · '+item.voice} onClick={item.apply}>{item.name} · {item.speed}×</Button>
          )}</div>
        </div>)}
      </div>:null}
    </section>
    {inspect?<section className="dshc-voice-card dshc-voice-inspect" aria-label="识别自检">
      <div className="dshc-voice-bar">
        <h2>
          <svg aria-hidden="true" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <rect x="8" y="2" width="8" height="13" rx="4"/><path d="M5 10v1a7 7 0 0 0 14 0v-1m-7 8v4m-3 0h6"/>
          </svg>
          识别自检
        </h2>
        <small>最多 8 MiB</small>
      </div>
      <input ref={picker} hidden type="file" aria-label="选择音频文件" accept={audioAccept} disabled={busy}
        onChange={event=>{
          const file=event.target.files?.[0]
          event.target.value=''
          if(file)choose(file)
        }}/>
      <div className="dshc-voice-source" data-dragging={dragging&&!busy}
        onDragOver={event=>{
          event.preventDefault()
          if(!event.dataTransfer)return
          event.dataTransfer.dropEffect=busy?'none':'copy'
          setDragging(!busy&&event.dataTransfer.types.includes('Files'))
        }}
        onDragLeave={event=>{
          if(event.currentTarget instanceof Node&&event.relatedTarget instanceof Node&&event.currentTarget.contains(event.relatedTarget))return
          setDragging(false)
        }}
        onDrop={event=>{
          event.preventDefault()
          setDragging(false)
          if(busy||!event.dataTransfer)return
          const files=event.dataTransfer.files
          if(files.length===1&&files[0])choose(files[0])
          else{
            setInput(undefined)
            setResult('')
            setReadError('请一次拖入一个音频文件。')
          }
        }}>
        {recording?<>
          {recording==='recording'?<>
            <Elapsed recording/>
            <Button onClick={()=>{setRecording('stopping');capture.current?.stop()}}>停止录音</Button>
          </>:<span role="status">{recording==='requesting'?'等待麦克风授权…':'正在保存录音…'}</span>}
          <Button variant="ghost" onClick={discard}>取消录音</Button>
        </>:<>
          <div className="dshc-voice-row">
            <Button disabled={busy} onClick={()=>picker.current?.click()}>选择文件</Button>
            <Button disabled={busy||!!unavailable} onClick={record}>开始录音</Button>
          </div>
          <small>拖放音频到这里 · 支持 MP3、WAV、M4A、WebM、OGG、MP4</small>
          {unavailable?<small>{unavailable}</small>:null}
        </>}
      </div>
      {!engine.canRead&&!busy&&!engine.saving&&!engine.dirty?<small>请在「配置模型」中设置识别模型，或授权本次使用外部服务。</small>:null}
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
        {task==='transcribe'?<Button onClick={cancel}>取消识别</Button>:<small>点击识别才会提交音频。个人声线可直接使用这段音频，无需先识别。</small>}
      </div>
      {result?<div className="dshc-voice-fields">
        <label>识别结果<Textarea aria-label="识别结果" readOnly rows={3} value={result}/></label>
        <Button size="sm" disabled={busy} onClick={()=>compose(result)}>填入合成文本</Button>
      </div>:null}
    </section>:null}
    {engine.settings}
    <VoiceLab engine={engine} source={input?.audio} disabled={busy||engine.dirty||engine.saving}
      onPlay={()=>pausePlayers()} Player={AudioPreview}/>
    {engine.route?<small>最近使用的渠道 · {engine.route}</small>:null}
  </div>
}
