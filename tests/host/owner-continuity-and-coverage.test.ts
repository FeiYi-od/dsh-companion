import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createOwnerContinuity } from '../../src/host/dsh/owner-continuity.ts'
import type { OwnerContinuityInput } from '../../src/host/dsh/owner-continuity.ts'
import { detectSubQuestions, reviewReply } from '../../src/host/dsh/reply-coverage.ts'
import type { ReplyDraft } from '../../src/host/dsh/reply-reading.ts'
import { validateNaturalProactiveShare } from '../../src/host/dsh/proactive-share-composer.ts'

const TABLE = 'companion_owner_continuity'
const CHANNELS = new Set(['qq', 'wechat', 'bilibili', 'douyin'])
const DAY_MS = 24 * 3600_000

type Clock = { now: number; owner: string }

function make(db: DatabaseSync | undefined, clock: Clock, extra: Partial<OwnerContinuityInput> = {}) {
  return createOwnerContinuity({
    now: () => clock.now,
    identity: () => clock.owner,
    channelOf: (sessionId: string) => (CHANNELS.has(sessionId) ? sessionId : undefined),
    channels: () => ({ wechat: { loggedIn: true }, bilibili: { loggedIn: true }, douyin: { loggedIn: true } }),
    ...(db ? { db } : {}),
    ...extra,
  })
}

function rows(db: DatabaseSync, identity: string): readonly { id: number; channel: string; role: string; text: string; at_ms: number }[] {
  return db.prepare(`SELECT id, channel, role, text, at_ms FROM ${TABLE} WHERE identity = ? ORDER BY at_ms ASC, id ASC`)
    .all(identity) as unknown as readonly { id: number; channel: string; role: string; text: string; at_ms: number }[]
}

function listed(rendered: string): readonly string[] {
  return rendered.split('\n').filter(line => line.startsWith('{'))
}

test('跨平台上下文落库：重启后 24h 内完整恢复，超 24h 过期，敏感内容不入库', () => {
  const clock: Clock = { now: 1_000_000, owner: 'owner-alpha' }
  const db = new DatabaseSync(':memory:')
  const live = make(db, clock)

  live.writer('wechat', '主人')?.('微信里约了周六下午去看画展')
  clock.now += 60_000
  live.writer('bilibili', '你')?.('B站这边我记下了，周六两点见')
  clock.now += 60_000
  live.writer('douyin', '主人')?.('抖音私信里说想吃那家糖水铺')
  clock.now += 60_000
  live.writer('qq', '主人')?.('验证码是刚才那条，别记住')
  clock.now += 60_000
  live.writer('wechat', '主人')?.('链接 https://private.example.com/abc 你看看')
  live.writer('douyin', '主人')?.('[CQ:image,file=secret.png] 看看这张')

  // 服务重启：丢掉旧实例，用同一个 DatabaseSync 重建
  const restarted = make(db, clock)
  const onQq = restarted.render('qq')
  assert.match(onQq, /画展/u)
  assert.match(onQq, /周六两点见/u)
  assert.match(onQq, /糖水铺/u)
  assert.doesNotMatch(onQq, /验证码/u)
  assert.doesNotMatch(onQq, /private\.example\.com|CQ:|secret\.png/u)

  // 微信视角：能看到别处说的话，但不重复自己刚说的
  const onWechat = restarted.render('wechat')
  assert.match(onWechat, /糖水铺/u)
  assert.match(onWechat, /周六两点见/u)
  assert.doesNotMatch(onWechat, /画展/u)

  // 库里也不允许留下敏感词/裸链接
  const dump = JSON.stringify(rows(db, 'owner-alpha'))
  assert.doesNotMatch(dump, /验证码|private\.example\.com|CQ:|secret\.png/u)

  // 超过 24h 窗口：全部自动过期（再次重启也不回来）
  clock.now += DAY_MS
  const expired = make(db, clock)
  const after = expired.render('qq')
  assert.doesNotMatch(after, /画展|周六两点见|糖水铺/u)
  assert.equal(listed(after).length, 0)
})

test('主人在 24h 窗口内的跨平台上下文按时间顺序渲染，并标注来源平台与角色', () => {
  const clock: Clock = { now: 2_000_000, owner: 'owner-order' }
  const db = new DatabaseSync(':memory:')
  const chats = make(db, clock)
  chats.writer('wechat', '主人')?.('先去买票再吃饭')
  clock.now += 30 * 60_000
  chats.writer('douyin', '你')?.('票买好了，七点半开场')

  const text = make(db, clock).render('qq')
  const lines = listed(text)
  assert.equal(lines.length, 2)
  const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>
  const second = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>
  assert.equal(first['来源'], '微信')
  assert.equal(first['发言'], '主人')
  assert.match(String(first['摘要']), /买票/u)
  assert.equal(first['分钟前'], 30)
  assert.equal(second['来源'], '抖音')
  assert.equal(second['发言'], '你')
  // 自己所在的平台不进入「其他私聊的近期片段」
  assert.doesNotMatch(make(db, clock).render('wechat'), /先去买票再吃饭/u)
  // 未绑定的会话 ID 不产生上下文
  assert.equal(make(db, clock).render('unknown-platform'), '')
})

