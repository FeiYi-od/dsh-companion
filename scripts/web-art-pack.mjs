// 独立构建，不调用插件 build，也不安装依赖或浏览器。
import { cpSync, copyFileSync, existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'

const root = resolve(import.meta.dirname, '..')
const scratch = resolve(root, 'lib')
const client = join(root, 'client/pages/extensions')
const require = createRequire(import.meta.url)

function playwrightCore() {
  // 兼容平铺安装和 pnpm 中仅由 playwright 引用的传递依赖。
  const name = 'playwright-core/package.json'
  try { return dirname(require.resolve(name)) }
  catch {
    const test = createRequire(require.resolve('@playwright/test/package.json'))
    return dirname(createRequire(test.resolve('playwright/package.json')).resolve(name))
  }
}

function launcher(out, entry) {
  // 仅使用 ASCII 和相对路径，不依赖终端代码页或双击时的工作目录。
  return `@echo off
setlocal EnableExtensions DisableDelayedExpansion
for %%N in (node.exe) do set "NODE_EXE=%%~$PATH:N"
if not defined NODE_EXE goto fallback
"%NODE_EXE%" -e "process.exit(Number(process.versions.node.split('.')[0]) >= 22 ? 0 : 1)" >nul 2>&1
if not errorlevel 1 goto run
:fallback
echo Node.js 22 or newer is required. Please check PATH.
goto failed
:run
"%NODE_EXE%" "%~dp0${entry}" %*
if not errorlevel 1 exit /b 0
:failed
pause
exit /b 1
`.replace(/\r?\n/g, '\r\n')
}

async function pack(out) {
  if (Number(process.versions.node.split('.')[0]) < 22) throw Error('需要 Node.js 22 或更新版本。')
  if (existsSync(out) && readdirSync(out).length) throw Error('输出目录非空，请用 --out-dir 指定新目录。')
  const visitFiles = ['visit-desktop.mjs', 'visit-apps.mjs']
  for (const file of visitFiles) {
    if (!existsSync(join(root, 'scripts', file))) throw Error('缺少 AI 拜访入口 scripts/' + file)
  }
  const core = playwrightCore()
  for (const file of ['index.mjs', 'LICENSE', 'NOTICE', 'ThirdPartyNotices.txt']) {
    if (!existsSync(join(core, file))) throw Error('本地 playwright-core 不完整，缺少 ' + file)
  }
  const common = { absWorkingDir: root, bundle: true, write: false, logLevel: 'silent' }
  const page = await build({
    ...common, platform: 'browser', format: 'esm', target: 'chrome110', jsx: 'automatic',
    minify: true, define: { 'process.env.NODE_ENV': '"production"' },
    stdin: {
      resolveDir: client,
      contents: `import '../../design-system/tokens/tokens.css'
        import './web-art.css'
        import './web-art-viewport.css'
        import './web-art-desktop.tsx'`,
    },
    outfile: 'app.js',
  })
  const asset = (name,extra='') => {
    const output = page.outputFiles.find(f => basename(f.path) === name)
    if (!output) throw Error('页面资源未生成 ' + name)
    return JSON.stringify(output.text+extra)
  }
  const host = await build({
    ...common, platform: 'node', format: 'esm', target: 'node22',
    entryPoints: ['scripts/web-art-desktop.mjs'],
    define: { WEB_ART_JS: asset('app.js'), WEB_ART_CSS: asset('app.css',
      'body.wa-desktop-shell{margin:0;min-height:100vh;background:linear-gradient(120deg,var(--dshc-ca-50),var(--dshc-cn-50))}') },
  })

  // 仅复制运行所需的本地包，不带 pnpm 的 .bin 包装脚本或浏览器缓存。
  mkdirSync(out, { recursive: true })
  const copy = (source, target) => copyFileSync(source, join(out, target))
  cpSync(core, join(out, 'node_modules/playwright-core'), {
    recursive: true, force: false, errorOnExist: true,
    filter: path => !['node_modules', '.local-browsers'].includes(basename(path)),
  })
  copy(join(root, 'LICENSE'), 'LICENSE')
  copy(join(root, 'docs/web-art-desktop.md'), 'README.md')
  mkdirSync(join(out, 'licenses'))
  for (const name of ['react', 'react-dom', 'scheduler']) {
    const from = name === 'scheduler' ? createRequire(require.resolve('react-dom/package.json')) : require
    copy(join(dirname(from.resolve(name + '/package.json')), 'LICENSE'), 'licenses/' + name + '.txt')
  }
  writeFileSync(join(out, 'web-art-desktop.mjs'), host.outputFiles[0].contents)
  writeFileSync(join(out, '启动网页生图.cmd'), launcher(out, 'web-art-desktop.mjs'))
  for (const file of visitFiles) copy(join(root, 'scripts', file), file)
  writeFileSync(join(out, '启动AI拜访.cmd'), launcher(out, 'visit-desktop.mjs'))
  console.log('已生成电脑端网页生图包', out)
}

try {
  const { values } = parseArgs({ options: { 'out-dir': { type: 'string' } } })
  await pack(values['out-dir'] ? resolve(values['out-dir']) : join(scratch, '电脑端网页生图'))
} catch (error) {
  console.error('电脑端打包失败', error.message)
  process.exitCode = 1
}
