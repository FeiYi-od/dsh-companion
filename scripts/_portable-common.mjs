/**
 * 便携部署脚本的公共部分（task-47 / m10）。
 *
 * 这些脚本要在**飞牛 NAS（Debian 12）**上跑，环境有三个坑，都在这里统一处理：
 *
 * 1. **Node 不在系统 PATH**：NAS 上 Node 在 `<DSH根>/node/bin/node`，
 *    `#!/usr/bin/env node` 会直接报 `env: 'node': No such file or directory`。
 *    → 脚本必须能被 `<DSH根>/node/bin/node scripts/xxx.mjs` 这样调用，并在提示里写清。
 * 2. **DSH 根含空格**：`/opt/DeepSeek Harness/`。
 *    → 绝不拼命令行字符串，一律 `execFile(file, [args])`；文档里的命令全部加引号。
 * 3. **权限位全是 0、靠 ACL**：`stat -c '%a'` 返回 `0` 但实际可写。
 *    → **判可写只认"真写一个文件再删"**，永远不要信 mode bits。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, readFileSync } from 'node:fs'
import path from 'node:path'

/** NAS 上实测的 DSH 根（含空格）。 */
export const NAS_DSH_ROOT = '/opt/DeepSeek Harness'

// 此模块也随包安装。开发期校验、便携安装和体检共用同一份公开文件清单。
export const DEFAULT_PERSONA_PACK = 'persona/packs/whale-default'
export const SEED_FILES = [
  'character.json', 'worldbook.json', 'week-schedule.json', 'manifest.json',
  'relationships.json', 'creative-plan.json', 'materials/start.md',
]
export const DEFAULT_PERSONA_FILES = SEED_FILES.map(name => `${DEFAULT_PERSONA_PACK}/${name}`)
export const LEGACY_SEED_FILES = [
  'character.json', 'worldbook.json', 'week-schedule.json', 'manifest.json', 'relationships.json',
  'creative-plan.json', 'study-plan.json', 'life-log.sample.json',
  'growth/week-01.growth.json', 'materials/sample-paper-repair.md',
]
export const DEPLOY_SCRIPTS = [
  'scripts/setup-portable.mjs', 'scripts/portable-doctor.mjs', 'scripts/_portable-common.mjs',
  'scripts/panel-contract-check.mjs', 'scripts/connect-qq.mjs', 'scripts/sync-stickers.mjs',
  'scripts/tag-stickers.mjs', 'scripts/dsh-models.zip', 'scripts/web-art-desktop.zip', 'scripts/voice-lab.zip',
]
export const EMOTE_IDS = Array.from({length: 100}, (_, i) => String(i + 1).padStart(3, '0'))
const NEIGHBORHOOD_ART = 'assets/maps/neighborhood.webp'
export const PACKAGE_FILES = [
  'lib/index.js', 'lib/client.js', 'lib/chat-pdf-worker.js', 'lib/silk.wasm', 'lib/silk-codec.mjs',
  'licenses/silk-wasm.txt', 'licenses/unpdf-and-pdfjs.txt', 'cordis.patch.yml',
  'README.md', 'AGENT_GUIDE.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md',
  'docs/acceptance-report-m33.md', 'docs/install-guide.md', 'docs/portable-deploy.md',
  ...['cottage', 'courtyard', 'desktop', 'gufeng', 'house', 'metro', 'nook', 'river-town', 'western', 'xianxia']
    .map(name => `assets/maps/${name}.webp`),
  NEIGHBORHOOD_ART,
  ...['source.png', 'a.png', 'b.png', 'c.png', 'd.png', 'seat.webp', 'desk.webp']
    .map(name => `assets/resident/${name}`),
  'assets/dafeiyu/NOTICE.txt', 'assets/dafeiyu/catalog.json',
  ...EMOTE_IDS.map(id => `assets/dafeiyu/${id}.gif`),
  ...DEFAULT_PERSONA_FILES, ...DEPLOY_SCRIPTS,
]

