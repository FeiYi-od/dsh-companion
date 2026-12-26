import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {publicEntryPool,publicPost,readPublicLeisure,readPublicLeisureWithDiag} from '../../src/host/dsh/public-leisure.ts'
import {
  BROWSE_MEMORY_DEDUPE_WINDOW_MS,
  buildBrowseMemoryCandidates,
  buildWatchedVideoMemoryCandidate,
  createBrowseMemoryDedupeStore,
} from '../../src/host/dsh/browse-memory-bridge.ts'

type FakeLink={url:string;text:string;ref:string}
type FakePage={url:string;text:string;links:FakeLink[]}
type FakeRoute=FakePage|{fail:true}

test('公开入口明确拒绝或限流时立即结束并冷却，不计空页或网络中断',async()=>{
  for(const httpStatus of [401,403,429]){
    let closed=0
    const browser={
      execute:async()=>({ok:false as const,code:'BROWSER_HTTP_ERROR',httpStatus,message:'denied'}),
      closeSession:async()=>{closed++},
    }
    const diag=await readPublicLeisureWithDiag(browser as never,'tieba',new AbortController().signal,[],new Set())
    assert.equal(diag.outcome,'challenge')
    assert.equal(diag.attempts,1)
    assert.equal(diag.items.length,0)
    assert.equal(closed,1)
  }
})

/** 假浏览器：按入口地址回放预置页面，记录打开顺序与会话关闭次数。 */
function fakeBrowser(routes:Record<string,FakeRoute>,log:string[]){
  let current:FakePage|undefined
  let closed=0
  const copy=(page:FakePage)=>({url:page.url,text:page.text,links:page.links.map(link=>({...link})),title:'',trust:'untrusted-web-content'})
  return {
    stats:()=>({closed}),
    async closeSession(){closed+=1;current=undefined},
    async execute(_session:string,action:unknown,signal?:AbortSignal){
      const input=action as {action?:string;url?:string}
      if(signal?.aborted)return {ok:false,code:'BROWSER_CANCELLED',message:'浏览已取消'}
      if(input.action==='open'&&typeof input.url==='string'){
        log.push(input.url)
        const route=routes[input.url]
        if(route===undefined||'fail' in route)return {ok:false,code:'BROWSER_HTTP_ERROR',message:'网页返回 HTTP 503'}
        current={url:route.url,text:route.text,links:route.links.map(link=>({...link}))}
        return {ok:true,page:copy(current)}
      }
      if(input.action==='snapshot'){
        if(current===undefined)return {ok:false,code:'BROWSER_NO_PAGE',message:'请先打开一个公开网页'}
        return {ok:true,page:copy(current)}
      }
      return {ok:true,closed:true}
    },
  }
}

const signal=()=>new AbortController().signal

