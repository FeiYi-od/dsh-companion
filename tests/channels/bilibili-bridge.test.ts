import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { callBilibili } from '../../client/api/bilibili.ts'
import { createChannelClient, type BilibiliInbound } from '../../src/channels/bilibili/channel-client.ts'
import { resolveBilibiliEndpoint } from '../../src/channels/bilibili/endpoint.ts'
import { proxyToChannel } from '../../src/host/dsh/bilibili-proxy.ts'

const success = (data: unknown) => Response.json({ ok: true, data })

test('B 站设置与登录的请求体保持对象，通道失败以原因抛出', async () => {
  await assert.rejects(
    callBilibili({ kind: 'ipc', invoke: async (path, body) => {
      assert.equal(path, 'bilibili/proxy')
      assert.deepEqual(body, { path: '/config', method: 'POST', body: { watchHistoryEnabled: true } })
      return { data: { ok: false, reason: '通道设置写入失败' } }
    } }, '/config', { method: 'POST', body: { watchHistoryEnabled: true } }),
    /通道设置写入失败/u,
  )
})

test('B 站代理兼容旧面板双重序列化的对象', async () => {
  const patch = { watchHistoryEnabled: true }
  const result = await proxyToChannel({
    channel: 'http', path: '/dsh-companion/bilibili/proxy', method: 'POST', headers: {},
    body: { path: '/config', method: 'POST', body: JSON.stringify(patch) },
  }, {
    fetch: async (_url, options) => {
      assert.equal(options?.body, JSON.stringify(patch))
      return success(patch)
    },
  })
  assert.deepEqual(result, { ok: true, status: 200, data: patch })
})

test('B 站代理不透传旧通道扫码返回的凭据', async () => {
  const result = await proxyToChannel({
    channel: 'http', path: '/dsh-companion/bilibili/proxy', method: 'POST', headers: {},
    body: { path: '/login/qr', method: 'GET', query: { key: 'fixture' } },
  }, {
    fetch: async () => success({ status: 'success', uname: '测试昵称', cookie: 'fixture-cookie', refreshToken: 'fixture-refresh' }),
  })
  assert.deepEqual(result, { ok: true, status: 200, data: { status: 'success', uname: '测试昵称' } })
})

test('B 站面板代理使用与消息客户端相同的端口和令牌', async () => {
  const endpoint = resolveBilibiliEndpoint({ DSH_BILIBILI_PORT: '16721', DSH_BILIBILI_TOKEN: 'fixture-token' })
  const result = await proxyToChannel({
    channel: 'http',
    path: '/dsh-companion/bilibili/proxy',
    method: 'POST',
    headers: {},
    body: { path: '/login/qr', method: 'GET', query: { key: 'fixture key' } },
  }, {
    endpoint,
    fetch: async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:16721/login/qr?key=fixture+key')
      assert.equal(new Headers(options?.headers).get('x-bilibili-token'), 'fixture-token')
      assert.equal(options?.redirect, 'error')
      return success({ status: 'waiting' })
    },
  })
  assert.deepEqual(result, { ok: true, status: 200, data: { status: 'waiting' } })
  assert.deepEqual(resolveBilibiliEndpoint({ DSH_BILIBILI_PORT: '65536' }), { port: 6721 })
})

test('B 站通道重启后游标回退，继续交付未登录时的直播弹幕', async () => {
  const received: BilibiliInbound[] = []
  let scheduled: (() => void) | undefined
  let restarted = false
  const pollCursors: string[] = []
  const client = createChannelClient({
    onMessage: (message) => { received.push(message) },
    log: () => {},
    setTimer: (callback) => { scheduled = callback },
    clearTimer: () => { scheduled = undefined },
    fetch: async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/state') return success({ loggedIn: false, delivered: restarted ? 1 : 10 })
      pollCursors.push(url.searchParams.get('since') ?? '')
      return success({
        seq: restarted ? 1 : 10,
        messages: [{
          id: restarted ? 'new-1' : 'old-10',
          conversation: 'bilibili:live:123',
          kind: 'danmaku',
          senderId: '42',
          senderName: '测试昵称',
          text: '测试弹幕',
          at: '2026-11-19T08:00:00.000Z',
          atMe: false,
        }],
      })
    },
  })
  try {
    client.start()
    await setImmediate()
    assert.equal(client.status().channelOnline, true)
    assert.equal(client.status().loggedIn, false)
    assert.ok(scheduled)
    restarted = true
    scheduled()
    await setImmediate()
    assert.deepEqual(pollCursors, ['0', '0'])
    assert.deepEqual(received.map((event) => event.eventId), ['old-10', 'new-1'])
    assert.equal(received[1]?.senderName, '测试昵称')
  } finally {
    client.stop()
  }
})