export function modernPackage(version, since = 176) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-m(\d+))?$/u.exec(version)
  return !!match && (+match[1] > 0 || +match[2] > 1 ||
    (+match[2] === 1 && (+match[3] > 0 || match[4] === undefined || +match[4] >= since)))
}

// m182 起随包提供地点和熟人底图。安装与体检仍按旧版本各自的清单校验。
export function packageFilesForVersion(version) {
  if (version === undefined) return PACKAGE_FILES
  return PACKAGE_FILES.filter(name => (name !== NEIGHBORHOOD_ART || modernPackage(version, 182))
    && (name !== 'AGENT_GUIDE.md' || modernPackage(version, 193)))
}

// 逐层检查。不存在的路径可在安装时新建，不能通过已有链接跳出目标目录。
export function regularPath(base, relative, directory = false) {
  let current = base
  const parts = relative.split('/')
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part)
    const info = lstatSync(current, { throwIfNoEntry: false })
    if (!info) return false
    const wantDirectory = directory || index < parts.length - 1
    if (wantDirectory ? !info.isDirectory() : !info.isFile()) {
      throw new Error(`不是普通文件或目录：${relative}`)
    }
  }
  return true
}

export function checkPackageFiles(base, { runtimeOnly = false, version } = {}) {
  const files = packageFilesForVersion(version)
  // 一键更新保留部署脚本、文档和已有角色，只更新运行时文件。
  const names = runtimeOnly ? files.filter(name => /^(lib|assets|licenses)\//u.test(name) || name.endsWith('.zip')) : files
  const missing = names.filter(name => !regularPath(base, name) || !lstatSync(path.join(base, name)).size)
  if (missing.length) throw new Error(`缺少或为空：${missing.slice(0, 4).join('、')}（共 ${missing.length} 项）`)
  const dir = path.join(base, 'assets', 'dafeiyu')
  const catalog = JSON.parse(readFileSync(path.join(dir, 'catalog.json'), 'utf8'))
  if (catalog.source !== 'https://github.com/diwer/ai-biaoqingbao' ||
      catalog.revision !== 'f8419bba91dbb5e40a6dcb9416ffa7d25f15243c' ||
      !Array.isArray(catalog.items) || catalog.items.length !== EMOTE_IDS.length) {
    throw new Error('表情来源、版本或数量不符')
  }
  const byId = new Map(catalog.items.map(item => [item.id, item]))
  for (const id of EMOTE_IDS) {
    const item = byId.get(id)
    const bytes = readFileSync(path.join(dir, id + '.gif'))
    if (!item || ![item.title, item.meaning, item.category].every(v => typeof v === 'string' && v.trim()) ||
        !/^GIF8[79]a/u.test(bytes.toString('latin1', 0, 6)) ||
        item.sha256 !== createHash('sha256').update(bytes).digest('hex')) {
      throw new Error(`表情目录或校验值不符：${id}.gif`)
    }
  }
}

/** 与宿主路径规则一致：已有平铺人设优先，其次读取 active.json 选中的人设包。 */
export function activePersonaDirectory(personaRoot) {
  if (existsSync(path.join(personaRoot, 'character.json'))) return personaRoot

  try {
    const { active } = JSON.parse(readFileSync(path.join(personaRoot, 'active.json'), 'utf8').replace(/^\uFEFF/, ''))
    const packId = typeof active === 'string' ? active.trim() : ''
    if (/^[A-Za-z0-9_-]{1,64}$/u.test(packId)) {
      const packDir = path.join(personaRoot, 'packs', packId)
      if (existsSync(path.join(packDir, 'character.json'))) return packDir
    }
  } catch {
    // 未配置或配置损坏时由 doctor 检查缺失的文件。
  }
  return personaRoot
}

/**
 * 默认 DSH 根：
 * - Linux：`/opt/DeepSeek Harness`（NAS 示例路径，含空格）
 * - Windows：**不给默认**（开发机上没有这个路径，猜错会把数据写到磁盘根）
 */
export function defaultDshRoot() {
  return process.platform === 'win32' ? undefined : NAS_DSH_ROOT
}

/**
 * 解析根目录：显式参数 > `DSH_ROOT` 环境变量 > 平台默认。
 *
 * @param {string[]} argv 已 `slice(2)` 的参数
 */
export function resolveDshRoot(argv) {
  const positional = argv.filter((item) => !item.startsWith('--'))
  const explicit = positional[0]
  if (explicit !== undefined) return { root: path.resolve(explicit), source: 'argument' }
  const fromEnv = process.env.DSH_ROOT
  if (fromEnv !== undefined && fromEnv.trim() !== '') return { root: path.resolve(fromEnv.trim()), source: 'DSH_ROOT' }
  // 允许 `--root <path>` 写成选项
  const flagIndex = argv.indexOf('--root')
  if (flagIndex >= 0 && argv[flagIndex + 1] !== undefined) {
    return { root: path.resolve(argv[flagIndex + 1]), source: '--root' }
  }
  const fallback = defaultDshRoot()
  return fallback === undefined
    ? { root: undefined, source: 'none' }
    : { root: fallback, source: 'platform-default' }
}

/** 取某个选项的值（`--node /path/to/node`）。 */
export function optionValue(argv, flag) {
  const index = argv.indexOf(flag)
  return index >= 0 ? argv[index + 1] : undefined
}

/**
 * 找 Node：`--node` > `<root>/node/bin/node` > `process.execPath`。
 *
 * 为什么要有这一步：NAS 上 `node` 不在 PATH，而 `dsh`、`npm`、`pnpm` 这些脚本的第一行
 * 都是 `#!/usr/bin/env node`——**起子进程时不把 node 目录塞进 PATH 就会 ENOENT**。
 */
export function detectNode(root, argv) {
  const explicit = optionValue(argv, '--node')
  if (explicit !== undefined) return { node: path.resolve(explicit), source: '--node' }
  if (root !== undefined) {
    const candidate = path.join(root, 'node', 'bin', 'node')
    if (existsSync(candidate)) return { node: candidate, source: '<DSH根>/node/bin/node' }
  }
  return { node: process.execPath, source: '当前进程' }
}

/** 子进程用的 env：把 node 所在目录塞进 PATH（`#!/usr/bin/env node` 才找得到）。 */
export function childEnv(nodePath) {
  const dir = path.dirname(nodePath)
  const separator = process.platform === 'win32' ? ';' : ':'
  return { ...process.env, PATH: `${dir}${separator}${process.env.PATH ?? ''}` }
}

/**
 * 真写探针：**判可写的唯一可信方式**。
 *
 * NAS 上是 `d---------+`（POSIX 位全 0）+ ACL 生效，`mode & 0o200` 会误报"不可写"；
 * 反过来也可能有写位但实际被 ACL 拒。所以只认"写进去、读回来、删掉"。
 */
export async function writeProbe(dir) {
  const { writeFileSync, readFileSync, rmSync } = await import('node:fs')
  const probe = path.join(dir, `.write-probe-${process.pid}-${Date.now()}`)
  try {
    const payload = String(Date.now())
    writeFileSync(probe, payload)
    const back = readFileSync(probe, 'utf8')
    if (back !== payload) return { ok: false, detail: '写入后读回不一致（文件系统异常？）' }
    return { ok: true, detail: '写入/读回/删除均成功' }
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) }
  } finally {
    try {
      rmSync(probe, { force: true })
    } catch {
      /* 删不掉不影响判定，但会在目录里留文件——已在 detail 里说明可写 */
    }
  }
}

/** NAS 上装完插件必须重启系统服务，否则不生效（要 sudo，可能需要密码）。 */
export function restartHint(profileHint = 'dsh-web') {
  return [
    `  ⚠️  必须重启才生效（systemd 已托管 DSH）：`,
    `       sudo systemctl restart ${profileHint}`,
    `       systemctl is-active ${profileHint}      # 确认 active`,
    `       journalctl -u ${profileHint} -n 50 --no-pager   # 起不来时看这个`,
  ].join('\n')
}
