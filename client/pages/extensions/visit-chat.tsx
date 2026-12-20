import {useEffect,useRef,useState} from 'react'
import {call,type AnyTransport} from '../../api/transport.ts'
import {Button} from '../../design-system/components/index.ts'
import type {ExtensionReply} from '../../../src/contracts/extensions.ts'
import {downloadFile} from './selfie-draft.tsx'

type App={id:string;name:string;installed:boolean;running?:boolean;detectionFailed?:boolean;alternative?:string}
type ResponseData={ok:boolean;error?:string;apps?:App[];allowed?:string[];reply?:string}
type Operation='detect'|'open'|'revoke'|'send'|'disconnect'
const sites=new Map([['gpt','ChatGPT'],['gemini','Gemini'],['claude','Claude'],['qwen','千问'],['grok','Grok'],['doubao','豆包']])

// 凭据只在挂载期间保存在浏览器内存。绝不将配对串、安装清单或网站会话交给 NAS。
async function localRequest(pair:string,request:object,signal:AbortSignal){
  const code=/^([1-9]\d{3,4})\.([a-f0-9]{64})$/.exec(pair.trim())
  if(!code||Number(code[1])>65535||Number(code[1])<1024)throw Error('请粘贴本机助手显示的完整配对串。')
  let result:ResponseData
  try{
    const response=await fetch('http://127.0.0.1:'+code[1]+'/visit',{
      method:'POST',signal,mode:'cors',redirect:'error',credentials:'omit',cache:'no-store',referrerPolicy:'no-referrer',
      headers:{Authorization:'Bearer '+code[2],'Content-Type':'application/json'},
      body:JSON.stringify(request),
    })
    result=await response.json() as ResponseData
  }catch{throw Error('未收到本机助手回执。请检查助手和本地网络权限；如已提交，请先到官网确认。')}
  if(result.ok!==true)throw Error(result.error||'助手未完成操作。')
  return result
}

