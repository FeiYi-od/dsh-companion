import {test} from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {createSocial} from '../../src/host/dsh/social.ts'
import {qqSocial} from '../../src/channels/onebot11/social.ts'
import type {Item,SocialPort,Submission} from '../../src/host/dsh/social-port.ts'
const hour=3600000
function fixture(){
  let now=10*hour,identity='day',account='11111',fail=false
  const messages:Submission[]=[]
  const db=new DatabaseSync(':memory:')
  let compose=async()=>'窗边落了一点晚霞，像一片橘子皮。'
  const items:Item[]=[{author:'22222',id:'821',text:'你那边的晚霞也很漂亮。'},
    {author:'11111',id:'992',text:'雨停了',replies:[{author:'99999',id:'90',text:'你好呀'},{author:'22222',id:'91',text:'雨后的花很漂亮'}]}]
  const port:SocialPort={async probe(){return {account}},async read(_,a){return items.filter(x=>x.author===a)},
    async submit(c){messages.push(c);if(fail)throw Error();return {state:'sent',receipt:'772'}}}
  const opts={identity:()=>identity,now:()=>now,dayStart:(n:number)=>n-n%(24*hour),port:()=>port,context:()=>'',
    compose:()=>compose(),log:()=>{}}
  const app=createSocial(db,opts)
  const cmd=(action:string,body:Record<string,unknown>={})=>app.handle({site:'qq',action,confirm:true,revision:'',...body})
  const save=async(mode='review',actions=['post'],scope='self')=>{
    const r=await cmd('save',{policy:{mode,scope,actions,users:['22222'],audience:[]}})
    assert('data' in r);return r.data.revision
  }
  const view=async()=>{const r=await cmd('view');assert('data' in r);return r.data}
  return {app,cmd,view,save,db,opts,items,messages,advance:(n=1)=>{now+=hour*n},change:()=>{account='33333'},
    switch:()=>{identity='other'},disconnect:()=>{fail=true},set:(f:()=>Promise<string>)=>{compose=f}}
}
test('默认不发布，逐条审核可缩小范围，重复点击和配额不能绕过',async()=>{
  const f=fixture()
  await f.app.tick()
  assert.equal((await f.view()).history.length,0)
  const revision=await f.save('review',['post'],'friends')
  f.advance();await f.app.tick()
  const pending=(await f.view()).history[0]!
  assert.equal(pending.state,'pending');assert.equal(f.messages.length,0)
  assert.equal((await f.cmd('approve',{key:pending.key,scope:'public',revision})).ok,false)
  const approve=()=>f.cmd('approve',{key:pending.key,scope:'self',revision})
  await Promise.all([approve(),approve()]);await approve()
  assert.equal(f.messages.length,1);assert.equal(f.messages[0]?.scope,'self')
  assert.equal((await f.cmd('draft',{kind:'post',revision})).ok,false)
  f.switch();assert.equal((await f.view()).policy.mode,'off')
})
test('自主执行只回复白名单评论，未知回执暂停，重启后不自动重发',async()=>{
  const f=fixture();await f.save('auto',['reply'])
  f.disconnect();f.advance();await f.app.tick()
  assert.equal(f.messages[0]?.peer,'22222');assert.equal(f.messages[0]?.reply,'91')
  assert.equal((await f.view()).history[0]?.state,'uncertain')
  f.advance(25)
  const app=createSocial(f.db,f.opts);await app.tick()
  assert.equal(f.messages.length,1);assert((await f.view()).paused)
})
test('停用时作废生成中的任务，账号变更不发送，敏感输出跳过',async()=>{
  const f=fixture();const revision=await f.save('auto')
  f.set(async()=>{await f.cmd('disable',{revision});return '窗外天晴了。'})
  f.advance();await f.app.tick()
  assert.equal((await f.view()).policy.mode,'off');assert.equal(f.messages.length,0)
  const g=fixture();await g.save('auto')
  g.set(async()=>'加群 1234567');g.advance();await g.app.tick()
  assert.equal((await g.view()).history.length,0)
  g.change();g.advance();await g.app.tick()
  assert.equal(g.messages.length,0);assert((await g.view()).paused)
})
test('手动拟稿即使自动模式也待审，原动态变更不得继续评论',async()=>{
  const f=fixture();const revision=await f.save('auto',['comment'])
  await f.cmd('draft',{revision,kind:'comment'})
  const task=(await f.view()).history[0]!
  assert.equal(task.state,'pending')
  f.items[0]!.text='改过了'
  assert.equal((await f.cmd('approve',{revision,key:task.key})).ok,false)
  assert.equal(f.messages.length,0)
})
test('互动不接受空名单，B 站不允许私密范围，微信指定好友必须有名单',async()=>{
  const f=fixture()
  for(const [site,scope,action] of [['qq','self','like'],['bilibili','self','post'],['wechat','selected','post']]){
    assert.equal((await f.cmd('save',{site,policy:{mode:'auto',scope,actions:[action],users:[],audience:[]}})).ok,false)
  }
})
test('QQ 空间按范围构造请求，无平台编号不报成功，身份不符不发请求',async()=>{
  const f=fixture();await f.save('auto');f.advance();await f.app.tick()
  let id='11111',ack=false
  const ep={callAction:async(k:string)=>({kind:'ok',data:k==='get_login_info'?{user_id:11111}:{cookies:'uin=o'+id+'; p_skey=test'}})}
  const requests:URLSearchParams[]=[]
  const port=qqSocial(()=>ep,async(_,init)=>{
    requests.push(init?.body as URLSearchParams)
    return Response.json({code:0,...(ack?{tid:'abc'}:{})})
  })
  const input=f.messages[0]!
  assert.equal((await port.submit(input)).state,'uncertain')
  assert.equal(requests[0]?.get('secret'),'1')
  assert.equal(requests[0]?.get('who_can_see'),'2')
  assert.equal(requests[0]?.get('ugc_right'),'64')
  await port.submit({...input,scope:'friends'})
  assert.equal(requests[1]?.get('ugc_right'),'4')
  assert.equal(requests[1]?.get('who_can_see'),'1')
  await port.submit({...input,scope:'public'})
  assert.equal(requests[2]?.get('ugc_right'),'1')
  ack=true
  for(const kind of ['post','like','comment','reply'] as const){
    assert.equal((await port.submit({...input,kind,id:'abc',author:'22222',reply:'12',peer:'22222'})).state,'sent')
  }
  id='22222';assert.equal((await port.submit(input)).state,'rejected');assert.equal(requests.length,7)
})