test('B 站交付失败时保留旧游标，重试跳过已成功的前缀，整页成功才确认', async (t) => {
  let scheduled: (() => void) | undefined
  const cursors: string[] = []
  const calls: string[] = []
  let failures = 2
  const client = createChannelClient({
    onMessage: ({ eventId }) => {
      calls.push(eventId)
      if (eventId === 'b' && failures-- > 0) throw new Error('inbox full')
    },
    log: () => {},
    setTimer: (fn) => { scheduled = fn },
    clearTimer: () => {},
    fetch: async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/state') return success({ loggedIn: true, uid: '123', delivered: 3 })
      const since = url.searchParams.get('since') ?? ''
      cursors.push(since)
      return success({ seq: 3, messages: since === '3' ? [] : ['a', 'b', 'c'].map((id) => ({
        id, conversation: 'bilibili:dm:42', kind: 'dm', senderId: '42', senderName: '测试',
        text: id, at: '2026-12-01T08:00:00Z', atMe: false,
      })) })
    },
  })
  t.after(client.stop)
  client.start()
  await setImmediate()
  assert.equal(client.status().delivered, 1)
  assert.match(client.status().lastError ?? '', /inbox full/)
  for (let i = 0; i < 3; i++) {
    assert.ok(scheduled)
    scheduled()
    await setImmediate()
  }
  assert.deepEqual(cursors, ['0', '0', '0', '3'])
  assert.deepEqual(calls, ['a', 'b', 'b', 'b', 'c'])
  assert.equal(client.status().delivered, 3)
  assert.equal(client.status().lastError, undefined)
})

test('卸载 B 站客户端时取消在途长轮询，忽略迟到的返回', async () => {
  let signal: AbortSignal | null | undefined
  let respond: ((result: Response) => void) | undefined
  let delivered = 0
  const client = createChannelClient({
    onMessage: () => { delivered += 1 },
    log: () => {},
    fetch: async (input, init) => {
      if (String(input).endsWith('/state')) return success({ loggedIn: true, uid: '123' })
      signal = init?.signal
      return new Promise<Response>((resolve) => { respond = resolve })
    },
  })
  client.start()
  await setImmediate()
  assert.ok(respond)
  client.stop()
  assert.equal(signal?.aborted, true)
  respond(success({ seq: 1, messages: [{ id: 'late' }] }))
  await setImmediate()
  assert.equal(delivered, 0)
  assert.equal(client.status().reachable, false)
  assert.equal(client.status().channelOnline, false)
})

test('读取 B 站已验证账号的昵称和 CDN 头像，清理查询串并合并并发请求', async () => {
  const calls: string[] = []
  const client = createChannelClient({
    token: 'fixture-bili-token',
    onMessage: () => {}, log: () => {},
    fetch: async (input, options) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      assert.equal(url.hostname, '127.0.0.1')
      assert.equal(new Headers(options?.headers).get('x-bilibili-token'), 'fixture-bili-token')
      return success({ accountId: '123', nickname: '测试账号',
        avatarUrl: '//i0.hdslb.com/bfs/face/synthetic.png?a=1' })
    },
  })
  const profile = { accountId: '123', nickname: '测试账号', avatarUrl: 'https://i0.hdslb.com/bfs/face/synthetic.png' }
  assert.deepEqual(await Promise.all([client.fetchSelfProfile(), client.fetchSelfProfile()]), [profile, profile])
  assert.deepEqual(calls, ['/profile'])
})

test('旧 B 站通道仅用自己的 UID 查公开资料，第三方头像地址不会透传', async () => {
  const calls: string[] = []
  const client = createChannelClient({
    onMessage: () => {}, log: () => {},
    fetch: async (input, options) => {
      const url = new URL(String(input))
      calls.push(url.pathname)
      if (url.pathname === '/profile') return new Response(null, { status: 404 })
      if (url.pathname === '/state') return success({ loggedIn: true, uid: '123', uname: '登录时昵称' })
      assert.equal(url.hostname, 'api.bilibili.com')
      assert.equal(url.searchParams.get('mid'), '123')
      assert.equal(new Headers(options?.headers).has('x-bilibili-token'), false)
      return Response.json({ code: 0, data: { card: { mid: '123', name: '当前昵称', face: 'https://i0.hdslb.com.invalid/avatar.png' } } })
    },
  })
  const expected = { accountId: '123', nickname: '当前昵称' }
  assert.deepEqual(await client.fetchSelfProfile(), expected)
  assert.deepEqual(await client.fetchSelfProfile(), expected)
  assert.deepEqual(calls, ['/profile', '/state', '/x/web-interface/card', '/state', '/profile', '/state'])
})

test('旧 B 站通道注销或换号后忽略延迟返回的头像', async () => {
  let account: string | undefined = '123'
  const client = createChannelClient({
    onMessage: () => {}, log: () => {},
    fetch: async (input) => {
      const path = new URL(String(input)).pathname
      if (path === '/profile') return new Response(null, { status: 404 })
      if (path === '/state') return success({ loggedIn: account !== undefined, uid: account })
      account = undefined
      return Response.json({ code: 0, data: { card: { mid: '123', name: '旧账号', face: 'https://i0.hdslb.com/bfs/face/synthetic.png' } } })
    },
  })
  assert.equal(await client.fetchSelfProfile(), undefined)
})
