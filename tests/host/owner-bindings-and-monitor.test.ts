import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { gzipSync } from 'node:zlib'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { createContactStore, identityKeyEquals } from '../../src/core/identity/contacts.ts'
import { createIdentityResolver } from '../../src/core/identity/resolver.ts'
import { createPersonDirectory } from '../../src/core/memory/person-directory.ts'
import { createMemoryWritePort } from '../../src/core/memory/write-port.ts'
import { handlePanelRequest, installConfiguredPanelRoutes, PANEL_ROUTES, type PanelRequest, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'
import { createOwnerBindings, parseOwnerBinding } from '../../src/host/dsh/owner-bindings.ts'
import { createPluginCatalog, parsePluginCatalog, parsePluginSource } from '../../src/host/dsh/plugin-catalog.ts'
import { createResourceMonitor } from '../../src/host/dsh/resource-monitor.ts'
import { composeCompanion, isOwnedInboundSession } from '../../src/index.ts'
import { runMigrations } from '../../src/infrastructure/migrations/runner.ts'
import { openMemoryDatabase } from '../../src/infrastructure/storage/db.ts'

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-owner-monitor-'))
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

function contactsFixture() {
  const contacts = createContactStore()
  const contact = contacts.upsert({
    botIdentityId: 'bot', key: { kind: 'qq', uin: 'owner' }, displayName: '主人',
    source: 'test', verification: 'pending-review',
  }).contact
  return { contacts, fallbackContactId: contact.contactId }
}

const biliKey = (nickname: string, mid?: string) =>
  ({ kind: 'bilibili' as const, nickname, mid, nicknameHistory: [], ambiguous: false })

test('owner bindings survive restart, merge prior memories, and revoke links in all eight platform families', async (t) => {
  const dataDir = await tempDir(t)
  const dbPath = join(dataDir, 'companion.db')
  await runMigrations({ dbPath, backupDir: join(dataDir, 'backups') })
  let db = openMemoryDatabase({ path: dbPath })
  let directory = createPersonDirectory(db)
  let fixture = contactsFixture()
  const previous = directory.ensurePerson('bilibili', '1234567890123456789')
  const writer = createMemoryWritePort(db, { personaId: 'persona', worldId: 'world' })
  assert.ok(writer.ingest({ eventId: 'old', scope: 'contact_private', ownerId: previous, content: '原有 B 站记录' }).ok)
  const legacyLinks = [{ platform: 'qq-napcat', platformUid: '10001' }]
  const inputs = [
    { platform: 'qq', accountId: '10002' },
    { platform: 'bilibili', accountId: '1234567890123456789', nickname: '旧名' },
    { platform: 'wechat', accountId: 'owner_alias', peerId: 'wxid_owner' },
    { platform: 'zhihu', accountId: 'zhihu-owner' },
    { platform: 'xiaoheihe', accountId: 'heybox-owner' },
    { platform: 'douyin', accountId: 'douyin-owner' },
    { platform: 'xiaohongshu', accountId: 'xiaohongshu-owner' },
    { platform: 'tieba', accountId: 'tieba-owner' },
  ]
  try {
    let owner = createOwnerBindings({ dataDir, db, directory, legacyLinks, ...fixture })
    for (const input of inputs) assert.ok(owner.bind(input).owner.some(({ accountId }) => accountId === input.accountId))
    assert.equal(fixture.contacts.owner()?.verification, 'verified')
    assert.equal(directory.personOf('qq-snowluma', '10001'), 'p-owner')
    assert.equal(db.prepare('select scope_owner_id from memory').get()?.scope_owner_id, 'p-owner')
    const snapshot = JSON.parse(await readFile(join(dataDir, 'owner-bindings.json'), 'utf8'))
    assert.equal(snapshot.bindings.length, 8)

    db.close()
    db = openMemoryDatabase({ path: dbPath })
    directory = createPersonDirectory(db)
    fixture = contactsFixture()
    owner = createOwnerBindings({ dataDir, db, directory, legacyLinks, ...fixture })
    assert.equal(owner.list().length, 9)
    assert.equal(fixture.contacts.registeredIdentities(fixture.fallbackContactId).length, 9)
    assert.equal(directory.personOf('wechat', 'wxid_owner'), 'p-owner')
    for (const { platform, accountId } of inputs) assert.equal(directory.personOf(platform, accountId), 'p-owner')
    assert.equal(owner.unbind({ platform: 'wechat', accountId: 'wrong_alias' }).owner.length, 9)
    owner.unbind({ platform: 'wechat', accountId: 'wxid_owner' })
    for (const { platform } of inputs) owner.unbind({ platform })
    assert.deepEqual(owner.list().map(({ accountId }) => accountId), ['10001'])
    assert.equal(directory.personOf('wechat', 'wxid_owner'), undefined)
    for (const { platform, accountId } of inputs) assert.equal(directory.personOf(platform, accountId), undefined)
    assert.equal(db.prepare('select scope_owner_id from memory').get()?.scope_owner_id, 'p-owner')
    assert.equal(createOwnerBindings({ dataDir, db, directory, legacyLinks, ...contactsFixture() }).list().length, 1)
  } finally {
    db.close()
  }
})

test('仅登记待核验的微信协议编号不授予主人身份或合并记忆，重启清理旧版误绑定', async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), 'dsh-pending-owner-'))
  const dbPath = join(dataDir, 'companion.db')
  await runMigrations({ dbPath, backupDir: join(dataDir, 'backups') })
  const db = openMemoryDatabase({ path: dbPath })
  t.after(async () => {
    db.close()
    await rm(dataDir, { recursive: true, force: true, maxRetries: 4 })
  })
  const directory = createPersonDirectory(db)
  const fixture = contactsFixture()
  const bindings = createOwnerBindings({ dataDir, db, directory, ...fixture })
  const peerId = 'wxid_pending'
  const message = { platform: 'wechat', conversation: 'wechat:dm:' + peerId, senderId: peerId }
  const previous = directory.ensurePerson('wechat', peerId)
  bindings.bind({ platform: 'qq', accountId: '10001' })
  bindings.bind({ platform: 'wechat', accountId: '', peerId })
  assert.equal(bindings.list().find((binding) => binding.platform === 'wechat')?.state, 'pending-review')
  assert.equal(isOwnedInboundSession(message, [], [], fixture.contacts.owner()?.identities), false)
  assert.equal(directory.personOf('wechat', peerId), previous)
  directory.mergeInto('p-owner', [{ platform: 'wechat', platformUid: peerId }])
  const removed: string[] = []
  const restored = createOwnerBindings({ dataDir, db, directory, ...contactsFixture(),
    onRemoved: (links) => removed.push(...links.map((link) => link.platformUid)) })
  assert.equal(directory.personOf('wechat', peerId), undefined)
  assert.deepEqual(removed, [peerId])
  assert.equal(isOwnedInboundSession(message, [], [], restored.identities()), false)
  restored.bind({ platform: 'wechat', accountId: 'confirmed_alias', peerId })
  assert.equal(directory.personOf('wechat', peerId), 'p-owner')
  assert.equal(isOwnedInboundSession(message, [], [], restored.identities()), true)
  assert.equal(isOwnedInboundSession({ ...message, senderAlias: 'someone_else' }, [], [], restored.identities()), false)
})

