import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { setImmediate, setTimeout as delay } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { ConnectionAlertConfigPatch, ConnectionAlertSnapshotView } from '../../src/host/dsh/connection-alert.ts'
import type { HealthPanel } from '../../src/host/dsh/recovery-types.ts'
import type { CompanionInit } from '../../src/index.ts'

type Alerts = ConnectionAlertSnapshotView & { recovery: HealthPanel }
type Probe = Awaited<ReturnType<NonNullable<CompanionInit['platformProbe']>['status']>>
type Status = { items: { id: string; kind: string }[] }
const start = Date.parse('2027-01-03T10:00:00+08:00')
const online: Probe = { kind: 'connected', account: 'fixture-account', nickname: 'fixture-nickname' }
const offline: Probe = { kind: 'disconnected', reason: '网络连接超时' }
const pushKey = 'SCT1SyntheticPushSecretABCD'
const hook = 'https://fixture.invalid/notify/abcdSyntheticHookSecretwxyz?key=SyntheticQuerySecret'
const body = '合成私聊正文紫鸢山谷'
const failure = '连接超时 Authorization: Bearer SyntheticBearerSecret Cookie: sid=SyntheticCookieSecret 正文=' + body

// 断言失败时也不把请求或响应正文写进测试报告。
function redacted(value: unknown, source = '面板') {
  const raw = JSON.stringify(value)
  for (const secret of ['SyntheticPushSecret', 'SyntheticHookSecret', 'SyntheticQuerySecret',
    'SyntheticBotSecret', 'SyntheticBearerSecret', 'SyntheticCookieSecret', 'SyntheticProbeSecret', body]) {
    assert.ok(!raw.includes(secret), source + '包含私密标记')
  }
}

function health(snapshot: Alerts) {
  const panel = snapshot.recovery
  assert.ok(panel && Array.isArray(panel.signals) && Array.isArray(panel.incidents),
    'GET platforms/alerts 应返回 data.recovery 健康台账')
  for (const n of [panel.open, panel.resolved, panel.legacyOpen]) assert.ok(Number.isSafeInteger(n) && n >= 0)
  assert.equal(panel.resolved, panel.incidents.filter(item => item.phase === 'recovered').length)
  assert.equal(panel.open + panel.resolved, panel.incidents.length)
  redacted(panel, '健康台账')
  assert.ok(!/fixture-account|fixture-nickname|fixture\.invalid|sampleMessage/u.test(JSON.stringify(panel)),
    '健康台账不得包含账户、昵称、通知地址或异常样本')
  for (const signal of panel.signals) {
    assert.deepEqual(Object.keys(signal).sort(), ['at', 'feature', 'service', 'state'])
    assert.ok(Number.isSafeInteger(signal.at))
  }
  const fields = ['service', 'feature', 'kind', 'action', 'phase', 'at', 'nextAt']
  for (const incident of panel.incidents) {
    assert.ok(Object.keys(incident).every(key => [...fields, 'firstAt', 'attempts', 'recurrences', 'history'].includes(key)))
    assert.ok(incident.firstAt <= incident.at && Array.isArray(incident.history))
    assert.equal(incident.history.at(-1)?.phase, incident.phase)
    for (const event of incident.history) {
      assert.ok(Object.keys(event).every(key => fields.includes(key)))
      assert.equal(event.service, incident.service)
      assert.equal(event.feature, incident.feature)
    }
  }
  return panel
}

