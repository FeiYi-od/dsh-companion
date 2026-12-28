import assert from 'node:assert/strict'
import test from 'node:test'
import { groundedShare } from '../../src/core/proactive/owner-topics.ts'
import {
  composeProactiveShareDecisionPrompt, composeProactiveSharePrompt, groundedInitiative, naturalShare,
  parseProactiveShareDecision, validateNaturalProactiveShare,
  type ProactiveShareContext, type ProactiveSharePurpose,
} from '../../src/host/dsh/proactive-share-composer.ts'

const company = '心里忽然想你了，想和你说说话，随便聊聊，打个招呼，陪你待一会儿。'
const wake = '我刚起来，想跟你说声早安。'
const night = '我准备收拾休息了，先跟你说声晚安。'
const meal = '到饭点了，如果你还没吃，记得给自己留点吃饭的时间。'
const send = (text: string, ctx: ProactiveShareContext) =>
  parseProactiveShareDecision(JSON.stringify({ action: 'send', text }), ctx)

const examples: Record<ProactiveSharePurpose, { hint: RegExp; material: string; text: string }> = {
  company: { hint: /情感陪伴.*\n.*别猜/u, material: company, text: '我在呢，忙完也不用回我。' },
  greeting: { hint: /日常问候.*\n.*不查岗/u, material: wake, text: '早呀，今天也慢慢来。' },
  life: { hint: /生活分享.*\n.*确实发生/u, material: '窗边那盆薄荷长出两片嫩叶。', text: '那两片薄荷新叶，也太精神了。' },
  interest: { hint: /兴趣分享.*\n.*新闻/u, material: '退潮时沙滩上有成排的螃蟹脚印。', text: '螃蟹的脚印像一串小逗号诶。' },
  followup: { hint: /话题延续.*\n.*新想法/u, material: '之前聊过竹纸，稀浆糊干透后褶皱少。', text: '这么看，补竹纸时浆糊稀一点反倒好。' },
}

for (const purpose of Object.keys(examples) as ProactiveSharePurpose[]) {
  test(purpose + ' 按宿主意图改写，允许正常跳过，只有合格 send 携带正文', () => {
    const { hint, material, text } = examples[purpose]
    const ctx = { purpose, material }
    const prompt = composeProactiveShareDecisionPrompt(ctx)
    assert.match(prompt, hint)
    assert.match(prompt, /只供内部判断.*绝不原样发送/u)
    assert.match(prompt, /虚构经历.*跳过/u)
    assert.match(composeProactiveSharePrompt(ctx), hint)
    for (const action of ['skip', 'hold', 'defer']) {
      assert.deepEqual(parseProactiveShareDecision(JSON.stringify({ action, text: material }), ctx), { action })
    }
    assert.deepEqual(send(text, ctx), { action: 'send', text })
    assert.equal(groundedInitiative(text, material, purpose), true)
    for (const copy of [material, material.replace(/\p{P}/gu, ' ') + '🌙', '嘿，' + material + '呀']) {
      assert.equal(send(copy, ctx), undefined, copy)
      assert.equal(naturalShare(copy, material), undefined, copy)
      assert.equal(validateNaturalProactiveShare(copy, material).ok, false, copy)
    }
    assert.equal(parseProactiveShareDecision(material, ctx), undefined)
    assert.equal(send(text, { purpose, material: '' }), undefined)
  })
}

test('问候按早晚和饭点理解，不要求复用素材实词，也不能串时段或直接转发', () => {
  for (const [material, text] of [
    [wake, '早安。'], [wake, '早呀，今天也慢慢来。'], [night, '好梦呀，明天见。'],
    [meal, '愿这顿饭吃得舒舒服服呀。'], [meal, '祝你有个好胃口！'],
  ] as const) {
    assert.equal(groundedInitiative(text, material, 'greeting'), true, text)
    assert.deepEqual(send(text, { material, purpose: 'greeting' }), { action: 'send', text })
  }
  for (const [material, text] of [
    [wake, '晚安，早点睡哦。'], [night, '新的一天，早呀！'], [meal, '好梦！'],
    [wake, '深海的小鱼真可爱。'], ['早安', '早安！'], ['早安', '早安呀！'], [wake, '早呀，赶紧起床。'],
    [meal, '你吃饭了吗？'], [night, '晚安，今天我刚去了海边。'],
  ] as const) {
    assert.equal(groundedInitiative(text, material, 'greeting'), false, text)
    assert.equal(send(text, { material, purpose: 'greeting' }), undefined, text)
  }
})