test('多平台并存时均衡渲染，单一平台刷屏不会挤掉其他平台，且受条目与字符预算约束', () => {
  const clock: Clock = { now: 5_000_000, owner: 'owner-balanced' }
  const db = new DatabaseSync(':memory:')
  const chats = make(db, clock, { renderLimit: 5, maxEntries: 10 })

  for (let i = 0; i < 12; i++) {
    clock.now += 1000
    chats.writer('wechat', '主人')?.(`微信刷屏第${i}条，说点有的没的`)
  }
  clock.now += 1000
  chats.writer('bilibili', '你')?.('B站那边只回了一句')
  clock.now += 1000
  chats.writer('douyin', '主人')?.('抖音那边也留了一句')

  const rendered = chats.render('qq')
  assert.match(rendered, /B站那边只回了一句/u)
  assert.match(rendered, /抖音那边也留了一句/u)
  const lines = listed(rendered)
  assert.equal(lines.length, 5)
  assert.ok(lines.length <= 5)

  // maxEntries 裁剪：超出上限的最旧记录同时从内存与库里消失
  const stored = rows(db, 'owner-balanced')
  assert.equal(stored.length, 10)
  assert.ok(!stored.some(row => row.text.includes('第0条')))
  assert.ok(stored.some(row => row.text.includes('第11条')))

  // 字符预算：默认 10 条上限也会被 1600 字总预算压住
  const budgetClock: Clock = { now: 9_000_000, owner: 'owner-budget' }
  const longChats = make(db, budgetClock)
  for (let i = 0; i < 12; i++) {
    budgetClock.now += 1000
    longChats.writer('wechat', '主人')?.('很长的对话片段'.repeat(20) + i)
  }
  budgetClock.now += 1000
  longChats.writer('bilibili', '你')?.('B站这边补一句')
  const longText = longChats.render('qq')
  assert.ok(longText.length <= 1600, `rendered ${longText.length} chars`)
  assert.ok(listed(longText).length >= 2)
  assert.ok(listed(longText).length <= 10)
})

test('不同 identity 严格隔离，解绑 clear() 清除全部人设和世界的旧主人片段', () => {
  const clock: Clock = { now: 20_000_000, owner: 'alpha' }
  const db = new DatabaseSync(':memory:')
  const chats = make(db, clock)

  chats.writer('wechat', '主人')?.('甲主人的微信私聊内容')
  clock.now += 1000
  chats.writer('bilibili', '你')?.('甲主人在B站的回话')
  clock.now += 1000
  clock.owner = 'beta'
  chats.writer('douyin', '主人')?.('乙主人的抖音私聊内容')

  const betaView = chats.render('qq')
  assert.match(betaView, /乙主人的抖音私聊内容/u)
  assert.doesNotMatch(betaView, /甲主人/u)

  clock.owner = 'alpha'
  const alphaView = make(db, clock).render('qq')
  assert.match(alphaView, /甲主人的微信私聊内容/u)
  assert.match(alphaView, /甲主人在B站的回话/u)
  assert.doesNotMatch(alphaView, /乙主人/u)

  const clearing = make(db, clock)
  clearing.render('qq')
  clearing.clear()
  assert.equal(rows(db, 'alpha').length, 0)
  assert.equal(rows(db, 'beta').length, 0)
  assert.doesNotMatch(make(db, clock).render('qq'), /甲主人/u)
  assert.doesNotMatch(make(db, { now: clock.now, owner: 'beta' }).render('qq'), /乙主人/u)
  assert.deepEqual(chats.events('wechat'), [])
})

test('撤回的消息从内存与库中剔除，aborted signal 不落盘', () => {
  const clock: Clock = { now: 30_000_000, owner: 'gamma' }
  const db = new DatabaseSync(':memory:')
  const chats = make(db, clock)

  const controller = new AbortController()
  chats.writer('wechat', '主人', controller.signal)?.('这条消息稍后会撤回')
  clock.now += 1000
  chats.writer('wechat', '你')?.('这条消息会留下来')
  assert.match(chats.render('qq'), /这条消息稍后会撤回/u)
  assert.ok(rows(db, 'gamma').some(row => row.text.includes('稍后会撤回')))

  controller.abort()
  assert.doesNotMatch(chats.render('qq'), /这条消息稍后会撤回/u)
  assert.ok(rows(db, 'gamma').every(row => !row.text.includes('稍后会撤回')))

  const dead = new AbortController()
  dead.abort()
  assert.equal(chats.writer('wechat', '主人', dead.signal), undefined)
  assert.ok(rows(db, 'gamma').every(row => !row.text.includes('已废弃')))

  const after = make(db, clock).render('qq')
  assert.match(after, /这条消息会留下来/u)
  assert.doesNotMatch(after, /这条消息稍后会撤回/u)
})

