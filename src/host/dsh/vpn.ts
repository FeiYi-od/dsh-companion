import {randomUUID} from 'node:crypto'
import {join} from 'node:path'
import {chmodSync,closeSync,fchmodSync,fsyncSync,lstatSync,mkdirSync,openSync,readFileSync,renameSync,unlinkSync,writeFileSync} from 'node:fs'
import type {VpnCheck,VpnMode,VpnView} from '../../contracts/vpn.ts'
import {coreSupported,coreVersion,verifiedCore,installCore} from './vpn-install.ts'
import {parseClash,fetchClash} from './vpn-import.ts'
import {startCore,type CoreInstance} from './vpn-process.ts'
import {checkNode,checkVpn} from './vpn-check.ts'
import {attachTun,tunReason} from './vpn-tun.ts'
import {parsePublicProxy} from './public-web.ts'

type Config={version:string;mode:VpnMode;proxy:string;subscription:string;nodes:Record<string,unknown>[];selected:number;skipped:number
  auto?:boolean;tun?:boolean;system?:boolean;times?:number[];measuredAt?:number}
type Options={dir:string;inherit:()=>string;reset:(system:boolean)=>Promise<void>;verify?:typeof verifiedCore;start?:typeof startCore;test?:typeof checkVpn;load?:typeof fetchClash
  probe?:typeof checkNode;intervalMs?:number}
const empty=():Config=>({version:'0',mode:'inherit',proxy:'',subscription:'',nodes:[],selected:0,skipped:0})
const mode=(s:unknown):s is VpnMode=>s==='inherit'||s==='custom'||s==='direct'||s==='mihomo'
const invalid=()=>{throw Error('network settings')}
const fail=(reason:string)=>({reason})
function address(v:unknown){
  if(typeof v!=='string'||v.length>2048||!/^https?:\/\/[^/\\\s]+\/?$/iu.test(v))return invalid()
  const u=parsePublicProxy(v)
  if(!u||/[\p{Cc}]/u.test(decodeURIComponent(u.username+u.password)))return invalid()
  return u.href
}
function createStore(dir:string){
  const file=join(dir,'settings.json')
  function secure(create:boolean){
    if(create)mkdirSync(dir,{recursive:true,mode:0o700})
    const stat=lstatSync(dir,{throwIfNoEntry:false})
    if(!stat)return false
    if(!stat.isDirectory()||process.getuid&&stat.uid!==process.getuid())return invalid()
    if(process.platform!=='win32'&&(stat.mode&0o777)!==0o700)chmodSync(dir,0o700)
    return true
  }
  function read():Config{
    if(!secure(false))return empty()
    const s=lstatSync(file,{throwIfNoEntry:false})
    if(!s)return empty()
    if(!s.isFile()||s.nlink!==1||s.size>1600000||process.getuid&&s.uid!==process.getuid())return invalid()
    if(process.platform!=='win32'&&(s.mode&0o077))return invalid()
    const c:Config=JSON.parse(readFileSync(file,'utf8'))
    if(!mode(c.mode)||typeof c.version!=='string'||!c.version||typeof c.subscription!=='string'||typeof c.proxy!=='string'||
      !Number.isSafeInteger(c.selected)||!Array.isArray(c.nodes)||c.selected<0||c.selected>=Math.max(c.nodes.length,1)||
      !Number.isInteger(c.skipped)||c.skipped<0||c.skipped>500)return invalid()
    if(c.proxy||c.mode==='custom')address(c.proxy)
    for(const k of ['auto','system','tun'] as const)if(c[k]!==undefined&&(typeof c[k]!=='boolean'||(c[k]&&c.mode!=='mihomo')))return invalid()
    if(!Array.isArray(c.times)||c.times.length!==c.nodes.length||c.times.some(ms=>!Number.isSafeInteger(ms)||ms< -1||ms>60000)||
      !Number.isSafeInteger(c.measuredAt)||Math.abs(Date.now()-Number(c.measuredAt))>12*3600000)delete c.times
    if(c.nodes.length||c.mode==='mihomo'){
      const parsed=parseClash(JSON.stringify({proxies:c.nodes}))
      if(!parsed.nodes.length||parsed.skipped)return invalid()
      c.nodes=parsed.nodes
    }
    return c
  }
  function save(c:Config){
    secure(true)
    const temp=join(dir,'.new-'+randomUUID())
    const fd=openSync(temp,'wx',0o600)
    try{
      try{
        if(process.platform!=='win32')fchmodSync(fd,0o600)
        writeFileSync(fd,JSON.stringify(c),'utf8')
        fsyncSync(fd)
      }finally{closeSync(fd)}
      renameSync(temp,file)
    }catch(e){try{unlinkSync(temp)}catch{/* 不覆盖旧配置 */}throw e}
  }
  return {read,save,secure}
}

