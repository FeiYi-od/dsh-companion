import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { createSelfMaintenance } from '../../src/host/dsh/self-maintenance.ts'
import { maintenanceRuntimeCheck } from '../../src/host/dsh/runtime-doctor.ts'

const sha256 = (data: Buffer): string => createHash('sha256').update(data).digest('hex')

const setup = () => {
  let clock = 1_700_000_000_000
  const db = new DatabaseSync(':memory:')
  const maintenance = createSelfMaintenance({ db, now: () => (clock += 1_000) })
  return { db, maintenance }
}

const withSandbox = async (run: (root: string) => Promise<void> | void): Promise<void> => {
  const root = mkdtempSync(join(tmpdir(), 'm151-selfheal-'))
  try {
    await run(root)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

test('异常风暴聚合成同一事件并脱敏敏感信息', () => {
  const { db, maintenance } = setup()

  const first = maintenance.recordAnomaly({
    module: 'platform-browse',
    code: 'risk_blocked',
    message: '抓取失败 uid=123456789 https://sp.example.com/feed?token=SECRET-TOKEN-1&cookie=abc',
    severity: 'medium',
  })
  const second = maintenance.recordAnomaly({
    module: 'platform-browse',
    code: 'RISK_BLOCKED',
    message: '抓取失败 uid=987654321 https://sp.example.com/feed',
    severity: 'high',
  })
  assert.equal(second.incidentId, first.incidentId, '同类异常必须聚合到同一 incidentId')
  assert.equal(second.count, 2)
  assert.equal(second.severity, 'high', '聚合后严重级别取更高者')

  // 日志风暴：再灌 20 条同指纹异常，只累加计数不新增行。
  for (let index = 0; index < 20; index++) {
    maintenance.recordAnomaly({
      module: 'platform-browse',
      code: 'RISK_BLOCKED',
      message: `抓取失败 uid=${100000000 + index} https://sp.example.com/feed`,
    })
  }
  const incidents = maintenance.listIncidents()
  assert.equal(incidents.length, 1, '20+ 条同指纹异常只能留一行台账')
  assert.equal(incidents[0]?.count, 22)

  const stored = incidents[0]?.sampleMessage ?? ''
  assert.ok(!stored.includes('SECRET-TOKEN-1'), 'URL/token 不得落库')
  assert.ok(!stored.includes('123456789'), '长数字 ID 必须脱敏')
  assert.ok(!/https?:\/\//u.test(stored), 'URL 必须脱敏成占位符')
  assert.ok(!/token=/u.test(stored))
  assert.ok(stored.includes('<url>'))

  // 直接查库，确认没有原始凭据残留。
  const raw = db.prepare('SELECT sample_message FROM companion_maintenance_incidents').all() as { sample_message: string }[]
  assert.equal(raw.length, 1)
  assert.ok(!/123456789|SECRET-TOKEN|sp\.example\.com/u.test(raw[0]?.sample_message ?? ''))

  // 凭据类字段同样被清洗。
  const credential = maintenance.recordAnomaly({
    module: 'model-endpoint',
    code: 'MODEL_UPSTREAM_503',
    message: 'cookie: sessionid=TOP-SECRET-COOKIE; Authorization: Bearer abcdef123456789; 来自 192.168.1.9 /home/owner/companion/data/state.json',
    severity: 'error',
  })
  assert.equal(credential.severity, 'high')
  const leaked = JSON.stringify(maintenance.listIncidents())
  for (const secret of ['TOP-SECRET-COOKIE', 'abcdef123456789', '192.168.1.9', '/home/owner']) {
    assert.ok(!leaked.includes(secret), `${secret} 必须被脱敏`)
  }

  // 状态流转与筛选。
  assert.equal(maintenance.updateIncidentStatus(first.incidentId, 'ignored'), true)
  assert.equal(maintenance.updateIncidentStatus('missing-id', 'ignored'), false)
  assert.equal(maintenance.updateIncidentStatus(first.incidentId, 'bogus'), false)
  assert.equal(maintenance.listIncidents({ status: 'ignored' }).length, 1)
  assert.equal(maintenance.listIncidents({ status: 'open' }).length, 1)
})

test('多类故障诊断产出对应分类与建议', () => {
  const { maintenance } = setup()
  const cases = [
    { module: 'video-pipeline', code: 'VIDEO_TIMEOUT', message: '视频任务超过 300s 未完成', expected: 'video-pipeline' },
    { module: 'platform-browse', code: 'RISK_BLOCKED', message: '平台风控拦截浏览请求', expected: 'platform-browse' },
    { module: 'storage', code: 'SQLITE_CORRUPT', message: '数据库文件校验失败', expected: 'storage-db' },
    { module: 'model-gateway', code: 'MODEL_UPSTREAM_503', message: '模型端点返回 503', expected: 'model-endpoint' },
    { module: 'clock', code: 'CLOCK_DRIFT', message: '本地时钟偏移 42s', expected: 'clock-drift' },
    { module: 'sandbox', code: 'SANDBOX_PATH_ESCAPE', message: '隔离沙箱拒绝越界路径', expected: 'sandbox' },
    { module: 'misc', code: 'E_UNKNOWN', message: '未归类异常', expected: 'unknown' },
  ] as const

  for (const item of cases) {
    const incident = maintenance.recordAnomaly({ module: item.module, code: item.code, message: item.message, severity: 'high' })
    const diagnosis = maintenance.diagnoseIncident(incident.incidentId)
    assert.ok(diagnosis, `${item.code} 必须产出诊断`)
    assert.equal(diagnosis.category, item.expected, `${item.code} 分类错误`)
    assert.ok(diagnosis.likelyCause.length > 0)
    assert.ok(diagnosis.recommendedAction.length > 0)
    assert.equal(typeof diagnosis.autoFixable, 'boolean')
    assert.ok(['low', 'medium', 'high'].includes(diagnosis.riskLevel))
    // 诊断结果落库并推进状态到 diagnosed。
    const refreshed = maintenance.listIncidents({ limit: 100 }).find((row) => row.incidentId === incident.incidentId)
    assert.equal(refreshed?.status, 'diagnosed')
    assert.equal(refreshed?.diagnosis?.category, item.expected)
  }

  const platform = cases[1]
  const platformIncident = maintenance.listIncidents({ limit: 100 })
    .find((row) => row.code === platform.code)
  assert.equal(platformIncident?.diagnosis?.autoFixable, false, '平台风控必须由人工确认，不可自动修复')
  assert.equal(platformIncident?.diagnosis?.riskLevel, 'high')

  assert.equal(maintenance.diagnoseIncident('inc_does_not_exist'), undefined)

  // 持久化列直接可读。
  const stored = maintenance.listIncidents({ limit: 100 }).filter((row) => row.diagnosis !== undefined)
  assert.equal(stored.length, cases.length)

  // 汇总视图与 runtimeDoctor 辅助函数。
  const summary = maintenance.summary()
  assert.equal(summary.openCount, cases.length)
  assert.equal(summary.diagnosedCount, cases.length)
  assert.equal(summary.verifiedRepairs, 0)
  assert.equal(summary.rolledBackRepairs, 0)
  assert.equal(maintenanceRuntimeCheck(maintenance).status, 'blocked', '存在未处理高危异常时必须阻断')
})

test('隔离修复试跑成功路径：补丁保留且状态为 verified', async () => {
  const { db, maintenance } = setup()
  const incident = maintenance.recordAnomaly({ module: 'video-pipeline', code: 'VIDEO_TIMEOUT', message: '视频任务超时', severity: 'medium' })

  await withSandbox(async (root) => {
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src', 'pipeline.ts'), 'export const timeoutMs = 1000\n', 'utf8')

    let verifyCalls = 0
    const result = await maintenance.runIsolatedRepairTrial({
      incidentId: incident.incidentId,
      sandboxRoot: root,
      relPath: 'src/pipeline.ts',
      patchText: 'export const timeoutMs = 30000\n',
      verify: async ({ sandboxRoot, filePath }) => {
        verifyCalls++
        assert.equal(sandboxRoot, root)
        const patched = readFileSync(filePath, 'utf8')
        return { ok: patched.includes('30000'), output: 'pipeline smoke test passed for /home/owner/private/run.log' }
      },
    })

    assert.equal(verifyCalls, 1)
    assert.equal(result.status, 'verified')
    assert.equal(result.rolledBack, false)
    assert.equal(result.restoredVerified, false)
    assert.equal(readFileSync(join(root, 'src', 'pipeline.ts'), 'utf8'), 'export const timeoutMs = 30000\n')
    assert.ok(result.backupSha256 && result.patchedSha256)
    assert.notEqual(result.backupSha256, result.patchedSha256)
    assert.equal(result.patchedSha256, sha256(readFileSync(join(root, 'src', 'pipeline.ts'))))
    assert.ok(!result.testOutput.includes('/home/owner'), '自动测试输出也要脱敏')

    const row = db.prepare('SELECT * FROM companion_maintenance_repairs WHERE repair_id = ?').get(result.repairId) as
      { status: string; rolled_back: number; backup_sha256: string; patched_sha256: string } | undefined
    assert.equal(row?.status, 'verified')
    assert.equal(row?.rolled_back, 0)
    assert.equal(row?.backup_sha256, result.backupSha256)

    const summary = maintenance.summary()
    assert.equal(summary.verifiedRepairs, 1)
    assert.equal(summary.rolledBackRepairs, 0)
    assert.equal(summary.recentRepairs.length, 1)
    assert.equal(summary.recentIncidents[0]?.status, 'resolved', '验证通过的补丁应把事件推进到 resolved')
    assert.equal(maintenanceRuntimeCheck(maintenance).status, 'healthy')
  })
})

test('隔离修复失败自动回滚：原文件逐字节恢复且 SHA-256 精确还原', async () => {
  const { db, maintenance } = setup()

  // 故意使用含非 UTF-8 字节的内容，验证“逐字节”恢复而不是文本重写。
  const original = Buffer.concat([
    Buffer.from('export const timeoutMs = 1000\n', 'utf8'),
    Buffer.from([0x00, 0xff, 0xfe, 0x7f, 0x80, 0x0a]),
    Buffer.from('# 二进制尾巴\n', 'utf8'),
  ])
  const originalSha = sha256(original)

  await withSandbox(async (root) => {
    const filePath = join(root, 'pipeline.bin')
    writeFileSync(filePath, original)

    // 场景一：verify 返回 ok:false。
    const first = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_failed_verify',
      sandboxRoot: root,
      relPath: 'pipeline.bin',
      patchText: 'export const timeoutMs = 30000\n',
      verify: async ({ filePath: target }) => {
        assert.equal(readFileSync(target, 'utf8').includes('30000'), true, '试跑期间补丁必须真实写入')
        return { ok: false, output: 'smoke test failed' }
      },
    })
    assert.equal(first.status, 'rolled_back')
    assert.equal(first.rolledBack, true)
    assert.equal(first.restoredVerified, true)
    assert.equal(first.summary.includes('回滚'), true)
    assert.equal(first.backupSha256, originalSha)
    assert.equal(sha256(readFileSync(filePath)), originalSha, '回滚后 SHA-256 必须精确等于备份值')
    assert.equal(Buffer.compare(readFileSync(filePath), original), 0, '回滚后必须逐字节等于原文件')

    // 场景二：verify 直接抛异常。
    const second = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_verify_throw',
      sandboxRoot: root,
      relPath: 'pipeline.bin',
      patchText: 'export const timeoutMs = 999999\n',
      verify: async () => {
        throw new Error('verifier crashed while touching /home/owner/secret/key.pem token=LEAK-ME')
      },
    })
    assert.equal(second.status, 'rolled_back')
    assert.equal(second.rolledBack, true)
    assert.equal(second.restoredVerified, true)
    assert.equal(sha256(readFileSync(filePath)), originalSha)
    assert.equal(Buffer.compare(readFileSync(filePath), original), 0)
    assert.ok(!second.testOutput.includes('LEAK-ME'), '异常信息里的凭据也必须脱敏')
    assert.ok(!second.testOutput.includes('/home/owner'))

    // 场景三：verify 成功但返回 false 且带不同长度补丁，同样必须完全还原。
    const third = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_failed_verify',
      sandboxRoot: root,
      relPath: 'pipeline.bin',
      patchText: 'short',
      verify: async () => ({ ok: false, output: 'nope' }),
    })
    assert.equal(third.status, 'rolled_back')
    assert.equal(sha256(readFileSync(filePath)), originalSha)

    const rows = db.prepare('SELECT rolled_back, status FROM companion_maintenance_repairs ORDER BY created_at').all() as
      { rolled_back: number; status: string }[]
    assert.equal(rows.length, 3)
    for (const row of rows) {
      assert.equal(row.rolled_back, 1)
      assert.equal(row.status, 'rolled_back')
    }

    const summary = maintenance.summary()
    assert.equal(summary.rolledBackRepairs, 3)
    assert.equal(summary.verifiedRepairs, 0)
    assert.equal(maintenanceRuntimeCheck(maintenance).status, 'healthy', '无高危异常时不阻断')
  })
})