test('主人绑定与联系人使用相同的微信号格式校验', () => {
  for (const accountId of ['12345678901', 'tiny', 'a'.repeat(21)]) {
    assert.throws(() => parseOwnerBinding({ platform: 'wechat', accountId }))
  }
})

test('trusted Bilibili UID survives rename and cannot match another UID or a nickname-only record', async () => {
  const { contacts } = contactsFixture()
  const owner = contacts.upsert({ botIdentityId: 'bot', key: biliKey('旧名', '987'), displayName: '主人',
    source: 'test', verification: 'verified' }).contact
  contacts.upsert({ botIdentityId: 'bot', key: biliKey('新名'), displayName: '同名',
    source: 'test', verification: 'pending-review' })
  assert.equal(identityKeyEquals(biliKey('旧名', '987'), biliKey('新名', '987')), true)
  assert.equal(identityKeyEquals(biliKey('同名', '987'), biliKey('同名', '988')), false)
  assert.equal(identityKeyEquals(biliKey('旧名', '987'), biliKey('旧名')), true)
  const resolver = createIdentityResolver({ store: contacts })
  const result = await resolver.resolve({ platform: 'bilibili', bilibiliMid: '987', displayName: '新名' })
  assert.equal(result.contactId, owner.contactId)
  assert.deepEqual(result.identities, [biliKey('新名', '987')])
  assert.equal((await resolver.resolve({ platform: 'bilibili', bilibiliMid: '988', displayName: '新名' })).contactId, undefined)
  assert.equal(result.role, 'guest')
})

