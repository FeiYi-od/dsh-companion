import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createShareChoices } from '../../src/host/dsh/share-choices.ts'
import type { ProactiveCandidate } from '../../src/core/proactive/policy.ts'

test('自主决定跨日保留，不保存草稿或原链接，按身份隔离且解绑会清除',t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  let persona='one'
  const item={dedupeKey:'share:discovery:2026-12-25:private-material'} as ProactiveCandidate
  const next={...item,dedupeKey:item.dedupeKey.replace('25','26')}
  const now=Date.parse('2026-12-25T23:59:59Z')
  const state=()=>createShareChoices(db,()=>persona)
  state().remember(item,'hold','private-turn',now)
  assert.equal(state().pending(now+2000),1)
  assert.ok(state().reason(next,now+2000,'private-turn'))
  assert.equal(state().reason(next,now+2000,'changed'),'')
  state().remember(next,'defer','changed',now+2000)
  assert.ok(state().reason(item,now+3000,'new'))
  assert.equal(state().reason(item,now+3000,'new',true),'')
  state().sent(next)
  assert.equal(state().pending(now+3000),0)
  state().remember(next,'skip','private-turn',now+4000)
  assert.ok(state().reason(item,now+5000,'new',true))
  assert.equal(state().reason(item,now+8*86400000,'new'),'')
  assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM companion_share_choice').all()),/private/u)
  persona='two'
  assert.equal(state().reason(item,now+5000,'new'),'')
  state().clear()
  persona='one'
  assert.equal(state().reason(item,now+5000,'new'),'')
})
