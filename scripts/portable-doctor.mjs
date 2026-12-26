#!/usr/bin/env node
/**
 * 便携部署体检（只读）。
 *
 * 设计原则（`docs/install-guide.md` §4.1）：**每条报错都要把人引向正确的方向**，
 * 不能出现"文件不存在"其实是权限不对这种情况。
 *
 * 用法：
 *   node scripts/portable-doctor.mjs [<DSH根>] [--root <DSH根>] [--json]
 *
 * 不带参数时用默认根（Linux：`/opt/DeepSeek Harness`；Windows 用当前目录）。
 *
 * 检查项：
 *   A 目录齐（plugin / data / persona / config）
 *   B plugin 完整性（package.json / lib/index.js / lib/client.js / cordis.patch.yml）
 *   C data 可写 + companion.db 可打开（WAL 模式下一并看 -wal / -shm）
 *   D persona 四件套（character / worldbook / week-schedule / materials/）
 *   E 配置：companion.env 关键项 + 环境变量优先级（env 覆盖文件）
 *   F 磁盘余量（< 200MB 警告）
 *   G 旧位置数据提示（`~/.dsh-companion` 有数据而新位置为空）
 *
 * 退出码：0 = 无 error（warn/info 不算失败）；1 = 有 error。
 */
import { existsSync, readFileSync, readdirSync, statSync, statfsSync, writeFileSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import net from 'node:net'
import path from 'node:path'
import { activePersonaDirectory, checkPackageFiles, modernPackage } from './_portable-common.mjs'

const lines = []
/** @param {'error'|'warn'|'info'} level */
function add(level, scope, message, hint) {
  lines.push({ level, scope, message, hint })
}

const argv = process.argv.slice(2)
// 参数解析（纯函数 + 自测）：**先剔除带值选项及其值，剩下的才是位置参数**。
// 教训（m35）：`--protocol-home /x` 的值曾被当成 DSH 根 → 体检跑到协议端目录下找文件，
// 报 8 个假 error，还会把用户引去在错误位置创建 dsh-companion。
function parseCli(tokens) {
  const flags = {}
  const positional = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token.startsWith('--')) {
      positional.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      flags[token.slice(2, eq)] = token.slice(eq + 1)
      continue
    }
    const name = token.slice(2)
    const next = tokens[i + 1]
    if (next !== undefined && !next.startsWith('--')) {
      flags[name] = next
      i += 1
      continue
    }
    flags[name] = true
  }
  return { flags, positional }
}

function runArgSelftest() {
  const cases = [
    [['--protocol-home', '/x'], { 'protocol-home': '/x' }, []],
    [['--root', '/r', '--protocol-home=/y'], { root: '/r', 'protocol-home': '/y' }, []],
    [['/pos', '--json'], { json: true }, ['/pos']],
    [['--base', '/b', '/pos2'], { base: '/b' }, ['/pos2']],
    [['--json', '--cookie', 'c'], { json: true, cookie: 'c' }, []]
  ]
  let failed = 0
  for (const [tokens, wantFlags, wantPos] of cases) {
    const { flags, positional } = parseCli(tokens)
    const ok = JSON.stringify(flags) === JSON.stringify(wantFlags) && JSON.stringify(positional) === JSON.stringify(wantPos)
    if (!ok) failed += 1
    console.log(
      `${ok ? 'PASS' : 'FAIL'}  ${JSON.stringify(tokens)}` +
        (ok ? '' : ` → flags=${JSON.stringify(flags)} positional=${JSON.stringify(positional)}`)
    )
  }
  console.log(failed === 0 ? `参数解析自测：${cases.length}/${cases.length} 通过` : `参数解析自测：${failed} 条失败`)
  process.exitCode = failed === 0 ? 0 : 1
}

const { flags, positional: positionalArgs } = parseCli(argv)
if (flags.selftest) {
  runArgSelftest()
  process.exit(process.exitCode === undefined ? 0 : process.exitCode)
}

const asJson = flags.json === true
const dshRoot =
  flags.root !== undefined
    ? path.resolve(String(flags.root))
    : positionalArgs[0] !== undefined
      ? path.resolve(positionalArgs[0])
      : process.platform === 'linux'
        ? '/opt/DeepSeek Harness'
        : process.cwd()