test('private owner recognition uses authenticated aliases or platform IDs and rejects public conversations', () => {
  const alias = parseOwnerBinding({ platform: 'wechat', accountId: 'owner_alias' })
  const peer = parseOwnerBinding({ platform: 'wechat', accountId: '', peerId: 'wxid_owner' })
  assert.equal(alias.state, 'verified')
  assert.deepEqual(peer, { platform: 'wechat', accountId: 'wxid_owner', state: 'pending-review', peerId: 'wxid_owner', peerState: 'pending-review' })
  for (const input of [
    { platform: 'qq', accountId: '00001' }, { platform: 'bilibili', accountId: '12x' },
    { platform: 'wechat', accountId: 'WXID_owner' }, { platform: 'douyin', accountId: 'a b' },
    { platform: 'tieba', accountId: 'x\u0000' },
  ]) assert.throws(() => parseOwnerBinding(input))
  const keys = [
    { kind: 'wechat' as const, wechatId: alias.accountId, pendingBindId: 'owner', protocol: { peerId: peer.peerId } },
    { kind: 'zhihu' as const, accountId: 'registered-zhihu' },
    { kind: 'xiaoheihe' as const, accountId: 'registered-heybox' },
  ]
  const message = { platform: 'wechat', conversation: 'wechat:dm:wxid_owner', senderId: 'wxid_owner', senderAlias: 'owner_alias' }
  const owns = (input: Parameters<typeof isOwnedInboundSession>[0]) => isOwnedInboundSession(input, ['10001'], ['987'], keys)
  assert.equal(owns({ ...message, senderId: 'wxid_alias_only' }), true)
  assert.equal(owns({ ...message, senderAlias: undefined }), true)
  assert.equal(owns({ ...message, senderId: 'owner_alias', senderAlias: undefined }), true)
  assert.equal(owns({ ...message, senderId: 'wxid_other', senderAlias: 'other_alias' }), false)
  assert.equal(owns({ ...message, conversation: 'wechat:group:room' }), false)
  assert.equal(owns({ conversation: 'bilibili:dm:987', senderId: '987' }), true)
  assert.equal(owns({ conversation: 'bilibili:live:999', senderId: '987' }), false)
  assert.equal(owns({ conversation: 'bilibili:dm:988', senderId: '988' }), false)
  assert.equal(owns({ conversation: 'zhihu:dm:registered-zhihu', senderId: 'registered-zhihu' }), true)
  assert.equal(owns({ conversation: 'zhihu:comment:1', senderId: 'registered-zhihu' }), false)
  assert.equal(owns({ conversation: 'xiaoheihe:dm:registered-heybox', senderId: 'registered-heybox' }), true)
})

