import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { createAgentBrowser } from './agent-browser.ts'
import type { PlatformBrowseItem } from './platform-browse.ts'

type Site = 'zhihu'|'tieba'|'xiaoheihe'|'douyin'
const pages = {
  zhihu:'https://daily.zhihu.com/',
  tieba:'https://tieba.baidu.com/f?kw=游戏',
  xiaoheihe:'https://www.xiaoheihe.cn/app/bbs/home',
  douyin:'https://www.douyin.com/discover',
}
export function publicPost(site:Site, value:string):string|undefined {
  try {
    const url=new URL(value)
    if(url.protocol!=='https:'||url.port||url.username||url.password)return
    const host=url.hostname
    const path=url.pathname
    const valid=site==='zhihu' ? (host==='daily.zhihu.com' && /^\/story\/\d+$/u.test(path)) ||
      (host==='www.zhihu.com' && /^\/question\/\d+(?:\/answer\/\d+)?\/?$/u.test(path)) ||
      (host==='zhuanlan.zhihu.com' && /^\/p\/\d+\/?$/u.test(path)) :
      site==='xiaoheihe' ? /^(?:www\.)?xiaoheihe\.cn$/u.test(host)&&/^\/(?:app\/)?bbs\/link\/\d+\/?$/u.test(path) :
      site==='tieba' ? host==='tieba.baidu.com' && /^\/p\/\d+\/?$/u.test(path) :
      host==='www.douyin.com' && /^\/video\/\d{6,24}\/?$/u.test(path)
    if(valid)return url.origin+path
  }catch{ /* Ignore malformed links. */ }
}

const challenge=(text:string)=>/访问受限|安全验证|请完成验证|登录后查看全文|人机验证|操作过于频繁|访问异常/u.test(text)
type Browser=Pick<ReturnType<typeof createAgentBrowser>,'execute'|'closeSession'>
export async function readPublicLeisure(browser:Browser,site:Site,signal:AbortSignal,topics:readonly string[],seen:ReadonlySet<string>){
  const id='leisure-'+randomUUID()
  const results:PlatformBrowseItem[]=[]
  try{
    const open=await browser.execute(id,{action:'open',url:pages[site]},signal)
    if(!open.ok||!('page' in open)||!open.page)return results
    let page=open.page
    if(!page.links.some(link=>publicPost(site,link.url))){
      await wait(2200,undefined,{signal})
      const updated=await browser.execute(id,{action:'snapshot'},signal)
      if(!updated.ok||!('page'in updated)||!updated.page)return results
      page=updated.page
    }
    if(new URL(page.url).origin!==new URL(pages[site]).origin || challenge(page.text))return results
    const candidates=new Map<string,string>()
    for(const link of page.links){
      const url=publicPost(site,link.url)
      if(url&&!seen.has(url)&&link.text.trim().length>=4)candidates.set(url,link.text.trim().slice(0,140))
    }
    const score=(title:string)=>topics.filter(t=>t.trim().length>=2&&title.includes(t)).length
    const picks=[...candidates].sort((a,b)=>score(b[1])-score(a[1])).slice(0,2)
    for(const [url,title] of picks){
      if(signal.aborted)break
      if(site==='douyin'){
        results.push({url,title,summary:'公开推荐，等待关键帧分析',source:'douyin-directory'})
        continue
      }
      const article=await browser.execute(id,{action:'open',url},signal)
      if(!article.ok||!('page'in article)||!article.page)break
      let detail=article.page
      if(detail.text.trim().length<100 || !detail.text.includes(title.slice(0,5))){
        await wait(2000,undefined,{signal})
        const loaded=await browser.execute(id,{action:'snapshot'},signal)
        if(!loaded.ok||!('page'in loaded)||!loaded.page)break
        detail=loaded.page
      }
      if(publicPost(site,detail.url)!==url||challenge(detail.text))break
      const text=detail.text.replace(/\s+/gu,' ').trim()
      const start=text.indexOf(title.slice(0,5))
      if(start<0||text.length-start<100||/^(?:请登录|验证码|登录后查看)/u.test(text))continue
      const summary=text.slice(start,start+480)
      if(!results.some(item=>item.summary===summary))results.push({url,title,summary,source:site+'-public'})
    }
  }catch{ /* Incomplete and blocked pages do not count as reads. */ }
  finally{await browser.closeSession(id).catch(()=>{})}
  return results
}
