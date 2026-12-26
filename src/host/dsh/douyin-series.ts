import { douyinVideoTarget } from './douyin-video.ts'

export interface EpisodeLink { url:string; title:string; episode?:number }
export type Directory = { current:string; series:EpisodeLink[]; related:EpisodeLink[] }

// Public player DOM only. Keep recommendations out of episode matching.
export async function publicVideoLinks(path:string) {
  for(let i=0;i<28;i++){
    if(location.pathname!==path)return undefined
    if(document.querySelector('[data-e2e="aweme-mix"] a[href*="/video/"]'))break
    if(i>=14&&document.querySelector('[data-e2e="aweme-relate"] a[href*="/video/"]'))break
    await new Promise(r=>setTimeout(r,250))
  }
  const read=(selector:string)=>Array.from(document.querySelectorAll<HTMLAnchorElement>(selector+' a[href*="/video/"]'))
    .filter(a=>a.getClientRects().length>0 || selector.includes('aweme-relate') && !!a.textContent?.trim())
    .slice(0,160).map(a=>({url:a.href.slice(0,300),title:a.innerText.trim().replace(/\s+/gu,' ').slice(0,160)}))
  if(location.pathname!==path||/访问受限|安全验证|视频已删除|登录后观看/u.test(document.title))return undefined
  return {series:read('[data-e2e="aweme-mix"]'),related:read('[data-e2e="aweme-relate"]')}
}

function ordinal(value:string) {
  if(/^\d{1,4}$/u.test(value))return Number(value)||undefined
  const num=(s:string)=>'零一二三四五六七八九'.indexOf(s)
  if(/^[一二三四五六七八九]$/u.test(value))return num(value)
  if(!/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(value))return undefined
  const [t,u]=value.split('十')
  return (t?num(t):1)*10+(u?num(u):0)
}
export function episodeRequest(query:string) {
  const match=/^(.*?)(?:[\s:：,，-]*)(?:下一集|下集|下一期|续看|接着看|继续看|第\s*([0-9一二三四五六七八九十]{1,4})\s*[集话期])$/u.exec(query.trim())
  if(!match)return undefined
  const number=match[2]?ordinal(match[2]):undefined
  if(match[2]&&!number)return undefined
  return {topic:match[1]!.trim()||'最近',number}
}

export function directoryOf(current:string,data:{series:EpisodeLink[];related:EpisodeLink[]}):Directory {
  const unique=(rows:EpisodeLink[])=>{
    const byId=new Map<string,EpisodeLink>()
    for(const row of rows){
      const url=douyinVideoTarget(row.url)
      if(!url?.startsWith('https://www.douyin.com/video/')||!row.title||/^(?:\d+:){1,2}\d{2}$/u.test(row.title))continue
      const title=row.title.trim().slice(0,160)
      const n=/第\s*([一二三四五六七八九十0-9]{1,4})\s*[集期话]/u.exec(title)?.[1]
      const episode=n?ordinal(n):undefined
      const last=byId.get(url)
      if(!last||episode&&!last.episode||!last.episode&&title.length>last.title.length)byId.set(url,{url,title,episode})
    }
    return [...byId.values()]
  }
  const links=unique(data.series)
  const series=links.some(v=>v.url===current)?links:[]
  return {current,series,related:unique(data.related).filter(v=>v.url!==current&&!series.some(e=>e.url===v.url))}
}

export function chooseEpisode(dir:Directory,number?:number) {
  const current=dir.series.find(e=>e.url===dir.current)
  if(!current)return undefined
  const target=number??(current.episode?current.episode+1:undefined)
  if(!target)return undefined
  const matches=dir.series.filter(e=>e.episode===target)
  return matches.length===1?matches[0]:undefined
}
