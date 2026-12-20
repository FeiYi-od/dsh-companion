import type {DatabaseSync} from 'node:sqlite'
import type {RepositoryEvent} from '../../contracts/extensions.ts'
import {isRepositoryStudy} from '../../core/life/schedule-synth.ts'
import {githubBookmarks,type createGithubReader} from './github-discovery.ts'
import type {PublicGithubInput} from './public-github.ts'

type Reader=ReturnType<typeof createGithubReader>
type Actor=RepositoryEvent['actor']
type Result=Awaited<ReturnType<Reader>>
type Task={id:string;day:string;kind:string;title:string;description?:string;started:number}
type Options={
  identity:()=>string
  now:()=>number
  read:Reader
  enabled:()=>boolean
  discover:(query:string,signal:AbortSignal)=>Promise<readonly {url:string}[]>
  archive:(identity:string,repo:string,text:string,topic:string)=>Promise<'saved'|'known'|'failed'>
}

// 自动探索只外发有限的公共主题，日程原文、角色设定及对话不进入检索串或地图。
const interests:readonly [RegExp,string,string][]=[
  [/表情|贴纸|梗图|素材|桌宠|鲸鱼娘|sticker/iu,'表情素材','desktop mascot stickers'],
  [/数学|mathlib|lean\b|定理|证明/iu,'前沿数学','mathlib lean theorem proving'],
  [/火箭|轨道|Grok/iu,'火箭轨道','rocket flight simulation'],
  [/千问|qwen/iu,'千问','Qwen language model'],
  [/多模态|长文档|Gemini|哈基米/iu,'多模态','multimodal transformers'],
  [/音频|语音|whisper/iu,'语音','speech recognition whisper'],
]
function topicOf(text:string){
  const match=interests.find(([pattern])=>pattern.test(text))
  return {topic:match?.[1]??'开源大模型',query:match?.[2]??'open source language models'}
}