type Props={npcId:string;transport:AnyTransport;revision:number;version:string}
export function VisitChat({npcId,transport,revision,version}:Props){
  const id=npcId.replace(/^npc-/,'')
  const site=sites.get(id)
  const [pair,setPair]=useState('')
  const [apps,setApps]=useState<App[]|undefined>(undefined)
  const [allowed,setAllowed]=useState(false)
  const [text,setText]=useState('')
  const [exchange,setExchange]=useState<{question:string;reply:string}|undefined>(undefined)
  const [notice,setNotice]=useState('')
  const [busy,setBusy]=useState('')
  const request=useRef<AbortController|undefined>(undefined)
  useEffect(()=>()=>{
    request.current?.abort()
    request.current=undefined
  },[revision,version,id])
  if(!site)return null
  const run=async (label:string,fn:(signal:AbortSignal)=>Promise<void>)=>{
    if(request.current)return
    const op=new AbortController()
    request.current=op
    setBusy(label);setNotice('')
    try{await fn(op.signal)}
    catch(error){if(!op.signal.aborted)setNotice(error instanceof Error?error.message:'操作未完成。')}
    finally{if(request.current===op){request.current=undefined;setBusy('')}}
  }
  const panel=(action:'visit-helper'|'visit-draft',reply?:string)=>run(action==='visit-helper'?'正在打包助手':'正在起草',async signal=>{
    const r=await call<ExtensionReply>(transport,'extensions',{id:'map',action,npcId,revision,version,confirm:true,reply})
    if(signal.aborted)return
    if(!r.ok)throw Error(r.reason)
    if(r.media?.status==='inspiration'){setText(r.media.text);return}
    if(r.media?.status!=='helper')throw Error('请刷新插件。')
    const data=atob(r.media.zip)
    if(!data.startsWith('PK'))throw Error('安装包格式异常。')
    const url=URL.createObjectURL(new Blob([Uint8Array.from(data,c=>c.charCodeAt(0))],{type:'application/zip'}))
    try{downloadFile(url,'陪伴空间-电脑助手.zip')}
    finally{window.setTimeout(()=>URL.revokeObjectURL(url),1500)}
    setNotice('解压后运行「启动AI拜访.cmd」，保持终端打开。')
  })
  const act=(action:Operation)=>run(({detect:'检测本机应用',open:'等待电脑端授权',send:'等待本机确认和官网回答',revoke:'正在撤销',disconnect:'正在断开'})[action],async signal=>{
    const payload=action==='disconnect'?{action:'revoke'}:action==='detect'?{action}:{action,id,...(action==='send'?{text:text.trim()}:{})}
    const res=await localRequest(pair,payload,AbortSignal.any([signal,AbortSignal.timeout(action==='detect'?25_000:200_000)]))
    if(signal.aborted)return
    setAllowed(res.allowed?.includes(id)===true)
    if(action==='detect')setApps(res.apps??[])
    if(action==='disconnect'){setApps(undefined);setPair('');setText('');setExchange(undefined)}
    if(action==='revoke'){setText('');setExchange(undefined);setNotice('本次授权已撤销。')}
    if(action==='open')setNotice('请在专用窗口确认已登录。只会提交下方核对过的一句话。')
    if(action==='send'){
      setText('')
      if(!res.reply?.trim())throw Error('未取得回答，先核对官网，避免重发。')
      setExchange({question:text.trim(),reply:res.reply})
      setNotice('已收到官网回答。继续前请核对草稿，每次发送都需要本机确认。')
    }
  })
  const installed=apps?.filter(a=>a.installed).map(a=>a.name).join('、')
  const alternative=apps?.find(a=>a.alternative===id&&a.installed)
  const disabled=!!busy
  return <details className="dshc-visit-chat"><summary>电脑端聊天 · {site}{allowed?' · 已授权':''}</summary>
    <div className="dshc-visit-body">
      {!apps?<div className="dshc-visit-actions">
        <Button size="sm" disabled={disabled} onClick={()=>panel('visit-helper')}>下载电脑助手</Button>
        <input type="password" autoComplete="off" aria-label="本机助手配对串" placeholder="本机助手配对串" value={pair}
          disabled={disabled} maxLength={72} onChange={e=>setPair(e.target.value)}/>
        <Button size="sm" disabled={disabled||!pair.trim()} onClick={()=>act('detect')}>配对并检测</Button>
      </div>:<>
        <div className="dshc-visit-actions">
          <span>{installed?'已检测到 '+installed:apps.some(a=>a.detectionFailed)?'无法读取本机应用清单':'未检测到已安装的应用'}</span>
          <Button size="sm" disabled={disabled} onClick={()=>act('disconnect')}>断开助手</Button>
        </div>
        {alternative&&<span>检测到 {alternative.name}，可单独授权 {site} 官网。助手不会操作开发工具。</span>}
        <div className="dshc-visit-actions">
          <Button size="sm" disabled={disabled} onClick={()=>act('open')}>{allowed?'打开新会话':'授权并打开 '+site+' 官网'}</Button>
          {allowed&&<Button size="sm" disabled={disabled} onClick={()=>act('revoke')}>撤销授权</Button>}
        </div>
        {exchange&&<div className="dshc-visit-answer"><strong>大肥鱼</strong><p>{exchange.question}</p><strong>{site}</strong><p>{exchange.reply}</p></div>}
        {allowed&&<>
          <textarea aria-label="准备发送的消息" disabled={disabled} placeholder="写一句，或让她起草" value={text} onChange={e=>setText([...e.target.value].slice(0,400).join(''))}/>
          <div className="dshc-visit-actions">
            <Button size="sm" disabled={disabled} onClick={()=>panel('visit-draft')}>让她起草</Button>
            {exchange&&<Button size="sm" disabled={disabled} onClick={()=>panel('visit-draft',exchange.reply.slice(0,1000))}>交给对话模型，让她接话</Button>}
            <Button size="sm" disabled={disabled||!text.trim()} onClick={()=>act('send')}>提交到电脑端确认</Button>
          </div>
        </>}
      </>}
      {(busy||notice)&&<span role="status">{busy||notice}</span>}
    </div>
  </details>
}
