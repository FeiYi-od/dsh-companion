import assert from 'node:assert/strict'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRecoveryLedger } from '../../src/host/dsh/recovery-ledger.ts'
import type { HealthEvent, HealthSignal } from '../../src/host/dsh/recovery-types.ts'
import { createSelfMaintenance } from '../../src/host/dsh/self-maintenance.ts'

const event: HealthEvent = {
  service: 'qq', feature: 'receive', kind: 'offline', action: 'observe', phase: 'observed', at: 100,
}
const signal: HealthSignal = { service: 'qq', feature: 'receive', at: 100, state: 'ok' }
const empty = { incidents: [], signals: [], open: 0, resolved: 0, legacyOpen: 0 }
const incidents = 'companion_recovery_incidents'
const signals = 'companion_recovery_signals'

test('首次故障、实际尝试、恢复及复发分开计数，同一时刻容许不同阶段，过时结果不倒退', () => {
  using db = new DatabaseSync(':memory:')
  const { record, current, snapshot } = createRecoveryLedger(db)
  const latest = () => current('qq', 'receive')!
  record({ ...event, phase: 'recovered' })
  assert.deepEqual(snapshot(), empty)
  record(event)
  record({ ...event, at: 101 })
  assert.deepEqual(latest(), { ...event, firstAt: 100, attempts: 0, recurrences: 0, history: [event] })
  const retry: HealthEvent = { ...event, phase: 'retrying', action: 'reconnect', at: 102 }
  record(retry)
  record({ ...retry, phase: 'failed' })
  record({ ...retry, phase: 'waiting', nextAt: 130 })
  record({ ...event, at: 120 })
  assert.equal(latest().nextAt, 130)
  assert.equal(latest().attempts, 1)
  record({ ...retry, at: 130 })
  record({ ...retry, phase: 'paused', at: 131 })
  record({ ...event, phase: 'recovered', at: 129 })
  assert.equal(latest().phase, 'paused')
  assert.equal(snapshot().open, 1)
  record({ ...event, phase: 'recovered', at: 140, nextAt: 180 })
  record({ ...event, phase: 'recovered', at: 150 })
  const done = latest()
  assert.equal(done.at, 140)
  assert.equal(done.attempts, 2)
  assert.equal(done.firstAt, 100)
  assert.ok(!('nextAt' in done))
  assert.equal(snapshot().resolved, 1)
  assert.equal(snapshot().open, 0)
  record({ ...event, kind: 'network', at: 160 })
  const reopened = latest()
  assert.equal(reopened.recurrences, 1)
  assert.equal(reopened.firstAt, 160)
  assert.equal(reopened.attempts, 0)
  assert.equal(reopened.history.at(-2)?.phase, 'recovered')
  assert.equal(snapshot().resolved, 0)
  assert.equal(snapshot().open, 1)
})

test('同毫秒内两次实际模型回退均计入尝试，重复恢复只记一次', () => {
  using db = new DatabaseSync(':memory:')
  const ledger = createRecoveryLedger(db)
  const start: HealthEvent = {
    service: 'model', feature: 'model', kind: 'model', action: 'fallback', phase: 'retrying', at: 100, nextAt: 500,
  }
  ledger.record(start)
  ledger.record(start)
  ledger.record({ ...start, phase: 'recovered' })
  ledger.record({ ...start, phase: 'recovered' })
  const resolved = ledger.current('model', 'model')!
  assert.equal(resolved.attempts, 2)
  assert.deepEqual(resolved.history.map(e => e.phase), ['retrying', 'retrying', 'recovered'])
  assert.equal(resolved.recurrences, 0)
})

