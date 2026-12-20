import {GuideDetail} from '../../components/PageGuide.tsx'
import {useLayoutEffect,useRef,useState} from 'react'
import type {GpuChoice,GpuJob,GpuMedia,MediaReply} from '../../../src/contracts/media.ts'
import {Button} from '../../design-system/components/index.ts'
import {downloadFile} from './selfie-draft.tsx'

type Props={
  request:(action:string,body:object)=>Promise<MediaReply>
  revision:number
  version:string
  baseUrl:string
  accessKey:string
  clearing:boolean
  canSuggest:boolean
  enabled:boolean
  choose:(model:string,save:boolean)=>boolean
}
type Action='gpu'|'install'|'cancel-install'|'poll'|'helper'

function size(bytes:number){
  if(bytes>=1024**3)return (bytes/1024**3).toFixed(1)+' GiB'
  if(bytes>=1024**2)return (bytes/1024**2).toFixed(1)+' MiB'
  return bytes>=1024?(bytes/1024).toFixed(1)+' KiB':bytes+' B'
}
function rank(item:GpuChoice){
  const moss=/^moss/i.test(item.id)||/^moss[-:]/i.test(item.model)
  return (item.recommended?4:0)+(item.available?2:0)+(moss?1:0)
}
function officialLink(url:string){
  try{
    const link=new URL(url)
    if(link.protocol==='https:'&&!link.username&&!link.password)return link.href
  }catch{/* 目录里没有可用的官方链接。 */}
}
function saveHelper(zip:string){
  let data:string
  try{data=atob(zip)}catch{data=''}
  if(!data.startsWith('PK'))throw new Error('助手压缩包格式异常，请刷新后再试。')
  const blob=new Blob([Uint8Array.from(data,c=>c.charCodeAt(0))],{type:'application/zip'})
  const url=URL.createObjectURL(blob)
  try{downloadFile(url,'dsh-models.zip')}
  finally{window.setTimeout(()=>URL.revokeObjectURL(url),1000)}
}
function Progress({job,cancel,disabled}:{job:GpuJob;cancel:()=>void;disabled:boolean}){
  const known=job.total>0
  const percent=known?Math.min(100,Math.floor(job.bytes*100/job.total)):0
  return <div className="dshc-gpu-progress">
    <small role="status">正在下载 · {size(job.bytes)}{known?' / '+size(job.total)+' · '+percent+'%':''}</small>
    <progress aria-label="模型下载进度" max={100} value={known?percent:undefined}/>
    <Button size="sm" disabled={disabled} onClick={cancel}>取消下载</Button>
  </div>
}

