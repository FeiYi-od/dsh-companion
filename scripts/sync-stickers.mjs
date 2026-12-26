#!/usr/bin/env node
/**
 * 表情包同步（2026-11-10）。
 *
 * ## 为什么单独一个脚本
 *
 * 预设角色的表情包是 **100 段透明 WebM，共 50 MB**。它不进 tarball：
 *
 * ```
 * 进包  → 安装包从 1 MB 涨到 50 MB，而 99% 的部署用不到
 * 不进包 → 需要的人跑一次这个脚本
 * ```
 *
 * 所以它和插件本体分开：插件照常 1 MB，表情包按需同步。
 *
 * ## 用法
 *
 * ```bash
 * # 从开发区同步到目标机（默认：当前目录 -> <DSH根>/dsh-companion/persona/packs/dafeiyu/stickers）
 * node scripts/sync-stickers.mjs --to "/opt/DeepSeek Harness"
 *
 * # 只检查、不复制
 * node scripts/sync-stickers.mjs --to "..." --check
 *
 * # 指定源目录（默认 <包根>/persona/packs/dafeiyu/stickers）
 * node scripts/sync-stickers.mjs --from ./my-stickers --to "..."
 * ```
 *
 * ## 幂等
 *
 * 按**文件大小**判断是否需要复制：大小一致就跳过。这比 mtime 可靠
 * （跨文件系统复制后 mtime 会变，但内容没变）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

const args = process.argv.slice(2)
const valueOf = (flag, fallback) => {
  const i = args.indexOf(flag)
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : fallback
}

const from = path.resolve(valueOf('--from', path.join(ROOT, 'persona', 'packs', 'dafeiyu', 'stickers')))
const toRoot = valueOf('--to', '')
const checkOnly = args.includes('--check')

if (toRoot === '') {
  console.error('用法：node scripts/sync-stickers.mjs --to "<DSH根>" [--check] [--from <源目录>]')
  console.error('  例：node scripts/sync-stickers.mjs --to "/opt/DeepSeek Harness"')
  process.exit(1)
}

const to = path.join(toRoot, 'dsh-companion', 'persona', 'packs', 'dafeiyu', 'stickers')

if (!existsSync(from)) {
  console.error(`源目录不存在：${from}`)
  console.error('  表情包不在 tarball 里，需要从开发区拷过来，或用 --from 指定。')
  process.exit(2)
}

const files = readdirSync(from).filter((n) => n.endsWith('.webm'))
if (files.length === 0) {
  console.error(`源目录里没有 .webm：${from}`)
  process.exit(2)
}

console.log(`源：${from}`)
console.log(`目标：${to}`)
console.log(`动画：${files.length} 个`)
console.log('')

if (!checkOnly) mkdirSync(to, { recursive: true })

let copied = 0
let skipped = 0
let bytes = 0

for (const name of files) {
  const src = path.join(from, name)
  const dst = path.join(to, name)
  const srcSize = statSync(src).size

  if (existsSync(dst) && statSync(dst).size === srcSize) {
    skipped++
    continue
  }

  if (checkOnly) {
    console.log(`  缺失/不一致：${name}`)
    copied++
    continue
  }

  copyFileSync(src, dst)
  copied++
  bytes += srcSize
}

if (checkOnly) {
  console.log(`结论：${copied === 0 ? '已同步' : `缺 ${copied} 个`}（跳过 ${skipped} 个）`)
  process.exit(copied === 0 ? 0 : 1)
}

console.log(`结论：复制 ${copied} 个（${(bytes / 1024 / 1024).toFixed(1)} MB），跳过 ${skipped} 个`)