test('不传 db 时保持纯内存模式：默认 6h 窗口、20 条上限、6 条渲染', () => {
  const clock: Clock = { now: 40_000_000, owner: 'memory-only' }
  const chats = make(undefined, clock)
  chats.writer('wechat', '主人')?.('六小时内还能看到')
  clock.now += 7 * 3600_000
  assert.doesNotMatch(chats.render('qq'), /六小时内还能看到/u)
  // 重启即丢（没有数据库）
  const fresh = make(undefined, clock)
  chats.writer('wechat', '主人')?.('纯内存的一条')
  assert.doesNotMatch(fresh.render('qq'), /纯内存的一条/u)
})

function single(text: string): ReplyDraft {
  return { unanswered: [{ eventId: 'only', text }], quotes: new Map(), carry: new Map() } as unknown as ReplyDraft
}
function burst(a: string, b: string): ReplyDraft {
  return {
    unanswered: [{ eventId: 'one', text: a }, { eventId: 'two', text: b }],
    quotes: new Map(),
    carry: new Map([['one', '看得到，是上次那本书。']]),
  } as unknown as ReplyDraft
}

test('detectSubQuestions 识别单条消息里的多个独立问题，并排除感叹与碎片', () => {
  const numbered = detectSubQuestions('1. 明天几点出发？\n2. 需要带伞吗？')
  assert.deepEqual([...numbered], ['明天几点出发？', '需要带伞吗？'])

  const chinese = detectSubQuestions('一、早餐吃什么？二、晚饭怎么安排？')
  assert.equal(chinese.length, 2)
  assert.match(chinese[0] ?? '', /早餐/u)
  assert.match(chinese[1] ?? '', /晚饭/u)

  const twoAsks = detectSubQuestions('明天会下雨吗？要不要带伞？')
  assert.equal(twoAsks.length, 2)

  const compound = detectSubQuestions('今天上课到几点，顺便问下明天要不要带早读')
  assert.equal(compound.length, 2)

  const lines = detectSubQuestions('帮我查下明天的天气\n另外快递有没有到')
  assert.equal(lines.length, 2)

  // 单一问句不拆、纯感叹/碎片不拆、重复内容去重
  assert.equal(detectSubQuestions('明天几点出发？').length, 1)
  assert.equal(detectSubQuestions('太好了！').length, 0)
  assert.equal(detectSubQuestions('?？').length, 0)
  assert.equal(detectSubQuestions('嗯').length, 0)
  assert.equal(detectSubQuestions('   ').length, 0)
  assert.equal(detectSubQuestions('明天几点出发？明天几点出发？').length, 1)
})

test('单条消息含多个问题时触发漏答核对并补全遗漏项，且不越过全部守卫', async () => {
  const draft = single('1. 明天几点出发？\n2. 需要带伞吗？')
  let calls = 0
  const prompts: string[] = []
  const result = await reviewReply(draft, '明天早上八点出发。', async (system, user) => {
    calls++
    prompts.push(system)
    const payload = JSON.parse(user) as { messages: readonly { number: number; question: string }[]; final: string }
    assert.equal(payload.messages.length, 2)
    assert.equal(payload.messages[1]?.question, '需要带伞吗？')
    assert.match(payload.final, /明天早上八点出发/u)
    return JSON.stringify([
      { number: 2, answer: '预报说没雨，伞可以不带。' },
      { number: 1, answer: '早上八点出发。' },
    ])
  })
  assert.equal(calls, 1)
  assert.equal(prompts[0]?.includes('已按其中的独立问题拆成多条'), true)
  assert.equal(result?.count, 1)
  assert.equal(result?.checked, true)
  assert.equal(result?.requested, true)
  assert.equal(result?.text, '预报说没雨，伞可以不带。\n\n明天早上八点出发。')

  // 守卫：链接/敏感词/超长/与 final 重叠/越界编号 一律不入正文
  const guarded = await reviewReply(draft, '明天早上八点出发。', async () => JSON.stringify([
    { number: 2, answer: '点这个 https://example.com 就行' },
    { number: 2, answer: '很长的'.repeat(90) },
    { number: 2, answer: '早上八点出发。' },
    { number: 3, answer: '额外内容' },
  ]))
  assert.equal(guarded?.count, 0)
  assert.equal(guarded?.text, '明天早上八点出发。')

  // draft.replaced 守卫：被替换的草稿不再核对
  const replaced = {
    unanswered: [{ eventId: 'only', text: '1. 明天几点出发？\n2. 需要带伞吗？' }],
    quotes: new Map(), carry: new Map(), replaced: true,
  } as unknown as ReplyDraft
  let replacedCalls = 0
  assert.equal(await reviewReply(replaced, '好', async () => { replacedCalls++; return '[]' }), undefined)
  assert.equal(replacedCalls, 0)
})

