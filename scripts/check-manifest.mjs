// 工程自检：package.json 清单、cordis.patch.yml 形状、契约文档。
//
// 用法：node scripts/check-manifest.mjs
//
// 检查项：
//   1. package.json 能被解析，且 `dsh.bundle.patch` 指向的 patch 文件存在；
//   2. patch 文件是顶层数组，且只包含一行本插件 `insert`（§02.10 唯一命名空间）；
//   3. patch 行的 `id` / `name` 与 package.json 一致；
//   4. `dsh.client` 若存在，必须带 `platform`；
//
// 退出码：0 全部通过；1 有检查失败（逐条打印）。
import { readFileSync, readdirSync, existsSync } from 'node:fs'
import { join, dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const notes = []

function fail(msg) {
  failures.push(msg)
}
function note(msg) {
  notes.push(msg)
}

// ---- 1. package.json -------------------------------------------------------
const pkgPath = join(root, 'package.json')
if (!existsSync(pkgPath)) {
  fail('package.json 不存在')
  report()
}
let pkg
try {
  pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
} catch (error) {
  fail(`package.json 解析失败：${error.message}`)
  report()
}

if (!pkg.name || !pkg.version) fail('package.json 缺少 name 或 version')
if (pkg.private !== true) note('package.json 未声明 private: true（首版为私有单包）')

const patchRel = pkg.dsh?.bundle?.patch
if (!patchRel) {
  fail('package.json 缺少 dsh.bundle.patch')
} else if (typeof patchRel !== 'string') {
  fail('dsh.bundle.patch 当前实现按单一路径字符串处理；多路径列表在本机未核验')
} else if (!existsSync(resolve(root, patchRel))) {
  fail(`dsh.bundle.patch 指向的文件不存在：${patchRel}`)
}

const engines = pkg.engines ?? {}
if (!engines.dsh) note('package.json 未声明 engines.dsh')
if (!engines.node) note('package.json 未声明 engines.node')

const client = pkg.dsh?.client
if (client) {
  if (!client.platform) fail('dsh.client 缺少 platform')
  if (!Array.isArray(client.inject)) fail('dsh.client.inject 必须是数组')
}

// ---- 2/3. cordis.patch.yml ------------------------------------------------
// 用真正的 YAML 解析器（devDependency `yaml`）解析后做语义断言，避免正则误判。
if (patchRel && typeof patchRel === 'string') {
  const patchPath = resolve(root, patchRel)
  if (existsSync(patchPath)) {
    const text = readFileSync(patchPath, 'utf8')
    let doc
    try {
      const { parse } = await import('yaml')
      doc = parse(text, { prettyErrors: true })
    } catch (error) {
      fail(`patch 文件不是合法 YAML：${error.message}`)
    }
    if (doc !== undefined) {
      if (!Array.isArray(doc)) {
        fail('patch 顶层必须是 YAML 数组，实际是 ' + (doc === null ? 'null' : typeof doc))
      } else if (doc.length < 1) {
        fail('patch 顶层不能为空数组')
      } else {
        /*
         * 2026-11-10 放宽：允许「1 个 insert + N 个覆盖行」。
         *
         * 原来的规则是「恰好 1 个 insert」，理由是「插件不该改别人的行」。
         * 但实测发现宿主的 `tool-fs` 在这个 profile 里没生效（她的会话里
         * `read_file` / `read_image` 全都没有），必须显式覆盖它的 config 才能修。
         */
        const inserts = doc.filter((entry) => entry !== null && typeof entry === 'object' && 'insert' in entry)
        if (inserts.length !== 1) {
          fail(`patch 顶层应恰好有 1 个 insert 项，实际 ${String(inserts.length)} 个`)
        }
        const entry = inserts[0] ?? {}
        const rows = Array.isArray(entry.insert) ? entry.insert : []
        if (rows.length !== 1) fail(`insert 应恰好注册 1 行，实际 ${rows.length} 行`)
        const row = rows[0] ?? {}
        if (row.id !== pkg.name) fail(`patch 行 id（${JSON.stringify(row.id)}）与 package.json.name（${pkg.name}）不一致`)
        if (row.name !== pkg.name) fail(`patch 行 name（${JSON.stringify(row.name)}）与 package.json.name（${pkg.name}）不一致`)
        if ('config' in row || 'disabled' in row) {
          note('patch 行带了 config/disabled；M0 约定不写 config（patch 是整行覆盖，不是深合并）')
        }
      }
    }
  }
}

const SKIP_DIRS = new Set(["node_modules", "lib", "dist", ".git"])
const TEXT_EXT = /\.ts$/i

function* walk(dir) {
  if (!existsSync(dir)) return
  const stack = [dir]
  while (stack.length > 0) {
    const current = stack.pop()
    for (const entry of readdirSafe(current)) {
      if (SKIP_DIRS.has(entry.name)) continue
      const full = join(current, entry.name)
      if (entry.isDirectory()) stack.push(full)
      else if (TEXT_EXT.test(entry.name)) {
        yield full
      }
    }
  }
}

function readdirSafe(dir) {
  try {
    return readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

// ---- 6. 契约 JSDoc 覆盖（M0-B 验收项） ------------------------------------
// 规则：`src/contracts/**` 里每个 `export interface` / `export type` / `export const`
// 的前一个非空行必须是注释块（`/** … *|` … `*/` 或 `//`）。理由：契约是四路的唯一依赖源，
// 没有"作用域 / 失败语义 / 超时行为"说明的类型会被误用。
function checkContractDocs() {
  const contractsDir = join(root, 'src', 'contracts')
  let total = 0
  const missing = []
  for (const file of walk(contractsDir)) {
    if (!file.endsWith('.ts')) continue
    const lines = readFileSync(file, 'utf8').split(/\r?\n/)
    for (const [index, line] of lines.entries()) {
      const match = line.match(/^export (?:interface|type|const) (\w+)/)
      if (!match) continue
      total += 1
      let prev = index - 1
      while (prev >= 0 && lines[prev].trim() === '') prev -= 1
      const above = prev >= 0 ? lines[prev].trim() : ''
      // 单行 JSDoc（`/** … */`）与多行 JSDoc 的收尾行（`*/`）、以及 `//` 行注释都算有文档。
      const documented = above.startsWith('*/') || above.startsWith('//') || above.startsWith('/*')
      if (!documented) missing.push(`${file.slice(root.length + 1)}:${index + 1} ${match[1]}`)
    }
  }
  if (missing.length > 0) {
    fail(`契约有 ${missing.length}/${total} 个导出缺 JSDoc：${missing.slice(0, 8).join('；')}`)
  } else {
    note(`契约 JSDoc 覆盖 ${total}/${total}`)
  }
}
checkContractDocs()

report()

function report() {
  for (const msg of notes) console.log(`NOTE  ${msg}`)
  for (const msg of failures) console.error(`FAIL  ${msg}`)
  if (failures.length > 0) {
    console.error(`\n${failures.length} 项检查未通过`)
    process.exit(1)
  }
  console.log('\n全部检查通过')
  process.exit(0)
}