// 注册真实面板处理器并在内存中构造 GET / POST。保留 CSRF 校验，不开监听端口。
function host() {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>
  let handle: Handler | undefined
  ctx.provide('webServer', { register(route: { handler: Handler }) {
    handle = route.handler
    return () => { handle = undefined }
  } })
  ctx.provide('connection', { requestRejection: () => undefined })
  async function request<T>(url: string, input?: unknown): Promise<T> {
    assert.ok(handle)
    const req = Object.assign(Readable.from(input === undefined ? [] : [Buffer.from(JSON.stringify(input))]), {
      url, method: input === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=fixture', 'x-dsh-csrf': 'fixture' },
    })
    let raw = ''
    const res = { statusCode: 0, setHeader() {}, end(payload: string) { raw = payload } }
    await handle(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    assert.equal(res.statusCode, 200, url)
    return (JSON.parse(raw) as { data: T }).data
  }
  return { ctx, request }
}

async function settle() {
  await setImmediate()
  await setImmediate()
}

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-recovery-integration-'))
  const previous = process.env
  let dispose: (() => void) | undefined
  let clock = start
  let qq: Probe = online
  let receiving = true
  let douyin = false
  const probes: (Probe | Promise<Probe>)[] = []
  const logs: string[] = []
  const notices: string[] = []
  const targets: string[] = []
  const calls = { qq: 0, douyin: 0, resume: 0, outbound: 0, webhook: 0, qr: 0, unexpected: 0 }
  t.after(async () => {
    try {
      dispose?.()
      await settle()
    } finally {
      process.env = previous
      rmSync(root, { recursive: true, force: true, maxRetries: 4 })
    }
    assert.equal(calls.unexpected, 0, '宿主尝试了未声明的网络请求')
    assert.equal(calls.qr, 0, '巡检不能自行发起扫码登录')
  })
  // 先隔离环境再导入插件。所有探测、平台发送、外部通知都由内存替身接管。
  process.env = { DSH_ROOT: root, DSH_COMPANION_HOME: root, HOME: root, USERPROFILE: root,
    TEMP: root, TMP: root, DSH_DOUYIN_TOKEN: 'SyntheticProbeSecret' }
  t.mock.timers.enable({ apis: ['setInterval'] })
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    if (String(url) === 'http://127.0.0.1:6732/state' && (init?.method ?? 'GET') === 'GET') {
      calls.douyin++
      return Response.json({ ok: true, data: { port: 6732, phase: douyin ? 'online' : 'offline',
        loggedIn: douyin, relay: douyin } })
    }
    if (String(url) === hook) {
      calls.webhook++
      notices.push(String(init?.body))
      return Response.json({ code: 0, ok: true })
    }
    calls.unexpected++
    throw Error('offline fixture')
  })
  async function open(name = 'first', ownerUin: string | null = '110033') {
    dispose?.()
    dispose = undefined
    const dataDir = join(root, name, 'data')
    const personaDir = join(root, name, 'persona')
    mkdirSync(personaDir, { recursive: true })
    const { composeCompanion } = await import('../../src/index.ts')
    const { PANEL_ROUTES } = await import('../../src/host/dsh/client-routes.ts')
    const { ctx, request } = host()
    const runtime = await composeCompanion(ctx, {
      dshRoot: root, dataDir, personaDir, ...(ownerUin ? { ownerUin } : {}), now: () => clock,
      nowIso: new Date(clock).toISOString(), utcOffsetMinutes: 480, enableLifeEngine: false,
      enableProactive: false, connectedBrowsePlatforms: () => [], syncBilibiliHistory: false,
      platformProbe: {
        resumePolling() { calls.resume++; qq = online; receiving = true; return true },
        receiving: () => receiving && qq.kind === 'connected',
        async status() { calls.qq++; return probes.shift() ?? qq },
        async qrcode() { calls.qr++; return { ok: false, code: 'UNAVAILABLE', message: 'fixture' } },
      },
      sendOutbound: async intent => {
        calls.outbound++
        targets.push(intent.conversationId)
        notices.push(JSON.stringify(intent.segments))
        return { kind: 'ok', action: 'send_msg', status: 'ok', retcode: 0, httpStatus: 200,
          elapsedMs: 0, echo: null, dataPresent: true, data: { message_id: 'fixture-ack' } }
      },
      log: (_level, message) => { logs.push(message) },
    })
    dispose = () => runtime.dispose()
    return {
      status: () => request<Status>(PANEL_ROUTES.platformsStatus),
      alerts: () => request<Alerts>(PANEL_ROUTES.platformsAlerts),
      save: (patch: ConnectionAlertConfigPatch) =>
        request<Pick<Alerts, 'config'>>(PANEL_ROUTES.platformsAlertsSave, patch),
      dbPath: runtime.dbPath,
      outbox: runtime.outboxEntries,
    }
  }
  // 只推进宿主定时巡检，不直接调用恢复引擎。
  async function tick() {
    const before = calls.qq
    clock += 60_000
    t.mock.timers.tick(60_000)
    await settle()
    assert.ok(calls.qq > before, '一分钟后宿主应重新探测 QQ')
  }
  return { open, tick, calls, logs, probes, notices, targets,
    setReceiving: (up: boolean) => { receiving = up },
    setQq: (state: Probe) => { qq = state }, setDouyin: (up: boolean) => { douyin = up } }
}