export function GpuSetup({request,revision,version,baseUrl,accessKey,clearing,canSuggest,enabled,choose}:Props){
  const [report,setReport]=useState<GpuMedia|undefined>(undefined)
  const [busy,setBusy]=useState<Action|''>('')
  const [notice,setNotice]=useState('')
  const [error,setError]=useState('')
  const serial=useRef(0)
  const timer=useRef<number|undefined>(undefined)
  // 更换连接后不再查询旧主机，迟到的检测、下载或取消回执也不再生效。
  useLayoutEffect(()=>{
    setReport(undefined);setBusy('');setNotice('');setError('')
    return ()=>{serial.current++;window.clearTimeout(timer.current)}
  },[revision,version,baseUrl,accessKey,clearing])

  async function run(action:Action,modelId?:string){
    const n=++serial.current
    window.clearTimeout(timer.current)
    if(action!=='poll'){setBusy(action);setError('');setNotice('')}
    try{
      const r=await request(action==='poll'?'gpu':action,{
        version,baseUrl,...(clearing?{key:''}:accessKey?{key:accessKey}:{}),
        ...(action==='install'||action==='cancel-install'?{modelId}:{}),
      })
      if(n!==serial.current)return
      if(action==='helper'){
        if(r.status!=='helper')throw new Error('未收到助手压缩包。')
        saveHelper(r.zip)
        setNotice('已请求保存 dsh-models.zip。请在算力机上按压缩包内的说明安装，重启 ComfyUI 后重新检测。')
        return
      }
      if(r.status!=='gpu')throw new Error('未收到显卡信息，请核对插件版本。')
      const models=[...r.models].sort((a,b)=>rank(b)-rank(a))
      setReport({...r,models})
      const job=r.job
      // 只有本次点击安装取得的任务才有自动保存资格。检测到的其他任务仅显示进度。
      const install=(action==='install'||action==='poll')&&modelId===job?.id?modelId:undefined
      if(job?.state==='downloading'){
        timer.current=window.setTimeout(()=>void run('poll',install),3000)
      }
      if(action==='gpu'){
        const best=models.find(v=>v.installed&&v.available&&v.id!=='qwen-edit'&&v.model.trim())
        if(!canSuggest)setNotice('已保留当前设置。需要更换时，请选择“套用并保存”。')
        else if(!best)setNotice('未找到已安装且适合的文生图模型，可按下方说明安装或手动填写。')
        else if(choose(best.model,false))setNotice('已填入 '+best.label+'，'+(enabled?'请点击“保存模型设置”后使用。':'本地路线仍关闭。点击“套用并保存”即可启用。'))
      }else if(job?.state==='done'&&install){
        const selected=models.find(v=>v.id===install&&v.installed&&v.available&&v.model.trim())
        if(!selected||!choose(selected.model,true))setNotice('下载完成，未更改配置。请核对后手动套用并保存。')
      }else if(action==='install'&&!job){
        setNotice('未确认下载任务，请重新检测后核对。')
      }else if(action==='cancel-install'&&job?.state!=='downloading'){
        setNotice('已停止自动配置。')
      }else if(action==='poll'&&job?.state!=='downloading'){
        setNotice('未自动修改配置，请核对检测结果。')
      }
    }catch(e){
      if(n!==serial.current)return
      if(action!=='helper')setReport(undefined)
      setError((e as Error).message+(action==='helper'?'':' 请重新检测后核对。'))
    }finally{if(n===serial.current)setBusy('')}
  }

  const job=report?.job
  const downloading=job?.state==='downloading'
  const locked=!!busy||downloading
  return <details className="dshc-gpu" open>
    <summary>本地生图便捷配置</summary>
    <div className="dshc-gpu-body">
      <GuideDetail title="本地模型">优先推荐 MOSS。127.0.0.1 指插件所在主机，算力机在其他设备时请填局域网地址。</GuideDetail>
      <div className="dshc-gpu-actions">
        <Button size="sm" variant="primary" loading={busy==='gpu'} disabled={locked||!baseUrl}
          onClick={()=>void run('gpu')}>检测显卡和模型</Button>
        {!report?.helper?<Button size="sm" loading={busy==='helper'} disabled={locked}
          onClick={()=>void run('helper')}>获取算力机助手</Button>:null}
      </div>
      {error?<small role="alert">{error}</small>:null}
      {notice?<small role="status">{notice}</small>:null}
      {report?<div className="dshc-gpu-results">
        <div className="dshc-gpu-device">
          <strong>{report.name||'未识别显卡'}</strong>
          <small>{report.total>0?'可用显存 '+size(report.free)+' / '+size(report.total):'显存大小未知'} · {report.helper?'助手已连接':'未检测到助手'}</small>
        </div>
        {downloading?<Progress job={job} disabled={!!busy} cancel={()=>void run('cancel-install',job.id)}/>:null}
        {job?.state==='failed'?<small role="alert">下载失败。{job.reason}</small>:null}
        {job?.state==='cancelled'?<small role="status">下载已取消。</small>:null}
        {job?.state==='done'?<small role="status">下载已完成。</small>:null}
        {!report.helper?<small>可获取助手并在算力机安装，或打开官方模型页，按说明放置模型和配套文件。重启 ComfyUI 后重新检测。</small>:null}
        <small>套用或下载成功后会启用并保存本地路线。下载期间修改设置将取消自动保存。</small>
        {report.models.map(v=>{
          const url=officialLink(v.url)
          return <div key={v.id} className="dshc-gpu-model" role="group" aria-label={v.label}>
            <div className="dshc-gpu-actions">
              <strong>{v.label}</strong>
              {v.recommended&&v.available?<span>推荐</span>:null}
              {v.configured?<span>已配置</span>:v.installed?<span>已安装</span>:null}
              {!v.available?<span>暂不支持</span>:null}
            </div>
            <small>{v.model}{v.bytes>0?' · '+size(v.bytes):''}</small>
            {v.reason?<small>{v.reason}</small>:null}
            <div className="dshc-gpu-actions">
              {v.installed||v.configured?<Button size="sm" disabled={locked||!v.available||!v.model.trim()}
                onClick={()=>choose(v.model,true)}>套用并保存</Button>
                :v.available&&report.helper?<Button size="sm" disabled={locked}
                  onClick={()=>void run('install',v.id)}>下载并配置</Button>:null}
              {url?<a href={url} target="_blank" rel="noopener noreferrer">官方模型页</a>:null}
            </div>
          </div>
        })}
      </div>:null}
      <GuideDetail title="手动配置">也可在“图像模型”中手填 moss-int8 或 moss-bf16。旧版目录填 moss-hf: 加算力机上的绝对路径，例如 moss-hf:D:\Models\MOSS。</GuideDetail>
    </div>
  </details>
}
