import test from 'node:test'
import assert from 'node:assert/strict'
import type { Page } from 'playwright'
import { createWebLogin, loginPhase } from '../../src/host/dsh/douyin-web-login.ts'
import { isWebTarget } from '../../src/host/dsh/douyin-web.ts'
import { douyinMessageText } from '../../src/channels/douyin/channel-client.ts'

test('验证窗口识别手机确认、扫码失效、额外身份验证和受限状态',()=>{
  assert.equal(loginPhase('扫码登录 需在手机上进行确认 取消登录'),'scanned')
  assert.equal(loginPhase('身份验证 接收短信验证码 发送短信验证'),'challenge')
  assert.equal(loginPhase('扫码登录 点击刷新二维码'),'expired')
  assert.equal(loginPhase('请输入验证码 操作频繁'),'restricted')
  assert.equal(loginPhase('编辑资料 抖音号'),'profile')
})

test('官网回发限制在已绑定的本人私聊，消息编号必须来自服务器',()=>{
  const source={senderName:'昵称',eventId:'1234567890123',conversation:'douyin:dm:123:456'}
  assert.equal(isWebTarget(source,'123','456'),true)
  for (const patch of [{conversation:'douyin:group:123:456'},{eventId:'local-event'},{senderName:''}])
    assert.equal(isWebTarget({...source,...patch},'123','456'),false)
  assert.equal(isWebTarget(source,'123','777'),false)
  assert.equal(isWebTarget(source,'888','456'),false)
})

test('分享卡片不将原始账号和附带字段当成对话，保留视频标识的原始精度',()=>{
  const card=JSON.stringify({profile_uid:'private-peer',awemeType:0,itemId:'1234567890123456789',content_title:'海洋'})
  assert.equal(douyinMessageText(card),'[抖音视频] 海洋 https://www.douyin.com/video/1234567890123456789')
  assert.equal(douyinMessageText('普通消息'),'普通消息')
})

test('扫码遇短信验证只自动请求一次，限时允许重发，验证码不回显，取消后旧请求失效',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1_000_000})
  let sent=0,chosen=0,submitted=0
  let text='身份验证'
  const button=(click:()=>void)=>({count:async()=>1,isVisible:async()=>true,isEnabled:async()=>true,first:()=>button(click),click})
  const frame={
    url:()=> 'https://www.douyin.com/',
    getByText:(re:RegExp|string)=>typeof re==='string'?button(()=>{chosen++}):
      re.test('重新发送')?button(()=>{sent++}):button(()=>{}),
    locator:()=>({count:()=>1,innerText:()=>text,fill:()=>{submitted++}}),
  }
  const page={...frame,frames:()=>[frame],evaluate:async()=>({text,match:false})} as unknown as Page
  const login=createWebLogin({account:async()=>({uid:'1',uname:'test'}),launch:async()=>page,
    close:async()=>{},ready:async()=>assert.fail()})
  try{
    const {key}=await login.action({kind:'start'})
    const step=(kind:string,code?:string)=>login.action({kind,key,code})
    assert.equal((await step('poll')).phase,'requesting')
    assert.equal((await step('poll')).sent,true)
    await step('poll')
    await step('resend')
    assert.deepEqual([chosen,sent],[1,1])
    t.mock.timers.tick(61_000)
    await step('poll')
    assert.equal(sent,1)
    await step('resend')
    assert.equal(sent,2)
    await step('submit','bad')
    assert.equal(submitted,0)
    assert.deepEqual(await step('submit','123456'),{phase:'submitted'})
    assert.equal(submitted,1)
    text='验证码错误'
    assert.equal((await step('poll')).phase,'invalid')
    await step('cancel')
    assert.equal((await step('submit','123456')).phase,'expired')
    assert.equal(submitted,1)
  }finally{await login.cancel()}
})