test('连接页与健康台账区分登录和消息收发，反复读取台账不会主动探测或发信', async t => {
  const f = fixture(t)
  const h = await f.open()
  const status = await h.status()
  assert.equal(status.items.find(item => item.id === 'qq')?.kind, 'connected')
  await f.tick()
  const before = { ...f.calls }
  const first = health(await h.alerts())
  assert.ok(first.signals.some(s => s.service === 'qq' && s.feature === 'login' && s.state === 'ok'))
  assert.ok(!first.signals.some(s => ['send', 'receipt'].includes(s.feature) && s.state === 'ok'),
    '登录成功不能充当发送和回执成功的证据')
  assert.deepEqual(health(await h.alerts()), first)
  assert.deepEqual(f.calls, before)
  assert.equal(f.calls.outbound + f.calls.webhook, 0)
  assert.deepEqual(h.outbox(), [])
})

test('QQ 登录正常但接收器已断开时，台账记录接收故障，关闭重连后不试发、不重启', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.save({ enabled: false, autoReconnectFirst: false })
  await f.tick()
  f.setReceiving(false)
  await f.tick()
  await f.tick()
  const panel = health(await h.alerts())
  assert.ok(panel.signals.some(s => s.service === 'qq' && s.feature === 'receive' && s.state === 'failed'))
  assert.ok(panel.incidents.some(i => i.service === 'qq' && i.feature === 'receive' && i.phase !== 'recovered'))
  assert.equal(f.calls.resume + f.calls.outbound + f.calls.webhook, 0)
})

test('QQ 在线、抖音掉线时，刷新平台状态不能触发跨平台私信或已启用的 Webhook', async t => {
  const f = fixture(t)
  f.setDouyin(true)
  const h = await f.open()
  const { config } = await h.save({ enabled: true, autoReconnectFirst: false, notifyViaWebhook: true, webhookUrl: hook })
  assert.ok(config.webhookConfigured && config.notifyViaWebhook)
  await f.tick()
  assert.equal((await h.status()).items.find(item => item.id === 'douyin')?.kind, 'connected')
  f.setDouyin(false)
  for (let i = 0; i < 3; i++) {
    const status = await h.status()
    assert.equal(status.items.find(item => item.id === 'douyin')?.kind, 'disconnected')
    await h.alerts()
  }
  await settle()
  assert.deepEqual([f.calls.outbound, f.calls.webhook], [0, 0], '只读刷新不能触发告警投递')
  assert.deepEqual(h.outbox(), [])
})

test('掉线后自动重连成功，台账记录恢复并保留历史，不借助通知或试发消息判断在线', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.save({ enabled: false, autoReconnectFirst: true })
  await f.tick()
  f.setQq(offline)
  await f.tick()
  const pending = health(await h.alerts()).incidents.find(item => item.service === 'qq' && item.feature === 'login')
  assert.ok(pending && pending.phase === 'waiting' && pending.nextAt && pending.nextAt > pending.at)
  assert.equal(pending.attempts, 0)
  assert.equal(f.calls.resume, 0)
  const before = f.calls.qq
  // 下一轮常规探测仍掉线，只有 resumePolling 才能使模拟接收器重新上线。
  await f.tick()
  assert.equal(f.calls.resume, 1)
  // 真实适配器异步复核接收与登录，等待它读到状态，不推进下一轮巡检。
  for (let i = 0; i < 50 && f.calls.qq < before + 2; i++) await delay(20)
  await settle()
  assert.ok(f.calls.qq >= before + 2, '外部通知关闭时，自动重连仍应独立复核连接')
  const panel = health(await h.alerts())
  const incident = panel.incidents.find(item => item.service === 'qq' && item.feature === 'login')
  assert.ok(incident && incident.phase === 'recovered' && panel.resolved >= 1)
  assert.equal(incident.firstAt, pending.firstAt)
  assert.ok(incident.history.some(e => e.action === 'reconnect' && e.phase === 'retrying'))
  assert.ok(panel.signals.some(s => s.service === 'qq' && s.feature === 'login' && s.state === 'ok'))
  assert.equal(f.calls.outbound + f.calls.webhook, 0)
})