test('公开入口回退：首个入口风控或空页时切换备用入口，全部被拦时返回空数组且不伪造已读',async()=>{
  // --- 贴吧：首个入口是风控验证页，第二个入口正常 ---
  const tiebaEntries=publicEntryPool('tieba',['游戏'])
  assert.equal(tiebaEntries.length,3)
  assert.equal(tiebaEntries[0],'https://tieba.baidu.com/f?kw='+encodeURIComponent('游戏'))
  const tiebaArticle='https://tieba.baidu.com/p/7788990011'
  const tiebaTitle='海边观鸟入门：装备和路线怎么选'
  const tiebaBody='刚开始观鸟不用买太贵的望远镜，双筒八倍就够用，早上六点到八点在海边堤坝上最容易看到鸻鹬类，记得穿深色衣服，别靠太近。'
  const tiebaLog:string[]=[]
  const tieba=fakeBrowser({
    [tiebaEntries[0]!]:{url:tiebaEntries[0]!,text:'安全验证 请完成验证后继续访问本吧',links:[{url:tiebaArticle,text:tiebaTitle,ref:'link-1'}]},
    [tiebaEntries[1]!]:{url:tiebaEntries[1]!,text:'生活吧 · 今日热议',links:[{url:tiebaArticle,text:tiebaTitle,ref:'link-1'}]},
    [tiebaArticle]:{url:tiebaArticle,text:tiebaTitle+'　'+tiebaBody.repeat(2),links:[]},
  },tiebaLog)
  const tiebaDiag=await readPublicLeisureWithDiag(tieba as never,'tieba',signal(),['游戏'],new Set())
  assert.equal(tiebaDiag.outcome,'ok')
  assert.equal(tiebaDiag.attempts,2)
  assert.deepEqual(tiebaDiag.triedUrls,[tiebaEntries[0]!,tiebaEntries[1]!])
  assert.equal(tiebaDiag.items.length,1)
  assert.equal(tiebaDiag.items[0]!.url,tiebaArticle)
  assert.equal(tiebaDiag.items[0]!.source,'tieba-public')
  assert.ok(tiebaDiag.items[0]!.summary.includes('望远镜'))
  assert.equal(tiebaLog[0],tiebaEntries[0]!)
  assert.equal(tieba.stats().closed,1)

  // 向后兼容：readPublicLeisure 只返回条目数组
  const tiebaPlainLog:string[]=[]
  const tiebaPlain=fakeBrowser({
    [tiebaEntries[0]!]:{url:tiebaEntries[0]!,text:'安全验证 请完成验证后继续访问本吧',links:[{url:tiebaArticle,text:tiebaTitle,ref:'link-1'}]},
    [tiebaEntries[1]!]:{url:tiebaEntries[1]!,text:'生活吧 · 今日热议',links:[{url:tiebaArticle,text:tiebaTitle,ref:'link-1'}]},
    [tiebaArticle]:{url:tiebaArticle,text:tiebaTitle+'　'+tiebaBody.repeat(2),links:[]},
  },tiebaPlainLog)
  const plain=await readPublicLeisure(tiebaPlain as never,'tieba',signal(),['游戏'],new Set())
  assert.equal(Array.isArray(plain),true)
  assert.equal(plain.length,1)
  assert.equal(plain[0]!.url,tiebaArticle)

  // --- 小黑盒：首个入口是空页（没有任何合法公开帖子链接），第二个入口正常 ---
  assert.equal(publicPost('xiaoheihe','https://www.xiaoheihe.cn/app/bbs/link/123456?h_src=feed'),'https://www.xiaoheihe.cn/app/bbs/link/123456')
  assert.equal(publicPost('xiaoheihe','https://xiaoheihe.cn/bbs/link/987654'),'https://xiaoheihe.cn/bbs/link/987654')
  assert.equal(publicPost('xiaoheihe','https://www.xiaoheihe.cn/app/bbs/home'),undefined)
  const heiEntries=publicEntryPool('xiaoheihe',[])
  assert.equal(heiEntries.length,3)
  const heiArticle='https://www.xiaoheihe.cn/app/bbs/link/123456'
  const heiTitle='这赛季的版本答案我算是摸清了'
  const heiBody='赛季初大家都在抢的那个冷门阵容，其实核心思路是把资源让给中路，等三件套成型以后再抱团推进，胜率自然就上来了。'
  const heiLog:string[]=[]
  const hei=fakeBrowser({
    [heiEntries[0]!]:{url:heiEntries[0]!,text:'小黑盒社区',links:[{url:'https://www.xiaoheihe.cn/app/bbs/home',text:'返回社区首页',ref:'link-1'}]},
    [heiEntries[1]!]:{url:heiEntries[1]!,text:'小黑盒 · 热门帖子',links:[{url:heiArticle+'?h_src=feed',text:heiTitle,ref:'link-1'}]},
    [heiArticle]:{url:heiArticle,text:heiTitle+'　'+heiBody.repeat(2),links:[]},
  },heiLog)
  const heiDiag=await readPublicLeisureWithDiag(hei as never,'xiaoheihe',signal(),[],new Set())
  assert.equal(heiDiag.outcome,'ok')
  assert.equal(heiDiag.attempts,2)
  assert.deepEqual(heiDiag.triedUrls,[heiEntries[0]!,heiEntries[1]!])
  assert.equal(heiDiag.items.length,1)
  assert.equal(heiDiag.items[0]!.url,heiArticle)
  assert.equal(heiDiag.items[0]!.source,'xiaoheihe-public')
  assert.ok(heiDiag.items[0]!.summary.includes('阵容'))
  assert.equal(hei.stats().closed,1)

  // --- 所有入口都被风控拦截：返回空数组，诊断 outcome === 'challenge' ---
  const blockedRoutes:Record<string,FakeRoute>={}
  for(const entry of heiEntries)blockedRoutes[entry]={url:entry,text:'安全验证 请完成验证后继续访问',links:[{url:heiArticle,text:heiTitle,ref:'link-1'}]}
  const blockedLog:string[]=[]
  const blocked=fakeBrowser(blockedRoutes,blockedLog)
  const blockedDiag=await readPublicLeisureWithDiag(blocked as never,'xiaoheihe',signal(),[],new Set())
  assert.equal(blockedDiag.items.length,0)
  assert.equal(blockedDiag.outcome,'challenge')
  assert.equal(blockedDiag.attempts,3)
  assert.deepEqual(blockedDiag.triedUrls,heiEntries)
  assert.equal(blocked.stats().closed,1)
  const blockedPlain=await readPublicLeisure(fakeBrowser(blockedRoutes,[]) as never,'xiaoheihe',signal(),[],new Set())
  assert.deepEqual(blockedPlain,[])

  // --- 所有入口都加载失败：返回空数组，诊断 outcome === 'network' ---
  const failedLog:string[]=[]
  const failed=fakeBrowser({},failedLog)
  const failedDiag=await readPublicLeisureWithDiag(failed as never,'xiaoheihe',signal(),[],new Set())
  assert.equal(failedDiag.items.length,0)
  assert.equal(failedDiag.outcome,'network')
  assert.equal(failedDiag.attempts,3)
  assert.equal(failed.stats().closed,1)

  // --- 7 天去重集合内的内容不再重复返回 ---
  const seenLog:string[]=[]
  const seenBrowser=fakeBrowser({
    [tiebaEntries[0]!]:{url:tiebaEntries[0]!,text:'生活吧 · 今日热议',links:[{url:tiebaArticle,text:tiebaTitle,ref:'link-1'}]},
  },seenLog)
  const seenDiag=await readPublicLeisureWithDiag(seenBrowser as never,'tieba',signal(),['游戏'],new Set([tiebaArticle]))
  assert.equal(seenDiag.items.length,0)
  assert.equal(seenDiag.outcome,'empty')
})

