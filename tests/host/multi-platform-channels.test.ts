import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

import { createWechatChannelClient, type WechatInbound, type WechatRecallNotice } from '../../src/channels/wechat/channel-client.ts'
import { createXiaoheiheChannelClient, type XiaoheiheInbound } from '../../src/channels/xiaoheihe/channel-client.ts'
import { createContactStore } from '../../src/core/identity/contacts.ts'
import { createIdentityResolver } from '../../src/core/identity/resolver.ts'
import { buildPlatformStatuses } from '../../src/core/platform/registry.ts'
import { createDeferredDelivery } from '../../src/host/dsh/deferred-delivery.ts'
import { proxyToWechatChannel } from '../../src/host/dsh/wechat-proxy.ts'
import { proxyToXiaoheiheChannel } from '../../src/host/dsh/xiaoheihe-proxy.ts'
import type { PanelRequest } from '../../src/host/dsh/client-routes.ts'

test('WechatChannelClient 拉取消息/撤回、保留 uncertain 回执，且支持安全代理白名单', async () => {
  const received: WechatInbound[] = []
  const recalls: WechatRecallNotice[] = []
  let pollCount = 0

  const mockFetch: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/state')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            backend: 'wechatpadpro',
            loggedIn: true,
            selfWxid: 'wxid_bot_001',
            selfNickname: '测试助手',
            selfAlias: 'bot_demo_id',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (url.includes('/messages')) {
      pollCount += 1
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            ok: true,
            data: {
              nextSince: 2,
              messages: [
                {
                  seq: 1,
                  msgId: 'wxm-1',
                  conversationId: 'wechat:dm:wxid_peer1',
                  senderWxid: 'wxid_peer1',
                  senderAlias: 'real_alice_01',
                  senderNickname: 'Alice',
                  text: '在吗',
                  atMe: false,
                  timestamp: 1764820000000,
                },
                {
                  seq: 2,
                  recalledMsgId: 'wxm-1',
                  conversationId: 'wechat:dm:wxid_peer1',
                  senderWxid: 'wxid_peer1',
                },
              ],
            },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        )
      }
      return new Response(JSON.stringify({ ok: true, data: { nextSince: 2, messages: [] } }), { status: 200 })
    }
    if (url.endsWith('/send')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string }
      if (body.text === 'trigger-uncertain') {
        return new Response(JSON.stringify({ ok: false, data: { status: 'uncertain', reason: '回执超时' } }), { status: 200 })
      }
      return new Response(JSON.stringify({ ok: true, data: { status: 'acked', chunks: 1 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  let scheduled: (() => void) | undefined
  const client = createWechatChannelClient({
    onMessage: (m) => {
      received.push(m)
    },
    onRecall: (n) => {
      recalls.push(n)
    },
    log: () => {},
    fetch: mockFetch,
    setTimer: (fn) => {
      scheduled = fn
      return 1
    },
    clearTimer: () => {
      scheduled = undefined
    },
  })

  client.start()
  await new Promise((r) => setTimeout(r, 20))

  assert.equal(received.length, 1)
  assert.equal(received[0]?.platform, 'wechat')
  assert.equal(received[0]?.senderAlias, 'real_alice_01')
  assert.equal(recalls.length, 1)
  assert.equal(recalls[0]?.messageId, 'wxm-1')
  assert.equal(recalls[0]?.botUin, 'wxid_bot_001')
  assert.equal(client.status().loggedIn, true)
  assert.equal(client.status().backend, 'wechatpadpro')

  const okSend = await client.send({ conversation: 'wechat:dm:wxid_peer1', text: '在的' })
  assert.equal(okSend.ok, true)

  const uncertainSend = await client.send({ conversation: 'wechat:dm:wxid_peer1', text: 'trigger-uncertain' })
  assert.equal(uncertainSend.ok, false)
  if (!uncertainSend.ok) assert.equal(uncertainSend.status, 'uncertain')
  client.stop()
  assert.equal(scheduled, undefined)
  assert.equal(client.status().loggedIn, false)
  assert.equal((await client.send({ conversation: 'wechat:dm:wxid_peer1', text: '已停止' })).ok, false)

  // Proxy allowlist check
  const blockedReq: PanelRequest = {
    channel: 'http',
    method: 'POST',
    path: '/dsh-companion/wechat/proxy',
    headers: {},
    body: { path: '/dangerous/exec', method: 'POST' },
  }
  const blockedRes = await proxyToWechatChannel(blockedReq, { fetch: mockFetch })
  assert.equal(blockedRes.ok, false)
})

for (const platform of ['wechat', 'xiaoheihe'] as const) {
  test(platform + ' 交付失败后退避重试，退出再换号不会确认新账号消息或误判重复', async (t) => {
    const cursors: string[] = []
    const delivered: string[] = []
    const delays: number[] = []
    let scheduled: (() => void) | undefined
    let account = 'bot-a'
    let failures = 2
    const createClient = platform === 'wechat' ? createWechatChannelClient : createXiaoheiheChannelClient
    const client = createClient({
      log: () => {},
      setTimer: (fn, delay) => { scheduled = fn; delays.push(delay) },
      clearTimer: () => {},
      fetch: async (input) => {
        const url = new URL(String(input))
        if (url.pathname === '/state') return Response.json({ ok: true, data: {
          loggedIn: !!account, selfWxid: account, heyboxId: account,
        } })
        const since = url.searchParams.get('since') ?? ''
        cursors.push(since)
        const messages = account && since === '0'
          ? ['one', 'two'].map((id) => ({ id, conversation: platform + ':dm:peer', senderId: 'peer', text: id })) : []
        return Response.json({ ok: true, data: { nextSince: 2, messages } })
      },
      onMessage: (message: WechatInbound | XiaoheiheInbound) => {
        if (message.eventId === 'two' && failures-- > 0) throw new Error('storage unavailable')
        delivered.push(message.botUin + '-' + message.eventId)
      },
    })
    t.after(client.stop)
    client.start()
    await setImmediate()
    for (account of ['bot-a', 'bot-a', '', 'bot-b']) {
      assert.ok(scheduled)
      scheduled()
      await setImmediate()
    }
    assert.deepEqual(cursors, platform === 'wechat' ? ['0', '0', '0', '0'] : ['0', '0', '0', '0', '0'])
    assert.ok(delays[1]! > delays[0]!)
    assert.deepEqual(delivered, ['bot-a-one', 'bot-a-two', 'bot-b-one', 'bot-b-two'])
    assert.equal(client.status().delivered, 4)
  })
}

test('XiaoheiheChannelClient、IdentityResolver、PlatformStatuses 与 m100 延后收件联动', async () => {
  const received: XiaoheiheInbound[] = []
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input)
    if (url.endsWith('/state')) {
      return new Response(
        JSON.stringify({ ok: true, data: { loggedIn: true, heyboxId: 'hb_998', nickname: '黑盒号', writeCircuitOpen: true } }),
        { status: 200 },
      )
    }
    if (url.includes('/messages')) {
      return new Response(
        JSON.stringify({
          ok: true,
          data: {
            nextSince: 1,
            messages: [
              { seq: 1, id: 'xhh-1', conversation: 'xiaoheihe:dm:user77', senderId: 'user77', senderName: '玩家甲', text: '联机吗', atMe: true },
            ],
          },
        }),
        { status: 200 },
      )
    }
    if (url.endsWith('/send')) {
      return new Response(JSON.stringify({ ok: true, data: { status: 'acked', chunks: 1 } }), { status: 200 })
    }
    return new Response(JSON.stringify({ ok: false }), { status: 404 })
  }

  const client = createXiaoheiheChannelClient({
    onMessage: (m) => {
      received.push(m)
    },
    log: () => {},
    fetch: mockFetch,
    setTimer: () => 1,
    clearTimer: () => {},
  })
  client.start()
  await new Promise((r) => setTimeout(r, 20))
  client.stop()

  assert.equal(received.length, 1)
  assert.equal(received[0]?.platform, 'xiaoheihe')
  assert.equal(client.status().writeCircuitOpen, true)

  const blockedXhh = await proxyToXiaoheiheChannel(
    { channel: 'http', method: 'POST', path: '/dsh-companion/xiaoheihe/proxy', headers: {}, body: { path: '/send', method: 'POST' } },
    { fetch: mockFetch },
  )
  assert.equal(blockedXhh.ok, false)

  // Platform registry 8 items with WeChat & Xiaoheihe probes
  const statuses = buildPlatformStatuses(
    { kind: 'connected', account: 'qq-bot' },
    undefined,
    undefined,
    { reachable: true, loggedIn: true, uname: '真实微信', alias: 'demo_wx' },
    { reachable: true, loggedIn: true, uname: '黑盒号', writeCircuitOpen: true },
  )
  assert.equal(statuses.length, 8)
  assert.equal(statuses.find((s) => s.id === 'wechat')?.kind, 'connected')
  assert.equal(statuses.find((s) => s.id === 'xiaoheihe')?.kind, 'connected')

  // Identity resolver: WeChat real alias vs wxid_*, plus Xiaoheihe heyboxId
  const resolver = createIdentityResolver({ store: createContactStore({}) })
  const wxBound = await resolver.resolve({ platform: 'wechat', uin: 'wxid_raw123', wechatAlias: 'alice_wx01' })
  assert.equal(wxBound.identities[0]?.kind, 'wechat')
  if (wxBound.identities[0]?.kind === 'wechat') assert.equal(wxBound.identities[0].wechatId, 'alice_wx01')

  const wxRejectedWxid = await resolver.resolve({ platform: 'wechat', uin: 'wxid_raw123', wechatAlias: 'wxid_raw123' })
  assert.equal(wxRejectedWxid.identities[0]?.kind, 'wechat')
  if (wxRejectedWxid.identities[0]?.kind === 'wechat') assert.equal(wxRejectedWxid.identities[0].wechatId, null)

  const xhhResolved = await resolver.resolve({ platform: 'xiaoheihe', xiaoheiheAccountId: 'hb_user_77' })
  assert.equal(xhhResolved.identities[0]?.kind, 'xiaoheihe')

  // Deferred delivery holds WeChat message while busy and delivers when free
  const tmpDir = await mkdtemp(join(tmpdir(), 'dsh-deferred-wx-'))
  let busy = true
  const deliveredIds: string[] = []
  const deferred = createDeferredDelivery({
    file: join(tmpDir, 'messages.json'),
    availability: () =>
      busy
        ? { available: false, reason: 'sleep', blockId: 'sleep-1', untilIso: '2026-12-04T23:00:00Z' }
        : { available: true },
    canDeliver: () => true,
    deliver: async (msg) => {
      deliveredIds.push(msg.eventId)
      return 'accepted'
    },
    onFault: () => {},
  })
  try {
    const held = deferred.defer(
      [
        {
          eventId: 'wx-held-1',
          platform: 'wechat',
          endpointId: 'wechat-bot',
          botUin: 'wxid_bot',
          conversation: 'wechat:dm:wxid_peer1',
          senderId: 'wxid_peer1',
          senderName: 'Alice',
          text: '睡了吗',
          atMe: false,
          receivedAt: '2026-12-04T15:00:00Z',
          raw: {},
        },
        {
          eventId: 'wx-held-recalled',
          platform: 'wechat',
          endpointId: 'wechat-bot',
          botUin: 'wxid_bot',
          conversation: 'wechat:dm:wxid_peer1',
          senderId: 'wxid_peer1',
          senderName: 'Alice',
          text: '发错了撤回',
          atMe: false,
          receivedAt: '2026-12-04T15:01:00Z',
          raw: {},
        },
      ],
      'sleep',
    )
    assert.equal(held, true)
    assert.equal(deliveredIds.length, 0)

    // 微信撤回取消暂存消息
    deferred.recall({ conversation: 'wechat:dm:wxid_peer1', senderId: 'wxid_peer1', messageId: 'wx-held-recalled' })

    busy = false
    await deferred.drain()
    assert.deepEqual(deliveredIds, ['wx-held-1'])
  } finally {
    deferred.dispose()
    await rm(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {})
  }
})