test('登录失效只等待人工处理，不自动重试凭据或发起扫码', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.save({ enabled: false, autoReconnectFirst: true })
  await f.tick()
  f.setQq({ kind: 'disconnected', reason: '401 登录已过期 ' + failure })
  const before = f.calls.qq
  await f.tick()
  await f.tick()
  assert.equal(f.calls.qq, before + 2, '登录失效后只应执行常规巡检')
  assert.equal(f.calls.resume + f.calls.qr + f.calls.outbound + f.calls.webhook, 0)
  const panel = health(await h.alerts())
  const item = panel.incidents.find(i => i.service === 'qq' && i.feature === 'login')
  assert.ok(item && item.kind === 'auth' && item.action === 'manual' && item.attempts === 0)
})

test('从未登录和主动退出的 QQ 不进入重连或求助流程', async t => {
  const f = fixture(t)
  f.setQq(offline)
  const h = await f.open()
  await h.save({ enabled: true, autoReconnectFirst: true, notifyViaWebhook: true, webhookUrl: hook })
  await f.tick()
  f.setQq(online)
  await f.tick()
  f.setQq({ kind: 'disconnected', reason: '已退出登录' })
  const before = f.calls.qq
  await f.tick()
  f.setQq(offline)
  await f.tick()
  assert.equal(f.calls.qq, before + 2, '退出后只能继续常规探测')
  assert.equal(f.calls.resume, 0)
  assert.equal(f.calls.outbound + f.calls.webhook, 0)
  assert.ok(!(await h.alerts()).events.some(event => event.platform === 'qq'))
})

test('定时巡检按开关投递一次合成告警，消息正文不含探测原文，重启不重复通知', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.save({ enabled: true, autoReconnectFirst: false, notifyViaWebhook: true, webhookUrl: hook })
  await f.tick()
  assert.equal(f.calls.webhook, 0)
  f.setQq({ kind: 'disconnected', reason: failure })
  await f.tick()
  assert.equal(f.calls.webhook, 1)
  redacted(f.notices, '外部通知')
  assert.ok(f.notices[0]?.includes('QQ'))
  const restarted = await f.open()
  await f.tick()
  assert.equal(f.calls.webhook, 1)
  assert.equal(f.calls.outbound, 0)
  const snapshot = await restarted.alerts()
  redacted(snapshot)
  assert.equal(snapshot.events.filter(e => e.platform === 'qq' && e.kind === 'alerted-webhook').length, 1)
})

test('关闭外部推送不影响定时巡检向绑定主人求助，成功回执后不重复私信', async t => {
  const f = fixture(t)
  f.setDouyin(true)
  const h = await f.open()
  await h.save({ enabled: false, autoReconnectFirst: false, notifyViaWebhook: true, webhookUrl: hook })
  await f.tick()
  f.setDouyin(false)
  await f.tick()
  assert.equal(f.calls.outbound, 1)
  assert.equal(f.calls.webhook, 0)
  assert.deepEqual(f.targets, ['snowluma:private:110033'])
  redacted(f.notices, '跨平台私信')
  await f.tick()
  assert.equal(f.calls.outbound, 1, '成功送达后，同一次掉线不应再次私信')
  assert.equal(f.calls.webhook, 0)
  const snapshot = await h.alerts()
  assert.equal(snapshot.events.filter(e => e.platform === 'douyin' && e.kind === 'alerted-agent').length, 1)
  redacted(snapshot)
  const panel = health(snapshot)
  for (const feature of ['send', 'receipt']) {
    assert.ok(panel.signals.some(s => s.service === 'qq' && s.feature === feature && s.state === 'ok'))
  }
  const memory = new DatabaseSync(h.dbPath, {readOnly:true})
  try {
    const state = () => memory.prepare("SELECT status FROM memory WHERE idem_key LIKE 'conn-alert:douyin:%'").get()?.status
    assert.equal(state(),'active')
    f.setDouyin(true)
    await f.tick()
    assert.equal(state(),'archived')
    assert.equal(f.calls.outbound,1)
  } finally {memory.close()}
})

test('没有主人绑定时，不能向在线 QQ 账户发送其他平台的掉线提醒', async t => {
  const f = fixture(t)
  f.setDouyin(true)
  const h = await f.open('unbound', null)
  await h.save({ enabled: false, autoReconnectFirst: false })
  await f.tick()
  f.setDouyin(false)
  await f.tick()
  const panel = health(await h.alerts())
  assert.ok(panel.incidents.some(i => i.service === 'douyin' && i.phase !== 'recovered'))
  assert.equal(f.calls.outbound + f.calls.webhook, 0)
  assert.deepEqual(h.outbox(), [])
})

