#!/usr/bin/env node
/**
 * 统一构建入口（host + client 一次产出，不拆两处）：
 *   - `lib/client.js`：浏览器侧，设计系统 + 面板入口，套宿主 loader envelope
 *   - `lib/index.js`：host 侧入口（`cordis.patch.yml` 的 insert 行按包名加载它）
 *
 * 宿主契约（已核验，读自 `@deepseek-ai/dsh-client-ui-goal/lib/client.js`）：
 *   window.__ModuleLoader__.load({ id: "<包名>", factory: (require) => module.exports })
 *   包内 `require("react")` 等由宿主模块表解析 —— 所以 React 必须是 external，不能打进产物。
 *
 * 两步：
 *   1. 把五层 CSS 合并成 `client/design-system/styles.generated.ts`（`file://` 下不能靠相对 <link>，
 *      样式必须以字符串随 bundle 一起注入，§10.2 / §10.9 F1）；
 *   2. esbuild 打 `client/index.ts` → CJS 文本 → 套上 loader envelope → `lib/client.js`。
 *
 * 用法：
 *   node scripts/build.mjs            # 生成
 *   node scripts/build.mjs --check    # 只校验产物与源同步（CI 用），漂移 exit 1
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '..')
const OUT_CSS_TS = path.join(ROOT, 'client', 'design-system', 'styles.generated.ts')
const OUT_BUNDLE = path.join(ROOT, 'lib', 'client.js')
/** 宿主半边入口产物：`cordis.patch.yml` 的 insert 行按包名加载 `lib/index.js`，缺它整行起不来。 */
const OUT_HOST = path.join(ROOT, 'lib', 'index.js')
const OUT_PDF_WORKER = path.join(ROOT, 'lib', 'chat-pdf-worker.js')
const SILK = path.dirname(fileURLToPath(import.meta.resolve('silk-wasm')))
const OUT_SILK = path.join(ROOT, 'lib', 'silk.wasm')
const OUT_CODEC = path.join(ROOT, 'lib', 'silk-codec.mjs')

const CSS_FILES = [
  'client/design-system/tokens/tokens.css',
  'client/design-system/tokens/pv2-tokens.css',
  // 必须排在 tokens.css 之后：用同名变量覆盖那批坏掉的空态图
  'client/design-system/tokens/assets-generated.css',
  'client/design-system/materials/materials.css',
  'client/design-system/motion/motion.css',
  'client/design-system/accessibility/accessibility.css',
  'client/design-system/components/components.css',
  'client/pages/life-calendar/LifeCalendarPage.css',
  'client/pages/life-projects/life-hub.css',
  'client/design-system/components/shell-layout.css',
  'client/pages/overview/overview-layout.css',
  'client/pages/persona/persona-layout.css',
  'client/pages/runtime-logs/runtime-logs.css',
  /*
   * B 站接入面板（2026-11-10）。
   *
   * 排在 components.css 之后 —— 它复用那批按钮/Notice 的类，
   * 又要能覆盖其中几条（比如卡片背景）。
   */
  'client/pages/platforms/bilibili-panel.css',
  'client/pages/platforms/connection-alerts.css',
  'client/pages/extensions/extensions.css',
  'client/pages/extensions/resident.css',
  'client/pages/extensions/bubble-play.css',
  'client/pages/extensions/map-lens.css',
  'client/pages/extensions/map-weather.css',
  'client/pages/extensions/journey.css',
  'client/pages/extensions/visit-chat.css',
  'client/pages/extensions/repository-panel.css',
  'client/pages/extensions/island-play.css',
  'client/pages/extensions/media.css',
  'client/pages/extensions/selfie.css',
  'client/pages/extensions/web-art.css',
  'client/pages/vpn-settings.css',
  'client/pages/extensions/web-art-viewport.css',
  'client/pages/extensions/voice.css',
  'client/pages/extensions/singing-mix.css',
  'client/pages/extensions/personal-voice.css',
  'client/pages/extensions/voice-lab.css',
  'client/pages/extensions/voice-device.css',
  // 模型用量页：只做排版，材质沿用 components.css 里的面板
  'client/pages/token-usage/token-usage.css',
  'client/pages/resource-monitor/resource-monitor.css',
  'client/pages/capabilities/CapabilitiesPage.css',
  'client/components/page-guide-content.css',
  'client/components/page-polish.css',
]

const PKG = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))
const PKG_NAME = PKG.name

/** 宿主模块表里已存在的模块：一律 external，绝不打进产物。 */
const EXTERNALS = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  '@deepseek-ai/cordis',
  '@deepseek-ai/schemastery',
]

function buildCssModule() {
  const parts = CSS_FILES.map((relative) => {
    const text = readFileSync(path.join(ROOT, relative), 'utf8')
    return `/* ${relative} */\n${text}`
  })
  const css = parts.join('\n')
  return `// 自动生成，请勿手改：node scripts/build.mjs
// 五层样式按 tokens → materials → motion → accessibility → components 的顺序拼接。
// file:// 下不能靠相对 <link>，样式字符串随 bundle 注入（§10.2）。

export const DESIGN_SYSTEM_CSS_SOURCES = ${JSON.stringify(CSS_FILES, null, 2)} as const

export const DESIGN_SYSTEM_CSS = ${JSON.stringify(css)}
`
}

