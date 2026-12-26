#!/usr/bin/env node
/**
 * 便携部署初始化（M4-I / task-47）
 *
 * 在 NAS（fnOS）上把插件铺成**单根自包含结构**：
 *   <DSH根>/dsh-companion/{plugin,data,persona,config}/ + README.md
 *
 * 三条硬规则（改之前先读）：
 * 1. **persona/ 是用户资产**：非空就保留。首次播种记录文件清单和摘要到 `persona/.seeded.json`。
 * 2. **旧数据只提示不自动搬**：只拷 `.db` 会丢掉 WAL 里最近的事务**且不报错**（迁移后表现为"记得的事少了几件"）。
 * 3. **幂等**：重复跑只更新 `plugin/`（升级语义），data/persona/config 一个字节都不动。
 *
 * 用法：
 *   node scripts/setup-portable.mjs <DSH根目录> [--dry-run] [--uid 10001] [--gid 10001] [--force-plugin]
 *
 * 退出码：0 成功 / 1 参数或环境问题 / 2 前置条件不满足（缺 tarball 等）
 */
import { createHash } from 'node:crypto'
import { constants, copyFileSync, existsSync, lchownSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

import {
  checkPackageFiles, DEFAULT_PERSONA_FILES, DEFAULT_PERSONA_PACK, detectNode, LEGACY_SEED_FILES,
  modernPackage, packageFilesForVersion, regularPath, restartHint, resolveDshRoot, SEED_FILES,
} from './_portable-common.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const forcePlugin = args.includes('--force-plugin')
const valueOf = (flag) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}
const uidArg = valueOf('--uid')
const gidArg = valueOf('--gid')

const fail = (message, code = 1) => {
  console.error(`\n❌ ${message}`)
  process.exit(code)
}
const step = (message) => console.log(`  ${dryRun ? '（预览）' : ''}${message}`)

// 根目录：位置参数 → DSH_ROOT → 平台默认（Linux 是 NAS 示例路径，含空格）
const resolvedRoot = resolveDshRoot(args)
if (resolvedRoot.root === undefined) {
  fail('没给 DSH 根目录，也推不出默认值：\n' +
    '  node scripts/setup-portable.mjs <DSH根目录>\n' +
    '  · Linux 默认：/opt/DeepSeek Harness（NAS 示例；含空格，命令里要加引号）\n' +
    '  · Windows 没有默认值（开发机不存在该路径），必须显式给', 1)
}
const nodeInfo = detectNode(resolvedRoot.root, args)
if (resolvedRoot.source === 'platform-default') console.log(`  （用平台默认根：${resolvedRoot.root}）`)

const dshRoot = resolvedRoot.root
const home = path.join(dshRoot, 'dsh-companion')
const dirs = {
  home,
  plugin: path.join(home, 'plugin'),
  data: path.join(home, 'data'),
  dataMedia: path.join(home, 'data', 'media'),
  dataLogs: path.join(home, 'data', 'logs'),
  dataBackups: path.join(home, 'data', 'backups'),
  persona: path.join(home, 'persona'),
  config: path.join(home, 'config'),
}

console.log(`\n=== setup-portable ${dryRun ? '（dry-run，不会写任何文件）' : ''} ===`)
console.log(`  DSH 根   : ${dshRoot}`)
console.log(`  自包含根 : ${home}`)

// --- 0. 前置：DSH 根必须存在（防止 -- 传错到相对路径）---------------------------------
if (!existsSync(dshRoot)) {
  fail(`DSH 根目录不存在：${dshRoot}\n  先确认 NAS 上 DSH 的安装目录（例如 /opt/dsh 或 /opt/deepseek-harness）。`, 2)
}
const dshHint = ['bin/dsh', 'dsh', 'profiles', 'package.json'].some((probe) => existsSync(path.join(dshRoot, probe)))
if (!dshHint) {
  console.log(`  ⚠️  这个目录里没看到 dsh 可执行/package.json/profiles —— 继续，但请确认它确实是 DSH 根。`)
}

// --- 1. 找 tarball ------------------------------------------------------------
const tarballs = readdirSync(ROOT).filter(name => /^dsh-companion-\d+\.\d+\.\d+(?:-m\d+)?\.tgz$/u.test(name))
  .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
if (tarballs.length === 0) {
  fail('仓库根目录没有 dsh-companion-*.tgz：先跑 `node scripts/build.mjs && node scripts/pack-check.mjs --tarball`', 2)
}
const tarball = path.join(ROOT, tarballs[tarballs.length - 1])
const archiveVersion = path.basename(tarball, '.tgz').slice('dsh-companion-'.length)
if (!regularPath(ROOT, path.basename(tarball))) fail('安装包不存在', 2)
console.log(`  tarball  : ${path.basename(tarball)}`)