test('跨数据库重启只保留每对服务功能的最新故障及最近 12 次历史，累计次数不截断', () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'recovery-ledger-'))
  const file = join(dir.path, 'synthetic.db')
  {
    using db = new DatabaseSync(file)
    const ledger = createRecoveryLedger(db)
    ledger.record(event)
    for (let i = 1; i <= 25; i++) {
      ledger.record({ ...event, phase: 'retrying', action: 'retry', at: 100 + i })
      ledger.record({ ...event, phase: 'failed', action: 'retry', at: 100 + i })
    }
    ledger.record({ ...event, phase: 'recovered', at: 126 })
    ledger.record({ ...event, service: 'wechat', at: 127 })
    ledger.record({ ...event, feature: 'login', at: 128 })
    ledger.signal(signal)
  }
  {
    using readOnly = new DatabaseSync(file, { readOnly: true })
    const ledger = createRecoveryLedger(readOnly)
    const before = ledger.snapshot()
    ledger.record({ ...event, at: 140 })
    ledger.signal({ ...signal, state: 'failed', at: 140 })
    assert.equal(before.open, 2)
    assert.deepEqual(ledger.snapshot(), before)
  }
  using db = new DatabaseSync(file)
  const ledger = createRecoveryLedger(db)
  const panel = ledger.snapshot()
  assert.deepEqual(panel.signals, [signal])
  assert.deepEqual(panel.incidents.map(i => i.at), [128, 127, 126])
  assert.equal(panel.open, 2)
  assert.equal(panel.resolved, 1)
  const latest = ledger.current('qq', 'receive')!
  assert.equal(latest.history.length, 12)
  assert.equal(latest.history[0]?.at, 120)
  assert.equal(latest.history.at(-1)?.phase, 'recovered')
  assert.equal(latest.firstAt, 100)
  assert.equal(latest.attempts, 25)
  latest.history.length = 0
  ledger.record({ ...event, at: 130 })
  assert.equal(ledger.current('qq', 'receive')?.recurrences, 1)
  assert.equal(ledger.current('qq', 'receive')?.history.length, 12)
  assert.equal(ledger.snapshot().incidents.length, 3)
  assert.equal(ledger.current('wechat', 'login'), undefined)
})

test('信号状态改变立即写，同状态按分钟节流，旧信号不覆盖最新信号，健康与故障互不推断', () => {
  using db = new DatabaseSync(':memory:')
  const ledger = createRecoveryLedger(db)
  const writes = () => db.prepare('SELECT total_changes() AS n').get()?.n
  ledger.signal(signal)
  const restart = createRecoveryLedger(db)
  for (let i = 0; i < 100; i++) restart.signal({ ...signal, at: signal.at + i })
  assert.equal(writes(), 1)
  restart.signal({ ...signal, at: 60_100 })
  restart.signal({ ...signal, at: 60_101, state: 'failed' })
  restart.signal({ ...signal, at: 60_099, state: 'unknown' })
  assert.equal(writes(), 3)
  assert.equal(ledger.snapshot().signals[0]?.state, 'failed')
  assert.deepEqual(ledger.snapshot().incidents, [])
  ledger.record(event)
  ledger.signal({ ...signal, at: 60_102 })
  ledger.signal({ ...signal, at: 60_103, feature: 'receipt', state: 'pending' })
  assert.equal(ledger.snapshot().open, 1)
  assert.equal(ledger.snapshot().signals.length, 2)
  assert.equal(ledger.current('qq', 'receive')?.phase, 'observed')
})

test('输入只存闭集字段，超大、损坏、错位和携带自由文本的历史不会影响其他行', () => {
  using db = new DatabaseSync(':memory:')
  const ledger = createRecoveryLedger(db)
  const secret = 'SYNTHETIC_PRIVATE_FIELD'
  const extra = { ...event, message: secret, route: secret, toJSON: () => secret }
  ledger.record(extra)
  ledger.signal({ ...signal, detail: secret } as HealthSignal)
  for (const field of ['service', 'feature', 'action', 'kind', 'phase', 'at', 'nextAt']) {
    ledger.record({ ...event, at: 110, [field]: secret } as HealthEvent)
  }
  ledger.record({ ...event, at: NaN })
  ledger.signal({ ...signal, state: secret } as unknown as HealthSignal)
  for (const table of [incidents, signals]) {
    assert.ok(!JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()).includes(secret))
  }
  assert.deepEqual(ledger.current('qq', 'receive')?.history, [event])
  ledger.record({ ...event, service: 'wechat' })
  const dirty = db.prepare(`UPDATE ${incidents} SET history = ? WHERE service = 'qq'`)
  for (const value of ['{', 'null', '[]', 'x'.repeat(5000), JSON.stringify([{ ...event, service: 'wechat' }]),
    JSON.stringify([{ ...event, action: secret }]), JSON.stringify([{ ...event, phase: 'recovered' }])]) {
    dirty.run(value)
    assert.equal(ledger.current('qq', 'receive'), undefined)
    assert.deepEqual(ledger.snapshot().incidents.map(i => i.service), ['wechat'])
    ledger.record({ ...event, phase: 'recovered', at: 200 })
    assert.equal(ledger.snapshot().resolved, 0)
  }
  dirty.run(JSON.stringify([{ ...event, private: secret }]))
  assert.deepEqual(ledger.current('qq', 'receive')?.history, [event])
  assert.ok(!JSON.stringify(ledger.snapshot()).includes(secret))
  db.exec(`UPDATE ${incidents} SET attempts = 9223372036854775807 WHERE service = 'qq';
    UPDATE ${signals} SET at = 9223372036854775807;`)
  assert.equal(ledger.snapshot().open, 1)
  assert.deepEqual(ledger.snapshot().signals, [])
  ledger.record(event)
  ledger.signal(signal)
  assert.equal(ledger.snapshot().open, 2)
  assert.deepEqual(ledger.snapshot().signals, [signal])
})