test('标题与正文前 5 字不一致时回退抽取去噪后的有效正文，噪声页仍然不伪造摘要',async()=>{
  const entries=publicEntryPool('zhihu',[])
  assert.deepEqual(entries,['https://daily.zhihu.com/','https://www.zhihu.com/billboard','https://www.zhihu.com/explore'])
  const articleUrl='https://daily.zhihu.com/story/55221'
  const title='【实测】海边捡回来的贝壳怎么清洗才不发臭'
  const body='其实贝壳发臭主要是残留的软组织在作怪，先把贝壳用淡盐水泡两个小时，再拿旧牙刷把壳缝里的泥沙刷干净，最后下锅煮五分钟捞出来晾干，味道基本就散了，整个过程比想象中省事，第二天壳上也不会再有味道。'
  assert.equal(title.slice(0,5),'【实测】海')
  assert.equal(body.includes(title.slice(0,5)),false)
  const noisyText='登录 注册 下载APP 首页 热点 推荐 举报 分享 关注 收藏 '+body+' 返回顶部 展开全文'
  const log:string[]=[]
  const browser=fakeBrowser({
    [entries[0]!]:{url:entries[0]!,text:'知乎日报',links:[{url:articleUrl,text:title,ref:'link-1'}]},
    [articleUrl]:{url:articleUrl,text:noisyText,links:[]},
  },log)
  const diag=await readPublicLeisureWithDiag(browser as never,'zhihu',signal(),[],new Set())
  assert.equal(diag.outcome,'ok')
  assert.equal(diag.items.length,1)
  const summary=diag.items[0]!.summary
  assert.ok(summary.length>=80)
  assert.ok(summary.includes('软组织'))
  assert.ok(summary.includes('味道基本就散了'))
  for(const noise of ['下载APP','注册','举报','返回顶部','展开全文','首页']){
    assert.equal(summary.includes(noise),false,'摘要不应包含噪声：'+noise)
  }
  assert.equal(log[0],entries[0]!)

  // 纯噪声页（没有可用的去噪正文）：宁可返回空数组也不编造摘要
  const junkLog:string[]=[]
  const junk=fakeBrowser({
    [entries[0]!]:{url:entries[0]!,text:'知乎日报',links:[{url:articleUrl,text:title,ref:'link-1'}]},
    [articleUrl]:{url:articleUrl,text:'下载应用'.repeat(60),links:[]},
  },junkLog)
  const junkDiag=await readPublicLeisureWithDiag(junk as never,'zhihu',signal(),[],new Set())
  assert.equal(junkDiag.items.length,0)
  assert.equal(junkDiag.outcome,'empty')
})