test('B 站诊断只显示总量和类型，回复或审核时核对图文权限和原评论区',async()=>{
  const site='bilibili',f=fixture(),port=f.opts.port()
  f.items[0]!.thread={type:11,oid:'121'}
  const feed={at:11,total:12,words:0,pictures:4,videos:7,other:1,eligible:0}
  port.inspect=async(_,include)=>({...feed,eligible:include?2:0})
  let load=0,verified=false
  port.read=async(_,author,options)=>{
    load++
    verified=!!options?.fresh
    return f.items.filter(i=>i.author===author)
  }
  const probe=await f.cmd('probe',{site})
  assert('feed' in probe);assert.deepEqual(probe.feed,feed)
  assert.equal(load,0);assert.equal(f.messages.length,0)
  const policy={mode:'review',scope:'public',actions:['comment'],users:['22222'],audience:[]}
  const save=await f.cmd('save',{site,policy});assert('data' in save)
  const revision=save.data.revision
  const no=await f.cmd('draft',{site,revision,kind:'comment'})
  assert('data' in no);assert.equal(no.data.history.length,0)
  const allow=await f.cmd('save',{site,revision,policy:{...policy,includePictures:true}})
  assert('data' in allow)
  const yes=await f.cmd('draft',{site,revision:allow.data.revision,kind:'comment'})
  assert('data' in yes);assert.equal(yes.data.history[0]?.thread?.oid,'121')
  f.items[0]!.thread.oid='122'
  assert.equal((await f.cmd('approve',{site,revision:allow.data.revision,key:yes.data.history[0]!.key})).ok,false)
  assert(verified);assert.equal(f.messages.length,0)
})