test('告警开关、合成凭据及掉线记录只属于当前数据目录，重启后仍可读取原设置', async t => {
  const f = fixture(t)
  const a = await f.open()
  const saved = await a.save({ enabled: false, autoReconnectFirst: false, serverChanKey: pushKey,
    telegramBotToken: '123456:SyntheticBotSecretTelegram', telegramChatId: '-123456789',
    webhookUrl: hook, notifyViaWebhook: true })
  assert.ok(saved.config.serverChanConfigured && saved.config.webhookConfigured && saved.config.telegramConfigured)
  redacted(saved)
  await f.tick()
  f.setQq(offline)
  const before = f.calls.qq
  await f.tick()
  assert.equal(f.calls.qq, before + 1, '关闭自动重连后只进行常规探测')
  assert.equal(f.calls.resume, 0)
  assert.equal(f.calls.webhook + f.calls.outbound, 0)
  const dropped = await a.alerts()
  assert.equal(dropped.config.enabled, false)
  assert.equal(dropped.config.autoReconnectFirst, false)
  redacted(dropped)
  assert.ok(health(dropped).incidents.some(item => item.service === 'qq' && item.phase !== 'recovered'))
  const other = await (await f.open('second')).alerts()
  assert.equal(other.config.serverChanConfigured || other.config.webhookConfigured || other.config.telegramConfigured, false)
  assert.ok(!health(other).incidents.some(item => item.service === 'qq'))
  const restored = await (await f.open()).alerts()
  redacted(restored)
  assert.deepEqual(restored.config, saved.config)
  assert.ok(health(restored).incidents.some(item => item.service === 'qq'))
})

test('宿主卸载后才返回的掉线探测不得投递旧告警，重载后只有一份巡检', async t => {
  const f = fixture(t)
  const first = await f.open()
  await first.save({ enabled: true, autoReconnectFirst: false, notifyViaWebhook: true, webhookUrl: hook })
  await f.tick()
  let finish!: (state: Probe) => void
  f.probes.push(new Promise<Probe>(resolve => { finish = resolve }))
  await f.tick()
  assert.equal(f.probes.length, 0)
  const second = await f.open('second')
  finish(offline)
  await settle()
  assert.equal(f.calls.webhook + f.calls.outbound, 0, '卸载后应丢弃未完成的巡检结果')
  const before = f.calls.qq
  await f.tick()
  assert.equal(f.calls.qq, before + 1)
  assert.equal((await second.alerts()).events.length, 0)
})

test('平台故障原因中的凭据与私聊正文不能进入状态、告警快照或宿主日志', async t => {
  const f = fixture(t)
  const h = await f.open()
  await h.save({ enabled: false, autoReconnectFirst: false })
  await f.tick()
  f.setQq({ kind: 'disconnected', reason: failure })
  await f.tick()
  const status = await h.status()
  assert.equal(status.items.find(item => item.id === 'qq')?.kind, 'disconnected')
  const alerts = await h.alerts()
  redacted(alerts, '告警快照')
  redacted(f.logs, '宿主日志')
  redacted(status, '平台状态')
  assert.ok(health(alerts).incidents.some(item => item.service === 'qq'))
})

test('现有自主维护异常计入健康台账，仅展示聚合元数据，不透传样本或内部编号', async t => {
  const f = fixture(t)
  const h = await f.open()
  const { createSelfMaintenance } = await import('../../src/host/dsh/self-maintenance.ts')
  const db = new DatabaseSync(h.dbPath)
  let id: string
  try {
    const maintenance = createSelfMaintenance({ db, now: () => start })
    const input = { module: 'video-pipeline', code: 'VIDEO_INCOMPLETE', message: failure, severity: 'warn' } as const
    id = maintenance.recordAnomaly(input).incidentId
    assert.equal(maintenance.recordAnomaly(input).count, 2)
  } finally { db.close() }
  const snapshot = await h.alerts()
  const panel = health(snapshot)
  assert.equal(panel.legacyOpen, 1, '相同故障累计两次应只计一条未解决异常')
  if (panel.legacy) {
    const row = panel.legacy.find(item => item.code === 'VIDEO_INCOMPLETE')
    assert.ok(row && row.count === 2)
    assert.deepEqual(Object.keys(row).sort(), ['at', 'code', 'count', 'module'])
  }
  redacted(snapshot)
  assert.ok(!JSON.stringify(snapshot).includes(id))
})
