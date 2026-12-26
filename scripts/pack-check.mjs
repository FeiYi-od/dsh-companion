#!/usr/bin/env node
/**
 * 发布产物校验（M4-D / task-37）——**不发布、不打 tag**，只回答一个问题：
 * "这个包解压到别人机器上，能不能真的跑起来？"
 *
 * 检查项（任一失败 → exit 1，并说明"哪一项、为什么、怎么修"）：
 *   A `files` 覆盖运行所需全部文件（漏一个，用户装上去就少一块功能）
 *   B `files` 里**不许**出现 `src/`、`tests/`、`node_modules/`、`.env`、凭据、开发期脚本
 *   C `main` / `exports` 指向的文件**真实存在且非空**（指向空路径 = 装上去 import 就炸）
 *   D `cordis.patch.yml` 合法、只有一个 insert、id 与包名一致
 *   E 产物里不许有硬编码本机路径 / 开发期临时开关
 *   F（`--tarball`）真的打一次 tarball，比对清单与上面结论一致
 *
 * 用法：
 *   node scripts/pack-check.mjs             # 只做静态检查
 *   node scripts/pack-check.mjs --tarball   # 静态检查 + 打包并校验 tarball 清单
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import YAML from 'yaml'
import { PACKAGE_FILES, DEPLOY_SCRIPTS, checkPackageFiles, pnpmInvocation } from './_package-layout.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const failures = []
const warnings = []
const ok = []

const fail = (step, why, fix) => failures.push({ step, why, fix })
const pass = (step, note) => ok.push(note === undefined ? step : `${step}：${note}`)

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

/** 运行时真正需要随包分发的文件（少一个，用户装上去就少一块）。 */
const REQUIRED_FILES = PACKAGE_FILES