test('禁写、外层回滚与关闭不冒泡，不报告未持久化的修复', () => {
  using db = new DatabaseSync(':memory:')
  db.exec('PRAGMA query_only = ON')
  const ledger = createRecoveryLedger(db)
  ledger.record(event)
  ledger.signal(signal)
  assert.deepEqual(ledger.snapshot(), empty)
  db.exec('PRAGMA query_only = OFF')
  ledger.record(event)
  ledger.signal(signal)
  const before = ledger.snapshot()
  assert.equal(before.open, 1)
  db.exec('BEGIN')
  ledger.record({ ...event, phase: 'recovered', at: 110 })
  assert.equal(ledger.snapshot().resolved, 1)
  db.exec('ROLLBACK; PRAGMA query_only = ON')
  const readOnly = createRecoveryLedger(db)
  readOnly.record({ ...event, phase: 'recovered', at: 120 })
  readOnly.signal({ ...signal, state: 'failed', at: 120 })
  assert.deepEqual(readOnly.snapshot(), before)
  db.close()
  ledger.record(event)
  ledger.signal(signal)
  assert.equal(ledger.current('qq', 'receive'), undefined)
  assert.deepEqual(ledger.snapshot(), empty)
})

test('旧自维护只读统计 open 和 diagnosed，仅返回白名单组合，不虚报修复', () => {
  using db = new DatabaseSync(':memory:')
  const ledger = createRecoveryLedger(db)
  let at = 100
  const old = createSelfMaintenance({ db, now: () => ++at })
  const add = (module: string, code: string) => old.recordAnomaly({ module, code, message: 'SYNTHETIC_PRIVATE_SAMPLE' })
  const video = add('video-pipeline', 'VIDEO_INCOMPLETE')
  add('video-pipeline', 'VIDEO_INCOMPLETE')
  old.diagnoseIncident(video.incidentId)
  add('platform-browse', 'PUBLIC_BROWSE_NETWORK')
  add('PRIVATE_MODULE', 'PRIVATE_CODE')
  add('video-pipeline', 'RISK_BLOCKED')
  old.updateIncidentStatus(add('storage', 'SQLITE_CORRUPT').incidentId, 'ignored')
  old.updateIncidentStatus(add('clock', 'CLOCK_DRIFT').incidentId, 'resolved')
  const original = old.listIncidents()
  ledger.record(event)
  ledger.record({ ...event, phase: 'recovered', at: 150 })
  const panel = ledger.snapshot()
  assert.equal(panel.legacyOpen, 4)
  assert.equal(panel.open, 0)
  assert.equal(panel.resolved, 1)
  assert.deepEqual(panel.legacy, [
    { module: 'unknown', code: 'UNKNOWN', count: 1, at: 106 },
    { module: 'unknown', code: 'UNKNOWN', count: 1, at: 105 },
    { module: 'platform-browse', code: 'PUBLIC_BROWSE_NETWORK', count: 1, at: 104 },
    { module: 'video-pipeline', code: 'VIDEO_INCOMPLETE', count: 2, at: 102 },
  ])
  assert.ok(!JSON.stringify(panel).includes('PRIVATE'))
  assert.deepEqual(old.listIncidents(), original)
  assert.equal(old.summary().verifiedRepairs, 0)
})
