/**
 * 公开休闲浏览：只读公开页面。
 *
 * 原则：
 * 1. 每个平台准备「多公开入口回退池」，首个入口空页、风控验证页或加载失败时自动尝试下一个（最多 3 个）；
 * 2. 命中风控 / 登录墙 / 空页绝不伪造已读，所有入口都失败时返回空数组；
 * 3. 正文摘要优先按标题前 5 字定位，定位不到时回退到去噪后的有效正文片段（长度 >= 80 字）。
 */
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { createAgentBrowser } from './agent-browser.ts'
import { douyinBrowseTarget } from './douyin-video.ts'
import type { PlatformBrowseItem } from './platform-browse.ts'

export type Site = 'zhihu'|'tieba'|'xiaoheihe'|'douyin'

/** 单个平台最多尝试的公开入口数。 */
const MAX_ENTRIES = 3
/** 摘要最长保留字数。 */
const MAX_SUMMARY = 480
/** 命中标题锚点时，正文至少剩余的字数。 */
const MIN_ANCHORED_BODY = 100
/** 回退提取时，去噪后正文至少需要的字数。 */
const MIN_FALLBACK_BODY = 80
const TIEBA_BARS: readonly string[] = ['游戏', '生活']
const TIEBA_HOT = 'https://tieba.baidu.com/hottopic/browse/topicList'
const DOUYIN_HOT = 'https://www.douyin.com/hot'

const CHALLENGE = /访问受限|安全验证|请完成验证|登录后查看全文|人机验证|操作过于频繁|访问异常/u
const challenge = (text: string) => CHALLENGE.test(text)

const LOGIN_WALL = /^(?:请登录|验证码|登录后查看|安全验证|人机验证|访问受限)/u

/** 站点/导航噪声短语，回退抽取正文时整段剔除。 */
const NOISE_PHRASES = /(?:下载(?:APP|App|app|应用|客户端|游戏)|扫码(?:下载|登录|关注)|(?:打开|前往)(?:APP|App|app|应用|客户端)|登录后查看全文|请先登录|立即登录|安全验证|人机验证|请完成验证)/gu
/** 单独成词的导航/操作噪声，按分隔符切分后剔除。 */
const NOISE_TOKENS = /^(?:登录|注册|首页|下载|下载app|下载应用|打开app|扫码|关注|点赞|收藏|评论|分享|举报|返回顶部|展开全文|阅读原文|查看更多|查看全文|更多|广告|推荐|热榜|发现|提问|写回答|跳过|关闭|上一页|下一页|收起|展开|反馈|帮助|设置|无障碍|客户端|移动版|网页版|搜索|热搜|匿名用户|\d+|[-—·•|｜]+)$/iu

/** 公开帖子地址白名单：只保留可公开访问的规范链接。 */
export function publicPost(site:Site, value:string):string|undefined {
  try {
    const url=new URL(value)
    if(url.protocol!=='https:'||url.port||url.username||url.password)return
    const host=url.hostname
    const path=url.pathname
    if(site==='douyin')return host==='www.douyin.com'||host==='so.douyin.com'?douyinBrowseTarget(value):undefined
    const valid=site==='zhihu' ? (host==='daily.zhihu.com' && /^\/story\/\d+$/u.test(path)) ||
      (host==='www.zhihu.com' && /^\/question\/\d+(?:\/answer\/\d+)?\/?$/u.test(path)) ||
      (host==='zhuanlan.zhihu.com' && /^\/p\/\d+\/?$/u.test(path)) :
      site==='xiaoheihe' ? /^(?:www\.)?xiaoheihe\.cn$/u.test(host)&&/^(?:\/app)?\/bbs\/link\/\d+\/?$/u.test(path) :
      host==='tieba.baidu.com' && /^\/p\/\d+\/?$/u.test(path)
    if(valid)return url.origin+path
  }catch{ /* Ignore malformed links. */ }
}

function tiebaBar(keyword:string):string {
  return 'https://tieba.baidu.com/f?kw='+encodeURIComponent(keyword)
}