/** `files` 里绝对不该出现的东西。 */
const FORBIDDEN_PATTERNS = [
  { re: /^src\//, why: '源码不进包（包里只放构建产物）' },
  { re: /^tests?\//, why: '测试不进包' },
  { re: /node_modules\//, why: 'node_modules 不进包' },
  { re: /^\.env/, why: '环境变量文件不许进包（可能含凭据）' },
  { re: /(^|\/)\.dsh\//, why: '本机运行目录不进包' },
  { re: /(key|token|secret|credential)/i, why: '疑似凭据文件名' },
]

/** 产物里绝对不该出现的字符串。 */
const ARTIFACT_RED_FLAGS = [
  { needle: /[A-Za-z]:[\\/]+(?:Users|我的程序)[\\/]+/iu, why: '硬编码本机路径' },
  { needle: /(?:@\d{8,12}\b|(?:private|sender_id|user_id)[=:\s]+\d{8,12}\b)/u, why: '疑似真实会话标识' },
  { needle: /[A-Za-z]:[\\\/]+Users[\\\/]+\d+[\\\/]+/iu, why: '个人目录路径' },
  { needle: /\b192\.168\.(?![01]\.)\d+\.\d+\b/u, why: '内网地址，请用文档示例地址' },


  { needle: 'localhost:8514', why: '硬编码开发期端口' },
  // 只在"看起来是一把真 key"时才报警：安全层里那个凭据**检测正则**本身含 `sk-`，
  // 用裸 `sk-` 判会误报（实测踩到）。
  { needle: /\bsk-[A-Za-z0-9]{16,}\b/u, why: '疑似 API Key（形如 sk-…）' },
]

// ---------------------------------------------------------------------------
// A / B：files 覆盖与禁止项
// ---------------------------------------------------------------------------
const files = Array.isArray(pkg.files) ? pkg.files : []
if (files.length === 0) {
  fail('A files', 'package.json 没有 files 字段 → 会把仓库里所有东西（含 src/tests）打进包', '补上 files 白名单')
}

/** 极简 glob → RegExp（只支持本仓用到的 `**` 与 `*`）。 */
const globToRe = (glob) =>
  new RegExp(`^${glob.replace(/\./g, '\\.').replace(/\*\*\/\*/g, '.*').replace(/\*/g, '[^/]*')}$`)

for (const required of REQUIRED_FILES) {
  const covered = files.some((pattern) => globToRe(pattern).test(required))
  const exists = existsSync(path.join(ROOT, required))
  if (!exists) fail('A files', `必需文件不存在：${required}`, '先构建（node scripts/build.mjs）再打包')
  else if (!covered) fail('A files', `files 没覆盖必需文件：${required}`, `把 "${required}" 加进 files`)
  if (exists && covered) pass('A files', required)
}

for (const pattern of files) {
  if (!REQUIRED_FILES.includes(pattern) && !['assets/maps/*.webp', 'assets/dafeiyu/*.gif'].includes(pattern)) {
    fail('B files', `未列入公开文件清单：${pattern}`, '请使用准确的发布路径')
  }
  if (pattern.startsWith('scripts/') && !DEPLOY_SCRIPTS.includes(pattern)) {
    fail('B files', `files 里有不该发布的开发脚本：${pattern}`, `从 files 删掉 "${pattern}"`)
  }
  for (const rule of FORBIDDEN_PATTERNS) {
    if (rule.re.test(pattern)) fail('B files', `files 里有不该发布的路径：${pattern}（${rule.why}）`, `从 files 删掉 "${pattern}"`)
  }
}
try {
  checkPackageFiles(ROOT)
  // 发现通配符会带入的额外图片时，在实际打包前就拒绝。
  for (const pattern of ['assets/maps/*.webp', 'assets/dafeiyu/*.gif']) {
    if (!files.includes(pattern)) continue
    const dir = path.posix.dirname(pattern)
    for (const name of readdirSync(path.join(ROOT, dir))) {
      if (name.endsWith(path.extname(pattern)) && !REQUIRED_FILES.includes(`${dir}/${name}`)) {
        fail('B files', `${pattern} 匹配到未列入白名单的文件`, '请改为逐项列出公开素材或移出额外文件')
      }
    }
  }
}
catch (error) { fail('A files', error.message, '请核对随包素材及表情目录') }
if (files.length > 0) pass('B files', `无 src/tests/node_modules/.env/凭据类路径`)

// ---------------------------------------------------------------------------
// C：入口指向真实文件
// ---------------------------------------------------------------------------
const entries = []
if (pkg.main !== undefined) entries.push(['main', pkg.main])
if (pkg.types !== undefined) entries.push(['types', pkg.types])
for (const [key, target] of Object.entries(pkg.exports ?? {})) {
  if (typeof target === 'string') entries.push([`exports["${key}"]`, target])
  else if (target !== null && typeof target === 'object') {
    for (const [cond, value] of Object.entries(target)) {
      if (typeof value === 'string') entries.push([`exports["${key}"].${cond}`, value])
    }
  }
}
for (const [label, relative] of entries) {
  const absolute = path.join(ROOT, relative.replace(/^\.\//, ''))
  if (!existsSync(absolute)) {
    fail('C entries', `${label} 指向不存在的文件：${relative}`, '删掉该字段，或先构建出该文件')
  } else if (statSync(absolute).size === 0) {
    fail('C entries', `${label} 指向空文件：${relative}`, '重新构建')
  } else {
    pass('C entries', `${label} → ${relative}（${(statSync(absolute).size / 1024).toFixed(0)} KiB）`)
  }
}
for (const pattern of files) {
  if (pattern.includes('*')) continue
  if (!entries.some(([, target]) => target.replace(/^\.\//, '') === pattern)) {
    // 非入口文件（README 等）不要求被 exports 引用
    if (!/\.(md|yml|json|txt)$/i.test(pattern)) {
      warnings.push(`files 里的 ${pattern} 没有被 main/exports 引用（可能随包带了个用不到的文件）`)
    }
  }
}

// ---------------------------------------------------------------------------
// D：cordis.patch.yml
// ---------------------------------------------------------------------------
const patchPath = path.join(ROOT, 'cordis.patch.yml')
try {
  const raw = readFileSync(patchPath, 'utf8')
  const parsed = YAML.parse(raw)
  if (!Array.isArray(parsed)) {
    fail('D patch', 'cordis.patch.yml 顶层必须是 YAML 数组', '改成 `- insert: [...]` 形式')
  } else {
    const groups = parsed.filter((row) => row !== null && typeof row === 'object' && Object.hasOwn(row, 'insert'))
    const inserts = groups[0]?.insert
    if (groups.length !== 1 || !Array.isArray(inserts) || inserts.length !== 1 || inserts[0]?.id !== pkg.name || inserts[0]?.name !== pkg.name) {
      fail('D patch', `必须有且仅有一个注册 ${pkg.name} 的 insert`, '写成 `- insert: [- id: <name>, name: <name>]`')
    } else {
      pass('D patch', `insert 唯一且 id/name=${pkg.name}`)
    }
    if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') {
      fail('D patch', `dsh.bundle.patch 指向 ${String(pkg.dsh?.bundle?.patch)}`, '改成 "./cordis.patch.yml"')
    }
  }
} catch (error) {
  fail('D patch', `解析失败：${error instanceof Error ? error.message : String(error)}`, '检查 YAML 缩进')
}

// ---------------------------------------------------------------------------
// E：产物内容红标
// ---------------------------------------------------------------------------
for (const artifact of PACKAGE_FILES.filter(name => /\.(?:[cm]?js|md|json|yml|txt)$/u.test(name))) {
  const absolute = path.join(ROOT, artifact)
  if (!existsSync(absolute)) continue
  const text = readFileSync(absolute, 'utf8')
  for (const flag of ARTIFACT_RED_FLAGS) {
    const hit = flag.needle instanceof RegExp ? flag.needle.test(text) : text.includes(flag.needle)
    if (hit) {
      fail('E artifact', `${artifact} 含 ${JSON.stringify(flag.needle)}（${flag.why}）`, '从源码里去掉该硬编码后重新构建')
    }
  }
  pass('E artifact', `${artifact} 无本机路径/开发期端口/凭据痕迹`)
}

// ---------------------------------------------------------------------------
// G：产物必须是**当前源码**构建出来的（"清单与事实不符"的另一面：产物的时间对不上）
//
// 为什么需要它：`lib/**` 是**构建产物**，源码改了不重新构建，打出来的包就是旧代码。
// 这类问题在源码层面永远看不出来（tsc 绿、e2e 绿），只有装上才发现"改的东西没生效"。
//
// 判定：
//   - 参与构建的源码 = `src/**/*.ts`（**排除 `*.e2e.ts`**：它们不被 `lib/index.js` 引用）
//     + `client/**/*.{ts,css}`（**排除构建自己生成的 `styles.generated.ts`**，否则永远"更新"）
//   - 任一源码比 `lib/index.js` / `lib/client.js` 新 → 失败，修法是重跑 `node scripts/build.mjs`
// ---------------------------------------------------------------------------
const walk = (dir, filter) => {
  const out = []
  const visit = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const absolute = path.join(current, entry.name)
      if (entry.isDirectory()) visit(absolute)
      else if (filter(absolute)) out.push(absolute)
    }
  }
  if (existsSync(dir)) visit(dir)
  return out
}

const GENERATED = new Set([path.join('client', 'design-system', 'styles.generated.ts')])
const hostSources = walk(path.join(ROOT, 'src'), (file) => file.endsWith('.ts') && !file.endsWith('.e2e.ts'))
const clientSources = walk(path.join(ROOT, 'client'), (file) => {
  if (!/\.(ts|css)$/u.test(file)) return false
  const relative = path.relative(ROOT, file)
  return !GENERATED.has(relative) && !relative.includes(`${path.sep}node_modules${path.sep}`)
})

const artifactTime = (relative) => (existsSync(path.join(ROOT, relative)) ? statSync(path.join(ROOT, relative)).mtimeMs : 0)
const hostBuiltAt = artifactTime(path.join('lib', 'index.js'))
const clientBuiltAt = artifactTime(path.join('lib', 'client.js'))

const staleHost = hostSources.filter((file) => statSync(file).mtimeMs > hostBuiltAt)
const staleClient = clientSources.filter((file) => statSync(file).mtimeMs > clientBuiltAt)

const show = (files) => files.slice(0, 5).map((file) => path.relative(ROOT, file)).join('、') + (files.length > 5 ? ` 等 ${files.length} 个` : '')
if (staleHost.length > 0) {
  fail('G freshness', `lib/index.js 不是当前源码构建的：${staleHost.length} 个源码比产物新（${show(staleHost)}）`, '先 `node scripts/build.mjs`，再重跑 pack-check')
} else {
  pass('G freshness', `lib/index.js 新于全部 ${hostSources.length} 个宿主源码`)
}
if (staleClient.length > 0) {
  fail('G freshness', `lib/client.js 不是当前源码构建的：${staleClient.length} 个源码比产物新（${show(staleClient)}）`, '先 `node scripts/build.mjs`，再重跑 pack-check')
} else {
  pass('G freshness', `lib/client.js 新于全部 ${clientSources.length} 个前端源码`)
}

// ---------------------------------------------------------------------------
// F：可选——真的打一次 tarball，比对清单
// ---------------------------------------------------------------------------
const wantTarball = process.argv.includes('--tarball')
if (wantTarball) {
  const destIndex = process.argv.indexOf('--pack-destination')
  const destination = destIndex >= 0 && process.argv[destIndex + 1]
    ? path.resolve(process.argv[destIndex + 1])
    : ROOT
  const [pnpm, ...pnpmArgs] = pnpmInvocation()
  let tarball
  try {
    const output = execFileSync(
      pnpm,
      [...pnpmArgs, 'pack', '--pack-destination', destination],
      { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    )
    tarball = String(output).trim().split(/\r?\n/).filter(Boolean).pop()
  } catch (error) {
    fail('F tarball', `打包失败：${error instanceof Error ? error.message : String(error)}`, '先 pnpm install，再重跑')
  }
  if (tarball !== undefined) {
    const absolute = path.isAbsolute(tarball) ? tarball : path.join(destination, tarball)
    if (!existsSync(absolute)) {
      fail('F tarball', `tar 包没生成：${tarball}`, '检查 pnpm pack 输出')
    } else {
      const list = execFileSync('tar', ['-tf', absolute], { encoding: 'utf8' })
        .split(/\r?\n/)
        .filter(Boolean)
        .map((entry) => entry.startsWith('package/') ? entry.slice(8) : '')
      const types = execFileSync('tar', ['-tvf', absolute], { encoding: 'utf8' }).split(/\r?\n/u).filter(Boolean)
      if (types.length !== list.length || types.some(line => !line.startsWith('-'))) {
        fail('F tarball', '安装包包含链接或其他非普通文件', '只允许公开清单中的普通文件')
      }
      const expected = new Set(['package.json', ...REQUIRED_FILES])
      for (const entry of list) {
        if (!expected.delete(entry)) fail('F tarball', `路径不合法或重复：${entry}`, '请使用完整且唯一的公开文件清单')
      }
      if (expected.has('package.json')) fail('F tarball', '缺 package.json', '请检查打包命令')
      pass('F tarball', `${path.basename(absolute)}，${list.length} 个文件，${(statSync(absolute).size / 1024 / 1024).toFixed(2)} MiB`)
      for (const entry of list) {
        // `scripts/` 默认不许进包（开发脚本太多），**部署必需的那几个**列白名单放行（m31）。
        // 只放行"用户拿到 tarball 后要跑的那几条"，别的仍然拦住。
        if (/^(src|tests|node_modules)\//.test(entry)) {
          fail('F tarball', `tarball 里混进了 ${entry}`, '检查 files 与 .npmignore')
        }
        if (/^scripts\//.test(entry) && !DEPLOY_SCRIPTS.includes(entry)) {
          fail('F tarball', `tarball 里混进了开发脚本 ${entry}`, '只有部署脚本能进包，其它从 files 里去掉')
        }
      }
      for (const required of REQUIRED_FILES) {
        if (!list.includes(required)) fail('F tarball', `tarball 里缺 ${required}`, '把该文件加进 files')
      }
      // 部署脚本必须在包里，否则"用户下载 tarball 后一条命令部署"这条验收过不了。
      for (const script of DEPLOY_SCRIPTS) {
        if (!list.includes(script)) {
          fail('F tarball', `tarball 里缺部署脚本 ${script}`, '把该脚本加进 package.json 的 files')
        }
      }
      // **I：tarball 里的 doctor 必须是带协议端检查的那一版**（m34）
      //
      // 实测踩到过：dev-channels 把新 doctor（含 `[H 协议端]`）直接传到了 NAS，
      // 但 tarball 里还是旧的 —— 用户下载下来就看不到"该去扫码"这条关键提示。
      // 这里直接读 tarball 内的文件内容做标记断言，防止"包里的脚本比仓库旧"。
      try {
        const doctorInside = execFileSync('tar', ['-xOf', absolute, 'package/scripts/portable-doctor.mjs'], {
          encoding: 'utf8',
          maxBuffer: 8 * 1024 * 1024,
        })
        const markers = ['H 协议端', 'get_login_info', 'ERRO_ARGS_PLACEHOLDER']
          .filter((marker) => marker !== 'ERRO_ARGS_PLACEHOLDER')
        const missing = markers.filter((marker) => !doctorInside.includes(marker))
        if (missing.length > 0) {
          fail(
            'I doctor 能力',
            `tarball 里的 portable-doctor 缺标记：${missing.join('、')}（用户看不到"该去扫码"的提示）`,
            '重新 `node scripts/build.mjs` 后重打；别直接往 NAS 传新版脚本',
          )
        } else {
          pass('I doctor 能力', `tarball 内 doctor 含协议端检查（${markers.join(' / ')}）`)
        }
        // 顺手确认：验收报告在包里，且不是空壳
        if (list.includes('docs/acceptance-report-m33.md')) {
          const report = execFileSync('tar', ['-xOf', absolute, 'package/docs/acceptance-report-m33.md'], {
            encoding: 'utf8',
            maxBuffer: 8 * 1024 * 1024,
          })
          if (report.length < 2000) {
            fail('I doctor 能力', `验收报告过短（${report.length} 字符），像是占位文件`, '用真实报告替换')
          } else {
            pass('I doctor 能力', `验收报告在包里（${(report.length / 1024).toFixed(1)} KB）`)
          }
        }
      } catch (error) {
        fail('I doctor 能力', `无法读 tarball 内文件：${String(error).slice(0, 120)}`, '检查 tar 是否可用')
      }
      // **H：产物内容一致**（m31）
      //
      // 只比时间戳挡不住"tarball 里是旧产物"：G freshness 比的是"源码 vs 本地产物"，
      // 而 tarball 可能是**更早**一次 pack 出来的。实测踩到过：仓库里的 `lib/client.js` 已含星河（260 KB），
      // tarball 里还是旧的（235 KB），G 却是绿的。
      for (const artifact of ['lib/index.js', 'lib/client.js']) {
        if (!list.includes(artifact)) continue
        try {
          const insideTarball = execFileSync('tar', ['-xOf', absolute, `package/${artifact}`], {
            encoding: 'buffer',
            maxBuffer: 64 * 1024 * 1024,
          })
          const localBytes = readFileSync(path.join(ROOT, artifact))
          const same = Buffer.compare(insideTarball, localBytes) === 0
          const localKb = (localBytes.length / 1024).toFixed(1)
          if (same) {
            pass('H artifact', `${artifact} 与本地产物逐字节一致（${localKb} KiB）`)
          } else {
            fail(
              'H artifact',
              `${artifact} 与本地产物**不一致**：tarball ${(insideTarball.length / 1024).toFixed(1)} KiB vs 本地 ${localKb} KiB`,
              '重新 `node scripts/build.mjs` 后再 `pnpm pack`（旧 tarball 直接删掉）',
            )
          }
        } catch (error) {
          fail('H artifact', `无法比对 ${artifact}：${error instanceof Error ? error.message : String(error)}`, '检查 tar 是否可用')
        }
      }
      for (const entry of list.filter((item) => /\.(ts)$/.test(item) && !item.endsWith('.d.ts'))) {
        warnings.push(`tarball 里有 TS 源码 ${entry}（若有意保留可忽略）`)
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 汇总
// ---------------------------------------------------------------------------
console.log(`\n=== pack-check（${ok.length} 项通过，${failures.length} 项失败，${warnings.length} 条提醒）===`)
for (const item of ok) console.log(`  ✅ ${item}`)
for (const item of warnings) console.log(`  ⚠️  ${item}`)
for (const item of failures) {
  console.log(`  ❌ [${item.step}] ${item.why}`)
  console.log(`     修法：${item.fix}`)
}
if (failures.length > 0) {
  console.log('\n结论：**不能发布**（先修完上面每一项）')
  process.exit(1)
}
console.log('\n结论：产物校验通过' + (wantTarball ? '（含 tarball 清单比对）' : '（静态检查；加 --tarball 可连打包一起验）'))
