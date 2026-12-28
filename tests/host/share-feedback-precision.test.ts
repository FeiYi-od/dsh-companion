import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { adaptiveSharingDesire } from '../../src/core/proactive/policy.ts'
import { createShareFeedback } from '../../src/host/dsh/share-feedback.ts'

const HOUR = 3_600_000
const DAY = 24 * HOUR
const sky = '天文摄影里的流星轨迹'
const street = '街头摄影的构图技巧'
const books = '古籍修复中的湿度控制'

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let at = 100 * DAY, n = 0
  const f = createShareFeedback(db, { identity: () => 'fixture', now: () => at })
  const match = (title: string) => f.match(title, at)
  return {
    db, f, match, inspect: () => f.inspect(at),
    step(ms: number) { at += ms },
    send(key: string, title: string, extra: Partial<Parameters<typeof f.delivered>[0]> = {}) {
      f.delivered({ at, key, title, body: '', platform: 'one', ...extra })
    },
    say(text: string, extra: Partial<Parameters<typeof f.receive>[0]> = {}) {
      f.receive({ at, key: 'in-' + ++n, text, platform: 'one', ...extra })
    },
    blocked(title: string, reason: RegExp, explicit = false) {
      const result = match(title)
      assert.equal(result.kind, 'blocked', title)
      assert.match(result.reason ?? '', reason)
      assert.doesNotMatch(result.reason!, /拒绝或搁置/u)
      if (explicit) assert.equal(result.explicit, true)
      else assert.ok(!('explicit' in result))
      return result
    },
  }
}

test('一个普通两字词不能合并投递、转移反馈或放行无关追问', t => {
  const h = fixture(t)
  h.send('sky', sky)
  for (const title of [street, '美食摄影教程 第二集', '摄影，摄影！', '卫星轨迹预报']) {
    assert.deepEqual(h.match(title), { kind: 'new' })
  }
  h.say('我不喜欢街头摄影')
  h.say('街头摄影的构图怎么选？')
  assert.equal(h.f.replyAt('sky'), undefined)
  h.send('street', street)
  assert.equal(h.inspect().pending, 2)
  h.say('上次的流星轨迹怎么拍？', { platform: 'two' })
  assert.deepEqual(h.match('天文摄影的长曝光技巧'), { kind: 'continue', key: 'sky' })
  assert.deepEqual(h.match('人像摄影用什么镜头'), { kind: 'new' })
  assert.equal(h.f.replyAt('street'), undefined)
  h.say('别再发街头摄影了')
  assert.equal(h.blocked(street, /拒绝|不想|不感兴趣/u, true).key, 'street')
  assert.equal(h.blocked(sky, /接话|聊过|回应/u).key, 'sky')
  assert.deepEqual(h.match('微距摄影的焦点堆叠'), { kind: 'new' })
})

test('紧邻的来信若另有主题，不能套用上一条分享，指代不明时也不猜', t => {
  for (const text of ['继续聊街头摄影吧', '街头摄影怎么回事？', '我不喜欢这个摄影方向',
    '街头摄影聊完了', '街头摄影我明天再看']) {
    const h = fixture(t)
    h.send('sky', sky)
    h.say(text)
    assert.equal(h.f.replyAt('sky'), undefined, text)
    h.blocked(sky, /等待/u)
  }
  const h = fixture(t)
  h.send('sky', sky)
  h.say('刚才那条摄影还有吗？', { platform: 'two' })
  assert.deepEqual(h.match(sky), { kind: 'continue', key: 'sky' })
  h.send('street', street)
  h.say('刚才那条摄影还有吗？')
  assert.equal(h.f.replyAt('street'), undefined)
  assert.equal(h.inspect().prompt, '')
})

test('没接话、只简短回应和自动搁置都有具体原因，不是明确表态', t => {
  const h = fixture(t)
  h.send('a', sky)
  h.blocked(sky, /刚|等待|留些/u)
  h.step(7 * HOUR)
  h.blocked(sky, /没有回应|未回应|没.*接话/u)
  h.send('b', books)
  h.say('嗯')
  h.blocked(books, /简短/u)
  h.step(DAY)
  const next = '天文摄影 第二集'
  assert.deepEqual(h.match(next), { kind: 'revisit', key: 'a' })
  h.send('c', next, { followupOf: 'a' })
  h.step(DAY)
  h.blocked('天文摄影 第三集', /搁置|再提过/u)
  assert.equal(h.f.status('c'), '已搁置')
  h.say('我想继续聊聊天文摄影的细节')
  assert.deepEqual(h.match('天文摄影 第三集'), { kind: 'continue', key: 'c' })
})

test('明确拒绝、稍后再看和结束分别标记，随口提及不能覆盖，主动追问可重开', t => {
  for (const [reply, reason] of [
    ['不想再看了', /拒绝|不想|不感兴趣/u],
    ['回头再看吧', /稍后|回头|晚点/u],
    ['先放一放吧', /稍后|回头|晚点/u],
    ['这个话题聊完了', /聊完|结束/u],
  ] as const) {
    const h = fixture(t)
    h.send('a', sky)
    h.say(reply)
    h.blocked(sky, reason, true)
    h.step(DAY)
    h.say('今天路过天文摄影展')
    h.say('我也路过天文摄影展')
    h.say('你发的天文摄影我看过了')
    h.blocked('天文摄影 第二集', reason, true)
    assert.deepEqual(h.match(street), { kind: 'new' })
    h.say('天文摄影有没有后续？')
    assert.deepEqual(h.match('天文摄影 第二集'), { kind: 'continue', key: 'a' })
  }
})

