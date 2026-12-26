import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {DatabaseSync} from 'node:sqlite'
import test, {type TestContext} from 'node:test'
import {createCompanionGrowth} from '../../src/host/dsh/companion-growth.ts'
import {createChatAttachments} from '../../src/host/dsh/chat-attachments.ts'
import type {Appearance} from '../../src/host/dsh/character-profiles.ts'
import type {SearchHit} from '../../src/host/dsh/search-config.ts'

const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XJ2sAAAAASUVORK5CYII=','base64')
function jpeg(n:number){
  const b=Buffer.alloc(112,n)
  Buffer.from('ffd8ffc00011080040004003','hex').copy(b)
  b.writeUInt16BE(0xffd9,b.length-2)
  return b
}
const url=(n:number)=>'data:image/jpeg;base64,'+jpeg(n).toString('base64')
const signal=new AbortController().signal
const noMatch=async()=>'{"index":0}'
const cast=(extra:Record<string,unknown>={})=>'画面\n<cast>'+JSON.stringify({
  fiction:true,ids:[],features:['白发','龙角','私聊记录','123456'],confidence:0.94,version:'侧面',...extra,
})
const conversation='channel:private:fixture'
const correction='这个也是你，只是穿了便服。'

test('识别结论在首行时保留后面的图片描述，截断结构化输出时不把标签交给聊天模型',async t=>{
  const {image}=setup(t)
  const line=cast({ids:['whale'],features:['鲸尾','蓝发','鳍耳']}).split('\n')[1]!
  const content=await image(1,'a').finish(line+'\n她坐在书桌前。',noMatch,signal)
  assert.match(content,/她坐在书桌前。/u)
  assert.match(content,/较可能.*大肥鱼/u)
  assert.doesNotMatch(content,/cast|fiction/u)
  const partial=await image(2,'b').finish('桌上有一本书。\n<cast>{"fiction":',noMatch,signal)
  assert.equal(partial,'桌上有一本书。')
})

function setup(t:TestContext,path=':memory:'){
  const db=new DatabaseSync(path)
  const state={
    at:1_800_000_000_000,persona:'whale',queries:[] as string[],traces:[] as string[],
    search:async():Promise<readonly SearchHit[]>=>[],
  }
  const g=createCompanionGrowth(db,{
    identity:()=>state.persona,whale:()=>state.persona==='whale',assets:join(tmpdir(),'absent-character-test-assets'),
    offset:0,now:()=>state.at,day:()=>'',generate:async()=>'',
    search:async query=>{state.queries.push(query);return state.search()},trace:s=>state.traces.push(s),
  })
  const refs=()=> (g.handle({action:'view'}) as {refs:Appearance[]}).refs.filter(r=>!r.builtin)
  const say=(text=correction,replyTo?:string,channel=conversation)=>g.correctImage({conversation:channel,text,at:state.at,replyTo})
  const image=(n:number,messageId:string,channel=conversation)=>g.identify(jpeg(n),true,{conversation:channel,messageId})!
  const close=()=>{g.close();if(db.isOpen)db.close()}
  t.after(close)
  return {db,g,state,refs,say,image,close}
}