async function buildBundle() {
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'client', 'index.ts')],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'browser',
    target: ['chrome110'],
    jsx: 'automatic',
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
    external: EXTERNALS,
  })
  const js = result.outputFiles?.[0]?.text
  if (!js) throw new Error('esbuild 没有产出文本')

  const banner = `/* dsh-companion client bundle — 由 client/build.mjs 生成，请勿手改 */\n`
  return (
    `${banner}window.__ModuleLoader__.load({\n` +
    `\tid: ${JSON.stringify(PKG_NAME)},\n` +
    `\tfactory: (require) => {\n` +
    `\t\tvar module = { exports: {} };\n` +
    `\t\tvar exports = module.exports;\n` +
    js
      .split('\n')
      .map((line) => (line.length > 0 ? `\t\t${line}` : line))
      .join('\n') +
    `\n\t\treturn module.exports;\n` +
    `\t}\n` +
    `});\n`
  )
}

function reportExternalLeak(bundle) {
  // React 一旦被打进来，产物里会出现它的实现特征；这里做一次硬校验。
  const leaks = []
  if (bundle.includes('react-dom.production')) leaks.push('react-dom 被内联')
  if (/function createElement\(type, config/.test(bundle)) leaks.push('react 实现被内联')
  if (bundle.includes('__REACT_DEVTOOLS_GLOBAL_HOOK__') && bundle.length > 400_000) leaks.push('疑似 react 开发版被打入')
  return leaks
}

async function buildHostBundle() {
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'index.ts')],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: ['node24'],
    // yaml 的 CommonJS 入口引用 process 和 buffer。宿主以原生 ESM 加载，必须显式提供 require。
    banner: { js: "import { createRequire as __companionRequire } from 'node:module'; const require = __companionRequire(import.meta.url);" },
    sourcemap: false,
    legalComments: 'none',
    logLevel: 'silent',
    external: ['@deepseek-ai/cordis', '@deepseek-ai/schemastery'],
  })
  const js = result.outputFiles?.[0]?.text
  if (!js) throw new Error('esbuild 没有产出 host 入口')
  return `// dsh-companion host entry — 由 client/build.mjs 生成，请勿手改\n${js}`
}

async function buildPdfWorker() {
  const esbuild = await import('esbuild')
  const result = await esbuild.build({
    entryPoints: [path.join(ROOT, 'src', 'core', 'format', 'chat-pdf-worker.ts')],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    target: ['node24'],
    legalComments: 'eof',
    logLevel: 'silent',
  })
  return result.outputFiles[0].text
}

async function main() {
  const check = process.argv.includes('--check')
  const cssModule = buildCssModule()

  // 重要顺序：bundle 依赖 styles.generated.ts，必须先落盘再打包（否则 esbuild 解析不到）。
  mkdirSync(path.dirname(OUT_CSS_TS), { recursive: true })
  writeFileSync(OUT_CSS_TS, cssModule, 'utf8')

  const bundle = await buildBundle()
  const hostBundle = await buildHostBundle()
  const pdfWorker = await buildPdfWorker()
  const silk = readFileSync(path.join(SILK, 'silk.wasm'))
  const codec = readFileSync(path.join(SILK, 'index.mjs'))

  const leaks = reportExternalLeak(bundle)
  if (leaks.length > 0) {
    console.error('✗ 产物疑似把宿主模块打进来了（必须是 external）：')
    for (const leak of leaks) console.error(`  - ${leak}`)
    process.exit(1)
  }

  if (check) {
    const problems = []
    if (!existsSync(OUT_SILK) || !readFileSync(OUT_SILK).equals(silk)) problems.push('语音解码器缺失或过期')
    if (!existsSync(OUT_CODEC) || !readFileSync(OUT_CODEC).equals(codec)) problems.push('语音解码绑定缺失或过期')
    for (const [file, expected] of [
      [OUT_CSS_TS, cssModule],
      [OUT_BUNDLE, bundle],
      [OUT_HOST, hostBundle],
      [OUT_PDF_WORKER, pdfWorker],
    ]) {
      if (!existsSync(file)) problems.push(`缺失产物：${path.relative(ROOT, file)}`)
      else if (readFileSync(file, 'utf8') !== expected) problems.push(`产物过期：${path.relative(ROOT, file)}`)
    }
    if (problems.length > 0) {
      console.error('✗ 客户端产物与源不同步：')
      for (const problem of problems) console.error(`  - ${problem}`)
      console.error('  修复：node scripts/build.mjs')
      process.exit(1)
    }
    // 源码单测无法捕获打包后的第三方依赖在原生 ESM 中加载失败的问题。
    const host = await import(pathToFileURL(OUT_HOST).href)
    if (typeof host.composeCompanion !== 'function') throw new Error('宿主入口缺少 composeCompanion')
    console.log(`✓ 宿主 ESM 入口可加载，客户端产物同步（${(bundle.length / 1024).toFixed(1)} KiB）`)
    return
  }

  mkdirSync(path.dirname(OUT_BUNDLE), { recursive: true })
  writeFileSync(OUT_CSS_TS, cssModule, 'utf8')
  writeFileSync(OUT_BUNDLE, bundle, 'utf8')
  writeFileSync(OUT_HOST, hostBundle, 'utf8')
  writeFileSync(OUT_PDF_WORKER, pdfWorker, 'utf8')
  writeFileSync(OUT_SILK, silk)
  writeFileSync(OUT_CODEC, codec)
  console.log(`✓ 已生成 ${path.relative(ROOT, OUT_CSS_TS)}（${(cssModule.length / 1024).toFixed(1)} KiB）`)
  console.log(`✓ 已生成 ${path.relative(ROOT, OUT_HOST)}（${(hostBundle.length / 1024).toFixed(1)} KiB，探针用 host 入口）`)
  console.log(`✓ 已生成 ${path.relative(ROOT, OUT_BUNDLE)}（${(bundle.length / 1024).toFixed(1)} KiB，React 走 external）`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
