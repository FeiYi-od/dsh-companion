import type {IncomingMessage} from 'node:http'
import {Agent,request} from 'node:https'
import type {Socket} from 'node:net'
import {checkServerIdentity,connect,type ConnectionOptions} from 'node:tls'
import {aborted} from 'node:util'
import type {VpnCheck,VpnSite} from '../../contracts/vpn.ts'
import {browserAddress} from './browser-network.ts'
import {parsePublicProxy,proxySocket} from './public-web.ts'

const targets={
  chatgpt:'https://chatgpt.com/',
  gemini:'https://gemini.google.com/app',
  x:'https://x.com/',
  youtube:'https://www.youtube.com/',
  bilibili:'https://www.bilibili.tv/',
  tiktok:'https://www.tiktok.com/',
  scholar:'https://scholar.google.com/',
  arxiv:'https://arxiv.org/',
  pubmed:'https://pubmed.ncbi.nlm.nih.gov/',
} as const satisfies Record<VpnSite,string>
const allSites=Object.keys(targets) as VpnSite[]
const primary='https://www.google.com/generate_204'
const backup='https://cp.cloudflare.com/generate_204'
type Target=typeof targets[VpnSite]|typeof primary|typeof backup
type Result=Omit<VpnCheck,'site'>

function stopped(signal:AbortSignal,ms:number):Result{
  const cancelled=signal.aborted&&signal.reason?.name!=='TimeoutError'
  return {state:'error',ms,detail:cancelled?'检测已取消':'检测超时'}
}

function classify(res:IncomingMessage,ms:number,expect204:boolean):Result{
  const code=res.statusCode??0
  const suffix='（HTTP '+code+'）'
  const redirect=code>=300&&code<400
  const location=res.headers.location??''
  const challenge=res.headers['cf-mitigated']==='challenge'||res.headers['www-authenticate']!==undefined||
    (redirect&&/accounts\.google\.|consent\.|\/(?:sorry|login|signin|captcha|challenge|verify)\b/iu.test(location))
  if(challenge||[401,403,407,429].includes(code)){
    const reason=code===429?'官网限制访问频率':redirect?'官网要求登录或验证，未跟随跳转':'官网可能需要登录或验证，或限制访问'
    return {ms,state:'verify',detail:reason+suffix}
  }
  if(code===408||code===504)return {ms,state:'error',detail:'请求超时'+suffix}
  if(code===451)return {ms,state:'denied',detail:'官网限制访问'+suffix}
  // 门户、验证页及跳转即使返回 2xx/3xx 也不能用于节点排名。
  if(expect204&&(code!==204||location||res.headers['transfer-encoding']||Number(res.headers['content-length']??0)!==0))
    return {ms,state:'denied',detail:'未收到预期的空响应'+suffix}
  if(redirect)return {ms,state:'ok',detail:'官网可达，未跟随跳转'+suffix}
  if(code>=200&&code<300)return {ms,state:'ok',detail:'官网可达'+suffix}
  return {ms,state:'denied',detail:'官网未接受本次请求'+suffix}
}

/** 从本次拨号到 HTTPS 响应头为止。只使用固定地址，响应正文、Cookie 和跳转地址均不转发。 */
async function probe(target:Target,proxy:string,signal:AbortSignal,until:number):Promise<Result>{
  const start=performance.now()
  const elapsed=()=>Math.max(1,Math.round(performance.now()-start))
  if(signal.aborted||start>=until)return stopped(signal,0)
  const stop=AbortSignal.any([signal,AbortSignal.timeout(Math.ceil(until-start))])
  const url=new URL(target),name=url.hostname
  const agent=new Agent({keepAlive:false})
  let peer:Socket|undefined
  let phase='无法建立连接，请检查网络或代理节点'
  try{
    const upstream=parsePublicProxy(proxy)
    const tls:ConnectionOptions={
      servername:name,rejectUnauthorized:true,
      checkServerIdentity:(_,cert)=>checkServerIdentity(name,cert),
    }
    if(upstream){
      // CONNECT 由代理解析固定域名，不在失败后尝试本机 DNS 或直连。
      if(upstream.protocol==='https:'&&process.env.NODE_TLS_REJECT_UNAUTHORIZED==='0')throw Error()
      peer=await proxySocket(upstream,{domain:name},443,stop)
      agent.createConnection=()=>connect({...tls,socket:peer})
    }else{
      if(proxy!=='')throw Error()
      // 只有显式直连模式才走本地解析，沿用浏览器的公网地址校验并固定 IP。
      const address=await Promise.race([browserAddress(url),aborted(stop,agent)])
      if(!address)throw Error()
      agent.createConnection=()=>connect({...tls,host:address.address,port:443})
    }
    if(stop.aborted||performance.now()>=until)return stopped(signal,elapsed())
    phase='未能完成官网 TLS 验证或读取响应'
    const res=await new Promise<IncomingMessage>((resolve,reject)=>{
      const req=request({hostname:name,port:443,path:url.pathname,method:'GET',agent,signal:stop,headers:{
        Host:name,'User-Agent':'DSH-Companion/NetworkTest',Accept:'*/*',Connection:'close',
      }},resolve)
      req.once('error',reject)
      req.end()
    })
    const ms=elapsed()
    res.destroy()
    if(stop.aborted||performance.now()>=until)return stopped(signal,ms)
    return classify(res,ms,target===primary||target===backup)
  }catch(error){
    if(stop.aborted||performance.now()>=until||(error as NodeJS.ErrnoException)?.code==='ETIMEDOUT')
      return stopped(signal,elapsed())
    return {ms:elapsed(),state:'error',detail:phase}
  }finally{
    agent.destroy()
    peer?.destroy()
  }
}

export async function checkVpn(proxy:string,signal:AbortSignal,sites:readonly VpnSite[]=allSites):Promise<VpnCheck[]>{
  const until=performance.now()+14_900
  if(!Array.isArray(sites))return []
  const selected=[...new Set<VpnSite>(sites)].filter(site=>typeof site==='string'&&Object.hasOwn(targets,site))
  const checks:VpnCheck[]=[]
  let next=0
  async function worker(){
    while(next<selected.length){
      const index=next++,site=selected[index]!
      const result=await probe(targets[site],proxy,signal,Math.min(until,performance.now()+4_800))
      checks[index]={site,...result}
    }
  }
  await Promise.all(Array.from({length:Math.min(3,selected.length)},worker))
  return checks
}

export async function checkNode(proxy:string,signal:AbortSignal):Promise<number|undefined>{
  const start=performance.now()
  const first=await probe(primary,proxy,signal,start+3_000)
  if(first.state==='ok')return first.ms
  if(signal.aborted)return undefined
  const second=await probe(backup,proxy,signal,start+4_900)
  return second.state==='ok'?second.ms:undefined
}