test('普通问候重复、简短回应和免打扰不带 explicit，明确拒绝只针对相同问候', t => {
  const greeting = '早安，今天也慢慢来'
  const h = fixture(t)
  h.send('morning', greeting, { messageId: 'morning-id' })
  h.say('嗯')
  h.step(DAY)
  h.blocked(greeting, /简短/u)
  h.say('我今天很忙')
  h.blocked(greeting, /忙/u)
  h.step(5 * HOUR)
  h.say('以后不要再给我推荐这些了', { replyTo: 'morning-id' })
  h.blocked(greeting, /不想|拒绝/u, true)
  assert.deepEqual(h.match('今天晚饭吃了什么？'), { kind: 'new' })
})

test('忙碌和休息是暂时免打扰，既不替主人拒绝也不累计未回应', t => {
  for (const [message, reason] of [['我正在忙', /忙/u], ['我先睡了', /休息|打扰/u]] as const) {
    const h = fixture(t)
    h.send('a', sky)
    h.say(message)
    h.blocked(sky, reason)
    h.blocked(books, reason)
    h.step(11 * HOUR)
    assert.deepEqual(h.match(books), { kind: 'new' })
    assert.equal(h.f.replyAt('a'), undefined)
    assert.equal(h.inspect().silent, 0)
    h.blocked(sky, /打扰|搁置|不便/u)
  }
  const h = fixture(t)
  h.send('a', sky)
  h.say('我在忙，稍后再看')
  h.blocked(sky, /稍后/u, true)
  h.blocked(books, /忙/u)
  h.step(5 * HOUR)
  h.blocked(sky, /稍后/u, true)
  assert.deepEqual(h.match(books), { kind: 'new' })
})

test('短系列名要完整一致，分段中已发过的集数不算新进展', t => {
  const h = fixture(t)
  h.send('a', '星河 第一集')
  h.send('b', '星河 第二集')
  assert.equal(h.inspect().pending, 1)
  h.step(DAY)
  assert.deepEqual(h.match('星河探险 第三集'), { kind: 'new' })
  h.blocked('星河 EP1', /进展/u)
  assert.deepEqual(h.match('星河 第三集'), { kind: 'revisit', key: 'b' })
  h.send('c', '星河 第三集', { followupOf: 'b', messageId: 'third' })
  h.step(DAY)
  h.blocked('星河 第四集', /搁置/u)
  h.say('我晚点看', { replyTo: 'third' })
  h.blocked('星河 第四集', /稍后/u, true)
})

test('重提需要具体新信息或更晚的集数，不能用更新字样、换编号格式或倒序绕过', t => {
  const h = fixture(t)
  h.send('a', '天文摄影 第二集：流星轨迹')
  h.step(DAY)
  for (const title of ['天文摄影的新进展', '天文摄影有了新进展', '天文摄影：又有新消息了', '天文摄影更新：流星轨迹',
    '天文摄影后续暂无新进展', '天文摄影 第2集', '天文摄影 EP02', '天文摄影 第一集']) {
    h.blocked(title, /进展|新内容/u)
  }
  for (const title of ['天文摄影 第三集', '天文摄影 EP3', '天文摄影新进展：公布了彗星观测数据']) {
    assert.deepEqual(h.match(title), { kind: 'revisit', key: 'a' }, title)
  }
  h.step(14 * DAY)
  h.blocked('天文摄影 第三集', /搁置|太久|已久/u)
})

test('引用正文和消息编号仍可定位短标题，拦截原因不包含引用、标题、链接或标识', t => {
  const h = fixture(t)
  const body = '仅用于测试的引文 https://example.invalid/fixture-link'
  h.send('a', '摄影', { body, messageId: 'fixture-id' })
  h.send('b', books)
  h.say('这条我晚点再看', { quotedText: body, platform: 'two' })
  const result = h.blocked('摄影', /稍后|晚点/u, true)
  assert.equal(result.key, 'a')
  assert.doesNotMatch(result.reason!, /引文|摄影|fixture|https|这条我/u)
  h.say('能继续讲讲吗？', { replyTo: 'fixture-id' })
  assert.deepEqual(h.match('摄影'), { kind: 'continue', key: 'a' })
  assert.equal(h.f.replyAt('b'), undefined)
  const rows = h.db.prepare('SELECT * FROM companion_share_feedback').all()
  assert.doesNotMatch(JSON.stringify(rows), /引文|fixture-|这条我|继续讲讲|https/u)
  h.blocked('不要记住这段内容', /标题|内容|安全/u)
})

test('独立未回应轮次降低意愿，随时间逐步恢复，无需新来信或定时写库', t => {
  const h = fixture(t)
  const desire = () => adaptiveSharingDesire(h.inspect())
  const neutral = desire()
  h.send('sky', sky)
  h.send('street', street)
  h.send('books', books)
  const revision = h.db.prepare('SELECT total_changes() AS n')
  const before = revision.get()
  h.step(7 * HOUR)
  assert.equal(h.inspect().silent, 3)
  let previous = desire()
  assert.ok(previous < neutral)
  for (const hours of [17, 24, 12, 12]) {
    h.step(hours * HOUR)
    const current = desire()
    assert.ok(previous < current && current <= neutral, `${previous} -> ${current}`)
    previous = current
  }
  assert.equal(previous, neutral)
  assert.deepEqual(revision.get(), before)
})
