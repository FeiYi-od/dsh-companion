import test from 'node:test'
import assert from 'node:assert/strict'
import { handlePanelRequest, PANEL_ROUTES, type PanelRequest, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'
import { proxyToDouyin } from '../../src/host/dsh/douyin-proxy.ts'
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