// --- 2. 建目录 ----------------------------------------------------------------
regularPath(dshRoot, 'dsh-companion', true)
for (const [key, dir] of Object.entries(dirs)) {
  if (key === 'home') continue
  if (regularPath(home, path.relative(home, dir).split(path.sep).join('/'), true)) {
    step(`已存在，保留：${path.relative(dshRoot, dir)}/`)
  } else {
    step(`创建：${path.relative(dshRoot, dir)}/`)
    if (!dryRun) mkdirSync(dir, { recursive: true })
  }
}

// --- 3. plugin/：仅允许随包的公开文件。先检查整包，再替换选定文件。 -------------
const pluginManifest = path.join(dirs.plugin, 'package.json')
const pluginInstalled = regularPath(dirs.plugin, 'package.json')
const legacyPacks = ['persona/packs/original', 'persona/original']
const legacyFiles = legacyPacks.flatMap(pack => LEGACY_SEED_FILES.map(file => `${pack}/${file}`))
const currentFiles = ['package.json', ...packageFilesForVersion(archiveVersion)]

function inspectTarball() {
  const list = flags => execFileSync('tar', [flags, tarball], { encoding: 'utf8' }).split(/\r?\n/u).filter(Boolean)
  const entries = list('-tzf')
  const details = list('-tvzf')
  const modern = modernPackage(archiveVersion)
  const allowed = new Set(modern ? currentFiles : [...currentFiles.filter(file =>
    !DEFAULT_PERSONA_FILES.includes(file) && !file.startsWith('assets/dafeiyu/')), ...legacyFiles])
  const files = new Set()
  if (entries.length !== details.length) fail('无法核对安装包成员类型', 2)
  for (const [index, entry] of entries.entries()) {
    const name = entry.slice('package/'.length)
    const type = details[index][0]
    if (entry.startsWith('package/') && type === 'd' && entry.endsWith('/') &&
        [...allowed].some(file => file.startsWith(name))) continue
    if (!entry.startsWith('package/') || type !== '-' || !allowed.has(name) || files.has(name)) {
      fail('安装包含非白名单路径、重复文件或链接', 2)
    }
    files.add(name)
  }
  if (!files.has('package.json')) fail('安装包缺 package.json', 2)
  if (modern && files.size !== allowed.size) fail('安装包缺少发布清单中的文件', 2)
  return files
}

function installPlugin() {
  const files = inspectTarball()
  if (dryRun) return
  const stage = mkdtempSync(path.join(home, '.setup-'))
  try {
    execFileSync('tar', ['-xzf', tarball, '-C', stage, '--strip-components=1', '--no-same-owner', '--no-same-permissions'])
    for (const name of files) {
      if (!regularPath(stage, name)) throw new Error('缺少安装包文件：' + name)
    }
    const manifest = JSON.parse(readFileSync(path.join(stage, 'package.json'), 'utf8'))
    if (manifest.name !== 'dsh-companion' || manifest.version !== archiveVersion) {
      throw new Error('插件名称或版本不合法')
    }
    if (modernPackage(manifest.version)) checkPackageFiles(stage, { version: manifest.version })

    // 不删除整个 plugin。保留部署补丁、已有模板与不在发布清单内的本地文件。
    const updates = []
    for (const name of files) {
      if (name === 'package.json') continue
      const pack = [DEFAULT_PERSONA_PACK, ...legacyPacks].find(prefix => name.startsWith(prefix + '/'))
      if (pack && regularPath(dirs.plugin, pack, true)) continue
      const exists = regularPath(dirs.plugin, name)
      if (exists && name === 'cordis.patch.yml') continue
      updates.push({ name, exists })
    }
    if (pluginInstalled) {
      const current = JSON.parse(readFileSync(pluginManifest, 'utf8'))
      if (current.name !== manifest.name) throw new Error('已安装的插件名称不一致')
      const fields = Object.fromEntries(['version','releasedAt','files'].filter(key => Object.hasOwn(manifest,key)).map(key=>[key,manifest[key]]))
      writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ ...current, ...fields }, null, 2) + '\n')
      for (const file of ['classic.jpg','profile.jpg','mature.png']) {
        const legacy = 'assets/identity/' + file
        const local = 'data/identity/' + file
        if (!regularPath(dirs.plugin, legacy) || regularPath(home, local)) continue
        mkdirSync(path.dirname(path.join(home, local)), {recursive:true, mode:0o700})
        copyFileSync(path.join(dirs.plugin, legacy), path.join(home,local), constants.COPYFILE_EXCL)
      }
    }
    updates.push({ name: 'package.json', exists: pluginInstalled })
    const replaced = []
    try {
      for (const { name, exists } of updates) {
        const target = path.join(dirs.plugin, name)
        const previous = path.join(stage, '.previous', name)
        mkdirSync(path.dirname(target), { recursive: true })
        if (exists) {
          mkdirSync(path.dirname(previous), { recursive: true })
          renameSync(target, previous)
        }
        replaced.push({ target, previous, exists })
        renameSync(path.join(stage, name), target)
      }
    } catch (error) {
      for (const { target, previous, exists } of replaced.reverse()) {
        if (exists) renameSync(previous, target)
        else rmSync(target, { force: true })
      }
      throw error
    }
  } finally {
    rmSync(stage, { recursive: true, force: true })
  }
}