test('resource monitoring reports real process and host samples and stops sampling after disposal', async (t) => {
  const dir = await tempDir(t)
  const dbPath = join(dir, 'companion.db')
  await writeFile(dbPath, Buffer.alloc(512))
  let probes = 0
  const monitor = createResourceMonitor({ dbPath, intervalMs: 10, probeGpu: async () => {
    probes++
    return { available: false, reason: 'Fixture has no GPU metrics' }
  } })
  t.after(monitor.dispose)
  const { current, history, collectedAt } = await monitor.snapshot()
  assert.equal(current?.process.pid, process.pid)
  assert.equal(current?.process.dbBytes, 512)
  assert.ok(current && current.process.rssBytes > 0 && current.process.cpuPercent >= 0)
  assert.equal(current.process.cpuNormalizedPercent, current.process.cpuPercent / current.system.cpuCores)
  assert.equal(current.system.memUsedBytes + current.system.memFreeBytes, current.system.memTotalBytes)
  assert.equal(current.gpu.available, false)
  assert.equal(collectedAt, history.at(-1)?.collectedAt)
  while ((await monitor.snapshot()).history.length < 2) await delay(10)
  monitor.dispose()
  const stopped = await monitor.snapshot()
  await delay(35)
  assert.deepEqual(await monitor.snapshot(), stopped)
  assert.equal(probes, 1)

  let signal: AbortSignal | undefined
  const busy = createResourceMonitor({ dbPath, probeGpu: (probeSignal) => {
    signal = probeSignal
    return new Promise(() => {})
  } })
  const pending = busy.snapshot()
  await Promise.resolve()
  busy.dispose()
  assert.ok(signal?.aborted)
  assert.deepEqual(await pending, { current: null, history: [], collectedAt: null })
})

const archive = gzipSync('test plugin archive')
const sha256 = createHash('sha256').update(archive).digest('hex')
const githubPackage = 'https://raw.githubusercontent.com/example/plugins/main/wechat.tgz'
const plugin = { id: 'dsh-channel-wechat', platform: 'wechat', downloadUrl: githubPackage, sha256 }

test('GitHub catalog parses, persists sources, caches, refreshes and checks streamed downloads', async (t) => {
  const dataDir = await tempDir(t)
  let catalogs = 0
  let payload = archive
  const fakeFetch: typeof fetch = async (input, init) => {
    assert.equal(init?.redirect, 'manual')
    if (String(input) === githubPackage) return new Response(new Uint8Array(payload))
    assert.equal(String(input), 'https://raw.githubusercontent.com/example/plugins/main/catalog.json')
    catalogs++
    return Response.json({ plugins: [plugin] })
  }
  const opts = { dataDir, fetch: fakeFetch, status: async () => new Map([
    ['wechat' as const, { installed: true, running: true, installedVersion: '1.0.0' }],
  ]) }
  const source = { owner: 'example', repo: 'plugins', branch: 'main' }
  createPluginCatalog(opts).setSource(source)
  const catalog = createPluginCatalog(opts)
  assert.deepEqual((await catalog.catalog()).source, source)
  assert.equal((await catalog.catalog()).plugins[0]?.installedVersion, '1.0.0')
  assert.equal(catalogs, 1)
  await catalog.catalog(true)
  assert.equal(catalogs, 2)
  assert.deepEqual(await catalog.download(plugin.id), { bytes: archive, filename: 'dsh-channel-wechat.tgz' })
  await assert.rejects(catalog.download('missing'), /当前清单/u)
  assert.equal((await createPluginCatalog(opts).catalog()).plugins[0]?.downloaded, true)
  payload = gzipSync('altered')
  assert.deepEqual((await catalog.download(plugin.id)).bytes, archive)
  await rm(join(dataDir, 'plugin-downloads'), { recursive: true })
  assert.equal((await catalog.catalog()).plugins[0]?.downloaded, false)
  await assert.rejects(catalog.download(plugin.id), /SHA-256/u)
})

