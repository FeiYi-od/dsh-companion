import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOwnerContinuity } from '../../src/host/dsh/owner-continuity.ts'
import { inferPlatform } from '../../src/core/platform/infer.ts'

test('主人换平台继续对话，连接状态实时读取，撤回、过期、解绑和人设切换后不复用', () => {
  let now = 0
  let owner = 'first'
  let online = true
  const chats = createOwnerContinuity({
    now: () => now, identity: () => owner,
    channelOf: sid => ['qq', 'wechat', 'zhihu', 'douyin'].includes(sid) ? sid : undefined,
    channels: () => ({ wechat: { loggedIn: online }, douyin: { loggedIn: true, relay: false } }),
  })
  const signal = new AbortController()
  chats.writer('wechat', '主人', signal.signal)?.('约好明晚去图书馆')
  chats.writer('wechat', '你')?.('好，我会带上那本画册。')
  chats.writer('wechat', '主人')?.('验证码是示例内容')
  chats.writer('other', '主人')?.('未绑定私聊的内容')
  const qq = chats.render('qq')
  assert.match(qq, /微信已连接/u)
  assert.match(qq, /抖音已登录，自动回复关闭/u)
  assert.match(qq, /图书馆/u)
  assert.match(qq, /画册/u)
  assert.doesNotMatch(qq, /验证码|未绑定私聊/u)
  assert.doesNotMatch(chats.render('wechat'), /图书馆/u)
  assert.equal(chats.render('group'), '')
  signal.abort()
  online = false
  assert.match(chats.render('zhihu'), /微信未登录/u)
  assert.doesNotMatch(chats.render('zhihu'), /图书馆/u)
  now += 7 * 3600_000
  assert.doesNotMatch(chats.render('qq'), /画册/u)
  const late = chats.writer('qq', '你')
  chats.clear()
  late?.('解绑以后才送达的消息')
  assert.doesNotMatch(chats.render('wechat'), /解绑以后/u)
  chats.writer('qq', '主人')?.('切换前的内容')
  assert.match(chats.render('douyin'), /切换前/u)
  owner = 'second'
  assert.doesNotMatch(chats.render('wechat'), /切换前/u)
})
test('跨平台私聊不能改变回复目标', () => {
  for (const id of ['zhihu', 'xiaoheihe', 'wechat', 'bilibili', 'douyin', 'tieba']) {
    assert.equal(inferPlatform(id + ':dm:fixture'), id)
  }
  assert.equal(inferPlatform('snowluma:private:fixture'), 'qq-snowluma')
})