const home = path.join(dshRoot, 'dsh-companion')
const p = {
  root: dshRoot,
  home,
  plugin: path.join(home, 'plugin'),
  data: path.join(home, 'data'),
  persona: path.join(home, 'persona'),
  config: path.join(home, 'config'),
  db: path.join(home, 'data', 'companion.db'),
  envFile: path.join(home, 'config', 'companion.env'),
  logs: path.join(home, 'data', 'logs', 'companion.log'),
}

if (!asJson) {
  console.log('')
  console.log('=== portable-doctor（只读体检）===')
  console.log(`  DSH 根：${p.root}`)
  console.log(`  插件目录：${p.home}`)
  console.log(`  Node：${process.execPath}（版本 ${process.version}）`)
  console.log('')
}

// --- A 目录齐 ---
for (const [label, dir] of [
  ['plugin/', p.plugin],
  ['data/', p.data],
  ['persona/', p.persona],
  ['config/', p.config],
]) {
  if (!existsSync(dir)) {
    add('error', 'A 目录', `缺目录：${label}（${dir}）`, `node scripts/setup-portable.mjs "${p.root}"`)
  }
}

// --- B plugin 完整性 ---
if (existsSync(p.plugin)) {
  for (const [file, why] of [
    ['package.json', '缺清单：无法被 dsh 识别为插件'],
    ['lib/index.js', '缺宿主产物：插件加载会失败'],
    ['lib/client.js', '缺面板产物：面板页面会空白'],
    ['cordis.patch.yml', '缺 patch：插件不会被装配'],
  ]) {
    if (!existsSync(path.join(p.plugin, file))) {
      add('error', 'B 完整性', `plugin/ 缺 ${file}（${why}）`, '解包不完整：重跑 setup-portable')
    }
  }
  try {
    const manifest = JSON.parse(readFileSync(path.join(p.plugin, 'package.json'), 'utf8'))
    add('info', 'B 完整性', `版本 ${manifest.version ?? '?'}（name=${manifest.name ?? '?'}）`, '—')
    if (modernPackage(manifest.version)) {
      try {
        checkPackageFiles(p.plugin, { runtimeOnly: true, version: manifest.version })
      } catch (error) {
        add('error', 'B 完整性', error.message, '请使用完整的同版本安装包修复插件文件，保留私人角色与配置')
      }
    }
  } catch (error) {
    add('warn', 'B 完整性', `package.json 读不了：${String(error).slice(0, 80)}`, '重新解包后再装')
  }
}

// --- C 权限 + 数据库 ---
if (existsSync(p.data)) {
  const probe = path.join(p.data, `.doctor-write-probe-${process.pid}`)
  try {
    // 实测写入：**NAS 上 POSIX mode 常全 0（靠 ACL），看 mode 位会误报**
    writeFileSync(probe, 'ok', 'utf8')
    unlinkSync(probe)
    add('info', 'C 权限', 'data/ 实测可写（以"真能写"为准，不看 mode 位）', '—')
  } catch (error) {
    add('error', 'C 权限', `data/ 不可写：${String(error).slice(0, 80)}`, '修正属主/权限；NAS 上注意 ACL 而非 mode')
  }
  if (existsSync(p.db)) {
    const stat = statSync(p.db)
    const wal = `${p.db}-wal`
    const shm = `${p.db}-shm`
    add(
      'info',
      'C 数据库',
      `${(stat.size / 1024).toFixed(0)} KiB${existsSync(wal) ? '（有 -wal：上次未 checkpoint，正常）' : ''}${existsSync(shm) ? '（有 -shm）' : ''}`,
      '—',
    )
    try {
      const { DatabaseSync } = await import('node:sqlite')
      const db = new DatabaseSync(p.db, { readOnly: true })
      // 表名必须与 `src/infrastructure/migrations/index.ts` 的 `MIGRATION_TABLE` 一致。
      // 这里曾写成复数 `schema_migrations`（实际单数）与不存在的 `memory_rows`，
      // 于是库完全正常却报「打不开：no such table」——**诊断工具假警比功能 bug 更伤信任**。
      // `deploy-check` 的 T1 会静态校验：这里引用的表名必须都在迁移 DDL 里。
      const MIGRATION_TABLE = 'schema_migration'
      const MEMORY_TABLE = 'memory'
      const version = db.prepare(`SELECT MAX(version) AS v FROM ${MIGRATION_TABLE}`).get()
      const rows = db.prepare(`SELECT COUNT(*) AS c FROM ${MEMORY_TABLE} WHERE deleted_at IS NULL`).get()
      db.close()
      add('info', 'C 数据库', `schema v${version?.v ?? '?'}，记忆行 ${rows?.c ?? '?'}`, '—')
    } catch (error) {
      add('error', 'C 数据库', `打不开：${error instanceof Error ? error.message : String(error)}`, '检查属主/磁盘满/文件损坏（先备份再动）')
    }
  } else {
    add('info', 'C 数据库', '还没有 companion.db（首次启动时创建）', '启动一次 DSH 后再体检')
  }
}