test('GitHub source and redirect allowlist reject SSRF and enforce the 25 MiB body limit', async (t) => {
  const dataDir = await tempDir(t)
  for (const branch of ['..', '.', 'main/../../etc', 'main%2f..', 'main\n']) {
    assert.throws(() => parsePluginSource({ owner: 'example', repo: 'plugins', branch }))
  }
  for (const downloadUrl of ['http://github.com/x.tgz', 'https://github.com@localhost/x.tgz',
    'https://github.com.example.org/x.tgz', 'https://github.com:444/x.tgz', 'https://127.0.0.1/x.tgz']) {
    assert.throws(() => parsePluginCatalog({ plugins: [{ ...plugin, downloadUrl }] }))
  }
  const requests: string[] = []
  const releaseUrl = 'https://github.com/FeiYi-od/dsh-channel-plugins/releases/download/v1/wechat.tgz'
  const releaseApi = 'https://api.github.com/repos/FeiYi-od/dsh-channel-plugins/releases/latest'
  let redirectOutside = true
  const fetchFixture: typeof fetch = async (input) => {
    const url = String(input)
    requests.push(url)
    if (url.endsWith('/catalog.json')) return new Response(null, { status: 404 })
    if (url === releaseApi) return Response.json({ tag_name: 'v1', assets: [
      { name: 'wechat.tgz', browser_download_url: releaseUrl }, { name: 'other.zip' },
    ] })
    assert.equal(url, releaseUrl)
    if (redirectOutside) return new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/private' } })
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(25 * 1024 ** 2))
        controller.enqueue(new Uint8Array(1))
        controller.close()
      },
    }))
  }
  const catalog = createPluginCatalog({ dataDir, fetch: fetchFixture })
  assert.equal((await catalog.catalog()).plugins.length, 1)
  await assert.rejects(catalog.download('wechat'), /重定向/u)
  assert.deepEqual(requests.slice(1), [releaseApi, releaseUrl])
  redirectOutside = false
  await assert.rejects(catalog.download('wechat'), /大小限制/u)
})

test('new writes require verified owner and CSRF and downloads return a protected binary response', async (t) => {
  const dataDir = await tempDir(t)
  let writes = 0
  const applyBinding = () => { writes++; return { owner: [], mergedCount: 0 } }
  const catalog = createPluginCatalog({ dataDir, fetch: async (input) =>
    String(input) === githubPackage ? new Response(new Uint8Array(archive)) : Response.json({ plugins: [plugin] }) })
  const auth: PanelRouteDeps['auth'] = {
    allowedOrigins: [], requireCsrfForWrites: false,
    roleOfSession: (id) => id === 'host:verified' ? 'owner' : id === 'admin' ? 'panel_admin' : 'guest',
  }
  const deps = { auth, api: {
    identity: { contacts: () => [], ownerBindings: { bind: applyBinding, unbind: applyBinding } },
    social: async () => ({ok:true}),
    versionUpdate: { apply: () => ({ phase: 'applying' }) },
    pluginCatalog: catalog, systemResources: async () => ({ current: null, history: [], collectedAt: null }),
  } } as unknown as PanelRouteDeps
  const base: Omit<PanelRequest, 'path'> = {
    channel: 'http', method: 'POST', sessionId: 'host:verified', sessionSource: 'host-verified',
    headers: { host: 'localhost:9000' }, csrfCookie: 'token', csrfHeader: 'token',
    body: { owner: 'example', repo: 'plugins', branch: 'main' },
  }
  for (const path of [PANEL_ROUTES.social, PANEL_ROUTES.identityOwnerBind, PANEL_ROUTES.identityOwnerUnbind, PANEL_ROUTES.platformsPluginsSource, PANEL_ROUTES.versionApply, PANEL_ROUTES.tiebaProxy]) {
    assert.equal((await handlePanelRequest({ ...base, path, method: 'GET' }, deps)).status, 405)
    assert.equal((await handlePanelRequest({ ...base, path, method: 'PUT' }, deps)).status, 405)
    assert.equal((await handlePanelRequest({ ...base, path, csrfHeader: 'mismatch' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...base, path, sessionId: 'guest' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...base, path, sessionId: 'admin' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...base, path, sessionSource: 'session-cookie' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...base, path, origin: 'https://untrusted.test' }, deps)).status, 403)
    assert.equal((await handlePanelRequest({ ...base, path }, deps)).status, 200)
  }
  assert.equal(writes, 2)
  const download = { ...base, method: 'GET', path: PANEL_ROUTES.platformsPluginsDownload, query: { id: plugin.id } }
  assert.equal((await handlePanelRequest({ ...download, sessionId: 'guest' }, deps)).status, 403)
  const result = await handlePanelRequest(download, deps)
  assert.equal(result.status, 200)
  assert.equal(result.raw?.mime, 'application/gzip')
  assert.equal(result.headers?.['content-disposition'], 'attachment; filename="dsh-channel-wechat.tgz"')
  assert.deepEqual(result.raw?.bytes, archive)
  assert.equal((await handlePanelRequest({ ...base, method: 'GET', path: PANEL_ROUTES.systemResources }, deps)).status, 200)
})