test('原图和新图分别记录命中，引用主人单图纠错，重开数据库后可撤回且人设隔离',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'growth-profiles-'))
  const file=join(dir,'test.sqlite')
  const a=setup(t,file)
  try{
    const picture=a.g.identify(png,true,{conversation,messageId:'a'})!
    await picture.finish(cast({ids:['gpt'],mark:true}),noMatch,signal)
    assert.equal(a.refs()[0]?.status,'likely')
    assert.equal(a.g.identify(png,true)!.exactName,'')
    a.image(2,'b')
    assert.match(a.say()!,/哪一张/u)
    assert.match(a.say(correction,'missing')!,/哪一张/u)
    assert.match(a.say(correction,'a')!,/大肥鱼（便服）/u)
    assert.equal(a.g.identify(jpeg(2),true)!.exactName,'')
    const [learned]=a.refs()
    assert.ok(learned?.self)
    assert.equal(learned.status,'confirmed')
    assert.deepEqual(learned.features,['白发','龙角'])
    assert.match(learned.source,/主人纠错/u)
    assert.equal(a.g.portrait(learned.id)?.mime,'image/png')
    const exact=await a.g.identify(png,true)!.finish(cast({ids:['gpt']}),async()=>assert.fail('不应调用比对'),signal)
    assert.match(exact,/大肥鱼（便服）/u)
    assert.doesNotMatch(exact,/GPT/u)
    assert.equal(a.state.traces.filter(s=>s==='形象特征匹配').length,1)
    assert.equal(a.state.traces.filter(s=>s==='原图匹配').length,1)
    a.close()
    const b=setup(t,file)
    try{
      assert.match(b.g.identify(png,true)!.exactName,/便服/u)
      assert.equal(b.g.identify(png,false)!.exactName,'')
      assert.deepEqual(b.refs(),[learned])
      b.state.persona='another-world'
      assert.equal(b.g.portrait(learned.id),undefined)
      assert.equal(b.g.identify(png,true)!.exactName,'')
      assert.equal(b.g.handle({action:'removeRef',id:learned.id}).ok,false)
      assert.deepEqual(b.refs(),[])
      b.state.persona='whale'
      assert.equal(b.g.handle({action:'removeRef',id:learned.id}).ok,true)
      assert.equal(b.g.identify(png,true)!.exactName,'')
    }finally{b.close()}
    const c=setup(t,file)
    try{assert.deepEqual(c.refs(),[])}finally{c.close()}
  }finally{a.close();rmSync(dir,{recursive:true,force:true})}
})

test('只接受清楚、近期、同会话、单图的主人原话，拒绝歧义、过期、错引和重放',async t=>{
  const {g,state,refs,image,say}=setup(t)
  g.identify(jpeg(1),false,{conversation,messageId:'visitor'})
  assert.match(say(correction,'visitor')!,/哪一张/u)
  image(2,'one')
  for(const line of ['这是你吗？','这个也是你吧','这不是你','这是你画的','这可能是你','这是你还是她','如果这个也是你','她说“这是你”','[图片] 这是你','这是你\n还有另一张','我想看看你的便服','这不是你，是别人','这不是你，是你自己']){
    assert.equal(say(line),undefined,line)
  }
  assert.match(say(correction,'one','different')!,/哪一张/u)
  state.persona='other'
  assert.match(say(correction,'one')!,/哪一张/u)
  state.persona='whale'
  image(3,'both')
  image(4,'both')
  assert.match(say(correction,'both')!,/哪一张/u)
  g.identify(jpeg(5),true,{conversation,messageId:'partial',imageCount:2})
  assert.match(say(correction,'partial')!,/哪一张/u)
  await image(6,'doc').finish('文档\n<cast>{"fiction":false}',noMatch,signal)
  assert.match(say(correction,'doc')!,/哪一张/u)
  await image(7,'crowd').finish(cast({multiple:true}),noMatch,signal)
  assert.match(say(correction,'crowd')!,/哪一张/u)
  assert.deepEqual(refs(),[])
  assert.match(say('这张不是你，是小蓝','one')!,/小蓝/u)
  const [r]=refs()
  assert.ok(r&&!r.self)
  assert.ok(g.handle({action:'removeRef',id:r.id}).ok)
  assert.match(say(correction,'one')!,/哪一张/u)
  image(9,'old')
  state.at+=6*60_000
  assert.match(say(correction,'old')!,/哪一张/u)
  image(10,'off')
  g.handle({action:'settings',recognition:false})
  assert.equal(say(correction,'off'),undefined)
  g.handle({action:'settings',recognition:true})
  assert.match(say(correction,'off')!,/哪一张/u)
  assert.deepEqual(refs(),[])
})

