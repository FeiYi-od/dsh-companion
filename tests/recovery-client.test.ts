import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPlatformsApi } from '../client/api/platforms.ts'

const at = Date.UTC(2026, 11, 26, 12, 0)
const empty = { signals: [], incidents: [], open: 0, resolved: 0, legacyOpen: 0 }
const snapshot = { config: { enabled: false, autoReconnectFirst: false }, platforms: [], events: [] }
const event = { service: 'qq', feature: 'receipt', at, kind: 'network', action: 'observe', phase: 'waiting' }
const incident = { ...event, firstAt: at - 240000, attempts: 0, recurrences: 0, history: [] }

async function read(recovery?: unknown) {
  const calls: unknown[][] = []
  const api = createPlatformsApi({
    kind: 'ipc', nonce: () => undefined,
    async invoke(path, payload) {
      calls.push([path, payload])
      return { data: { ...snapshot, recovery } }
    },
  })
  const result = await api.alerts()
  assert.deepEqual(calls, [['platforms/alerts', undefined]])
  assert.ok(result)
  return result
}

test('原 alerts 读取兼容旧宿主，零统计与缺失、非法数据分开处理', async () => {
  for (const bad of [undefined, null, { ...empty, signals: {} }, { ...empty, resolved: -1 }]) {
    assert.deepEqual(await read(bad), snapshot)
  }
  assert.deepEqual((await read(empty)).recovery, empty)
})

test('每项功能仅取最近发生的记录，陌生状态降为未知，不能用登录结果补齐其他功能', async () => {
  const login = { service: 'qq', feature: 'login', state: 'ok', at }
  const receive = { ...login, feature: 'receive', state: 'failed' }
  const receipt = { ...login, feature: 'receipt', state: 'pending' }
  const model = { ...login, service: 'model', feature: 'model' }
  const data = await read({ ...empty, signals: [login, receive, receipt, model, null, { ...receive, state: 'ok', at: at - 1 },
    { ...login, feature: 'send', state: 'malformed', account: 'private' },
    { ...login, service: '__proto__' }, { ...login, feature: 'model' }, { ...login, feature: 'browse', at: NaN }] })
  assert.deepEqual(data.recovery?.signals, [login, receive, receipt, model, { ...login, feature: 'send', state: 'unknown' }])
})

test('当前故障与历史按服务和功能隔离，完成后不安排下次，原始异常和未识别旧库标识不透出', async () => {
  const history = [{ ...event, at: at - 10, reason: 'private' }, { ...event, service: 'wechat' },
    { ...event, feature: 'send' }, { ...event, action: 'constructor' }, { ...event, path: 'private' }]
  const row = { ...incident, nextAt: at + 30000, history, raw: 'private' }
  const resolved = { ...incident, at: at - 100, phase: 'recovered', feature: 'browse', nextAt: at + 60000 }
  const clock = { at, module: 'clock', code: 'CLOCK_DRIFT', count: 3 }
  const { recovery } = await read({ ...empty, open: 1, resolved: 1, legacyOpen: 2, account: 'private',
    incidents: [resolved, row, { ...row, action: 'private' }, { ...row, attempts: -1 }, null],
    legacy: [clock, { ...clock, module: 'private', code: 'https://private.invalid', stack: 'private' }] })
  assert.ok(recovery)
  assert.equal(recovery.incidents.length, 2)
  assert.equal(recovery.incidents[0]?.nextAt, row.nextAt)
  assert.deepEqual(recovery.incidents[0]?.history, [event, { ...event, at: at - 10 }])
  assert.equal(recovery.incidents[1]?.nextAt, undefined)
  assert.deepEqual(recovery.legacy, [clock, { ...clock, module: 'unknown', code: 'UNKNOWN' }])
  assert.doesNotMatch(JSON.stringify(recovery), /private|constructor|https:/)
})
