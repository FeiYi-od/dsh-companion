import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {setImmediate} from 'node:timers/promises'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createRecoveryLedger} from '../../src/host/dsh/recovery-ledger.ts'
import {createRecoveryControl,channelStarter} from '../../src/host/dsh/recovery-control.ts'
import {changeAlertMemory,monitorSender,channelReconnector} from '../../src/host/dsh/recovery-ports.ts'
import {createMediaRecovery} from '../../src/host/dsh/recovery-media.ts'
import {createSelfMaintenance} from '../../src/host/dsh/self-maintenance.ts'
import {createChannelClient as bili} from '../../src/channels/bilibili/channel-client.ts'
import {createWechatChannelClient as wechat} from '../../src/channels/wechat/channel-client.ts'
import {createXiaoheiheChannelClient as xiaoheihe} from '../../src/channels/xiaoheihe/channel-client.ts'
import {createChannelClient as zhihu} from '../../src/channels/zhihu/channel-client.ts'
import {createDouyinClient as douyin} from '../../src/channels/douyin/channel-client.ts'
import {createTiebaClient as tieba} from '../../src/channels/tieba/channel-client.ts'
import {runMigrations} from '../../src/infrastructure/migrations/runner.ts'
import {openMemoryDatabase} from '../../src/infrastructure/storage/db.ts'
import {createMemoryWritePort} from '../../src/core/memory/write-port.ts'

for(const [service,create] of Object.entries({bilibili:bili,zhihu,xiaoheihe,wechat,douyin,tieba})){
  test(service+' 通道断线重建真实轮询，串行拉取一次，停止后不复活',async t=>{
    let live=false,states=0,streams=0
    const port=create({log(){},async onMessage(){assert.fail()},fetch:async url=>{
      if(String(url).includes('/state')){
        states++
        if(!live)throw Error('offline')
        return Response.json({ok:true,data:{uid:'1234567',selfWxid:'owner',loggedIn:true,relay:true,
          enabled:true,mode:'mentions',polling:true,accessScopes:{web:{kind:'ok'}},port:6732,channel:'tieba'}})
      }
      streams++
      return new Promise<Response>(()=>{})
    }})
    t.after(()=>port.stop())
    port.start()
    await setImmediate()
    assert.equal(states,1)
    assert.equal(port.status().loggedIn,false)
    live=true
    const check=channelReconnector(()=>({[service]:port}),undefined)
    const result=check(service as 'wechat',new AbortController().signal)
    assert.equal(port.resumePolling?.(),false)
    assert.equal(await result,true)
    assert.equal(states,2)
    assert.equal(streams,1)
    port.stop()
    assert.equal(port.resumePolling?.(),false)
  })
}

test('重启和交替网络错误不允许绕开上限，恢复后按复发新建一轮',async t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  let at=Date.now(),calls=0
  const ledger=createRecoveryLedger(db)
  const restart=()=>createRecoveryControl({now:()=>at,ledger,reconnect:async()=>{calls++;return false}})
  const check=async()=>{
    const r=restart()
    r.observed('wechat',false,'超时',true)
    return r.recover('wechat','超时')
  }
  assert.equal(await check(),'retry')
  for(const delay of [30,60,120]){
    at+=delay*1000
    await check()
    await check()
  }
  assert.equal(calls,3)
  at+=3600000
  assert.equal(await check(),'manual')
  assert.equal(ledger.current('wechat','login')?.phase,'paused')
  const r=restart()
  r.observed('wechat',true,'',true)
  assert.equal(ledger.current('wechat','login')?.phase,'recovered')
  at+=100
  assert.equal(await check(),'retry')
  assert.equal(ledger.current('wechat','login')?.recurrences,1)
  assert.equal(ledger.current('wechat','login')?.attempts,0)
})
test('只允许明确指定并处于 failed 的用户级单元，拒绝共享进程及任意名称',async()=>{
  const calls:string[]=[]
  const start=channelStarter('wechat,qq,zhihu',async(action,name)=>{
    calls.push(action+' '+name)
    return action==='start'?'ok':name.includes('zhihu')?'inactive':'failed'
  })
  for(const id of ['qq','dsh-web','douyin','../bad','zhihu'])assert.equal(await start(id as 'wechat'),false)
  assert.equal(await start('wechat'),true)
  assert.deepEqual(calls,['is-failed dsh-channel-zhihu.service','is-failed dsh-channel-wechat.service','start dsh-channel-wechat.service'])
})
test('发送结果区分不明、拒绝和确认，不重发，不存正文',async t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  const ledger=createRecoveryLedger(db)
  const r=createRecoveryControl({now:Date.now,ledger,reconnect:async()=>false})
  let kind='uncertain',calls=0
  const send=monitorSender(async()=>{calls++;return {kind} as never},r.sample)
  for (const [k,s] of [['uncertain','pending'],['failed','failed'],['ok','ok']] as const){
    kind=k
    await send({platform:'qq-napcat',text:'测试正文'} as never)
    assert.equal(ledger.snapshot().signals.find(x=>x.feature==='receipt')?.state,s)
  }
  assert.equal(calls,3)
  assert(!JSON.stringify(ledger.snapshot()).includes('测试正文'))
})
test('同平台公开栏目与同人设同分集全程分析才可解决对应异常',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  let at=Date.now()
  const now=()=>at
  const m=createSelfMaintenance({db,now,workspaceRoot:tmpdir()})
  const media=createMediaRecovery(db,m,createRecoveryLedger(db),now)
  const key={page:2,modelKey:'x',sourceKey:'private-asset',identity:'test'}
  media.video(key,false)
  media.video({...key,page:1},true)
  media.feed('tieba','network')
  assert(!media.canRead('tieba'))
  media.feed('zhihu','ok')
  media.feed('tieba','empty')
  assert.equal(m.listIncidents({status:'diagnosed'}).length,2)
  at+=61000
  assert(media.canRead('tieba'))
  media.feed('tieba','ok')
  media.video(key,true)
  assert.equal(m.listIncidents({status:'resolved'}).length,2)
  assert(!JSON.stringify(m.summary()).includes('private-asset'))
  media.video(key,false)
  assert.equal(m.listIncidents({status:'diagnosed'})[0]?.count,2)
})

test('掉线提醒用记忆唯一标识激活与归档，不触碰其他承诺',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'test-alert-mem-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'sample.db')
  await runMigrations({dbPath:path,backupDir:join(dir,'backups')})
  const db=openMemoryDatabase({path})
  try{
    const writer=createMemoryWritePort(db,{personaId:'sample',worldId:'sample'})
    for(const eventId of ['conn-alert:wechat:1','unrelated']){
      const result=writer.ingest({eventId,scope:'contact_private',ownerId:'p-owner',type:'promise',
        importance:0.85,confidence:0.95,content:'我记得要检查'+eventId+'的连接。'})
      assert(result.ok,JSON.stringify(result))
      const uid=result.value.memoryId
      assert.equal(changeAlertMemory(db,uid,'active',Date.now()),eventId!=='unrelated')
      assert.equal(changeAlertMemory(db,uid,'archived',Date.now()),eventId!=='unrelated')
    }
  }finally{db.close()}
})