test('记忆沉淀桥：过滤风控/过短文案、剥离裸链接、区分完整观看与片段、SQLite 去重与过期清理',()=>{
  const observedAtIso='2026-03-01T02:00:00.000Z'
  const items=[
    {title:'海水温度记录里的十年变化',url:'https://daily.zhihu.com/story/12345?utm_source=feed&from=timeline#top',
      summary:'研究人员在近海布放了三百多个温度传感器，两年下来记录到水温上升了零点八度，渔民俗称的冷水鱼开始往北迁移，这也让当地的气候预测模型不得不重新校准，并且影响到了沿海渔场的作业安排。详见 https://example.com/report 的公开数据。'},
    {title:'【知乎】海边观鸟入门指南',url:'https://daily.zhihu.com/story/67890?utm_medium=social',
      summary:'这篇文章讲得挺细，装备清单和路线都写了，还有潮汐表和观鸟点的停车位置说明，新手照着走基本不会踩坑。'},
    {title:'安全验证',url:'https://daily.zhihu.com/story/99999',summary:'安全验证 请完成验证后继续访问该页面，验证码错误请重试'},
    {title:'很短的标题',url:'https://daily.zhihu.com/story/11111',summary:'太短'},
    {title:'javascript 链接不能入库',url:'javascript:alert(1)',summary:'这段内容本身够长，讲的是海边潮间带的观察方法，可惜链接不合法。'},
  ]
  const topics=['海水','气候','观鸟']
  const candidates=buildBrowseMemoryCandidates({platform:'zhihu',items,topics,observedAtIso})
  assert.equal(candidates.length,2)
  for(const candidate of candidates){
    assert.equal(candidate.kind,'browse')
    assert.equal(candidate.platform,'zhihu')
    assert.equal(candidate.platformLabel,'知乎')
    assert.equal(candidate.observedAtIso,observedAtIso)
    assert.ok(candidate.importance>=0.35&&candidate.importance<=0.75)
    assert.ok(candidate.text.startsWith('逛知乎时看到一篇聊'))
    assert.equal(candidate.text.includes('http'),false)
    assert.equal(candidate.text.includes('登录'),false)
    assert.equal(candidate.text.endsWith('。'),true)
    assert.equal(candidate.dedupeKey.startsWith('browse:zhihu:'),true)
    assert.ok(candidate.tags.includes('知乎'))
  }
  // 裸链接与跟踪参数都被清掉
  assert.equal(candidates[0]!.url,'https://daily.zhihu.com/story/12345')
  assert.ok(candidates[0]!.text.includes('「海水」'))
  assert.ok(candidates[0]!.text.includes('温度传感器'))
  assert.equal(candidates[0]!.text.includes('example.com'),false)
  // 平台标签噪声被剥掉
  assert.equal(candidates[1]!.title,'海边观鸟入门指南')
  assert.equal(candidates[1]!.url,'https://daily.zhihu.com/story/67890')
  // 命中兴趣词更多的一篇权重严格更高
  assert.ok(candidates[0]!.importance>candidates[1]!.importance)
  // maxItems 与批内去重
  const limited=buildBrowseMemoryCandidates({platform:'zhihu',items,topics,observedAtIso,maxItems:1})
  assert.equal(limited.length,1)
  const repeated=buildBrowseMemoryCandidates({platform:'zhihu',items:[items[0]!,{...items[0]!,url:'https://daily.zhihu.com/story/12345?utm_campaign=other'}],topics,observedAtIso})
  assert.equal(repeated.length,1)
  // dedupeKey 确定性：同内容同链接同键，不同跟踪参数仍同键
  const again=buildBrowseMemoryCandidates({platform:'zhihu',items,topics,observedAtIso})
  assert.deepEqual(again.map(item=>item.dedupeKey),candidates.map(item=>item.dedupeKey))
  assert.equal(again[0]!.dedupeKey,candidates[0]!.dedupeKey)
  const trackedA=buildBrowseMemoryCandidates({platform:'zhihu',items:[{...items[0]!,url:'https://daily.zhihu.com/story/12345?utm_source=feed&utm_medium=social'}],topics,observedAtIso})
  const trackedB=buildBrowseMemoryCandidates({platform:'zhihu',items:[{...items[0]!,url:'https://daily.zhihu.com/story/12345?from=timeline&spm=abc'}],topics,observedAtIso})
  assert.equal(trackedA[0]!.dedupeKey,trackedB[0]!.dedupeKey)
  const otherStory=buildBrowseMemoryCandidates({platform:'zhihu',items:[{...items[0]!,url:'https://daily.zhihu.com/story/12346'}],topics,observedAtIso})
  assert.notEqual(otherStory[0]!.dedupeKey,candidates[0]!.dedupeKey)

  // --- 视频记忆：完整观看 vs 只看片段 ---
  const videoSummary='视频用动画解释了月球和太阳引力如何共同作用，让海水出现周期性的涨落，并顺手讲了为什么有的地方一天只有一次高潮。'
  const baseVideo={platform:'bilibili' as const,title:'十分钟看懂潮汐是怎么形成的',
    url:'https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333.1&vd_source=abc',
    summary:videoSummary,keyPoints:['月球引力是主要推手','半日潮与全日潮的区别'],observedAtIso}
  const full=buildWatchedVideoMemoryCandidate({...baseVideo,completeWatch:true,watchedSeconds:640,durationSeconds:640})
  assert.ok(full)
  assert.equal(full!.importance,0.72)
  assert.equal(full!.kind,'watched-video')
  assert.equal(full!.completeWatch,true)
  assert.equal(full!.url,'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(full!.platformLabel,'B站')
  assert.ok(full!.text.includes('完整看完'))
  assert.ok(full!.text.includes('「十分钟看懂潮汐是怎么形成的」'))
  assert.equal(full!.text.includes('还没看完'),false)
  assert.equal(full!.text.includes('片段'),false)
  assert.ok(full!.text.includes('月球引力是主要推手'))
  assert.ok(full!.text.includes('半日潮与全日潮的区别'))
  assert.ok(full!.tags.includes('完整观看'))
  assert.equal(full!.dedupeKey.startsWith('video:bilibili:'),true)

  const partial=buildWatchedVideoMemoryCandidate({...baseVideo,completeWatch:false,watchedSeconds:180,durationSeconds:640})
  assert.ok(partial)
  assert.equal(partial!.importance,0.48)
  assert.equal(partial!.completeWatch,false)
  assert.ok(partial!.text.includes('还没看完'))
  assert.ok(partial!.text.includes('前 28%'))
  assert.equal(partial!.text.includes('完整看完'),false)
  assert.ok(partial!.tags.includes('片段观看'))
  // 同一支视频的片段与完整观看共用同一个去重键，避免重复灌记忆
  assert.equal(partial!.dedupeKey,full!.dedupeKey)

  // 过滤：过短、风控文案、非法链接、过短标题
  assert.equal(buildWatchedVideoMemoryCandidate({...baseVideo,summary:'太短',completeWatch:true}),undefined)
  assert.equal(buildWatchedVideoMemoryCandidate({...baseVideo,summary:'安全验证 请完成验证后继续观看该视频，验证码错误请稍后重试一次',completeWatch:true}),undefined)
  assert.equal(buildWatchedVideoMemoryCandidate({...baseVideo,url:'javascript:alert(1)',completeWatch:true}),undefined)
  assert.equal(buildWatchedVideoMemoryCandidate({...baseVideo,title:'好',completeWatch:true}),undefined)

  // --- SQLite 去重日志 ---
  const db=new DatabaseSync(':memory:')
  const store=createBrowseMemoryDedupeStore(db)
  const key=full!.dedupeKey
  const t0=Date.parse('2026-03-01T00:00:00.000Z')
  assert.equal(store.has('owner',key),false)
  store.mark('owner',key,t0)
  assert.equal(store.has('owner',key),true)
  assert.equal(store.has('other-owner',key),false)
  assert.equal(store.has('owner','browse:zhihu:not-marked'),false)
  // 14 天窗口：窗口起点之内算重复，越过窗口后不再算重复
  const withinWindow=t0+86400_000
  assert.equal(store.has('owner',key,withinWindow-BROWSE_MEMORY_DEDUPE_WINDOW_MS),true)
  const afterWindow=t0+BROWSE_MEMORY_DEDUPE_WINDOW_MS+1
  assert.equal(store.has('owner',key,afterWindow-BROWSE_MEMORY_DEDUPE_WINDOW_MS),false)
  assert.equal(BROWSE_MEMORY_DEDUPE_WINDOW_MS,14*86400_000)
  // 重复标记只刷新时间，不产生新行
  store.mark('owner',key,t0+1000)
  const count=db.prepare('SELECT COUNT(*) AS total FROM companion_browse_memory_log').get()
  assert.equal(Number((count as {total?:unknown}).total),1)
  assert.equal(store.has('owner',key,t0+1000),true)
  const recorded=db.prepare('SELECT recorded_at AS recordedAt FROM companion_browse_memory_log WHERE identity = ? AND dedupe_key = ?').get('owner',key)
  assert.equal(Number((recorded as {recordedAt?:unknown}).recordedAt),t0+1000)
  // 过期清理
  assert.equal(store.pruneOlderThan(t0+1000),0)
  assert.equal(store.has('owner',key),true)
  assert.equal(store.pruneOlderThan(t0+1001),1)
  assert.equal(store.has('owner',key),false)
  // 表结构与约定一致
  const schema=db.prepare("SELECT sql AS sql FROM sqlite_master WHERE type = 'table' AND name = 'companion_browse_memory_log'").get()
  const sql=String((schema as {sql?:unknown}).sql)
  assert.ok(sql.includes('WITHOUT ROWID'))
  assert.ok(sql.includes('PRIMARY KEY(identity, dedupe_key)'))
  assert.ok(sql.includes('recorded_at INTEGER NOT NULL'))
  // 空身份/空键不写脏数据
  store.mark('',key,t0)
  store.mark('owner','',t0)
  assert.equal(store.has('',''),false)
  const afterEmpty=db.prepare('SELECT COUNT(*) AS total FROM companion_browse_memory_log').get()
  assert.equal(Number((afterEmpty as {total?:unknown}).total),0)
  db.close()
})