// --- D persona ---
const personaDir = activePersonaDirectory(p.persona)
for (const item of ['character.json', 'worldbook.json', 'week-schedule.json', 'materials']) {
  if (!existsSync(path.join(personaDir, item))) {
    add('error', 'D persona', `缺 ${item}`, '空目录可通过 setup-portable 初始化。已有角色请检查 active.json 或从备份补回缺失文件')
  }
}

// --- E 配置 ---
if (existsSync(p.envFile)) {
  const text = readFileSync(p.envFile, 'utf8')
  const keys = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#') && line.includes('='))
    .map((line) => line.slice(0, line.indexOf('=')))
  add('info', 'E 配置', `companion.env 有 ${keys.length} 项（${keys.slice(0, 4).join(' / ')}${keys.length > 4 ? ' …' : ''}）`, '—')
  if (!keys.some((key) => key.includes('WS') || key.includes('HTTP') || key.includes('UIN'))) {
    add('warn', 'E 配置', 'companion.env 里没看到端点相关项', '用 `node scripts/connect-qq.mjs` 生成')
  }
} else {
  add('warn', 'E 配置', '没有 companion.env（未配置 QQ 端点）', '用 `node scripts/connect-qq.mjs` 生成；插件其余功能不受影响')
}
const envOverrides = Object.keys(process.env)
  .filter((key) => key.startsWith('DSH_COMPANION_'))
  .sort()
if (envOverrides.length > 0) {
  add(
    'info',
    'E 配置',
    `环境变量覆盖 ${envOverrides.length} 项：${envOverrides.slice(0, 4).join(' / ')}${envOverrides.length > 4 ? ' …' : ''}`,
    '环境变量优先于 companion.env',
  )
}

// --- F 磁盘 ---
try {
  const stat = statfsSync(dshRoot)
  const freeMb = Math.round((Number(stat.bavail) * Number(stat.bsize)) / 1024 / 1024)
  add(
    freeMb < 200 ? 'warn' : 'info',
    'F 磁盘',
    `${dshRoot} 余量约 ${freeMb} MB`,
    freeMb < 200 ? '清理磁盘后再继续（迁移会写备份）' : '—',
  )
} catch {
  add('info', 'F 磁盘', '读不到磁盘余量（平台不支持 statfs）', '—')
}

// --- G 旧位置数据 ---
const legacy = path.join(homedir(), '.dsh-companion')
if (existsSync(legacy) && !existsSync(p.db)) {
  add(
    'warn',
    'G 旧数据',
    `旧位置有数据（${legacy}）而新位置没有库`,
    '**不要直接拷 .db**（会丢 WAL 最近事务且不报错）；停机后整目录复制',
  )
}