test('composed HTTP routes expose owner bindings and drop old owner session mappings on unbind', async (t) => {
  const dataDir = await tempDir(t)
  const ctx = new Context()
  new AgentRegistry(ctx)
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  const runtime = await composeCompanion(ctx, {
    dataDir, personaDir: join(dataDir, 'persona'), enableOutbound: false,
    enableLifeEngine: false, enableProactive: false, log: () => {},
  })
  const db = openMemoryDatabase({ path: runtime.dbPath })
  let serve: ((req: IncomingMessage, res: ServerResponse) => Promise<void>) | undefined
  const router = { get: () => ({
    register: ({ handler }: { handler: typeof serve }) => { serve = handler; return () => { serve = undefined } },
  }) } as unknown as Context
  const routes = installConfiguredPanelRoutes(router, { hostAuth: { verify: () => true } })
  const server = createServer((req, res) => { void serve?.(req, res).catch(() => { res.statusCode = 500; res.end() }) })
  try {
    assert.ok(routes.registered)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const base = `http://127.0.0.1:${address.port}`
    const cookie = 'dsh_panel_csrf=test-token'
    const post = (path: string, body: unknown) => fetch(base + path, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-dsh-csrf': 'test-token' },
      body: JSON.stringify(body),
    })
    const binding = { platform: 'wechat', accountId: 'verified_alias', peerId: 'wxid_linked' }
    const bound = await post(PANEL_ROUTES.identityOwnerBind, binding)
    assert.equal(bound.status, 200)
    await bound.json()
    const listed = await fetch(base + PANEL_ROUTES.identityContactList, { headers: { cookie } }).then((res) => res.json())
    const owner = listed.data.contacts.find((contact: { isOwner: boolean }) => contact.isOwner)
    assert.equal(owner.verification, 'verified')
    assert.ok(owner.bindings.some((entry: { accountId: string; state: string; peerState?: string }) =>
      entry.accountId === binding.accountId && entry.state === 'verified' && entry.peerState === 'pending-review'))
    db.prepare(`insert into platform_session
      (conversation, platform, endpoint_id, kind, dsh_session_id, created_at, last_seen_at, contact_id)
      values (?, 'wechat', 'fixture', 'private', 'companion-former-owner', 1, 1, 'p-owner')`).run('wechat:dm:wxid_linked')
    const unbound = await post(PANEL_ROUTES.identityOwnerUnbind, { platform: 'wechat' })
    assert.equal(unbound.status, 200)
    await unbound.json()
    assert.equal(runtime.resolveContactId('companion-former-owner'), '')
    assert.equal(createPersonDirectory(db).personOf('wechat', 'wxid_linked'), undefined)
    const resources = await fetch(base + PANEL_ROUTES.systemResources, { headers: { cookie } }).then((res) => res.json())
    assert.equal(resources.data.current.process.pid, process.pid)
  } finally {
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
    if (routes.registered) routes.dispose()
    db.close()
    runtime.dispose()
  }
})