test('普通单问句不触发额外模型调用；多消息连发与引用可见性保持回归一致', async () => {
  let calls = 0
  const plain = single('今天天气怎么样？')
  assert.equal(await reviewReply(plain, '今天是晴天。', async () => { calls++; return '[]' }), undefined)
  assert.equal(calls, 0)

  // 三条子问题也只补真正答漏的那条
  const three = single('1. 几点出发？\n2. 带不带伞？\n3. 谁去买票？')
  const filled = await reviewReply(three, '七点出发，我去买票。', async () => JSON.stringify([
    { number: 2, answer: '外面风大，带上伞吧。' },
    { number: 1, answer: '七点出发。' },
  ]))
  assert.equal(filled?.count, 1)
  assert.equal(filled?.text, '外面风大，带上伞吧。\n\n七点出发，我去买票。')

  // 多消息连发：遗漏的早先问题照旧补答，已有草稿用 reuse
  const multi = await reviewReply(burst('早上吃的啥？', '天气怎么样？'), '今天阴天。',
    async () => JSON.stringify([{ number: 1, answer: 'reuse' }]))
  assert.equal(multi?.count, 1)
  assert.equal(multi?.text, '看得到，是上次那本书。\n\n今天阴天。')
  assert.equal((await reviewReply(burst('早上吃的啥？', '天气怎么样？'), '今天阴天。', async () => 'not json'))?.text, '今天阴天。')

  // 引用可见性：引用是传输事实，看不到原文就如实说明
  const quoted = {
    unanswered: [{ eventId: 'one', text: '能看到刚才那条引用吗', quoteId: '12' }, { eventId: 'two', text: '你读到哪里了' }],
    quotes: new Map([['one', '书名']]), carry: new Map([['one', '看得到，是上次那本书。']]),
  } as unknown as ReplyDraft
  const visibilityReply = await reviewReply(quoted, '看到第十章了。', async () => { throw Error('不该调用模型') })
  assert.equal(visibilityReply?.text, '看得到，是上次那本书。\n\n看到第十章了。')
  quoted.quotes?.clear()
  assert.match((await reviewReply(quoted, '读完开头了。', async () => ''))?.text ?? '', /原文我没读到/u)
  // 已答过的引用问题不重复补答
  assert.equal((await reviewReply(quoted, '引用看到了。读到第十章了。', async () => ''))?.count, 0)
})

test('validateNaturalProactiveShare 拦截裸链接、超长段落、播报腔与照抄原始素材', () => {
  const rawSource = '今晚散步的时候风挺大，路边的银杏落了一地，像是把整条街铺成了浅金色'

  const natural = validateNaturalProactiveShare('回去路上风好大，银杏落了一地诶，你那边凉不凉', rawSource)
  assert.deepEqual([...natural.reasons], [])
  assert.equal(natural.ok, true)

  const link = validateNaturalProactiveShare('你点开看看 https://example.com/a/b 就知道啦')
  assert.equal(link.ok, false)
  assert.ok(link.reasons.includes('bare-link'))

  const longParagraph = validateNaturalProactiveShare('啊'.repeat(261))
  assert.equal(longParagraph.ok, false)
  assert.ok(longParagraph.reasons.includes('paragraph-too-long'))

  const copy = validateNaturalProactiveShare('今晚散步的时候风挺大，路边的银杏落了一地', rawSource)
  assert.equal(copy.ok, false)
  assert.ok(copy.reasons.includes('copies-source'))

  const robotic = validateNaturalProactiveShare('摘要如下：今晚降温，记得添衣。')
  assert.equal(robotic.ok, false)
  assert.ok(robotic.reasons.includes('robotic'))

  const markup = validateNaturalProactiveShare('先说一句\n```json\n{"a":1}\n```')
  assert.equal(markup.ok, false)
  assert.ok(markup.reasons.includes('markup'))

  const empty = validateNaturalProactiveShare('   ')
  assert.equal(empty.ok, false)
  assert.deepEqual([...empty.reasons], ['empty'])

  // 没有素材时只做风格与格式校验
  assert.equal(validateNaturalProactiveShare('刚晾完浆糊，手上还带着点面粉味儿').ok, true)
})