/** 默认只为网页生图提供出口。可扩展至插件的网页读取，绝不修改宿主系统路由。 */
export function createVpn(opts:Options){
  const store=createStore(opts.dir)
  const verify=opts.verify??verifiedCore
  const controller=new AbortController()
  const {signal}=controller
  let conf=empty(),damaged=false
  try{conf=store.read()}catch{damaged=true}
  let cached:Promise<string|undefined>|undefined
  let worker:CoreInstance|undefined,starting:Promise<CoreInstance>|undefined
  let busy=false,installing=false,failed=false,message=''
  const probe=opts.probe??checkNode
  let measuring:AbortController|undefined,results=conf.times?.slice()??[]
  let timer:NodeJS.Timeout|undefined,misses=0,cursor=0,checking=false
  let watching=false
  let epoch=0
  function assertLive(n:number){
    if(signal.aborted||n!==epoch)throw Error()
  }
  function clearWorker(){
    epoch++
    measuring?.abort()
    clearTimeout(timer)
    watching=false
    const old=worker
    worker=undefined
    void old?.close().catch(()=>{})
  }
  function route(c:Config,process?:CoreInstance){
    if(damaged)throw Error()
    if(c.mode==='inherit')return opts.inherit()
    if(c.mode==='direct')return ''
    if(c.mode==='custom')return address(c.proxy)
    if(process?.healthy())return process.proxy
    throw Error('内核未运行')
  }
  async function spawn(c:Config,stop=signal,verified?:string){
    const n=epoch
    store.secure(false)
    const path=verified??await verify(opts.dir)
    cached=Promise.resolve(path)
    const node=c.nodes[c.selected]
    if(!node||!path)throw Error()
    assertLive(n)
    let child:CoreInstance|undefined
    const exited=()=>{
      if(child&&worker===child){
        worker=undefined;failed=true;message='内核已退出，未切回直连。请检查节点并重新应用。'
        void child.close().catch(()=>{})
        void opts.reset(!!conf.system).catch(()=>{})
        schedule(5000)
      }
    }
    child=await (opts.start??startCore)(path,opts.dir,node,stop,exited)
    if(c.tun){
      try{child=await attachTun(path,opts.dir,child,stop,exited)}catch{await child.close();throw Error()}
    }
    if(stop.aborted||signal.aborted||n!==epoch||!child.healthy()){await child.close();throw Error()}
    return child
  }
  async function resolve(){
    if(signal.aborted||damaged)throw Error()
    if(conf.mode!=='mihomo'||worker?.healthy())return route(conf,worker)
    if(busy)throw Error()
    watching=true
    if(!starting)starting=spawn(conf).then(c=>{
      worker=c;failed=false;message=''
      return c
    }).catch(()=>{failed=true;message='内核未能启动，请检查安装状态和所选节点。';throw Error()}).finally(()=>{starting=undefined;schedule()})
    return route(conf,await starting)
  }
  async function view(checks?:VpnCheck[]):Promise<VpnView>{
    const binary=coreSupported()||opts.verify?await (cached??=verify(opts.dir)):undefined
    const core=binary?'installed':coreSupported()||opts.verify?'missing':'unsupported'
    return {
      version:conf.version,mode:conf.mode,core,coreVersion,
      phase:installing?'installing':starting?'starting':failed||damaged?'failed':worker?.healthy()?'running':'idle',
      message:damaged?'配置文件异常，已阻止网页生图连接。请清除配置后重新设置。':message,
      custom:!!conf.proxy,inherited:!!opts.inherit(),subscription:!!conf.subscription,selected:conf.selected,
      auto:!!conf.auto,tun:!!conf.tun,system:!!conf.system,tunReason:tunReason(),systemReason:'',measuring:!!measuring,
      skipped:conf.skipped,nodes:conf.nodes.map((n,i)=>({name:String(n.name),type:String(n.type),...(results[i]?{ms:results[i]}:{})})),checks,
    }
  }
  async function save(next:Config,replace:boolean,child?:CoreInstance){
    const n=epoch
    // 先释放已有浏览器隧道，确保切换后不会继续走旧节点。
    if(replace)await opts.reset(!!conf.system||!!next.system)
    assertLive(n)
    if(child&&!child.healthy())throw Error()
    const updated={...next,version:randomUUID()}
    store.save(updated)
    conf=updated;failed=false;damaged=false;message=''
    results=updated.times?.slice()??[]
    misses=0;cursor=0
    if(replace){
      const old=worker;worker=child
      watching=!!child
      schedule()
      if(old!==worker)await old?.close().catch(()=>{})
    }
  }
  // 用户主动测整批。只启动有限数量的短期核心，不触碰正在使用的浏览器。
  function measure(path:string,first:number){
    const snapshot=conf,n=epoch,task=new AbortController()
    measuring=task
    const stop=AbortSignal.any([signal,task.signal])
    const scores:number[]=Array(snapshot.nodes.length).fill(0)
    results=scores
    const order=[first,...snapshot.nodes.map((_,i)=>i).filter(i=>i!==first)]
    const valid=()=>!stop.aborted&&n===epoch&&snapshot===conf
    async function run(){
      while(valid()){
        const index=order.shift()
        if(index===undefined)return
        let instance:CoreInstance|undefined
        try{
          instance=await spawn({...snapshot,selected:index,tun:false},stop,path)
          scores[index]=await probe(instance.proxy,stop)??-1
        }catch{scores[index]=-1}
        finally{await instance?.close().catch(()=>{})}
      }
    }
    void Promise.all([run(),run(),run()]).then(()=>{
      if(!valid())return
      const updated={...snapshot,times:scores,measuredAt:Date.now()}
      store.save(updated);conf=updated
      message='节点测速完成，'+scores.filter(ms=>ms>0).length+' / '+scores.length+' 个可用。'
    }).catch(()=>{if(valid())message='测速结果未能保存。'}).finally(()=>{
      if(measuring===task)measuring=undefined
    })
  }

  // 连续两次失败才切换。优先复查近期低延迟节点，每轮最多再试三个，全部失败则保留原配置。
  function schedule(delay=opts.intervalMs??120000){
    clearTimeout(timer)
    if(!watching||!conf.auto||signal.aborted||conf.mode!=='mihomo')return
    timer=setTimeout(()=>{void monitor()},delay)
    timer.unref()
  }
  async function monitor(){
    if(checking||busy||measuring||starting||installing){schedule(15000);return}
    checking=true
    const snapshot=conf,n=epoch
    const valid=()=>snapshot===conf&&n===epoch&&watching&&!signal.aborted&&!busy&&!measuring&&!starting
    let delay=opts.intervalMs??120000
    try{
      if(!valid())return
      const latency=worker?.healthy()?await probe(worker.proxy,signal):undefined
      if(!valid())return
      if(latency){
        misses=0;cursor=0;results[snapshot.selected]=latency
        return
      }
      results[snapshot.selected]=-1
      if(++misses<2){delay=opts.intervalMs??15000;return}
      const order=snapshot.nodes.map((_,i)=>i).filter(i=>i!==snapshot.selected)
      const score=(i:number)=>results[i]===-1?Infinity:results[i]||60001
      order.sort((a,b)=>score(a)-score(b))
      for(let j=0;j<Math.min(3,order.length)&&valid();j++){
        const selected=order[cursor++%order.length]!
        const next={...snapshot,selected}
        let candidate:CoreInstance|undefined
        try{
          candidate=await spawn(next)
          const ms=await probe(candidate.proxy,signal)
          if(!valid())return
          if(!ms)continue
          busy=true
          try{
            await save(next,true,candidate)
            candidate=undefined
            results[selected]=ms
            message='原节点连续检测失败，已切换到可用节点。'
          }finally{busy=false}
          return
        }catch{/* 继续检查备选，不打印节点详情 */}
        finally{await candidate?.close().catch(()=>{})}
      }
      if(valid())message='暂未找到可用的替代节点，保留当前设置。'
    }catch{/* 定时检查不影响正在运行的请求 */}
    finally{checking=false;schedule(delay)}
  }
  async function handle(q:Record<string,unknown>):Promise<VpnView|{reason:string}>{
    if(signal.aborted)return fail('网络设置已关闭。')
    if(q.op==='view')return view()
    if(q.version!==conf.version)return fail('网络设置已经更新，请重新读取。')
    if(busy||installing||starting||measuring&&q.op!=='clear')return fail('网络操作进行中，请稍候。')
    if(damaged&&q.op!=='clear')return fail('网络设置损坏，请先清除。')
    busy=true
    const n=epoch
    let temporary:CoreInstance|undefined
    try{
      if(q.op==='install'){
        if(!coreSupported())return fail('此平台请使用手动代理。')
        store.secure(true)
        installing=true;failed=false;message='正在校验并安装官方内核。'
        void installCore(opts.dir,signal).then(path=>{
          cached=Promise.resolve(path);message='内核已通过校验。'
        }).catch(()=>{cached=undefined;failed=true;message='安装未完成，请检查 GitHub 连接及写入权限。'}).finally(()=>{installing=false})
        return await view()
      }
      if(q.op==='clear'&&q.confirm===true){
        measuring?.abort()
        await save(empty(),true)
        return await view()
      }
      if(q.op==='measure'){
        if(!conf.nodes.length)return fail('请先导入节点。')
        const path=await verify(opts.dir)
        if(!path)return fail('请先安装内核。')
        assertLive(n)
        measure(path,typeof q.selected==='number'&&Number.isInteger(q.selected)&&conf.nodes[q.selected]?q.selected:conf.selected)
        return await view()
      }
      if(q.op==='import'||q.op==='refresh'){
        const replace=conf.mode==='mihomo'
        if(replace&&q.op==='import'&&q.confirm!==true)return fail('请确认替换当前使用的订阅。')
        const refresh=q.op==='refresh'
        const source=refresh?'url':q.source
        const input=refresh?conf.subscription:q.value
        if(typeof input!=='string'||!input.trim()||(source!=='url'&&source!=='file'))return fail('请选择配置文件或填写订阅地址。')
        const subscription=source==='url'?input.trim():''
        if(subscription.length>2048)return fail('订阅地址过长。')
        let text=input
        if(subscription){
          try{text=await (opts.load??fetchClash)(subscription,signal)}catch{return fail('订阅读取失败，请检查 HTTPS 订阅地址或改用配置文件。')}
        }
        let parsed
        try{parsed=parseClash(text)}catch{return fail('请导入包含 proxies 列表的 Clash YAML 或 JSON 文件，不超过 1 MiB。')}
        const {nodes,skipped}=parsed
        const normalized=JSON.stringify({proxies:nodes})
        if(!nodes.length||Buffer.byteLength(normalized)>1024*1024)
          return fail('没有可导入的节点或配置过大。请提供含实际节点的 Clash 配置。')
        // 确认规范化后的节点仍能从持久化文件读取，避免导入成功后重启才报错。
        try{if(parseClash(normalized).skipped)throw Error()}catch{return fail('节点配置无法保存，请减少节点或简化配置。')}
        assertLive(n)
        const prev=conf.nodes[conf.selected]
        const selected=prev?Math.max(0,nodes.findIndex(t=>t.name===prev.name&&t.type===prev.type)):0
        const next={...conf,subscription,nodes,selected,skipped,times:undefined,measuredAt:undefined}
        if(replace){
          temporary=await spawn(next)
          if(!await probe(temporary.proxy,signal))return fail('新节点未通过检测，保留原订阅和连接。')
        }
        await save(next,replace,temporary)
        temporary=undefined
        message='已导入 '+nodes.length+' 个节点。'+(replace?'当前连接已更新。':'请选择节点并测试。')
        return await view()
      }
      if((q.op!=='test'&&q.op!=='apply')||!mode(q.mode))return fail('请核对网络模式。')
      const next={...conf,mode:q.mode,auto:false,system:false,tun:false}
      if(next.mode==='custom'){
        try{next.proxy=address(q.proxy??conf.proxy)}catch{return fail('请填写 HTTP 或 HTTPS 代理地址和端口。')}
      }
      let candidate:CoreInstance|undefined
      if(next.mode==='mihomo'){
        if(typeof q.selected!=='number'||!Number.isInteger(q.selected)||!conf.nodes[q.selected])return fail('请先导入并选择节点。')
        next.selected=q.selected
        next.auto=q.auto===true;next.system=q.system===true
        next.tun=q.tun===true
        if(next.tun&&tunReason())return fail(tunReason())
        if(q.op==='apply'&&q.confirm!==true&&((next.tun&&!conf.tun)||(next.system&&!conf.system)))return fail('请确认修改插件的网络范围。')
        if(worker?.healthy()&&conf.selected===next.selected&&!!conf.tun===next.tun)candidate=worker
        else{
          try{temporary=await spawn(next);candidate=temporary}catch{return fail(next.tun?'隔离 TUN 启动失败，请检查独立网络空间支持。原配置保持不变。':'内核未能启动，请核对安装状态和节点。原设置未更改。')}
        }
      }
      assertLive(n)
      if(q.op==='test'){
        const checks=await (opts.test??checkVpn)(route(next,candidate),signal)
        assertLive(n)
        return await view(checks)
      }
      await save(next,true,candidate)
      temporary=undefined
      return await view()
    }catch{return fail('操作未完成，请检查宿主机权限和当前配置。')}
    finally{
      await temporary?.close().catch(()=>{})
      busy=false
    }
  }
  return {handle,resolve,configured:()=>conf.mode==='inherit'?!!opts.inherit():conf.mode!=='direct',
    systemProxy:async(fallback:string)=>{if(damaged)throw Error('网络配置异常');return conf.system?resolve():fallback},
    stop(){if(!conf.system)clearWorker()},dispose(){controller.abort();clearWorker()}}
}