if (pluginInstalled && !forcePlugin) {
  const installedVersion = JSON.parse(readFileSync(pluginManifest, 'utf8')).version
  step(`plugin/ 已装 v${installedVersion}，更新插件文件请加 --force-plugin`)
} else {
  step(`校验并解包 ${path.basename(tarball)} → plugin/`)
  installPlugin()
}

// --- 4. 只在私有人设目录为空时整包播种，不用新版模板补写旧角色。 -------------------
if (existsSync(dirs.persona) && readdirSync(dirs.persona).length > 0) {
  step('保留已有 persona/、active.json 与播种记录，不合并默认角色')
} else {
  const packs = [DEFAULT_PERSONA_PACK, ...legacyPacks]
  const seed = [dirs.plugin, ROOT].flatMap(base => packs.map(pack => ({ base, pack })))
    .find(({ base, pack }) => regularPath(base, pack + '/character.json'))
  if (!seed) {
    step('未找到随包默认角色，跳过播种')
  } else {
    const names = seed.pack === DEFAULT_PERSONA_PACK ? SEED_FILES : LEGACY_SEED_FILES
    const files = names.filter(name => regularPath(seed.base, seed.pack + '/' + name))
    if (seed.pack === DEFAULT_PERSONA_PACK && files.length !== names.length) fail('默认角色文件不全', 2)
    step(`复制默认角色 ${seed.pack} 到私有 persona/`)
    if (!dryRun) {
      const record = {}
      for (const name of files) {
        const source = path.join(seed.base, seed.pack, name)
        const target = path.join(dirs.persona, name)
        mkdirSync(path.dirname(target), { recursive: true })
        copyFileSync(source, target, constants.COPYFILE_EXCL)
        record[name] = createHash('sha256').update(readFileSync(source)).digest('hex').slice(0, 16)
      }
      writeFileSync(path.join(dirs.persona, '.seeded.json'), JSON.stringify({
        seededAt: new Date().toISOString(), pack: seed.pack, files: record,
      }, null, 2) + '\n', { flag: 'wx' })
    }
  }
}

// --- 5. config/companion.env 模板（已存在不覆盖）---------------------------------
const envFile = path.join(dirs.config, 'companion.env')
if (existsSync(envFile)) {
  step('config/companion.env 已存在，保留（env 优先于文件，见文档 §4）')
} else {
  const template = [
    '# DSH 陪伴底座 · 便携部署配置',
    '# 加载顺序：本文件 → 进程环境变量 → 默认值（**环境变量优先**，符合容器习惯）',
    '',
    '# 自包含根（留空则由 DSH 根推导；显式写死更稳）',
    `DSH_COMPANION_HOME=${home}`,
    '',
    '# 世界时区偏移（分钟）。480 = +08:00。NAS 常默认 UTC，**不设会让她在"睡觉时间"回消息**',
    'DSH_COMPANION_UTC_OFFSET=480',
    '',
    '# 单点覆盖（一般不用改；要单独换盘时才填）',
    '# DSH_COMPANION_DATA_DIR=',
    '# DSH_COMPANION_PERSONA_DIR=',
    '# DSH_COMPANION_MEDIA_DIR=',
    '# DSH_COMPANION_LOGS_DIR=',
    '',
  ].join('\n')
  step('写入 config/companion.env 模板')
  if (!dryRun) writeFileSync(envFile, template, { flag: 'wx' })
}

// --- 6. README（哪些能删）-----------------------------------------------------
const readme = path.join(home, 'README.md')
if (!existsSync(readme)) {
  const content = [
    '# dsh-companion（便携自包含目录）',
    '',
    '| 子目录 | 是什么 | 能删吗 |',
    '|---|---|---|',
    '| `plugin/` | 插件本体（tarball 解开） | 能删，重跑 setup-portable 即恢复 |',
    '| `data/` | **运行数据**：companion.db(+wal/shm) / outbox.jsonl / media/ / logs/ / backups/ | **不能删**（删了记忆与分享记录全没） |',
    '| `persona/` | **你的角色资产**：角色卡、世界书、周日程、materials | **不能删**；setup 永不覆盖 |',
    '| `config/` | `companion.env`（时区等） | 能删，会重建模板（但你的自定义会丢） |',
    '',
    '## 备份哪几个文件',
    '`data/companion.db` + `data/companion.db-wal` + `data/companion.db-shm` + `data/outbox.jsonl` + 整个 `persona/`。',
    '**只拷 .db 会丢掉 WAL 里最近的事务，而且不会报错**——表现为"记得的事少了几件"。',
    '',
  ].join('\n')
  step('写入 README.md（哪些能删）')
  if (!dryRun) writeFileSync(readme, content, { flag: 'wx' })
}

