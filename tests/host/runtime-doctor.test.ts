import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { QUICK_CAPABILITIES, readCapabilityToggle } from '../../src/contracts/providers/panel-capabilities.ts'
import { createRuntimeDoctor } from '../../src/host/dsh/runtime-doctor.ts'
import { createRuntimeLogStore } from '../../src/host/dsh/runtime-logs.ts'

const WALL = Date.parse('2026-11-26T08:00:00.000Z')

test('快照实际写入失败后能恢复，健康或未配置时不尝试修复', () => {
  const directory = mkdtempSync(join(tmpdir(), 'dshc-doctor-'))
  const file = join(directory, 'panel-runtime.json')
  try {
    mkdirSync(file)
    const logs = createRuntimeLogStore({ directory })
    const doctor = createRuntimeDoctor({ logs })
    const snapshot = (action: 'check' | 'repair') => doctor({ action, target: 'snapshot' })
    logs.record('warn', '合成告警')
    logs.flush()
    assert.deepEqual(snapshot('check'), { ok: true, data: { action: 'check', results: [{ target: 'snapshot', status: 'blocked' }] } })
    assert.deepEqual(snapshot('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'snapshot', status: 'blocked' }] } })
    rmdirSync(file)
    assert.deepEqual(snapshot('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'snapshot', status: 'repaired' }] } })
    assert.match(readFileSync(file, 'utf8'), /"code":"OTHER"/u)
    assert.equal(logs.recent({ limit: 1 }).items[0]?.code, 'RUNTIME_SNAPSHOT_REPAIRED')
    assert.deepEqual(snapshot('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'snapshot', status: 'healthy' }] } })
    logs.flush()
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
  const unconfigured = createRuntimeDoctor({ logs: createRuntimeLogStore() })
  assert.deepEqual(unconfigured({ action: 'repair' }), { ok: true, data: { action: 'repair', results: [
    { target: 'snapshot', status: 'unavailable' }, { target: 'clock', status: 'unavailable' },
  ] } })
})

test('延迟快照写入可在阻塞解除后自动补写一次', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dshc-doctor-retry-'))
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const file = join(directory, 'panel-runtime.json')
    mkdirSync(file)
    const logs = createRuntimeLogStore({ directory })
    logs.record('warn', '合成告警')
    t.mock.timers.tick(1000)
    assert.equal(logs.snapshotStatus(), 'blocked')
    rmdirSync(file)
    t.mock.timers.tick(5000)
    assert.equal(logs.snapshotStatus(), 'healthy')
    assert.match(readFileSync(file, 'utf8'), /"code":"OTHER"/u)
  } finally {
    t.mock.timers.reset()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('先核对时钟再对齐，只有复读确认后才报告修复成功', () => {
  const logs = createRuntimeLogStore()
  let worldMs = WALL + 600_000
  let aligns = 0
  let write = false
  const doctor = createRuntimeDoctor({ logs, now: () => WALL, clock: {
    readMs: () => worldMs,
    align: (iso) => {
      aligns++
      if (write) worldMs = Date.parse(iso)
      return true
    },
  } })
  const clock = (action: 'check' | 'repair') => doctor({ action, target: 'clock' })
  assert.deepEqual(clock('check'), { ok: true, data: { action: 'check', results: [{ target: 'clock', status: 'blocked' }] } })
  assert.equal(aligns, 0)
  assert.deepEqual(clock('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'clock', status: 'blocked' }] } })
  write = true
  assert.deepEqual(clock('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'clock', status: 'repaired' }] } })
  assert.equal(worldMs, WALL)
  assert.deepEqual(clock('repair'), { ok: true, data: { action: 'repair', results: [{ target: 'clock', status: 'healthy' }] } })
  assert.equal(aligns, 2)
  assert.deepEqual(logs.recent().items.map(({ code }) => code), ['RUNTIME_CLOCK_REPAIRED', 'RUNTIME_CLOCK_BLOCKED'])
})

test('诊断仅返回脱敏模板，限制条数并拒绝任意命令与路径', () => {
  const logs = createRuntimeLogStore()
  for (let i = 0; i < 60; i++) logs.record('warn', '[companion] 面板端点异常 private-fixture-do-not-expose')
  logs.record('error', '[companion] 世界时钟超前 secret-host-path ETIMEDOUT')
  const doctor = createRuntimeDoctor({ logs, now: () => WALL })
  const read = doctor({ action: 'logs', limit: 100 })
  assert.ok(read.ok && read.data.action === 'logs')
  assert.equal(read.data.items.length, 40)
  assert.doesNotMatch(JSON.stringify(read), /private-fixture|secret-host-path/u)
  const filtered = doctor({ action: 'logs', level: 'error', q: 'LIFE_CLOCK_AHEAD' })
  assert.ok(filtered.ok && filtered.data.action === 'logs')
  assert.deepEqual(filtered.data.items.map(({ code }) => code), ['LIFE_CLOCK_AHEAD'])
  for (const hostile of [null, [], { action: 'shell' }, { action: 'repair', target: 'all' },
    { action: 'repair', command: 'anything' }, { action: 'repair', target: 'snapshot', path: 'C:' },
    { action: 'check', level: 'error' }, { action: 'logs', target: 'clock' }, { action: 'logs', limit: -1 }]) {
    assert.deepEqual(doctor(hostile as never), { ok: false, code: 'INVALID_ARGUMENT' })
  }
  assert.equal(logs.recent().retained, 61)
})

test('能力开关只接受受支持的键名与布尔启用值', () => {
  assert.ok(QUICK_CAPABILITIES.includes('proactiveShare'))
  for (const key of QUICK_CAPABILITIES) {
    assert.deepEqual(readCapabilityToggle({ key, enabled: true }), { key, enabled: true })
    assert.deepEqual(readCapabilityToggle({ key, enabled: false }), { key, enabled: false })
  }
  for (const hostile of [
    null, undefined, 'qqTyping', true, [], ['qqTyping', true], {},
    { key: 'qqTyping' }, { enabled: true }, { key: 1, enabled: true },
    { key: 'shell', enabled: true }, { key: 'qqTyping', enabled: 'true' },
    { key: 'qqTyping', enabled: 1 }, { key: 'qqTyping', enabled: null },
    { key: 'qqTyping', enabled: undefined },
    { key: 'qqTyping', enabled: true, extra: 1 },
  ]) assert.equal(readCapabilityToggle(hostile), undefined)
})

test('额外诊断只在全量检查中出现，修复仍限定快照与时钟', () => {
  let inspected = 0
  const extra = [
    { target: 'owner', status: 'healthy' },
    { target: 'qq-channel', status: 'blocked', hint: '通道未连接' },
    { target: 'life', status: 'unavailable' },
  ] as const
  const doctor = createRuntimeDoctor({
    logs: createRuntimeLogStore(),
    now: () => WALL,
    clock: { readMs: () => WALL, align: () => false },
    checks: () => {
      inspected++
      return extra
    },
  })
  assert.deepEqual(doctor({ action: 'check' }), { ok: true, data: { action: 'check', results: [
    { target: 'snapshot', status: 'unavailable' },
    { target: 'clock', status: 'healthy' },
    ...extra,
  ] } })
  assert.equal(inspected, 1)
  assert.deepEqual(doctor({ action: 'check', target: 'snapshot' }), { ok: true, data: {
    action: 'check', results: [{ target: 'snapshot', status: 'unavailable' }],
  } })
  assert.deepEqual(doctor({ action: 'repair' }), { ok: true, data: { action: 'repair', results: [
    { target: 'snapshot', status: 'unavailable' },
    { target: 'clock', status: 'healthy' },
  ] } })
  assert.deepEqual(doctor({ action: 'repair', target: 'clock' }), { ok: true, data: {
    action: 'repair', results: [{ target: 'clock', status: 'healthy' }],
  } })
  assert.equal(inspected, 1)
})
