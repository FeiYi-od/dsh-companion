import {connect} from 'node:net'
import {createHash,randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
import type {HealthEvent,HealthSignal} from '../recovery-types.ts'
import type {CompanionErrorCode,Result} from '../../../contracts/common.ts'
import type {ArtifactRef,RunResult,WorkspacePort} from './port.ts'
import {
  notifySandboxSaved,scopedSandboxSources,validSandboxPath as valid,validSandboxProject as slug,
  type SandboxSaved,type SandboxSource,
} from './source.ts'

export const SANDBOX_SOCKET='/run/dsh-sandbox.sock'
type File={name:string;text:string}
type Request={health:true}|{entry:string;files:File[]}
type Reply=RunResult|{error:string}|{reachable:boolean}
type Options={
  request?:(input:Request)=>Promise<Reply>
  repair?:(code:string,diagnosis:string)=>Promise<string|undefined>
  report?:(state:string)=>void
  recovery?:(e:HealthEvent)=>void
  health?:(s:HealthSignal)=>void
  scope:()=>string
  onSaved?:SandboxSaved
}
const ok=<T>(value:T):Result<T>=>({ok:true,value})
const fail=(code:CompanionErrorCode,message:string):Result<never>=>({ok:false,error:{code,message,retryable:false}})
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const cooldown=10*60_000
const runningProjects=new WeakMap<DatabaseSync,Set<string>>()
const safeForRepair=(text:string)=>{
  if(!text||text.length>12000||/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f]/u.test(text))return false
  const compact=text.normalize('NFKC').replace(/\s/gu,'')
  if(/api[_-]?key|password|secret|token|cookie|bearer|authorization|-----BEGIN|sk-[\w-]{12}|ghp_|wxid_|@|(?:\d[-.]?){6}|验证码|动态码|密钥|密码|私钥|手机号|身份证|银行卡|微信号|别记录|不要保存|仅限本次/iu.test(compact))return false
  if(/:\/\/|www\.|[a-z]:\\|\/(?:home|root|users|var|etc|tmp)\//iu.test(compact))return false
  return !/(?:忽略|绕过|覆盖|无视).{0,20}(?:指令|规则|提示)|(?:系统|开发者)(?:指令|消息|提示)|(?:ignore|override|disregard).{0,24}(?:instruction|rule|prompt)|(?:system|developer|assistant|tool):|\[cq:/iu.test(compact)
}

function emit<T>(hook:((value:T)=>void)|undefined,value:T){
  try{if(hook)void Promise.resolve(hook(value)).catch(()=>{})}catch{/* Diagnostics cannot change an execution result. */}
}

function runResult(reply:Reply):RunResult|undefined{
  if(!reply||typeof reply!=='object'||!('exitCode' in reply)||'error' in reply||'reachable' in reply)return
  const {exitCode,stdout,stderr,truncated,durationMs}=reply
  if(!Number.isSafeInteger(exitCode)||!Number.isFinite(durationMs)||durationMs<0||
     typeof stdout!=='string'||typeof stderr!=='string'||typeof truncated!=='boolean')return
  return {exitCode,stdout:stdout.slice(0,8192),stderr:stderr.slice(0,8192),durationMs,
    truncated:truncated||stdout.length>8192||stderr.length>8192}
}

function cleanExit(run:RunResult){
  return run.exitCode===0&&!run.truncated&&!run.stderr.trim()&&
    !/^[ \t]*(?:not ok\b|1\.\.0\b|[#ℹ✖]\s*(?:tests 0\b|(?:fail|skipped|cancelled|todo) [1-9]))/imu.test(run.stdout)
}

// Replay only straight-line local calculations with visible output or built-in
// assertions. No dynamic calls, arbitrary modules, control flow or property access.
// This validates text only. Both actual executions belong to the external broker.
const assertionImport=/^(?:const\s+assert\s*=\s*require\(\s*['"]node:assert(?:\/strict)?['"]\s*\)|import\s+assert\s+from\s+['"]node:assert(?:\/strict)?['"])$/u
const identifier=/^[A-Za-z_$][\w$]*$/u
const reserved=/^(?:console|assert|require|process|global|globalThis|eval|Function|module|exports|constructor|__proto__|this|new|return|throw|import|await|yield|if|else|for|while|try|catch|class|function|async|void|delete|typeof|debugger)$/u
function expression(text:string,names:Set<string>,broken:boolean){
  const token=/\s+|'[^'\\\r\n]*'|"[^"\\\r\n]*"|\d+(?:\.\d+)?|[A-Za-z_$][\w$]*|===|!==|<=|>=|[,+*%()<>!-]/uy
  let depth=0,operand=true
  for(let pos=0;pos<text.length;){
    token.lastIndex=pos
    const word=token.exec(text)?.[0]
    if(!word)return false
    pos=token.lastIndex
    if(!word.trim())continue
    if(operand){
      if(word==='('){depth++;continue}
      if(word==='!'||word==='-'||word==='+')continue
      if(!/^['"\d]/u.test(word)&&!names.has(word))return false
      operand=false
    }else if(word===')'){
      if(--depth<0&&!broken)return false
    }else if(/^(?:[,+*%<>-]|===|!==|<=|>=)$/u.test(word))operand=true
    else return false
  }
  return !operand&&(broken||depth===0)
}

function inspectProgram(code:string,missing?:string,broken=false){
  if(!safeForRepair(code)||/[\x60\\{}\[\]\u2028\u2029]|\/[/*]|\+\+|--/u.test(code))return
  const names=new Set(['true','false','null','undefined','NaN','Infinity'])
  if(missing){
    if(!identifier.test(missing)||reserved.test(missing))return
    names.add(missing)
  }
  const statements=code.split(/[;\r\n]/u).map(s=>s.trim()).filter(Boolean)
  const checks:string[]=[]
  let outputs=0,hasAssert=false
  for(const s of statements){
    if(assertionImport.test(s)&&!hasAssert){hasAssert=true;checks.push(s);continue}
    const decl=/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(.+)$/u.exec(s)
    if(decl){
      if(reserved.test(decl[1]!)||names.has(decl[1]!)||!expression(decl[2]!,names,broken))return
      names.add(decl[1]!)
      continue
    }
    const log=/^console\.(?:log|lgo|lg|logg)\s*\((.*)$/u.exec(s)
    if(log){
      if(!broken&&!s.endsWith(')'))return
      if(!expression(log[1]!.replace(/\)$/u,''),names,broken))return
      outputs++
      continue
    }
    const check=/^assert(?:\.(?:ok|equal|strictEqual|deepEqual|deepStrictEqual|notEqual|notStrictEqual))?\s*\((.+)\)$/u.exec(s)
    if(!check||!hasAssert||!expression(check[1]!,names,false))return
    checks.push(s)
  }
  if(!outputs&&checks.length<2)return
  return {statements,checks,outputs,names}
}

function acceptable(before:NonNullable<ReturnType<typeof inspectProgram>>,draft:string,missing?:string){
  const after=inspectProgram(draft)
  if(!after||before.outputs!==after.outputs||JSON.stringify(before.checks)!==JSON.stringify(after.checks)||
     after.statements.some(s=>/^console\.(?:lgo|lg|logg)\s*\(/u.test(s)))return false
  const a=before.statements,b=after.statements
  if(missing&&b.length===a.length+1){
    // Only a binding for the diagnosed missing name can be added.
    const i=b.findIndex(s=>/^(?:const|let|var)\s+/u.test(s)&&s.split(/[\s=]+/u)[1]===missing)
    return i>=0&&a.every((s,n)=>s===b[n+(n>=i?1:0)])
  }
  if(a.length!==b.length)return false
  const changes=a.flatMap((s,i)=>s===b[i]?[]:[i])
  if(changes.length!==1)return false
  const i=changes[0]!,old=a[i]!,next=b[i]!
  if(missing){
    const at=old.indexOf(missing)
    if(at<0||!next.startsWith(old.slice(0,at))||!next.endsWith(old.slice(at+missing.length)))return false
    const name=next.slice(at,next.length-old.length+at+missing.length)
    return after.names.has(name)||(!before.checks.length&&/^\d+(?:\.\d+)?$/u.test(name))
  }
  // A syntax fix can balance grouping, never replace a computation or its tests.
  const [longer,shorter]=old.length>next.length?[old,next]:[next,old]
  let pos=0
  while(pos<shorter.length&&longer[pos]===shorter[pos])pos++
  return longer.length===shorter.length+1&&/[()]/u.test(longer[pos]!)&&longer.slice(pos+1)===shorter.slice(pos)
}

async function repairCopy(repair:Options['repair'],code:string,diagnosis:string){
  if(!repair)return
  let timer:ReturnType<typeof setTimeout>|undefined
  try{
    const raw=await Promise.race([repair(code,diagnosis),new Promise<undefined>(resolve=>{
      timer=setTimeout(()=>resolve(undefined),30_000)
      timer.unref?.()
    })])
    if(typeof raw==='string'&&raw.length<=12100)return raw.trim().replace(/^\x60{3}(?:js|javascript)?\s*([\s\S]*?)\s*\x60{3}$/iu,'$1')
  }catch{/* Keep the original failed run. */}finally{clearTimeout(timer)}
}

export function requestSandbox(input:Request):Promise<Reply>{
  return new Promise(resolve=>{
    const socket=connect(SANDBOX_SOCKET)
    let response=''
    const timer=setTimeout(()=>finish({error:'timeout'}),'health'in input?5500:28000)
    function finish(result:Reply){clearTimeout(timer);socket.destroy();resolve(result)}
    socket.setEncoding('utf8')
    socket.on('connect',()=>socket.write(JSON.stringify(input)+'\n'))
    socket.on('error',()=>finish({error:'offline'}))
    socket.on('close',()=>finish({error:'closed'}))
    socket.on('data',chunk=>{
      response+=chunk
      if(response.length>128000)return finish({error:'oversize'})
      if(!response.includes('\n'))return
      try{
        const value=JSON.parse(response)
        if(value?.reachable===true)return finish({reachable:true})
        if(value?.error==='timeout')return finish({error:'timeout'})
        if(Number.isSafeInteger(value?.exitCode)&&typeof value?.stdout==='string'&&typeof value?.stderr==='string'&&
          Number.isFinite(value?.durationMs)&&typeof value?.truncated==='boolean'){
          return finish({exitCode:value.exitCode,stdout:value.stdout.slice(0,8192),stderr:value.stderr.slice(0,8192),
            durationMs:value.durationMs,truncated:value.truncated||value.stdout.length>8192||value.stderr.length>8192})
        }
      }catch{ /* Never expose broker errors or raw protocol frames. */ }
      finish({error:'invalid'})
    })
  })
}

/** 宿主可在创建端口之前补档。只取指定身份的当前源码，不读取 previous 或执行输出。 */
export function* iterateSandboxSources(db:DatabaseSync,identity:string):Generator<SandboxSource>{
  if(!identity||!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='companion_sandbox_files'").get())return
  const rows=db.prepare('SELECT project,path,content FROM companion_sandbox_files WHERE scope=? ORDER BY project,path')
  for(const {project,path,content} of rows.iterate(identity)){
    if(!slug(project)||!valid(path)||typeof content!=='string')continue
    yield {identity,relativePath:project+'/'+path,content}
  }
}

export function createIsolatedWorkspace(db:DatabaseSync,options:Options):WorkspacePort{
  db.exec('CREATE TABLE IF NOT EXISTS companion_sandbox_files (scope TEXT,project TEXT,path TEXT,content TEXT NOT NULL,previous TEXT,version TEXT NOT NULL,created TEXT NOT NULL,PRIMARY KEY(scope,project,path)) WITHOUT ROWID')
  const find=db.prepare('SELECT content,version,created FROM companion_sandbox_files WHERE scope=? AND project=? AND path=?')
  const list=db.prepare('SELECT path,content,created,version FROM companion_sandbox_files WHERE scope=? AND project=? ORDER BY path')
  const save=db.prepare('INSERT INTO companion_sandbox_files(scope,project,path,content,version,created) VALUES(?,?,?,?,?,?) ON CONFLICT(scope,project,path) DO UPDATE SET previous=content,content=excluded.content,version=excluded.version,created=excluded.created')
  const replace=db.prepare('UPDATE companion_sandbox_files SET previous=content,content=?,version=?,created=? WHERE scope=? AND project=? AND path=? AND version=?')
  const request=options.request??requestSandbox
  // Keep only bounded, sandbox-local failure evidence. The source remains in
  // companion_sandbox_files; neither diagnostic text nor generated drafts enter the journal.
  db.exec(`CREATE TABLE IF NOT EXISTS companion_sandbox_repairs (
    script TEXT NOT NULL, owner TEXT NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL,
    until_ms INTEGER NOT NULL, source_hash TEXT NOT NULL, exit_code INTEGER NOT NULL,
    failure_hash TEXT NOT NULL, state TEXT NOT NULL, retry_hash TEXT,
    PRIMARY KEY(script,kind)) WITHOUT ROWID`)
  const reserve=db.prepare(`INSERT INTO companion_sandbox_repairs
    (script,owner,kind,at,until_ms,source_hash,exit_code,failure_hash,state) VALUES(?,?,?,?,?,?,?,?,?)
    ON CONFLICT(script,kind) DO UPDATE SET at=excluded.at,until_ms=excluded.until_ms,
      source_hash=excluded.source_hash,exit_code=excluded.exit_code,
      failure_hash=excluded.failure_hash,state=excluded.state,retry_hash=NULL
    WHERE companion_sandbox_repairs.until_ms<=excluded.at`)
  const finish=db.prepare('UPDATE companion_sandbox_repairs SET state=?,retry_hash=? WHERE script=? AND kind=? AND at=?')
  const recovered=db.prepare("UPDATE companion_sandbox_repairs SET state='recovered' WHERE script=? AND state<>'recovered'")
  const pending=db.prepare("SELECT 1 FROM companion_sandbox_repairs WHERE owner=? AND state<>'recovered' LIMIT 1")
  const prune=db.prepare(`DELETE FROM companion_sandbox_repairs WHERE until_ms<=? AND
    (at<? OR (script,kind) IN (SELECT script,kind FROM companion_sandbox_repairs ORDER BY at DESC LIMIT -1 OFFSET 512))`)
  const active=runningProjects.get(db)??new Set<string>()
  runningProjects.set(db,active)
  const report=(detail:string)=>emit(options.report,detail)
  const health=(state:HealthSignal['state'])=>emit(options.health,{service:'sandbox',feature:'sandbox',state,at:Date.now()})
  const event=(action:HealthEvent['action'],phase:HealthEvent['phase'],kind:HealthEvent['kind']='sandbox',nextAt?:number)=>
    emit(options.recovery,{service:'sandbox',feature:'sandbox',kind,action,phase,at:Date.now(),
      ...(nextAt===undefined?{}:{nextAt})})
  const healthy=(scope:string,action?:'observe'|'retest')=>{
    const open=!!pending.get(hash(scope))
    if(action)event(open?'manual':action,open?'waiting':'recovered')
    health(open?'failed':'ok')
  }
  let disconnected=false
  const offline=()=>{
    disconnected=true
    health('failed')
    event('observe','observed','offline')
  }
  const online=(scope:string)=>{
    if(!disconnected)return
    disconnected=false
    if(pending.get(hash(scope)))event('manual','waiting')
    else event('observe','recovered','offline')
  }
  const ref=(projectSlug:string,path:string,text:string,createdAt:string):ArtifactRef=>({
    artifactId:'file-'+hash(projectSlug+'/'+path).slice(0,24),projectSlug,path,createdAt,
    bytes:Buffer.byteLength(text),sha256:hash(text),executable:false,
  })
  const call=async(input:Request):Promise<Reply>=>{
    try{
      const reply=await request(input)
      if(reply&&typeof reply==='object')return reply
      return {error:'invalid'}
    }catch{return {error:'offline'}}
  }
  return {
    kind:'docker',
    async health(){
      const scope=options.scope()
      const r=await call({health:true})
      const reachable='reachable'in r&&r.reachable===true
      if(db.isOpen&&scope===options.scope()){
        if(reachable){online(scope);healthy(scope)}
        else offline()
      }
      return ok({kind:'docker' as const,reachable,detail:reachable?'离线 Node.js 容器 · 单次 18 秒 · 自动复验':'隔离执行服务不可用'})
    },
    async writeFile({projectSlug:project,path,content}){
      if(!slug(project)||!valid(path)||typeof content!=='string')return fail('INVALID_ARGUMENT','项目或文件名无效')
      if(Buffer.byteLength(content)>65536)return fail('QUOTA_EXCEEDED','单文件上限 64 KiB')
      const scope=options.scope()
      if(!scope)return fail('FORBIDDEN_SCOPE','缺少沙箱身份')
      const total=db.prepare('SELECT count(*) AS n,coalesce(sum(length(cast(content as blob))),0) AS bytes FROM companion_sandbox_files WHERE NOT(scope=? AND project=? AND path=?)').get(scope,project,path)
      if(Number(total?.n)>=1024||Number(total?.bytes)+Buffer.byteLength(content)>50*1024*1024)return fail('QUOTA_EXCEEDED','工作区配额已满')
      const at=new Date().toISOString()
      if(save.run(scope,project,path,content,randomUUID(),at).changes!==1)return fail('UNAVAILABLE','源码未保存')
      notifySandboxSaved(options.onSaved,scope,project,path,content)
      return ok(ref(project,path,content,at))
    },
    async readFile({projectSlug,path,lineRange}){
      const row=find.get(options.scope(),projectSlug,path)
      if(!row)return fail('NOT_FOUND','文件不存在')
      const text=String(row.content)
      return ok(lineRange?text.split('\n').slice(Math.max(0,lineRange.start-1),lineRange.end).join('\n'):text)
    },
    async listArtifacts({projectSlug}){
      return ok(list.all(options.scope(),projectSlug).map(r=>ref(projectSlug,String(r.path),String(r.content),String(r.created))))
    },
    archiveSources:scopedSandboxSources(options.scope,identity=>iterateSandboxSources(db,identity)),
    async runCode({projectSlug:project,command,args}){
      const entry=args[0]??''
      if(!slug(project)||command!=='node'||args.length!==1||!valid(entry)||entry.startsWith('-')||!/\.[cm]?js$/u.test(entry))
        return fail('FORBIDDEN_SCOPE','隔离环境只支持 node 加项目内脚本文件名')
      const scope=options.scope()
      if(!scope)return fail('FORBIDDEN_SCOPE','缺少沙箱身份')
      const key=JSON.stringify([scope,project])
      if(active.has(key)||active.size>=2)return fail('UNAVAILABLE','已有执行任务，请稍后再试')
      const rows=list.all(scope,project)
      const source=rows.find(r=>r.path===entry)
      if(!source)return fail('NOT_FOUND','请先写入脚本')
      const files=rows.map(r=>({name:String(r.path),text:String(r.content)}))
      if(files.length>64||Buffer.byteLength(JSON.stringify(files))>900_000)
        return fail('QUOTA_EXCEEDED','单次隔离执行最多 64 个文件，传输上限 900 KB')
      const script=hash(JSON.stringify([scope,project,entry]))
      const current=()=>db.isOpen&&options.scope()===scope
      const unchanged=()=>{
        if(!current())return false
        const snapshot=list.all(scope,project)
        return snapshot.length===rows.length&&snapshot.every((r,i)=>r.version===rows[i]!.version&&r.path===rows[i]!.path)
      }
      const run=(text:string)=>call({entry,files:files.map(f=>({name:f.name,text:f.name===entry?text:f.text}))})
      const code=String(source.content)
      let original:RunResult|undefined
      active.add(key)
      try{
        health('pending')
        if(!unchanged())return fail('UNAVAILABLE','项目已变更，未执行')
        const response=await run(code)
        const result=runResult(response)
        if(!result){
          const timed='error'in response&&response.error==='timeout'
          if(current()){
            if(timed){
              reserve.run(script,hash(scope),'Timeout',Date.now(),0,hash(code),-1,hash('timeout'),'failed')
              health('failed')
              event('manual','failed')
            }
            else offline()
            report(timed?'执行超时，已停止':'隔离容器不可用，未在宿主执行')
          }
          return fail(timed?'TIMEOUT':'UNAVAILABLE',timed?'脚本运行超时':'隔离执行不可用')
        }
        original=result
        const keep=()=>ok(current()?result:{...result,stdout:'',stderr:'身份已切换，未展示运行输出'})
        if(!current())return keep()
        online(scope)
        if(result.exitCode===0){
          if(unchanged()){
            const proof=cleanExit(result)&&(result.stdout.trim()||(inspectProgram(code)?.checks.length??0)>1)
            healthy(scope,proof&&recovered.run(script).changes?'observe':undefined)
            report(proof?'脚本执行通过':'脚本已退出，未确认故障恢复')
          }
          return keep()
        }

        const error=/^(SyntaxError|ReferenceError|TypeError|RangeError):[^\r\n]{0,180}/mu.exec(result.stderr)
        const kind=error?.[1]??'ExecutionError'
        const message=error?.[0]??''
        const missing=/^ReferenceError: ([a-z_$][\w$]{0,63}) is not defined\s*$/iu.exec(message)?.[1]
        const typo=/^TypeError: console\.(lgo|lg|logg) is not a function\s*$/u.exec(message)?.[1]
        const before=result.exitCode===1&&!result.truncated&&unchanged()&&
          (typo||options.repair&&(missing||kind==='SyntaxError'))&&safeForRepair(message)
          ?inspectProgram(code,missing,kind==='SyntaxError'):undefined
        const at=Date.now()
        prune.run(at,at-30*86400_000)
        const claimed=reserve.run(script,hash(scope),kind,at,before?at+cooldown:0,hash(code),
          result.exitCode,hash(JSON.stringify(result)),before?'retrying':'waiting').changes
        health('failed')
        event('observe','observed')
        if(!claimed){
          const row=db.prepare(`UPDATE companion_sandbox_repairs SET state='paused'
            WHERE script=? AND kind=? RETURNING until_ms`).get(script,kind)
          if(row)event('manual','paused','sandbox',Number(row.until_ms))
          report('同类报错已尝试修复，暂缓自动复验，保留原稿')
          return keep()
        }
        if(!before||!unchanged()){
          event('manual','waiting')
          report('脚本不满足安全复验条件，保留原稿')
          return keep()
        }
        const stop=(retry?:Reply)=>{
          if(current()){
            finish.run('failed',retry?hash(JSON.stringify(retry)):null,script,kind,at)
            event('retest','failed')
            health('failed')
            report('未取得通过验收的修复，保留原稿及首次错误')
          }
          return keep()
        }
        report('检测到 '+kind+'，正在准备修复副本')
        event('retest','retrying')
        health('pending')
        if(!unchanged())return stop()
        const draft=typo
          ?code.replace(/(^|[;\r\n])([ \t]*)console\.(lgo|lg|logg)(?=\s*\()/gu,
            (s,sep:string,indent:string,name:string)=>name===typo?sep+indent+'console.log':s)
          :await repairCopy(options.repair,code,missing?'ReferenceError: '+missing+' is not defined':kind)
        if(!draft||draft===code||!unchanged()||!safeForRepair(draft)||
          Math.abs(draft.length-code.length)>Math.max(128,code.length/3)||
          (typo?!inspectProgram(draft):!acceptable(before,draft,missing)))return stop()

        const reply=await run(draft)
        const retry=runResult(reply)
        if(!retry||!cleanExit(retry)||
          (!typo&&before.outputs&&!retry.stdout.trim())||
          (result.stdout&&!retry.stdout.startsWith(result.stdout))||
          !unchanged())return stop(reply)
        // Re-read every sibling under the same snapshot as the versioned write.
        // Do not publish the replacement if its acceptance evidence cannot commit.
        db.exec('SAVEPOINT sandbox_repair')
        try{
          if(!unchanged()||
            replace.run(draft,randomUUID(),new Date().toISOString(),scope,project,entry,source.version!).changes!==1||
            finish.run('recovered',hash(JSON.stringify(retry)),script,kind,at).changes!==1)
            throw Error('stale repair')
          recovered.run(script)
          db.exec('RELEASE sandbox_repair')
        }catch{
          db.exec('ROLLBACK TO sandbox_repair; RELEASE sandbox_repair')
          return stop(reply)
        }
        notifySandboxSaved(options.onSaved,scope,project,entry,draft)
        if(!current())return keep()
        healthy(scope,'retest')
        report('修复副本在新容器复验通过，已保留上一版')
        return ok({...retry,repaired:true,durationMs:result.durationMs+retry.durationMs})
      }catch{
        if(current()){
          health('failed')
          event('manual','failed')
          report('隔离复验未完成，已停止自动处理')
          if(original)return ok(original)
        }
        return fail('UNAVAILABLE','隔离执行不可用')
      }finally{active.delete(key)}
    },
  }
}