// --- 7. 权限（非 root 运行）-----------------------------------------------------
if (uidArg !== undefined || gidArg !== undefined) {
  const uid = Number(uidArg ?? gidArg)
  const gid = Number(gidArg ?? uidArg)
  if (process.platform === 'win32') {
    console.log(`  ⚠️  Windows 上不支持 chown，跳过（部署到 NAS 时再跑一次带 --uid/--gid）`)
  } else if (!dryRun) {
    step(`chown -R ${uid}:${gid} ${path.relative(dshRoot, home)}/`)
    const walk = (dir) => {
      lchownSync(dir, uid, gid)
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const absolute = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(absolute)
        else lchownSync(absolute, uid, gid)
      }
    }
    walk(home)
    // 完成后校验可写（SQLite 属主不对会 SQLITE_CANTOPEN）
    try {
      const probe = path.join(dirs.data, '.write-probe')
      writeFileSync(probe, 'ok')
      rmSync(probe, { force: true })
      step('权限校验：data/ 可写 ✓')
    } catch (error) {
      fail(`权限校验失败：data/ 不可写（${error instanceof Error ? error.message : String(error)}）\n  SQLite 会报 SQLITE_CANTOPEN，先修属主再启动。`)
    }
  }
} else if (process.platform !== 'win32') {
  console.log(`  ⚠️  未给 --uid/--gid：以 root 跑会把文件写成 root 所有，之后非 root 启动会 SQLITE_CANTOPEN`)
}

// --- 8. 旧数据提示（**不自动搬**）-----------------------------------------------
const legacy = path.join(homedir(), '.dsh-companion')
const legacyDb = path.join(legacy, 'data', 'companion.db')
const legacyDbAlt = path.join(legacy, 'companion.db')
const legacyFound = existsSync(legacyDb) || existsSync(legacyDbAlt)
const newHasDb = existsSync(path.join(dirs.data, 'companion.db'))
if (legacyFound && !newHasDb) {
  console.log(`\n  ⚠️  发现旧位置数据：${legacy}`)
  console.log(`     新位置还是空的。**没有自动搬**，因为：`)
  console.log(`     - SQLite 在 WAL 模式下，.db 可能落后于 .db-wal；只拷 .db 会丢掉最近事务，**而且不会报错**；`)
  console.log(`     - 表现是迁移后"记得的事少了几件"，等你发现时旧库可能已被清理。`)
  console.log(`     要搬请先停宿主，再整目录复制（含 -wal / -shm）：`)
  console.log(`       rsync -a --info=progress2 "${legacy}/data/" "${dirs.data}/"`)
  console.log(`     搬完跑：node scripts/portable-doctor.mjs "${dshRoot}"`)
}

// --- 9. 下一步 ----------------------------------------------------------------
// Node 不在 NAS 的系统 PATH 里，所以这里的命令**都写全 node 路径**，否则 `#!/usr/bin/env node` 会 ENOENT。
console.log(`\n=== ${dryRun ? 'dry-run 结束（未写任何文件）' : '完成'} ===`)
console.log(`  Node（本机探测到）：${nodeInfo.node}（来源 ${nodeInfo.source}）`)
console.log(`  1) 加载配置：set -a; . "${envFile}"; set +a`)
console.log(`  2) 体检：    "${nodeInfo.node}" "${path.join(ROOT, 'scripts', 'portable-doctor.mjs')}" "${dshRoot}"`)
console.log(`  3) 装进 profile（二选一；**路径含空格，务必加引号**）：`)
console.log(`       "${nodeInfo.node}" "${path.join(dshRoot, 'lib', 'bin.js')}" plugin --profile <profile> add "${dirs.plugin}"`)
console.log(`       "${nodeInfo.node}" "${path.join(dshRoot, 'lib', 'bin.js')}" plugin --profile <profile> add "link:${dirs.plugin}"  # 仅开发`)
console.log(restartHint('dsh-web'))
console.log(`  4) 看日志确认插件加载：journalctl -u dsh-web -n 100 --no-pager | grep -i companion`)
console.log(`  备份记得带上 -wal/-shm：data/companion.db* + data/outbox.jsonl + persona/`)