test('陌生角色仅把公开标签交给检索，结果仅暂存，主人确认前不命中或参与比对',async t=>{
  const {db,g,state,refs}=setup(t)
  state.search=async()=>[
    {title:'拒绝无效来源',snippet:'',url:'file:///fake'},
    {title:'未知角色小白',snippet:'公开摘要',url:'https://example.org/wiki?private=1234'},
  ]
  const find=(data:Buffer,owner=true)=>g.identify(data,owner)!.finish(cast(),noMatch,signal)
  assert.doesNotMatch(await find(png,false),/example.org/u)
  assert.deepEqual(state.queries,[])
  const reply=await find(png)
  assert.match(reply,/未知角色小白/u)
  assert.doesNotMatch(reply,/private=1234|私聊记录|123456|拒绝无效来源/u)
  assert.deepEqual(state.queries,['二次元 角色设计 白发 龙角 角色名'])
  assert.equal(g.identify(png,true)!.exactName,'')
  await find(png)
  assert.equal(refs().length,1)
  const [draft]=refs()
  assert.ok(draft&&!draft.self)
  assert.equal(draft.status,'pending')
  assert.match(draft.source,/example.org/u)
  assert.equal(db.prepare('SELECT count(*) AS n FROM companion_appearance_ref').get()?.n,0)
  let comparisons=0
  await g.identify(jpeg(2),true)!.finish(cast({features:[]}),async()=>{comparisons++;return noMatch()},signal)
  assert.equal(comparisons,0)
  const details={features:['星形发卡','异色瞳'],relation:'一起看过的动画',author:'测试画师',style:'水彩'}
  const action={action:'confirmRef',id:draft.id,name:'小白',variant:'春装',self:false,...details}
  state.persona='another'
  assert.equal(g.handle(action).ok,false)
  assert.equal(g.portrait(draft.id),undefined)
  state.persona='whale'
  assert.equal(g.handle({...action,self:undefined}).ok,false)
  assert.equal(g.handle(action).ok,true)
  const [ref]=refs()
  assert.ok(ref)
  assert.equal(ref.status,'confirmed')
  assert.match(ref.source,/主人确认.*example.org/u)
  assert.equal(ref.id,draft.id)
  assert.deepEqual({...ref,...details},ref)
  assert.deepEqual(Buffer.from(g.portrait(ref.id)!.bytes),png)
  assert.match(g.identify(png,true)!.exactName,/小白（春装）/u)
  assert.equal(g.identify(png,false)!.exactName,'')
  assert.equal(g.handle({action:'removeRef',id:ref.id}).ok,true)
  assert.equal(g.handle(action).ok,false)
})

test('检索异常、关闭、取消或切换角色都不会留下候选，临时图片可撤销或过期',async t=>{
  const {g,state,refs}=setup(t)
  const find=(s=signal)=>g.identify(png,true)!.finish(cast(),noMatch,s)
  const hit=[{title:'星星',url:'https://example.org/',snippet:'候选'}]
  state.search=async()=>{throw Error('offline')}
  assert.match(await find(),/待确认/u)
  assert.deepEqual(refs(),[])
  for(const stop of ['disabled','aborted','switch','unlink']){
    const ctrl=new AbortController()
    state.at+=10_000
    state.search=async()=>{
      if(stop==='disabled')g.handle({action:'settings',search:false})
      if(stop==='switch')state.persona='other'
      if(stop==='aborted')ctrl.abort()
      if(stop==='unlink')g.clear()
      return hit
    }
    assert.doesNotMatch(await find(ctrl.signal),/星星/u)
    state.persona='whale'
    g.handle({action:'settings',search:true})
    assert.deepEqual(refs(),[])
  }
  state.search=async()=>hit
  state.at+=10_000
  await find()
  const id=refs()[0]!.id
  assert.equal(g.handle({action:'removeRef',id}).ok,true)
  assert.equal(g.portrait(id),undefined)
  await find()
  const again=refs()[0]!.id
  state.at+=24*3600_000
  assert.equal(g.portrait(again),undefined)
  assert.equal(g.handle({action:'confirmRef',id:again,self:false,name:'星星'}).ok,false)
  assert.deepEqual(refs(),[])
})