// --- H 协议端（QQ 通道：容器在跑 ≠ 已登录）---
//
// 实战教训：SnowLuma 每次 `docker restart` 后 QQ 掉线，**必须重新扫码**，
// 没登录就不起 3000/3001。此时插件在疯狂指数退避重连，日志满屏 `WS 错误`，
// 而用户看不到"需要扫码"——这条检查的唯一目的就是把这句话说出来。
if (existsSync(p.envFile)) {
  const envText = readFileSync(p.envFile, 'utf8')
  const readEnvKey = (name) => {
    const line = envText.split(/\r?\n/).find((item) => item.trim().startsWith(`${name}=`))
    return line === undefined ? '' : line.slice(line.indexOf('=') + 1).trim()
  }
  const wsUrl = readEnvKey('DSH_COMPANION_ENDPOINT_URL')
  const envUin = readEnvKey('DSH_COMPANION_BOT_UIN')
  const loginHintHost = (host) => (host === '127.0.0.1' || host === 'localhost' ? '<NAS-IP>' : host)

  const tcpOpen = (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const socket = net.connect({ host, port })
      const done = (value) => {
        socket.destroy()
        resolve(value)
      }
      socket.setTimeout(timeoutMs, () => done(false))
      socket.once('connect', () => done(true))
      socket.once('error', () => done(false))
    })

  const fetchLoginInfo = async (base, tokenRef) => {
    const token = tokenRef.startsWith('inline:') ? tokenRef.slice('inline:'.length) : ''
    const url = new URL(`${base}/get_login_info`)
    if (token !== '') url.searchParams.set('access_token', token)
    try {
      const response = await fetch(url.toString(), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(3000),
      })
      const body = await response.json().catch(() => null)
      if (body === null || typeof body.retcode !== 'number') return { ok: false, detail: `HTTP ${response.status} 非 OneBot 信封` }
      if (body.retcode !== 0) return { ok: false, detail: `retcode=${body.retcode}（token 可能不对）` }
      if (!body.data || body.data.user_id === undefined) return { ok: false, detail: 'retcode=0 但 data 无 user_id（占位接口）' }
      return { ok: true, uin: String(body.data.user_id) }
    } catch (error) {
      // `fetch failed` 是 Node 的**通用**网络错误，看不出是"端口通但协议不给响应"、
      // "连接被重置"还是"超时"。把 `cause.code` 带出来（m34）：
      // `ECONNREFUSED` / `UND_ERR_SOCKET` / `UND_ERR_CONNECT_TIMEOUT` / `TimeoutError` 对排障含义完全不同。
      const cause = error?.cause?.code ?? error?.cause?.message ?? error?.name ?? error?.message
      const detail =
        cause === undefined || cause === ''
          ? String(error instanceof Error ? error.message : error).slice(0, 60)
          : `${String(cause).slice(0, 48)}（${String(error instanceof Error ? error.message : error).slice(0, 40)}）`
      return { ok: false, detail }
    }
  }

  if (wsUrl === '') {
    add('warn', 'H 协议端', 'companion.env 里没有 DSH_COMPANION_ENDPOINT_URL', '用 `node scripts/connect-qq.mjs` 写入端点')
  } else {
    let host = ''
    let port = 3001
    try {
      const url = new URL(wsUrl)
      host = url.hostname
      port = Number(url.port === '' ? 3001 : url.port)
    } catch {
      /* 用默认值继续 */
    }
    const open = await tcpOpen(host, port, 2000)
    if (!open) {
      add(
        'error',
        'H 协议端',
        `${host}:${port} 未监听（容器没起，或 QQ 掉线待登录）`,
        `先确认容器在跑（docker ps | grep -i snowluma）；容器在跑但仍无端口 = awaiting login → 去 http://${loginHintHost(host)}:6081/ 扫码`,
      )
    } else {
      const httpPort = port === 3001 ? 3000 : port
      const login = await fetchLoginInfo(`http://${host}:${httpPort}`, readEnvKey('DSH_COMPANION_TOKEN_REF'))
      if (!login.ok) {
        add(
          'warn',
          'H 协议端',
          `${host}:${port} 在监听，但 get_login_info 失败：${login.detail}`,
          `多半是 awaiting login → 去 http://${loginHintHost(host)}:6081/ 扫码，60 秒内插件会自动恢复（无需重启插件）`,
        )
      } else {
        add('info', 'H 协议端', `${host}:${port} 就绪，bot=${login.uin}${envUin === '' ? '' : `（env 记 ${envUin}）`}`, '—')
      }
    }
  }
}

