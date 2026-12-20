import {connect} from 'node:net'
import {createHash,randomUUID} from 'node:crypto'
import type {DatabaseSync} from 'node:sqlite'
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
  scope:()=>string
  onSaved?:SandboxSaved
}
const ok=<T>(value:T):Result<T>=>({ok:true,value})
const fail=(code:CompanionErrorCode,message:string):Result<never>=>({ok:false,error:{code,message,retryable:false}})
const hash=(text:string)=>createHash('sha256').update(text).digest('hex')
const safeForRepair=(text:string)=>text.length<=12000&&!/(?:api[_-]?key|password|secret|token|cookie|bearer\s|authorization:|-----BEGIN |https?:\/\/|sk-[a-z0-9]{12})/iu.test(text)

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
            durationMs:value.durationMs,truncated:value.truncated})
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
  const active=new Set<string>()
  const attempted=new Map<string,number>()
  const ref=(projectSlug:string,path:string,text:string,createdAt:string):ArtifactRef=>({
    artifactId:'file-'+hash(projectSlug+'/'+path).slice(0,24),projectSlug,path,createdAt,
    bytes:Buffer.byteLength(text),sha256:hash(text),executable:false,
  })
  const report=(detail:string)=>options.report?.(detail)
  const call=async(input:Request)=>{try{return await request(input)}catch{return {error:'offline'}}}
  return {
    kind:'docker',
    async health(){
      const r=await call({health:true})
      const reachable='reachable'in r&&r.reachable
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
      const key=JSON.stringify([scope,project])
      if(active.has(key)||active.size>=2)return fail('UNAVAILABLE','已有执行任务，请稍后再试')
      const rows=list.all(scope,project)
      const source=rows.find(r=>r.path===entry)
      if(!source)return fail('NOT_FOUND','请先写入脚本')
      const files=rows.map(r=>({name:String(r.path),text:String(r.content)}))
      if(files.length>64||Buffer.byteLength(JSON.stringify(files))>900_000)
        return fail('QUOTA_EXCEEDED','单次隔离执行最多 64 个文件，传输上限 900 KB')
      active.add(key)
      try{
        const result=await call({entry,files})
        if(!('exitCode'in result)){
          const timed='error'in result&&result.error==='timeout'
          report(timed?'执行超时，已停止':'隔离容器不可用，未在宿主执行')
          return fail(timed?'TIMEOUT':'UNAVAILABLE',timed?'脚本运行超时':'隔离执行不可用')
        }
        if(result.exitCode===0){report('脚本执行通过');return ok(result)}
        const error=/\b(SyntaxError|ReferenceError|TypeError|RangeError):[^\r\n]{0,180}/u.exec(result.stderr)?.[0]
        const code=String(source.content)
        const fingerprint=hash(key+source.version)
        for(const [id,until]of attempted)if(until<Date.now())attempted.delete(id)
        if(!error||result.exitCode!==1||result.truncated||attempted.has(fingerprint)||!safeForRepair(code+error)||scope!==options.scope()){
          report('执行失败，保留原稿');return ok(result)
        }
        attempted.set(fingerprint,Date.now()+600_000)
        report('检测到 '+error.split(':')[0]+'，正在准备修复副本')
        const typo=/^TypeError: console\.(?:lgo|lg|logg) is not a function/u.test(error)
        let draft=typo?code.replace(/\bconsole\.(?:lgo|lg|logg)\s*\(/gu,'console.log('):
          await options.repair?.(code,error).catch(()=>undefined)
        draft=draft?.trim().replace(/^\x60{3}(?:js|javascript)?\s*([\s\S]*?)\s*\x60{3}$/iu,'$1')
        const unchanged=()=>options.scope()===scope&&list.all(scope,project).map(r=>r.version).join(',')===rows.map(r=>r.version).join(',')
        const safeguards=(text:string)=>text.split('\n').filter(line=>/\b(?:assert|test|expect|throw|catch|exit|skip)\b/u.test(line)).join('\n')
        if(!draft||draft===code||!safeForRepair(draft)||!unchanged()||safeguards(draft)!==safeguards(code)||
          Math.abs(draft.length-code.length)>Math.max(128,code.length/3)||
          /process\.exit|child_process|eval\s*\(|new Function|node:(?:net|fs|http)|require\s*\(|\bimport\b/u.test(draft)&&!typo){
          report('未取得可复验的修复，保留原稿');return ok(result)
        }
        const candidate=draft
        const retry=await call({entry,files:files.map(f=>f.name===entry?{...f,text:candidate}:f)})
        if('exitCode'in retry&&retry.exitCode===0&&!retry.truncated&&unchanged()&&
          replace.run(candidate,randomUUID(),new Date().toISOString(),scope,project,entry,source.version!).changes===1){
          notifySandboxSaved(options.onSaved,scope,project,entry,candidate)
          report('修复副本在新容器复验通过，已保留上一版')
          return ok({...retry,repaired:true,durationMs:result.durationMs+retry.durationMs})
        }
        report('修复副本未通过或项目已变更，保留原稿')
        return ok(result)
      }finally{active.delete(key)}
    },
  }
}