export function repositoryTask(task:Task){
  return /^(?:study|class|lesson|practice|browse)$/i.test(task.kind)&&
    (isRepositoryStudy(task.title,task.description)||task.description?.startsWith('去GitHub 仓库查阅开源项目。')===true)
}
function projects(hits:readonly {url:string}[]){
  const candidates=new Set<string>()
  for(const hit of hits){
    const target=/^https:\/\/github\.com\/([a-z0-9-]{1,39}\/[a-z0-9_.-]{1,100})(?:[/?#]|$)/iu.exec(hit.url)?.[1]
    if(target&&!/^(topics|search|features|orgs|marketplace|collections|sponsors|users)\//i.test(target))candidates.add(target)
  }
  return [...candidates]
}
function describe(result:Result){
  if(!result.ok)return ({
    RATE_LIMITED:'GitHub 匿名请求已限流',DISABLED:'公开读取或检索已关闭',PROXY:'网页代理不可用',
    TIMEOUT:'读取超时',FORBIDDEN:'平台拒绝匿名访问',NOT_FOUND:'没有找到公开项目或文件',
    NETWORK:'连接失败',CANCELLED:'已取消',
  } as Record<string,string>)[result.code]??'未完成读取 · '+result.code
  switch(result.action){
    case 'search':return '找到 '+result.items.length+' 个公开项目'
    case 'list':return '列出 '+result.entries.length+' 项'
    case 'repo':return '已读取项目资料'
    default:return '已读取 '+result.text.length+' 字符'+(result.truncated?'（节选）':'')
  }
}

// 此日志只接受工具产生的结构化回执。面板没有提交操作或触发外部请求的入口。
export function createRepositoryActivity(db:DatabaseSync,opts:Options){
  db.exec(`CREATE TABLE IF NOT EXISTS companion_github_receipt(
    seq INTEGER PRIMARY KEY, identity TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL,
    action TEXT NOT NULL, status TEXT NOT NULL, repo TEXT, info TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS companion_github_owner ON companion_github_receipt(identity,seq);
    CREATE TABLE IF NOT EXISTS companion_github_trip(
    identity TEXT NOT NULL, day TEXT NOT NULL, task TEXT NOT NULL, PRIMARY KEY(identity,day,task)) WITHOUT ROWID;`)
  const insert=db.prepare('INSERT INTO companion_github_receipt(identity,at,actor,action,status,repo,info) VALUES (?,?,?,?,?,?,?)')
  const entries=db.prepare('SELECT at,actor,action,status,repo,info FROM companion_github_receipt WHERE identity=? ORDER BY seq DESC LIMIT 12')
  const trim=db.prepare('DELETE FROM companion_github_receipt WHERE identity=? AND seq < (SELECT seq FROM companion_github_receipt WHERE identity=? ORDER BY seq DESC LIMIT 1 OFFSET 47)')
  const claim=db.prepare('INSERT OR IGNORE INTO companion_github_trip VALUES (?,?,?)')
  const pending=new Map<RepositoryEvent,string>()
  const lifetime=new AbortController()
  let working=false
  const save=(owner:string,e:RepositoryEvent)=>{
    if(lifetime.signal.aborted)return
    insert.run(owner,e.at,e.actor,e.action,e.status,e.repo??null,e.info)
    trim.run(owner,owner)
  }
  function reader(actor:Actor):Reader{
    return async (input:PublicGithubInput,signal?:AbortSignal)=>{
      const owner=opts.identity()
      const action=input.action??(input.repo?'repo':'search')
      const event:RepositoryEvent={actor,action:action==='readme'||action==='list'||action==='read'||action==='repo'?action:'search',
        at:opts.now(),status:'running',info:'正在访问公开仓库'}
      pending.set(event,owner)
      try{
        const result=await opts.read(input,signal?AbortSignal.any([signal,lifetime.signal]):lifetime.signal)
        const repo=result.ok?(result.action==='repo'?result.repository.repo:result.action==='search'?undefined:result.repo):undefined
        save(owner,{...event,status:result.ok?'ok':'error',info:describe(result),...(repo?{repo}:{})})
        return result
      }catch(error){
        save(owner,{...event,status:'error',info:'访问中断'})
        throw error
      }finally{pending.delete(event)}
    }
  }
  const study=reader('study')
  const fromChat=reader('chat')
  // 仓库搜索与查看项目详情是两种额度。外部检索只提供线索，逐项查到公开元数据才返回给角色。
  const chat:Reader=async(input,signal)=>{
    const owner=opts.identity()
    const result=await fromChat(input,signal)
    if(input.action&&input.action!=='search'||input.repo||!input.query||
      (result.ok?result.action!=='search'||result.items.length>0:!['FORBIDDEN','RATE_LIMITED','NETWORK','TIMEOUT'].includes(result.code)))return result
    const stop=AbortSignal.any([lifetime.signal,AbortSignal.timeout(18000),...(signal?[signal]:[])])
    const valid=()=>owner===opts.identity()&&!stop.aborted
    if(!valid())return result
    const q=input.query.trim()
    const candidates=new Set<string>()
    // 只转交明确的公开检索词，排除链接、长串标识符和凭据。
    if(/^[\p{L}\p{N} ._+-]{1,90}$/u.test(q)&&!/(?:password|cookie|token|api.?key|授权|密码|密钥|\d{8}|[a-z\d_-]{30})/iu.test(q)){
      try{
        const hits=await opts.discover('site:github.com '+q,stop)
        for(const name of projects(hits).slice(0,2))candidates.add(name)
      }catch{/* 仍可查阅相关公共书签。 */}
    }
    for(const repo of githubBookmarks(q).slice(0,1))candidates.add(repo)
    for(const repo of candidates){
      if(!valid())break
      const item=await fromChat({action:'repo',repo},stop)
      if(item.ok&&item.action==='repo'&&valid()){
        return {ok:true,source:item.source,untrusted:true,note:item.note,discovery:'通过外部搜索或书签发现，已核验公开仓库资料。',action:'search',items:[item.repository],truncated:true}
      }
      if(!item.ok&&['RATE_LIMITED','DISABLED','CANCELLED'].includes(item.code))break
    }
    return result
  }

  async function run(task:Task){
    if(working||lifetime.signal.aborted||!repositoryTask(task)||!opts.enabled()||!Number.isFinite(task.started)||task.started>opts.now())return
    const owner=opts.identity()
    if(!claim.run(owner,task.day,JSON.stringify([task.id,task.started])).changes)return
    working=true
    const signal=AbortSignal.any([lifetime.signal,AbortSignal.timeout(35000)])
    const valid=()=>!signal.aborted&&owner===opts.identity()&&opts.enabled()
    const {topic,query}=topicOf(task.title+' '+(task.description??''))
    const note=(status:'ok'|'error',info:string,repo?:string)=>save(owner,{at:opts.now(),actor:'study',action:'note',status,info,...(repo?{repo}:{})})
    try{
      db.prepare("DELETE FROM companion_github_trip WHERE identity=? AND day<date(?,'-30 days')").run(owner,task.day)
      let candidates:string[]=[]
      const search:RepositoryEvent={actor:'study',action:'search',status:'running',at:opts.now(),info:topic+' · 查找公开项目'}
      pending.set(search,owner)
      try{
        const hits=await opts.discover('site:github.com '+query,signal)
        if(!valid())return
        candidates=projects(hits)
        save(owner,{...search,status:'ok',info:topic+' · 找到 '+candidates.length+' 个候选仓库'})
      }catch{save(owner,{...search,status:'error',info:topic+' · 检索失败，尝试公开书签'})}
      finally{pending.delete(search)}
      const bookmarks=githubBookmarks(topic)
      // 留一个名额给验证过的入口。任何来源都必须重新读取 README，搜索摘要不能入库。
      const choices=[...new Set([...Array.from(candidates).slice(0,2),...bookmarks])].slice(0,3)
      for(const repo of choices){
        if(!valid())return
        const result=await study({action:'readme',repo},signal)
        if(!valid())return
        if(!result.ok){
          if(['RATE_LIMITED','DISABLED','PROXY','CANCELLED'].includes(result.code))return
          continue
        }
        if(result.action!=='readme'||result.text.trim().length<120)continue
        const status=await opts.archive(owner,result.repo,result.text,topic)
        if(!valid())return
        if(status==='known'){note('ok','已有相关笔记，未重复收录',result.repo);continue}
        note(status==='saved'?'ok':'error',status==='saved'?topic+' · 已收录原文摘录及出处':'笔记未写入',result.repo)
        return
      }
      if(!choices.length)note('error',topic+' · 未找到可读项目')
    }catch{if(valid())note('error','仓库学习中断')}
    finally{working=false}
  }
  return {chat,study,run,close:()=>lifetime.abort(),
    recent(identity:string):RepositoryEvent[]{
      const current=Array.from(pending).filter(([,owner])=>owner===identity).map(([e])=>e)
      const saved=entries.all(identity).map(({repo,...row})=>({...row,...(repo?{repo}:{})}) as RepositoryEvent)
      return [...current,...saved].slice(0,12)
    }}
}