test('安全红线：路径穿越、绝对路径、敏感黑名单与超大补丁全部拒绝且不触碰磁盘', async () => {
  const { maintenance } = setup()

  await withSandbox(async (root) => {
    const appFile = join(root, 'app.ts')
    writeFileSync(appFile, 'export const safe = true\n', 'utf8')
    mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true })
    writeFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1\n', 'utf8')
    const envFile = join(root, '.env')
    writeFileSync(envFile, 'API_KEY=PLACEHOLDER\n', 'utf8')
    const dbFile = join(root, 'companion.db')
    writeFileSync(dbFile, 'fake-db-bytes', 'utf8')
    const outsideFile = join(root, '..', `m151-outside-${process.pid}.txt`)
    writeFileSync(outsideFile, 'outside\n', 'utf8')

    let verifyCalls = 0
    const verify = async () => {
      verifyCalls++
      return { ok: true, output: '' }
    }

    const hostile: readonly { readonly relPath: string; readonly reason: string }[] = [
      { relPath: '../escape.ts', reason: 'PATH_TRAVERSAL' },
      { relPath: 'src/../../escape.ts', reason: 'PATH_TRAVERSAL' },
      { relPath: outsideFile, reason: 'PATH_ABSOLUTE' },
      { relPath: '/etc/passwd', reason: 'PATH_ABSOLUTE' },
      { relPath: 'C:\\Windows\\System32\\drivers\\etc\\hosts', reason: 'PATH_ABSOLUTE' },
      { relPath: '.env', reason: 'PATH_BLOCKED' },
      { relPath: 'nested/.env.local', reason: 'PATH_BLOCKED' },
      { relPath: 'companion.db', reason: 'PATH_BLOCKED' },
      { relPath: 'data/state.sqlite', reason: 'PATH_BLOCKED' },
      { relPath: 'node_modules/pkg/index.js', reason: 'PATH_BLOCKED' },
      { relPath: '.git/config', reason: 'PATH_BLOCKED' },
      { relPath: 'config/settings.json', reason: 'PATH_BLOCKED' },
      { relPath: 'credentials/token.txt', reason: 'PATH_BLOCKED' },
      { relPath: 'package-lock.json', reason: 'PATH_BLOCKED' },
      { relPath: 'keys/server.pem', reason: 'PATH_BLOCKED' },
      { relPath: 'keys/server.key', reason: 'PATH_BLOCKED' },
    ]

    for (const item of hostile) {
      const result = await maintenance.runIsolatedRepairTrial({
        incidentId: 'inc_sandbox',
        sandboxRoot: root,
        relPath: item.relPath,
        patchText: 'malicious',
        verify,
      })
      assert.equal(result.status, 'rejected', `${item.relPath} 必须被拒绝`)
      assert.equal(result.reason, item.reason, `${item.relPath} 拒绝原因不符`)
      assert.equal(result.rolledBack, false)
      assert.equal(result.restoredVerified, false)
    }
    assert.equal(verifyCalls, 0, '被拒绝的试跑绝不可进入自动测试')

    // 磁盘未被触碰。
    assert.equal(readFileSync(appFile, 'utf8'), 'export const safe = true\n')
    assert.equal(readFileSync(envFile, 'utf8'), 'API_KEY=PLACEHOLDER\n')
    assert.equal(readFileSync(dbFile, 'utf8'), 'fake-db-bytes')
    assert.equal(readFileSync(join(root, 'node_modules', 'pkg', 'index.js'), 'utf8'), 'module.exports = 1\n')
    assert.equal(readFileSync(outsideFile, 'utf8'), 'outside\n')
    assert.equal(existsSync(join(root, '..', 'escape.ts')), false)
    assert.deepEqual(readdirSync(root).sort(), ['.env', 'app.ts', 'companion.db', 'node_modules'].sort())

    // 补丁体积上限 256 KiB。
    const oversized = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_sandbox',
      sandboxRoot: root,
      relPath: 'app.ts',
      patchText: 'x'.repeat(256 * 1024 + 1),
      verify,
    })
    assert.equal(oversized.status, 'rejected')
    assert.equal(oversized.reason, 'PATCH_TOO_LARGE')
    assert.equal(readFileSync(appFile, 'utf8'), 'export const safe = true\n')

    // 缺少验证回调、空补丁、目标不存在同样拒绝。
    const emptyPatch = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_sandbox', sandboxRoot: root, relPath: 'app.ts', patchText: '', verify,
    })
    assert.equal(emptyPatch.reason, 'PATCH_EMPTY')
    const missingFile = await maintenance.runIsolatedRepairTrial({
      incidentId: 'inc_sandbox', sandboxRoot: root, relPath: 'src/ghost.ts', patchText: 'x', verify,
    })
    assert.equal(missingFile.reason, 'TARGET_MISSING')

    // 符号链接逃逸（Windows 缺少权限时跳过，不影响其余断言）。
    try {
      const linkDir = join(root, 'linkdir')
      symlinkSync(tmpdir(), linkDir, 'dir')
      const escaped = await maintenance.runIsolatedRepairTrial({
        incidentId: 'inc_sandbox',
        sandboxRoot: root,
        relPath: 'linkdir/evil.ts',
        patchText: 'x',
        verify,
      })
      assert.equal(escaped.status, 'rejected')
      assert.equal(escaped.reason, 'PATH_SYMLINK')
      rmSync(linkDir, { recursive: true, force: true })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM' && (error as NodeJS.ErrnoException).code !== 'EACCES') throw error
    }
    assert.equal(verifyCalls, 0)

    rmSync(outsideFile, { force: true })
  })
})
