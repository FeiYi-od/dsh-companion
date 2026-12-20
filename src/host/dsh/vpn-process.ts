import {spawn} from 'node:child_process'
import {randomBytes} from 'node:crypto'
import {request} from 'node:http'
import {createServer} from 'node:net'
import {setTimeout as wait} from 'node:timers/promises'
import {chmodSync,mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'

/** 只供本插件使用。任何用户配置都不直接成为内核的顶层配置。 */
export function coreSettings(node:Record<string,unknown>,port:number,user:string,password:string){
  return {
    port,mode:'rule','allow-lan':false,'bind-address':'127.0.0.1',authentication:[user+':'+password],
    'log-level':'silent','geo-auto-update':false,'find-process-mode':'off',
    tun:{enable:false},dns:{enable:false},sniffer:{enable:false},
    proxies:[{...node,name:'plugin-uplink'}],rules:['MATCH,plugin-uplink'],
  }
}
async function reserve(){
  const server=createServer()
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject)
    server.listen(0,'127.0.0.1',resolve)
  })
  const address=server.address()
  await new Promise<void>(resolve=>server.close(()=>resolve()))
  if(!address||typeof address==='string')throw Error()
  return address.port
}

// 以未认证的 CONNECT 核对登录保护，探测只触达本机。
function protectedPort(port:number){
  return new Promise<boolean>(resolve=>{
    const r=request({host:'127.0.0.1',port,agent:false,method:'CONNECT',path:'example.invalid:443',signal:AbortSignal.timeout(450)})
    r.once('connect',(res,socket)=>{socket.destroy();resolve(res.statusCode===407)})
    r.once('error',()=>resolve(false))
    r.end()
  })
}
export interface CoreInstance{
  proxy:string
  healthy:()=>boolean
  close:()=>Promise<void>
}
export async function startCore(binary:string,root:string,node:Record<string,unknown>,signal:AbortSignal,onExit:()=>void):Promise<CoreInstance>{
  const port=await reserve(),user=randomBytes(12).toString('hex'),password=randomBytes(24).toString('hex')
  signal.throwIfAborted()
  const data=JSON.stringify(coreSettings(node,port,user,password))
  const dir=mkdtempSync(join(root,'run-'))
  if(process.platform!=='win32')chmodSync(dir,0o700)
  // stdin 避免节点密钥落入命令行、环境和临时配置文件。进程不继承宿主的代理、密钥及启动脚本。
  const child=spawn(binary,['-d',dir,'-f','-'],{cwd:dir,windowsHide:true,stdio:['pipe','ignore','ignore'],
    env:{HOME:dir,LANG:'C',GOMAXPROCS:'2',GOMEMLIMIT:'80MiB'}})
  let closing=false,running=true
  const kill=()=>{if(running)child.kill('SIGTERM')}
  process.once('exit',kill)
  const closed=new Promise<void>(resolve=>{
    const end=()=>{
      if(!running)return
      running=false
      process.off('exit',kill)
      signal.removeEventListener('abort',kill)
      try{rmSync(dir,{recursive:true,force:true})}catch{/* 仅有运行缓存 */}
      resolve()
      if(!closing)onExit()
    }
    child.once('error',end)
    child.once('close',end)
  })
  signal.addEventListener('abort',kill,{once:true})
  async function close(){
    closing=true
    kill()
    const timer=setTimeout(()=>{if(running)child.kill('SIGKILL')},1800)
    timer.unref()
    try{await closed}finally{clearTimeout(timer)}
  }
  child.stdin.on('error',()=>{})
  child.stdin.end(data)
  try{
    const deadline=Date.now()+8000
    while(running&&Date.now()<deadline){
      signal.throwIfAborted()
      if(await protectedPort(port)&&running&&!signal.aborted)
        return {proxy:'http://'+user+':'+password+'@127.0.0.1:'+port,healthy:()=>running&&!closing,close}
      await wait(90,undefined,{signal})
    }
    throw Error()
  }catch{await close();throw Error('内核启动失败，请检查节点配置与宿主机执行权限。')}
}