test('同一身份不同作者与画风聚合比对，两个身份同时接近时不采信第一个命中',async t=>{
  const {g,state,refs}=setup(t)
  state.persona='other'
  const custom={action:'addRef',name:'小青',self:false,author:'画师甲',relation:'同伴',features:['龙角','龙角','白发']}
  assert.ok(g.handle({...custom,variant:'夏装',image:url(1),style:'Q版'}).ok)
  assert.ok(g.handle({...custom,name:'小绿',variant:'旗袍',features:['黑发'],image:url(2)}).ok)
  assert.ok(g.handle({...custom,variant:'侧面',image:url(3),author:'画师乙',style:'水彩'}).ok)
  const a=refs().find(r=>r.variant==='侧面')!
  assert.deepEqual([a.features,a.author,a.style,a.relation],[['龙角','白发'],'画师乙','水彩','同伴'])
  let prompt='',images:readonly string[]=[]
  const first={index:1,confidence:0.95,distinct:3}
  const same=await g.identify(jpeg(4),true)!.finish(cast(),async(p,i)=>{
    prompt=p;images=i
    return JSON.stringify({matches:[first,{...first,index:2}]})
  },signal)
  assert.deepEqual(images,[url(3),url(1),url(2)])
  assert.match(prompt,/组1含参考图1、2/u)
  assert.doesNotMatch(prompt,/小青|小绿|画师|同伴|私聊记录/u)
  assert.match(same,/较可能.*小青.*侧面/u)
  assert.equal(g.identify(jpeg(4),true)!.exactName,'')
  const uncertain=await g.identify(jpeg(5),true)!.finish(cast(),async()=>
    JSON.stringify({matches:[first,{...first,index:3}]}),signal)
  assert.match(uncertain,/待确认/u)
  assert.doesNotMatch(uncertain,/较可能|小青|小绿/u)
  assert.equal(refs().filter(r=>r.status==='pending').length,1)
  assert.equal(refs().filter(r=>r.status==='likely').length,1)
  assert.equal(refs().filter(r=>r.status==='confirmed').length,3)
  assert.deepEqual(state.queries,[])
  const guest=await g.identify(jpeg(1),false)!.finish(cast(),async()=>{throw Error('访客不可比对')},signal)
  assert.doesNotMatch(guest,/小青|小绿/u)
  assert.equal(refs().length,5)
})

test('旧版 JPEG 行可原地升级，保留摘要、图像和主人补录的特征',t=>{
  const dir=mkdtempSync(join(tmpdir(),'growth-migration-'))
  const file=join(dir,'test.sqlite')
  const legacy=new DatabaseSync(file)
  try{
    legacy.exec('CREATE TABLE companion_appearance_ref (persona TEXT NOT NULL,id TEXT NOT NULL,name TEXT NOT NULL,variant TEXT NOT NULL,self INTEGER NOT NULL,image BLOB NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(persona,id),UNIQUE(persona,digest))')
    legacy.prepare('INSERT INTO companion_appearance_ref VALUES(?,?,?,?,?,?,?)').run(
      'whale','legacy','小灰','秋装',0,jpeg(1),createHash('sha256').update(jpeg(1)).digest('hex'))
    legacy.close()
    const {g,refs,close}=setup(t,file)
    try{
      assert.match(g.identify(jpeg(1),true)!.exactName,/小灰（秋装）/u)
      assert.equal(refs()[0]?.status,'confirmed')
      assert.deepEqual(Buffer.from(g.portrait('legacy')!.bytes),jpeg(1))
      assert.ok(g.handle({action:'confirmRef',id:'legacy',name:'小灰',variant:'秋装',self:false,features:['灰发']}).ok)
      assert.deepEqual(refs()[0]?.features,['灰发'])
    }finally{close()}
  }finally{if(legacy.isOpen)legacy.close();rmSync(dir,{recursive:true,force:true})}
})

