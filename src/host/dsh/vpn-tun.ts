import {spawn} from 'node:child_process'
import {accessSync,chmodSync,constants,mkdtempSync,readlinkSync,rmSync} from 'node:fs'
import {randomBytes} from 'node:crypto'
import {connect,createServer,type Socket} from 'node:net'
import {join} from 'node:path'
import type {CoreInstance} from './vpn-process.ts'

const unshare='/usr/bin/unshare',ip='/usr/sbin/ip'
export function tunReason(){
  if(process.platform!=='linux'||!process.getuid?.())return '需要支持独立网络空间的非特权 Linux 宿主。'
  try{
    for(const path of [unshare,ip])accessSync(path,constants.X_OK)
    accessSync('/dev/net/tun',constants.R_OK|constants.W_OK)
    readlinkSync('/proc/self/ns/net')
    return ''
  }catch{return '当前宿主缺少独立网络空间工具或 TUN 设备。'}
}

// 子进程仅在新建的无物理网卡的网络空间内管理 TUN。唯一出口是私有 Unix
// 套接字连接的已认证上游。无外部默认路由，设备或代理故障均无法绕到宿主直连。
// 固定脚本不插入配置，账户和临时凭据通过父子进程 IPC 传递。
const sandbox=String.raw`
const fs=require('node:fs'),net=require('node:net'),http=require('node:http')
const {execFileSync,spawn}=require('node:child_process')
const {Resolver}=require('node:dns').promises
const {setTimeout:wait}=require('node:timers/promises')
let core,stopping=false
function stop(){
  if(stopping)return
  stopping=true
  if(!core||core.exitCode!==null||core.signalCode!==null)process.exit(0)
  core.kill('SIGTERM')
  core.once('close',()=>process.exit(0))
  setTimeout(()=>{core.kill('SIGKILL');process.exit(1)},1200)
}
process.once('disconnect',stop)
process.once('SIGTERM',stop)
process.on('uncaughtException',stop)
process.on('unhandledRejection',stop)
function forward(a,b){
  a.on('error',()=>b.destroy());b.on('error',()=>a.destroy())
  a.once('close',()=>b.destroy());b.once('close',()=>a.destroy())
  a.pipe(b);b.pipe(a)
}
process.once('message',async c=>{
  if(fs.readlinkSync('/proc/self/ns/net')===c.hostNamespace||process.getuid()!==0)throw Error()
  const ip=(...args)=>execFileSync(c.ip,args,{encoding:'utf8',timeout:1800,stdio:['ignore','pipe','ignore']})
  if(ip('-o','link','show').trim().split('\n').length!==1)throw Error()
  ip('link','set','lo','up')
  const relay=net.createServer(sock=>forward(sock,net.connect('out')))
  await new Promise(res=>relay.listen(0,'127.0.0.1',res))
  const settings={
    mode:'rule','log-level':'silent','geo-auto-update':false,'find-process-mode':'off',
    tun:{enable:true,device:'dsh0',stack:'gvisor','auto-route':false,'auto-detect-interface':false,mtu:1400},
    dns:{enable:true,listen:'127.0.0.1:1053',ipv6:false,'enhanced-mode':'fake-ip',
      'fake-ip-range':'198.18.0.1/16',nameserver:['127.0.0.1:1054']},
    proxies:[{name:'uplink',type:'http',server:'127.0.0.1',port:relay.address().port,username:c.user,password:c.pass}],
    rules:['MATCH,uplink']
  }
  core=spawn(c.binary,['-d',process.cwd(),'-f','-'],{stdio:['pipe','ignore','ignore']})
  core.once('exit',stop);core.once('error',stop)
  core.stdin.end(JSON.stringify(settings))
  for(let i=0;i<60&&!fs.existsSync('/sys/class/net/dsh0');i++){
    if(ip('-o','link','show').includes('dsh0:'))break
    await wait(60)
  }
  ip('link','set','dsh0','up')
  ip('route','add','default','dev','dsh0')
  if(!ip('route','get','198.18.0.5').includes('dev dsh0'))throw Error()
  const resolver=new Resolver({timeout:1000,tries:2})
  resolver.setServers(['127.0.0.1:1053'])
  const auth='Basic '+Buffer.from(c.auth).toString('base64')
  const server=http.createServer({maxHeaderSize:16384},(_,r)=>r.writeHead(405).end())
  server.on('connect',async(req,client,head)=>{
    client.on('error',()=>client.destroy())
    if(req.headers['proxy-authorization']!==auth){client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');return}
    try{
      const m=/^([a-zA-Z0-9.-]{1,253}):(80|443)$/.exec(req.url)
      if(!m||head.length)throw Error()
      const address=net.isIPv4(m[1])?m[1]:(await resolver.resolve4(m[1]))[0]
      if(!address||(!net.isIPv4(m[1])&&!address.startsWith('198.18.')))throw Error()
      if(client.destroyed)return
      const peer=net.connect({host:address,port:Number(m[2])})
      peer.on('error',()=>client.destroy())
      client.once('close',()=>peer.destroy())
      peer.once('connect',()=>{
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        forward(client,peer)
      })
    }catch{client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')}
  })
  server.listen('in',()=>process.send('ready'))
})
`

