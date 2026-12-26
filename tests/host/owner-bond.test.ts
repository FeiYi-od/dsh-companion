import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'

import { createContactStore, type ContactStore } from '../../src/core/identity/contacts.ts'
import { TIER_BASELINE } from '../../src/core/identity/relation.ts'
import { createOwnerBond } from '../../src/host/dsh/owner-bond.ts'

const baseline = TIER_BASELINE.owner
const qq = { platform: 'qq', accountId: '10001', state: 'verified' }
const wechat = { platform: 'wechat', accountId: 'fixture_alias', state: 'verified' }

function database(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return db
}

function add(contacts: ContactStore, uin: string) {
  return contacts.upsert({
    botIdentityId: 'fixture', key: { kind: 'qq', uin }, displayName: '测试联系人',
    source: 'test', verification: 'verified',
  }).contact.contactId
}

function fixture(db: DatabaseSync, insertOtherFirst = false) {
  const contacts = createContactStore()
  if (insertOtherFirst) add(contacts, '20002')
  const id = add(contacts, qq.accountId)
  assert.ok(contacts.setRelation(id, 'owner').ok)
  const scope = { identity: 'persona-a/world-a', bindings: [qq] }
  const bond = createOwnerBond(db, contacts, () => scope.identity, () => scope.bindings)
  return { contacts, id, scope, bond, score: () => contacts.owner()?.favorability }
}

test('住宅及后台共用主人分值，重建联系人后按账号恢复且不生成调分日志', t => {
  const db = database(t)
  const a = fixture(db)
  assert.equal(a.bond.home(-2, '住宅互动'), -2)
  assert.equal(a.score(), baseline - 2)
  assert.equal(a.contacts.owner()?.favorabilityLog?.at(-1)?.by, 'bot')
  assert.ok(a.bond.adjust(a.id, 5, { by: 'user' }).ok)
  a.bond.sync()
  assert.equal(a.contacts.owner()?.favorabilityLog?.length, 2)
  const b = fixture(db, true)
  assert.notEqual(a.id, b.id)
  assert.equal(b.score(), baseline + 3)
  assert.deepEqual(b.contacts.owner()?.favorabilityLog ?? [], [])
  assert.equal(b.bond.home(-1, '住宅互动'), -1)
  assert.equal(fixture(db).score(), baseline + 2)
})

test('同一联系人换绑、解绑、换回时隔离分值和历史，优先使用已核验 QQ', t => {
  const { contacts, id, scope, bond, score } = fixture(database(t))
  bond.home(-2, '账号 A')
  scope.bindings = [wechat, qq]
  bond.sync()
  assert.equal(score(), baseline - 2)
  const other = { ...qq, accountId: '10002' }
  assert.ok(contacts.detachIdentity(id, { kind: 'qq', uin: qq.accountId }).ok)
  assert.ok(contacts.attachIdentity(id, { kind: 'qq', uin: other.accountId }).ok)
  scope.bindings = [wechat, other]
  assert.equal(bond.home(1, '账号 B'), 1)
  assert.equal(score(), baseline + 1)
  assert.equal(contacts.owner()?.favorabilityLog?.length, 1)
  scope.bindings = []
  assert.equal(bond.home(-1, '已解绑'), 0)
  assert.equal(score(), baseline)
  assert.ok(contacts.detachIdentity(id, { kind: 'qq', uin: other.accountId }).ok)
  assert.ok(contacts.attachIdentity(id, { kind: 'qq', uin: qq.accountId }).ok)
  scope.bindings = [qq]
  bond.sync()
  assert.equal(score(), baseline - 2)
  assert.deepEqual(contacts.owner()?.favorabilityLog ?? [], [])
})

test('同名账号按平台隔离，切换人设或世界后独立恢复', t => {
  const { scope, bond, score } = fixture(database(t))
  bond.home(-1, 'QQ')
  scope.bindings = [{ ...qq, platform: 'bilibili' }]
  bond.sync()
  assert.equal(score(), baseline)
  bond.home(-2, 'B 站')
  for (const identity of ['persona-b/world-a', 'persona-a/world-b']) {
    scope.identity = identity
    bond.sync()
    assert.equal(score(), baseline)
    bond.home(1, '其他身份')
  }
  scope.identity = 'persona-a/world-a'
  bond.sync()
  assert.equal(score(), baseline - 2)
  scope.bindings = [qq]
  bond.sync()
  assert.equal(score(), baseline - 1)
})

test('无联系人、无主人、仅待核验或主人已撤销时住宅不扣分', t => {
  const db = database(t)
  const create = (store?: ContactStore) => createOwnerBond(db, store, () => 'fixture', () => [qq])
  assert.equal(create().home(-1, '未装配'), 0)
  const local = createContactStore()
  const localId = add(local, '20002')
  assert.equal(create(local).home(-1, '本地联系人'), 0)
  assert.equal(local.get(localId)?.favorability, undefined)
  const { contacts, id, scope, bond, score } = fixture(db)
  scope.bindings = [{ ...wechat, state: 'pending-review' }]
  assert.equal(bond.home(-1, '待核验'), 0)
  assert.equal(score(), baseline)
  scope.bindings = [qq]
  assert.ok(contacts.revoke(id).ok)
  assert.equal(bond.home(-1, '已撤销'), 0)
  assert.equal(contacts.get(id)?.favorability, baseline)
})

test('其他联系人调分及无效联系人请求不能覆盖主人的持久分值', t => {
  const db = database(t)
  const { contacts, bond } = fixture(db)
  bond.home(-2, '主人')
  const friend = add(contacts, '20002')
  assert.ok(bond.adjust(friend, 1).ok)
  assert.equal(bond.adjust('p-owner', -1).ok, false)
  assert.equal(fixture(db).score(), baseline - 2)
})

test('住宅限制单次调分，达到上下限时返回实际变化，零分也能恢复', t => {
  const db = database(t)
  const { bond, id, score } = fixture(db)
  for (const delta of [-3, 2, 0.5, NaN, Infinity]) assert.equal(bond.home(delta, '非法变化'), 0)
  assert.equal(score(), baseline)
  assert.ok(bond.adjust(id, 100).ok)
  assert.equal(bond.home(1, '上限'), 0)
  assert.equal(fixture(db).score(), 100)
  assert.ok(bond.adjust(id, -99).ok)
  assert.equal(bond.home(-2, '下限'), -1)
  assert.equal(fixture(db).score(), 0)
})

test('运行中撤销再重建同一个主人时延续原分值', t => {
  const { contacts, id, bond, score } = fixture(database(t))
  assert.equal(bond.home(-2, '住宅互动'), -2)
  assert.ok(contacts.revoke(id).ok)
  const fresh = add(contacts, qq.accountId)
  assert.notEqual(id, fresh)
  assert.ok(contacts.setRelation(fresh, 'owner').ok)
  bond.sync()
  assert.equal(score(), baseline - 2)
  assert.equal(bond.home(-1, '住宅互动'), -1)
  assert.equal(score(), baseline - 3)
})
