import assert from 'node:assert/strict'
import test from 'node:test'

import { parseOwnerIntent } from '../../src/host/dsh/owner-intent.ts'

/*
 * m110：验证过的主人在 QQ 私聊里用自然口气派活。
 *
 * 这一组测试守的是两件相反的事：
 *   1. 真在派活的话必须认出来（否则她只会回答"请你自己去面板改"）；
 *   2. 闲聊和只读查询必须**不**认（否则一句「你好」就能驱动宿主改配置）。
 */

const MUST_WORK = [
  '你把每天的NAS日报在QQ推送给我吧',
  '帮我把 NAS 日报改成每天晚上 9 点推送',
  '请你把日报推送改到 QQ 私聊',
  '给我新增一个每周一早上的备份任务',
  '帮我改一下',
  '把定时任务关了',
  '重启一下插件服务',
  '每日推送的目标换成这个群',
  '帮我排查一下日志',
]

const MUST_NOT_WORK = [
  '看看之前的对话',
  '你好',
  '早安',
  '晚安',
  '今天吃什么',
  '最近聊了什么',
  '刚才说了什么',
  '查一下之前的聊天记录',
  '我爱你',
  '嗯嗯',
]

for (const text of MUST_WORK) {
  test(`自然语言派活：${text}`, () => {
    const intent = parseOwnerIntent(text)
    assert.ok(intent.work, `期望认出是活儿，实际 ${JSON.stringify(intent)}`)
    // 原文要完整交给宿主，宿主只读主人当前消息的原文，不再二次加工。
    assert.equal(intent.work.text, text)
    // 不能顺带被认成别的动作。
    assert.equal(intent.browse, undefined)
    assert.equal(intent.send, undefined)
  })
}

for (const text of MUST_NOT_WORK) {
  test(`闲聊与只读查询不算派活：${text}`, () => {
    assert.deepEqual(parseOwnerIntent(text), {})
  })
}

test('显式前缀仍然优先，且续接 / 工作区目标不受自然语言规则影响', () => {
  assert.deepEqual(parseOwnerIntent('/dsh 看看日报'), { work: { text: '看看日报' } })
  assert.deepEqual(parseOwnerIntent('DSH工作：看看日报'), { work: { text: '看看日报' } })
  assert.deepEqual(parseOwnerIntent('/dsh 续接 abc：继续改日报'), { work: { text: '继续改日报', sessionId: 'abc' } })
  assert.deepEqual(parseOwnerIntent('/dsh 工作区 ws-1：改日报'), { work: { text: '改日报', workspaceId: 'ws-1' } })
})

test('浏览器请求优先于自然语言派活，不会被当成宿主操作', () => {
  // 这句话同时含"帮我"与"查"，但它是浏览器请求：必须只返回 browse。
  assert.deepEqual(parseOwnerIntent('请帮我用内置浏览器查公开网页'), { browse: true })
})

test('发送指令解析失败时不会退化成任意宿主操作', () => {
  // "发送 QQ群 abc：给我把日报改成推送" —— 群号不合法，SEND 失败；
  // 但它含"给我…改成"，自然语言那一道门会接住，这是有意的（主人确实在派活）。
  const intent = parseOwnerIntent('发送 QQ群 abc：给我把日报改成推送')
  assert.equal(intent.send, undefined)
  assert.ok(intent.work)
})

test('超长消息与空消息不产生意图', () => {
  assert.deepEqual(parseOwnerIntent(''), {})
  assert.deepEqual(parseOwnerIntent('   '), {})
  assert.deepEqual(parseOwnerIntent('帮我改日报' + '字'.repeat(8000)), {})
})

test('多行输入只按第一行判断，但原文完整保留', () => {
  const text = '你帮我改一下日报\n今天好累，先睡了'
  const intent = parseOwnerIntent(text)
  assert.equal(intent.work?.text, text)
})
