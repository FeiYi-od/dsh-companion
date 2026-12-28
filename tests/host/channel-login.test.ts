import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createPlatformSessionMap } from '../../src/core/turn/platform-session-map.ts'
import { handlePanelRequest, PANEL_ROUTES, type PanelRequest, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'
import { proxyToDouyin } from '../../src/host/dsh/douyin-proxy.ts'
import { proxyToWechatChannel } from '../../src/host/dsh/wechat-proxy.ts'
import { wechatQrDeadline } from '../../client/api/wechat.ts'
import { createDouyinClient, type DouyinInbound } from '../../src/channels/douyin/channel-client.ts'

const base: PanelRequest = {
  channel: 'http', method: 'POST', path: PANEL_ROUTES.douyinProxy, sessionId: 'host:verified',
  sessionSource: 'host-verified', headers: { host: 'localhost:9000' }, csrfCookie: 'test', csrfHeader: 'test',
  body: { path: '/login/qr', method: 'POST' },
}

test('login challenges require a verified owner, proxy only returns login fields', async () => {
  const deps = { auth: { allowedOrigins: [], requireCsrfForWrites: false,
    roleOfSession: (id: string) => id === 'host:verified' ? 'owner' : 'panel_admin' }, api: {} } as unknown as PanelRouteDeps
  for (const path of [PANEL_ROUTES.wechatProxy, PANEL_ROUTES.zhihuProxy, PANEL_ROUTES.xiaoheiheProxy, PANEL_ROUTES.douyinProxy]) {
    assert.equal((await handlePanelRequest({ ...base, path, sessionId: 'admin' }, deps)).status, 403)
  }
  assert.equal((await handlePanelRequest({ ...base, method: 'GET' }, deps)).status, 405)
  assert.equal((await handlePanelRequest({ ...base, path: PANEL_ROUTES.wechatProxy, sessionId: 'admin',
    body: { path: '/account/sync', method: 'POST', body: { part: 'contacts' } } }, deps)).status, 403)
  assert.equal((await handlePanelRequest({ ...base, csrfHeader: 'wrong' }, deps)).status, 403)
  const result = await proxyToDouyin(base, async (url, init) => {
    assert.equal(String(url), 'http://127.0.0.1:6732/login/qr')
    assert.equal(init?.method, 'POST')
    return Response.json({ ok: true, data: { phase: 'qrcode', qrcodeBase64: 'fixture', cookie: 'private', verificationUrl: 'private' } })
  })
  assert.deepEqual(result.data, { phase: 'qrcode', qrcodeBase64: 'fixture' })
  const blocked = await handlePanelRequest({ ...base, body: { path: '/send', method: 'POST' } }, deps)
  assert.equal(blocked.headers?.['cache-control'], 'no-store')
  assert.match(JSON.stringify(blocked.body), /不允许代理/u)
})

test('微信登录失败只返回安全提示，不带出凭据、原始错误或旧二维码', async () => {
  const failure = await proxyToWechatChannel(base, {
    fetch: async () => Response.json({ ok: false, reason: '微信安全限制 private-key' }),
  })
  assert.match(failure.reason ?? '', /微信官方客户端/u)
  assert.doesNotMatch(JSON.stringify(failure), /private-key/u)
  for (const status of ['expired', 'failed']) {
    const res = await proxyToWechatChannel({ ...base, body: { path: '/login/qr/status', method: 'GET' } }, {
      fetch: async () => Response.json({ ok: true, data: { status, ticket: 'private-key', qrBase64: 'private-key', reason: 'private-key' } }),
    })
    assert.match(JSON.stringify(res.data), /停止查询/u)
    assert.doesNotMatch(JSON.stringify(res), /private-key/u)
  }
  const now = 1_700_000_000_000
  assert.equal(wechatQrDeadline(undefined, now), now + 300_000)
  assert.equal(wechatQrDeadline(now + 600_000, now), now + 300_000)
  assert.equal(wechatQrDeadline(now / 1000 + 16, now), now + 16_000)
})

test('Bilibili corrects legacy QQ metadata only for a verified matching peer without changing contact or session', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const map = createPlatformSessionMap(db)
    const dm = { conversation: 'bilibili:dm:123', endpointId: 'bilibili-999', platform: 'bilibili', kind: 'private' as const }
    map.ensure({ ...dm, platform: 'qq', endpointId: 'old' })
    const id = map.lookup(dm.conversation)!
    assert.ok(map.bindContact(dm.conversation, 'fixture').ok)
    map.ensure(dm)
    map.ensure({ ...dm, verifiedBilibiliSender: '777' })
    assert.equal(map.lookupBySession(id)?.platform, 'qq')
    map.ensure({ ...dm, verifiedBilibiliSender: '123' })
    assert.equal(map.lookupBySession(id)?.platform, 'bilibili')
    assert.equal(map.lookupBySession(id)?.endpointId, dm.endpointId)
    assert.equal(map.lookupContact(dm.conversation), 'fixture')
  } finally { db.close() }
})

