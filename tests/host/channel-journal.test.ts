import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createChannelJournal, privatePreview } from '../../src/host/dsh/channel-journal.ts'

test('收件与发送回执关联，默认不暴露正文，分离不同会话和上一条回执', () => {
  const j = createChannelJournal()
  const route='douyin:dm:test:peer'
  const first=j.event('douyin',route,'inbound','主人私信','夜航')
  j.event('douyin',route,'model','vision')
  j.event('douyin',route,'usage','vision · 12000 ms · 5790 tokens')
  j.event('douyin',route,'sending','','测试回复')
  j.event('douyin',route,'failed','抖音要求升级客户端（10509）')
  assert.equal(j.delivery(route)?.stage,'failed')
  assert.equal(j.delivery('another'), undefined)
  assert.doesNotMatch(JSON.stringify(j.recent({})),/夜航|测试回复|peer/)
  assert.equal(j.recent({q:'夜航'}).items.length,0)
  assert.equal(j.recent({q:'夜航',details:true}).items[0]?.body,'夜航')
  assert.ok(first)
  assert.equal(j.recent({q:first}).items.length,5)
  assert.equal(j.recent({q:'10509',level:'error'}).items.length,1)
  assert.equal(j.recent({q:'12000 ms'}).items.length,1)
  j.event('douyin',route,'inbound','','新消息')
  j.event('douyin',route,'sent','','旧回执',first)
  assert.equal(j.delivery(route)?.stage,undefined)
  j.dispose()
})

test('重启后只保留限量的近期脱敏记录', () => {
  let time=Date.now()
  const directory=mkdtempSync(join(tmpdir(),'dsh-journal-'))
  try {
    const j=createChannelJournal({directory,now:()=>time})
    for(let k=0;k<510;k++)j.event('douyin','test-contact','reading')
    j.event('douyin','test-contact','inbound','','短信验证码 123456')
    j.event('douyin','test-contact','failed','抖音要求升级客户端（10509）')
    j.dispose()
    const text=readFileSync(join(directory,'channel-events.json'),'utf8')
    assert.doesNotMatch(text,/test-contact|123456|短信验证码/)
    const copy=createChannelJournal({directory,now:()=>time})
    try {
      assert.equal(copy.recent({}).retained,500)
      assert.equal(copy.recent({q:'10509'}).items.length,1)
      assert.equal(copy.delivery('test-contact')?.body,'〔敏感内容已隐藏〕')
      time+=86_400_001
      assert.equal(copy.delivery('test-contact'),undefined)
      assert.equal(copy.recent({}).retained,0)
    }finally{copy.dispose()}
  }finally{rmSync(directory,{recursive:true,force:true})}
})

test('正文中的登录口令、链接、号码和附件不进入预览',()=>{
  for(const body of ['password abc','Authorization: abc','https://example.invalid/abc','[CQ:image,file=abc]','abc@example.invalid','123456','10509']){
    assert.doesNotMatch(privatePreview(body),/abc|123456|10509/)
  }
})