export async function attachTun(binary:string,root:string,outer:CoreInstance,signal:AbortSignal,onExit:()=>void):Promise<CoreInstance>{
  if(tunReason())throw Error('TUN 不可用')
  signal.throwIfAborted()
  const dir=mkdtempSync(join(root,'tun-'))
  chmodSync(dir,0o700)
  const sockets=new Set<Socket>()
  const pair=(a:Socket,b:Socket)=>{
    for(const s of [a,b]){
      sockets.add(s)
      s.on('error',()=>s.destroy())
      s.once('close',()=>{sockets.delete(s);a.destroy();b.destroy()})
    }
    a.pipe(b);b.pipe(a)
  }
  const up=new URL(outer.proxy)
  const outlet=createServer(s=>pair(s,connect(Number(up.port),'127.0.0.1')))
  const entry=createServer(s=>pair(s,connect(join(dir,'in'))))
  const auth=randomBytes(12).toString('hex')+':'+randomBytes(24).toString('hex')
  const hostNamespace=readlinkSync('/proc/self/ns/net')
  const child=spawn(unshare,['--user','--map-root-user','--net',process.execPath,'-e',sandbox],{
    cwd:dir,stdio:['ignore','ignore','ignore','ipc'],env:{HOME:dir,LANG:'C',GOMAXPROCS:'2',GOMEMLIMIT:'56MiB'},
  })
  let stopped=false,closing=false,ready=false
  const closed=new Promise<void>(resolve=>{
    const finish=()=>{
      if(stopped)return
      stopped=true
      signal.removeEventListener('abort',kill)
      process.off('exit',kill)
      entry.close();outlet.close()
      for(const s of sockets)s.destroy()
      try{rmSync(dir,{recursive:true,force:true})}catch{/* 仅有临时缓存 */}
      if(ready&&!closing)onExit()
      void outer.close().catch(()=>{}).finally(resolve)
    }
    child.once('close',finish)
    child.once('error',finish)
  })
  function kill(){if(!stopped)child.kill('SIGTERM')}
  async function close(){
    closing=true;kill()
    const timer=setTimeout(()=>{if(!stopped)child.kill('SIGKILL')},2500)
    timer.unref()
    try{await closed}finally{clearTimeout(timer)}
  }
  process.once('exit',kill)
  signal.addEventListener('abort',kill,{once:true})
  try{
    await new Promise<void>((resolve,reject)=>{
      const error=()=>reject(Error('隔离 TUN 启动失败'))
      const timer=setTimeout(error,7500)
      timer.unref()
      child.once('close',()=>{clearTimeout(timer);error()})
      child.once('error',error)
      child.once('message',data=>{
        if(data!=='ready'||stopped)return error()
        clearTimeout(timer)
        entry.listen(0,'127.0.0.1',resolve)
      })
      entry.once('error',error);outlet.once('error',error)
      outlet.listen(join(dir,'out'),()=>{
        if(!child.connected)return error()
        child.send({binary,ip,hostNamespace,auth,user:up.username,pass:up.password},err=>{if(err)error()})
      })
    })
    const addr=entry.address()
    if(!addr||typeof addr==='string'||stopped||!outer.healthy()||signal.aborted)throw Error()
    ready=true
    return {proxy:'http://'+auth+'@127.0.0.1:'+addr.port,healthy:()=>!stopped&&!closing&&outer.healthy(),close}
  }catch{await close();throw Error('无法创建独立网络空间')}
}