test('Douyin reports a definite upgrade rejection and does not send subsequent fragments', async () => {
  let calls = 0
  const client = createDouyinClient({
    onMessage: async () => {},
    fetch: async url => {
      const path = new URL(String(url)).pathname
      if (path === '/state') return Response.json({ ok: true, data: { loggedIn: true, uid: '999', port: 6732, relay: true } })
      if (path === '/messages') return Response.json({ ok: true, data: { messages: [] } })
      calls++
      return Response.json({ ok: false, reason: 'status=3 check=10509 fixture-private-data' })
    },
  })
  client.start()
  try {
    await new Promise(resolve => setImmediate(resolve))
    for (const text of ['fragment1', 'fragment2']) {
      const result = await client.send({ conversation: 'douyin:dm:999:123', text })
      assert.equal(result.status, 'failed')
      assert.match(JSON.stringify(result), /10509/u)
      assert.doesNotMatch(JSON.stringify(result), /fixture-private-data/u)
    }
    assert.equal(calls, 1)
    assert.equal(client.status().loggedIn, true)
  } finally { client.stop() }
})

test('Douyin relay only delivers addressed events and replies under the signed-in account', async () => {
  const sent: unknown[] = []
  const incoming: DouyinInbound[] = []
  const row = { conversation: 'douyin:dm:thread', id: 'test', senderId: '123', text: 'hello', atMe: true }
  const client = createDouyinClient({
    onMessage: async m => { incoming.push(m) },
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname
      const ok = (data: unknown) => Response.json({ ok: true, data })
      if (path === '/state') return ok({ loggedIn: true, uid: '999', port: 6732, relay: true })
      if (path === '/messages') return ok({ messages: [
        row, { ...row, senderId: '999' }, { ...row, atMe: false },
        { ...row, id: 'direct', kind: 'dm', conversation: 'douyin:dm:0:1:123:999' },
        { ...row, id: 'reversed', kind: 'dm', conversation: 'douyin:dm:0:1:999:123' },
        { ...row, id: 'wrong-self', conversation: 'douyin:dm:0:1:123:777' },
        { ...row, id: 'wrong-peer', conversation: 'douyin:dm:0:1:456:999' },
        { ...row, id: 'wrong-type', kind: 'group', conversation: 'douyin:dm:0:1:123:999' },
      ] })
      sent.push(JSON.parse(String(init?.body)))
      return ok({ chunks: 1 })
    },
  })
  client.start()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(incoming.map(m => m.eventId), ['test', 'direct', 'reversed'])
  assert.ok(incoming.every(m => m.conversation === 'douyin:dm:999:123'))
  assert.equal((await client.send({ conversation: 'douyin:dm:777:123', text: 'hi' })).ok, false)
  assert.equal((await client.send({ conversation: 'douyin:dm:999:123', text: 'hi' })).ok, true)
  assert.deepEqual(sent, [{ uid: '999', conversation: 'douyin:dm:123', text: 'hi' }])
  client.stop()
  assert.equal((await client.send({ conversation: 'douyin:dm:999:123', text: 'hi' })).ok, false)
})