/** 从兴趣词里挑一个适合做公开吧名的短词。 */
function interestKeyword(topics:readonly string[]):string|undefined {
  for(const raw of topics){
    const value=raw.replace(/[（(][^）)]*[）)]/gu,' ').replace(/[\s/|｜·,，、:：;；"'“”‘’]+/gu,'').trim()
    if(value.length>=2)return value.slice(0,8)
  }
  return undefined
}

/** 每个平台的公开入口回退池（按优先级排列，最多 3 个）。 */
export function publicEntryPool(site:Site, topics:readonly string[]):readonly string[] {
  const keyword=interestKeyword(topics)
  const pool:string[]=[]
  if(site==='tieba'){
    if(keyword!==undefined)pool.push(tiebaBar(keyword))
    for(const bar of TIEBA_BARS)pool.push(tiebaBar(bar))
    pool.push(TIEBA_HOT)
  }else if(site==='xiaoheihe'){
    pool.push('https://www.xiaoheihe.cn/app/bbs/home','https://www.xiaoheihe.cn/bbs/home','https://www.xiaoheihe.cn/app/bbs')
  }else if(site==='zhihu'){
    pool.push('https://daily.zhihu.com/','https://www.zhihu.com/billboard','https://www.zhihu.com/explore')
  }else{
    pool.push(DOUYIN_HOT,'https://www.douyin.com/discover','https://www.douyin.com/jingxuan')
  }
  return [...new Set(pool)].slice(0,MAX_ENTRIES)
}

function safeOrigin(value:string):string|undefined {
  try{ return new URL(value).origin }catch{ return undefined }
}

/** 标题锚点：用于在正文里定位摘要起点。 */
function anchorOf(title:string):string {
  return title.slice(0,Math.min(5,title.length))
}

/** 把页面正文去掉登录提示、下载引导与导航栏噪声。 */
function denoise(text:string):string {
  const collapsed=text.replace(/[\p{Cc}\p{Cf}]+/gu,' ').replace(/\s+/gu,' ').trim()
  if(collapsed.length===0)return ''
  const stripped=collapsed.replace(NOISE_PHRASES,' ')
  const tokens=stripped.split(/[\s|｜·•、/]+/u)
    .map(token=>token.trim())
    .filter(token=>token.length>0&&!NOISE_TOKENS.test(token))
  return tokens.join(' ').trim()
}

/** 正文摘要抽取：标题前 5 字对不上时回退到去噪后的有效正文片段。 */
function extractSummary(rawText:string, title:string):string|undefined {
  const text=rawText.replace(/\s+/gu,' ').trim()
  if(text.length===0)return undefined
  if(LOGIN_WALL.test(text))return undefined
  const anchor=anchorOf(title)
  const start=anchor.length>=2 ? text.indexOf(anchor) : -1
  if(start>=0&&text.length-start>=MIN_ANCHORED_BODY)return text.slice(start,start+MAX_SUMMARY)
  const body=denoise(text)
  if(body.length<MIN_FALLBACK_BODY)return undefined
  return body.slice(0,MAX_SUMMARY)
}

/** 兴趣匹配度打分：命中兴趣词越多分越高，命中半个词给弱加分。 */
function scoreCandidate(title:string, topics:readonly string[]):number {
  const normalized=title.toLowerCase()
  let score=0
  for(const raw of topics){
    const topic=raw.trim().toLowerCase()
    if(topic.length<2)continue
    if(normalized.includes(topic))score+=2
    else if(topic.length>=4&&normalized.includes(topic.slice(0,2)))score+=1
  }
  return score
}

/** 按兴趣匹配度挑出最贴合的 1-2 篇，标题去重。 */
function rankCandidates(candidates:ReadonlyMap<string,string>, topics:readonly string[]):readonly (readonly [string,string])[] {
  const ranked=[...candidates].map(([url,title])=>({url,title,score:scoreCandidate(title,topics)}))
  ranked.sort((left,right)=>right.score-left.score||right.title.length-left.title.length||left.url.localeCompare(right.url))
  const picks:Array<readonly [string,string]>=[]
  const titles=new Set<string>()
  for(const entry of ranked){
    const key=entry.title.replace(/[\s\p{P}\p{S}]+/gu,'').toLowerCase()
    if(key && titles.has(key))continue
    titles.add(key)
    picks.push([entry.url,entry.title])
    if(picks.length>=2)break
  }
  return picks
}

type Browser=Pick<ReturnType<typeof createAgentBrowser>,'execute'|'closeSession'>
function restricted(result:Awaited<ReturnType<Browser['execute']>>){
  return !result.ok && result.code==='BROWSER_HTTP_ERROR' && 'httpStatus' in result &&
    (result.httpStatus===401||result.httpStatus===403||result.httpStatus===412||result.httpStatus===429)
}

function blockedDouyinPage(page:{url:string;title:string;text:string}){
  const notice=page.title+'\n'+page.text
  return challenge(notice)||/访问验证|安全检查|滑块验证|拖动滑块|验证码|请先登录|登录后(?:观看|继续|查看)|访问频繁|captcha|forbidden/iu.test(notice)||
    /(?:^|[/.])(?:login|passport|verify|captcha)(?:[/.?#]|$)/iu.test(page.url)
}
export type PublicLeisureOutcome='ok'|'empty'|'challenge'|'network'
export interface PublicLeisureDiagnostics {
  readonly items:PlatformBrowseItem[]
  readonly attempts:number
  readonly outcome:PublicLeisureOutcome
  readonly triedUrls:readonly string[]
  readonly douyinLinks?:{readonly total:number;readonly videos:number;readonly seen:number}
}

/** 带诊断信息的公开休闲浏览：调用方据此记录为什么没有读到内容。 */
export async function readPublicLeisureWithDiag(browser:Browser,site:Site,signal:AbortSignal,
  topics:readonly string[],seen:ReadonlySet<string>):Promise<PublicLeisureDiagnostics> {
  const id='leisure-'+randomUUID()
  const items:PlatformBrowseItem[]=[]
  const triedUrls:string[]=[]
  const douyinLinks={total:0,videos:0,seen:0}
  let attempts=0
  let sawChallenge=false
  let networkFailures=0
  try{
    entries: for(const entryUrl of publicEntryPool(site,topics)){
      if(signal.aborted||items.length>0)break
      attempts+=1
      triedUrls.push(entryUrl)
      const entryOrigin=safeOrigin(entryUrl)
      if(entryOrigin===undefined)continue
      const open=await browser.execute(id,{action:'open',url:entryUrl},signal)
      if(restricted(open)){sawChallenge=true;break}
      if(!open.ok||!('page' in open)||!open.page){networkFailures+=1;continue}
      let page=open.page
      if(site==='douyin'&&blockedDouyinPage(page)){sawChallenge=true;break}
      // /hot often hydrates after four seconds. Recheck the same page without navigating again.
      for(const delay of entryUrl===DOUYIN_HOT ? [2200,3000] : [2200]){
        const current=site==='douyin'?publicPost(site,page.url):undefined
        if(current&&!seen.has(current)||page.links.some(link=>{
          const url=publicPost(site,link.url)
          return url!==undefined&&(site!=='douyin'||!seen.has(url))
        }))break
        if(site==='douyin'&&safeOrigin(page.url)!==entryOrigin)continue entries
        await wait(delay,undefined,{signal})
        const updated=await browser.execute(id,{action:'snapshot'},signal)
        if(restricted(updated)){sawChallenge=true;break entries}
        if(!updated.ok||!('page' in updated)||!updated.page){networkFailures+=1;continue entries}
        page=updated.page
        if(site==='douyin'&&blockedDouyinPage(page)){sawChallenge=true;break entries}
      }
      if(challenge(page.text)){sawChallenge=true;continue}
      // 只信任停留在当前入口站点上的页面，跳转去别处不算读到内容。
      if(safeOrigin(page.url)!==entryOrigin)continue
      const candidates=new Map<string,string>()
      const links=site==='douyin'&&publicPost(site,page.url) ? [{url:page.url,text:page.title},...page.links] : page.links
      for(const link of links){
        const url=publicPost(site,link.url)
        const label=link.text.trim()
        if(site==='douyin'){
          douyinLinks.total++
          if(!url)continue
          douyinLinks.videos++
          if(seen.has(url)){douyinLinks.seen++;continue}
          // An image-only link is a candidate, never evidence. Read its detail page first.
          if(!candidates.has(url)||label.length>candidates.get(url)!.length)candidates.set(url,label.slice(0,140))
        }else if(url!==undefined&&!seen.has(url)&&label.length>=4)candidates.set(url,label.slice(0,140))
      }
      if(candidates.size===0)continue
      // 这条入口是健康入口：之后不再回退其它入口，避免重复请求。
      for(const [url,title] of rankCandidates(candidates,topics)){
        if(signal.aborted)break
        if(site==='douyin'){
          items.push({url,title,summary:'',source:'douyin-directory'})
          continue
        }
        const article=await browser.execute(id,{action:'open',url},signal)
        if(restricted(article)){sawChallenge=true;break}
        if(!article.ok||!('page' in article)||!article.page){networkFailures+=1;break}
        let detail=article.page
        if(detail.text.trim().length<MIN_ANCHORED_BODY||!detail.text.includes(anchorOf(title))){
          await wait(2000,undefined,{signal})
          const loaded=await browser.execute(id,{action:'snapshot'},signal)
          if(!loaded.ok||!('page' in loaded)||!loaded.page){networkFailures+=1;break}
          detail=loaded.page
        }
        if(publicPost(site,detail.url)!==url||challenge(detail.text)){
          if(challenge(detail.text))sawChallenge=true
          break
        }
        const summary=extractSummary(detail.text,title)
        if(summary===undefined)continue
        if(!items.some(item=>item.summary===summary))items.push({url,title,summary,source:site+'-public'})
      }
      break
    }
  }catch{ /* Incomplete and blocked pages do not count as reads. */ }
  finally{await browser.closeSession(id).catch(()=>undefined)}
  const outcome:PublicLeisureOutcome=items.length>0 ? 'ok'
    : sawChallenge ? 'challenge'
    : triedUrls.length>0&&networkFailures>=triedUrls.length ? 'network'
    : 'empty'
  return {items,attempts,outcome,triedUrls,...(site==='douyin'?{douyinLinks}:{})}
}

export async function readPublicLeisure(browser:Browser,site:Site,signal:AbortSignal,
  topics:readonly string[],seen:ReadonlySet<string>):Promise<PlatformBrowseItem[]> {
  const {items}=await readPublicLeisureWithDiag(browser,site,signal,topics,seen)
  return items
}