test('平台附件透传原消息 ID 和接收时刻，原生多图即使仅首张可读也要求澄清',async t=>{
  const {g,state,say,refs}=setup(t)
  const at=state.at
  state.at+=3_000
  const service=createChatAttachments({
    identify:g.identify,route:()=>({provider:'test',model:'fixture'}),
    store:()=>({
      async saveImage(){throw Error('测试不写附件库')},
      async readImage(){return {data:png}},
      async *readFileStream(){},
    }),
    llm:()=>({
      async resolveModelInfo(provider,model){return {provider,id:model,name:model,inputModalities:['image']}},
      async *stream(){
        yield {type:'text-delta',index:0,text:cast()} as const
        yield {type:'finish',reason:{kind:'stop'}} as const
      },
    }),
  })
  const single={type:'image',attachment:{bytes:png.length,name:'fixture.png'}}
  const unreadable={type:'image',attachment:{bytes:12*1024*1024}}
  const blocks=service.nativeBlocks([single,unreadable])
  await service.inspectNative(blocks,'看图',signal,'native',true,'both')
  assert.match(say(correction,'both','native')!,/哪一张/u)
  const file={type:'file',attachment:{bytes:999_999_999}}
  const capped=service.nativeBlocks([single,file,file,file,single])
  assert.equal(capped.length,4)
  await service.inspectNative(capped,'看图',signal,'native',true,'capped')
  assert.match(say(correction,'capped','native')!,/哪一张/u)
  assert.deepEqual(refs(),[])
  await service.inspectNative([blocks[0]!],'看图',signal,'native',true,'one')
  assert.match(say(correction,'one','native')!,/便服/u)
  assert.match(g.identify(png,true)!.exactName,/便服/u)
  const offline=createChatAttachments({identify:g.identify,route:()=>undefined,llm:()=>undefined,store:()=>undefined})
  const finding=await offline.inspect({name:'local.png',bytes:png,privateOwner:true},'看图')
  assert.match(finding.content!,/便服/u)
  await service.inspect({bytes:jpeg(8),name:'sample.jpg',privateOwner:true,sessionKey:conversation,messageId:'qq',at},'图片')
  assert.match(g.correctImage({conversation,at:at+10,text:'这张是GPT',replyTo:'qq'})!,/GPT/u)
  assert.match(g.identify(jpeg(8),true)!.exactName,/GPT/u)
  await service.inspect({bytes:jpeg(9),name:'sample.jpg',privateOwner:false,sessionKey:conversation,messageId:'guest'},'图片')
  assert.match(say(correction,'guest')!,/哪一张/u)
  assert.equal(refs().length,2)
})

test('取消的图片和撤销过程中返回的旧比对不能被学习，清空仅移除聊天学习记录',async t=>{
  const {g,refs,say,image}=setup(t)
  assert.ok(g.handle({action:'addRef',name:'旧角色',variant:'舞台',self:false,image:url(1)}).ok)
  const cancelled=new AbortController()
  cancelled.abort()
  await image(2,'cancelled').finish(cast(),noMatch,cancelled.signal)
  assert.match(say(correction,'cancelled')!,/哪一张/u)
  const controller=new AbortController()
  g.identify(jpeg(3),true,{conversation,messageId:'recall',signal:controller.signal})
  controller.abort()
  assert.match(say(correction,'recall')!,/哪一张/u)
  image(4,'learned')
  assert.match(say('这张不是GPT，是你，只是换了礼服','learned')!,/礼服/u)
  const learned=refs().find(r=>r.self)!
  let removed=false
  const late=await image(5,'delayed').finish(cast(),async()=>{
    removed=g.handle({action:'removeRef',id:learned.id}).ok
    return '{"index":1,"confidence":0.99,"distinct":4}'
  },signal)
  assert.ok(removed)
  assert.equal(late,'画面')
  assert.equal(refs().length,1)
  image(6,'new')
  assert.match(say(correction,'new')!,/便服/u)
  assert.equal(refs().length,2)
  g.clear()
  assert.equal(g.identify(jpeg(6),true)!.exactName,'')
  assert.match(g.identify(jpeg(1),true)!.exactName,/旧角色/u)
  assert.match(say(correction,'new')!,/哪一张/u)
})

test('大图分批比较，跨批次出现相近身份仍保留歧义',async t=>{
  const {g,state,say}=setup(t)
  state.persona='other'
  for(const name of ['甲方','乙方']){
    const bytes=Buffer.alloc(4*1024*1024+128)
    png.copy(bytes)
    bytes[bytes.length-1]=name==='甲方'?1:2
    g.identify(bytes,true,{conversation,messageId:name})
    assert.match(say('这个角色叫'+name,name)!,/已按主人纠错/u)
  }
  const counts:number[]=[]
  const report=await g.identify(jpeg(1),true)!.finish(cast(),async(_,images)=>{
    counts.push(images.length)
    return '{"index":1,"distinct":3,"confidence":0.92}'
  },signal)
  assert.deepEqual(counts,[1,1])
  assert.match(report,/待确认/u)
  assert.doesNotMatch(report,/甲方|乙方/u)
})
