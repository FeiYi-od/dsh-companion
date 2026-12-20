import {browsePublicGithub,type PublicGithubInput,type PublicGithubResult} from './public-github.ts'

// 搜索与按仓库直接读取有独立额度。书签仅提供入口，不能当成查到或读过的仓库。
const sources:readonly [RegExp,string][]=[
  [/表情|贴纸|梗图|biaoqingbao|meme|sticker/iu,'diwer/ai-biaoqingbao'],
  [/表情|素材|大肥鱼|鲸鱼娘|whale.girl|桌宠/iu,'wytyKen/awesome-whale-girl'],
  [/数学|mathlib|lean\b|定理|证明/iu,'leanprover-community/mathlib4'],
  [/千问|qwen|模型|开源大模型/iu,'QwenLM/Qwen3'],
  [/多模态|长文档|transformers|机器学习/iu,'huggingface/transformers'],
  [/deepseek|大模型|模型结构/iu,'deepseek-ai/DeepSeek-V3'],
  [/航天|火箭|轨道|rocket/iu,'RocketPy-Team/RocketPy'],
  [/音频|语音|whisper/iu,'openai/whisper'],
]
export function githubBookmarks(query:string){
  return sources.filter(([pattern])=>pattern.test(query)).map(([,repo])=>repo)
}
export function githubTopic(title:string){
  if(!/GitHub|开源|mathlib|前沿数学/iu.test(title))return
  if(/数学|GPT|克劳德|claude/iu.test(title))return '前沿数学'
  if(/Grok|火箭/iu.test(title))return '火箭轨道'
  if(/千问|Qwen/iu.test(title))return '千问'
  if(/Gemini|哈基米|长文档/iu.test(title))return '多模态'
  return githubBookmarks(title).length?title:'开源大模型'
}
export function fromGithubLink(input:string):PublicGithubInput|undefined{
  const match=/^https:\/\/github\.com\/([a-z0-9-]+\/[\w.-]+)(?:\/(blob|tree)\/(?:HEAD|main|master)\/([^?#]+))?\/?(?:#.*)?$/iu.exec(input)
  if(!match)return
  // 仅对仓库首页或明确的 HEAD 使用默认分支，避免把指定分支误读成默认分支。
  if(match[2]&&!input.includes('/HEAD/'))return
  try{return {repo:match[1],action:match[2]==='blob'?'read':match[2]==='tree'?'list':'readme',
    ...(match[3]?{path:decodeURIComponent(match[3])}:{})}}catch{return}
}
export function inferGithub(query:string,url:string):PublicGithubInput|undefined{
  if(url)return fromGithubLink(url)
  const link=fromGithubLink(query)
  if(link)return link
  const target=/^(?:github\s+)?([a-z0-9-]+\/[\w.-]+)$/iu.exec(query)
  if(target&&query.toLowerCase().startsWith('github '))return {action:'readme',repo:target[1]}
  if(!/(?:\bgithub\b|github\.com|开源.{0,6}(?:素材|项目|仓库|表情包|资源))/iu.test(query))return
  return {action:'search',query:query.replace(/(?:site:)?github(?:\.com)?/giu,' ').trim()||query}
}

type GithubReader=(input:PublicGithubInput,options:{signal?:AbortSignal;proxy?:string})=>Promise<PublicGithubResult>
export function createGithubReader(options:{
  config:()=>{enabled:boolean;webReadEnabled?:boolean}
  proxy:()=>Promise<string>
  browse?:GithubReader
  report?:(action:string,outcome:string)=>void
}){
  const browse:GithubReader=options.browse??browsePublicGithub
  return async (input:PublicGithubInput,signal?:AbortSignal)=>{
    const config=options.config()
    const searching=input.action==='search'||(!input.action&&!input.repo)
    if(config.webReadEnabled===false||searching&&!config.enabled)
      return {ok:false,code:'DISABLED',error:config.webReadEnabled===false?'公开网页读取已关闭':'搜索功能已关闭'} as const
    let proxy:string
    try{proxy=await options.proxy()}catch{return {ok:false,code:'PROXY',error:'插件网页代理不可用'} as const}
    const result=await browse(input,{signal,proxy})
    options.report?.(searching?'search':'read',result.ok?'ok':result.code)
    if(searching&&((!result.ok&&['NETWORK','RATE_LIMITED','FORBIDDEN','TIMEOUT'].includes(result.code))||
        result.ok&&result.action==='search'&&!result.items.length)){
      const bookmarks=githubBookmarks(input.query??'')
      if(bookmarks.length)return {...result,bookmarks,note:'这些是本地书签，不是搜索命中。用 github=readme 或 list 加 repo 核实后再引用。'}
    }
    return result
  }
}