// --- H2 协议端登录态文件（**只报观测，不给因果**）---
//
// 实测结论（2026-11-06 NAS）：`docker stop -t 30` → `Exited (0)`（真优雅退出），
// 停后 WAL 依然 82 KB 没合并；而扫码后登录态完全正常。
// 所以 **WAL 未 checkpoint 与登录态无关**，不能由它推断"登录态可能损坏"。
//
// 另一条更重要的实测：**SnowLuma 的 QQ 登录态无法跨容器重启持久化** ——
// 主库与 Cookies 都在、mtime 也没坏，重启后仍 `awaiting login`。
{
  const protocolHomeFlag = flags['protocol-home']
  const protocolHome =
    (typeof protocolHomeFlag === 'string' ? protocolHomeFlag : undefined) ?? process.env.DSH_COMPANION_PROTOCOL_HOME ?? ''
  if (protocolHome === '') {
    add(
      'info',
      'H 登录态',
      '未指定协议端数据目录，跳过登录态检查',
      '加 `--protocol-home /opt/SnowLuma`（或设 DSH_COMPANION_PROTOCOL_HOME）',
    )
  } else {
    const kb = (bytes) => `${Math.round(bytes / 1024)} KB`
    const cookies = path.join(protocolHome, 'config', 'QQ', 'Cookies')
    if (existsSync(cookies)) {
      const stat = statSync(cookies)
      add('info', 'H 登录态', `config/QQ/Cookies 存在 · ${kb(stat.size)} · ${stat.mtime.toISOString().slice(0, 16).replace('T', ' ')}`, '—')
    } else {
      add('warn', 'H 登录态', `没找到 ${cookies}`, '确认 config 卷挂到 /app/.config；没挂载时容器重建会连 Cookies 一起丢')
    }

    const dataRoot = path.join(protocolHome, 'data', 'data')
    let identityDb = ''
    if (existsSync(dataRoot)) {
      for (const entry of readdirSync(dataRoot)) {
        const candidate = path.join(dataRoot, entry, 'snowluma_identity.db')
        if (existsSync(candidate)) {
          identityDb = candidate
          break
        }
      }
    }
    if (identityDb === '') {
      add('info', 'H 登录态', '还没有 snowluma_identity.db（从未登录成功过）', '先在 WebUI 扫码登录一次')
    } else {
      const dbSize = statSync(identityDb).size
      const wal = `${identityDb}-wal`
      const walSize = existsSync(wal) ? statSync(wal).size : 0
      add(
        'info',
        'H 登录态',
        `${path.basename(identityDb)} ${kb(dbSize)}${walSize > 0 ? `，WAL ${kb(walSize)} 未 checkpoint` : '（WAL 已合并）'}`,
        walSize > 32 * 1024 ? '仅提示 IO 未 flush，**不影响登录**（实测：WAL 长期不合并也能正常收发）' : '—',
      )
    }

    add(
      'info',
      'H 登录态',
      'SnowLuma 登录态无法跨容器重启持久化（实测 stop -t 30 + start、exit 0，仍需重扫）',
      '唯一避免办法是不重启容器；改 onebot.json 等配置走热重载，别停容器',
    )
  }
}
// --- 汇总 ---
const counts = { error: 0, warn: 0, info: 0 }
for (const line of lines) counts[line.level] += 1

if (asJson) {
  console.log(JSON.stringify({ root: p.root, home: p.home, counts, lines }, null, 2))
} else {
  for (const line of lines) {
    const mark = line.level === 'error' ? '❌' : line.level === 'warn' ? '⚠️' : '·'
    console.log(`  ${mark} [${line.scope}] ${line.message}`)
    if (line.level !== 'info' && line.hint !== '—') console.log(`      修法：${line.hint}`)
  }
  console.log('')
  console.log(`  ${counts.error > 0 ? '❌' : '✅'} error ${counts.error} · warn ${counts.warn} · info ${counts.info}`)
  if (counts.error > 0) console.log('  结论：有阻塞项，按上面"修法"逐条处理后重跑。')
  else if (counts.warn > 0) console.log('  结论：没有阻塞项，但有几条提醒值得看一眼。')
  else console.log('  结论：体检通过。')
}
process.exit(counts.error > 0 ? 1 : 0)