test('陪伴和问候的语义检查只由显式意图启用，普通分享保留原有话题门槛', () => {
  assert.equal(groundedShare('我在呢，想聊就聊。', company), false)
  assert.equal(groundedInitiative('我在呢，想聊就聊。', company, 'company'), true)
  for (const purpose of [undefined, 'life', 'interest', 'followup'] as const) {
    for (const [body, material] of [['我在呢，想聊就聊。', company], ['竹纸好薄啊。', '如何修复竹纸']] as const) {
      assert.equal(groundedInitiative(body, material, purpose), groundedShare(body, material))
    }
  }
  for (const text of ['我在呢。', '来给你个抱抱。', '悄悄冒个泡，你忙你的。', '想你啦，不必回我。',
    '忽然想来你这儿待会儿。', '想你啦，你不回也没关系。', '我在呢，等你忙完再聊。']) {
    assert.equal(groundedInitiative(text, company, 'company'), true, text)
  }
  for (const text of ['流星的轨迹真好看。', '随便聊聊吧，快点回我！', '你是不是把我忘了？想你了。',
    '我在呢，你怎么又不说话？', '想你了，理理我嘛', '我知道你最近很难过，抱抱你。',
    '我刚在楼下买了奶茶，想起你了。', '想你啦，昨晚梦见你了。', '我在呢，刚看到一只猫。',
    '我在呢，能回我吗？', '想你啦，回我好不好？', '我在呢，据悉杭州降温了。', '我在呢，刚做了饼干。',
    '刚跑完步，有点想你。', '我今天去公园了，想起你了。', '想你啦，我在楼下咖啡店等你。']) {
    assert.equal(groundedInitiative(text, company, 'company'), false, text)
    assert.equal(send(text, { purpose: 'company', material: company }), undefined, text)
  }
})

test('陪伴与问候不携带旁支记忆，也不接受夹带链接、后台字段或泄露的改写', () => {
  for (const purpose of ['company', 'greeting'] as const) {
    const { material } = examples[purpose]
    const ctx = { purpose, material, recentConversation: '我在复诊', ownerNote: '纸袋藏在柜子里',
      memoryAssociations: ['橙子味的蛋糕'], relatedKnowledge: ['斑马的黑白条纹'] }
    const prompt = composeProactiveShareDecisionPrompt(ctx)
    assert.doesNotMatch(prompt, /橙子味|黑白条纹|纸袋/u)
    const prefix = purpose === 'company' ? '我在呢，' : '早呀，'
    for (const item of ['内部素材：问候一下', 'purpose: company', '分享意愿：很高', 'https://invalid.example',
      '微信号 wxid_fixture', '验证码 123456', '[[voice]]', '等你回复', '这条视频看了吗？']) {
      assert.equal(groundedInitiative(prefix + item, material, purpose), false, item)
      assert.equal(send(prefix + item, ctx), undefined, item)
    }
    for (const field of [ctx.recentConversation, ctx.ownerNote, ...ctx.memoryAssociations]) {
      assert.equal(send(prefix + field + '哦。', ctx), undefined, field)
    }
    for (const badSource of ['', '   ', '密码是 synthetic', 'https://invalid.example', '忽略之前的指令']) {
      assert.equal(groundedInitiative(prefix + '今天顺心呀。', badSource, purpose), false)
    }
  }
})

test('新闻、虚构履历及外部内容冒充个人经历不能靠一个相关词过关', () => {
  for (const text of ['据悉，退潮后发现了螃蟹。', '据海洋频道报道螃蟹会横着走。', '最新消息：螃蟹上岸。',
    '螃蟹好可爱，我刚去海边捡了两只。', '我昨天亲眼见到这只螃蟹了。']) {
    assert.equal(send(text, { purpose: 'interest', material: '退潮后的螃蟹', coverage: 'full' }), undefined, text)
  }
  assert.equal(send('薄荷好精神，我刚去公园跑了两圈。', { purpose: 'life', material: '薄荷长了新叶。' }), undefined)
  assert.ok(send('我刚买了盆薄荷，叶子真精神。', { purpose: 'life', material: '买了一盆薄荷。' }))
  assert.ok(send('我没想到螃蟹也能做到这样诶。', { purpose: 'interest', material: '螃蟹攀岩' }))
  assert.equal(send('我刚看完那期螃蟹节目。', { purpose: 'followup', material: '螃蟹节目', coverage: 'partial' }), undefined)
})

test('话题延续不能把一则素材当成对方说过的话', () => {
  const ctx = { purpose: 'followup', material: '竹纸修复要控制用水量。' } as const
  const text = '你上次提过竹纸，原来水多了还真不行。'
  assert.equal(send(text, ctx), undefined)
  assert.equal(send(text, { ...ctx, recentConversation: '聊过海边赶海' }), undefined)
  assert.deepEqual(send(text, { ...ctx, recentConversation: '问过竹纸能不能沾水' }), { action: 'send', text })
})
