import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { validateCreativeArtifact } from '../../src/core/life/creative-artifacts.ts'

// Use the actual reader, with only its overview API replaced. Intercept every
// request so even a regression cannot reach a host, model or external site.
let bundle
test.beforeAll(async () => {
  const result = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { CreativeWorksPage } from './client/pages/life-creative/CreativeWorksPage.tsx'
        window.mount = items => {
          const api = { lifeCreativeOverview: async () => ({ items, plans: [] }) }
          createRoot(document.getElementById('fixture')).render(<CreativeWorksPage api={api} />)
        }
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser', target: 'chrome110',
  })
  bundle = result.outputFiles[0].text
})

async function mount(page, ...works) {
  const requests = []
  const url = 'https://creative.test/'
  await page.context().route('**/*', route => {
    if (route.request().url() === url && route.request().isNavigationRequest()) {
      return route.fulfill({ contentType: 'text/html', body: '<main id="fixture"></main>' })
    }
    requests.push(route.request().url())
    return route.abort()
  })
  await page.goto(url)
  await page.addScriptTag({ content: bundle })
  await page.evaluate(items => window.mount(items), works.map(([title, body, artifactKind = 'script'], i) => ({
    workId: String(i), chapter: i + 1, projectTitle: '离线实验', createdAt: '2026-01-01T00:00:00Z',
    title, body, artifactKind,
  })))
  const iframe = page.locator('iframe.dshc-creative-sandbox')
  await expect(iframe).toHaveAttribute('sandbox', 'allow-scripts')
  return { frame: iframe.contentFrame(), iframe, requests }
}

test('小程序实际输出 5，原生模块保留导出、源码和下载，重跑使用新 Worker', async ({ page }) => {
  const workers = []
  page.on('worker', worker => workers.push(worker))
  const module = [
    'export const sum = (a, b) => a + b',
    'export { sum as add }',
    'export default await Promise.resolve(sum(2, 3))',
    'console.log(sum(2, 3))',
  ].join('\n')
  expect(validateCreativeArtifact('script', module)?.body).toBe(module)
  const { frame, iframe } = await mount(page, ['试算', 'console.log(2+3)'], ['加法', '```mjs\n' + module + '\n```'])
  await expect(frame.locator('.log')).toHaveText('5')
  await expect(frame.getByRole('status')).toContainText('沙箱试跑成功')
  await page.getByRole('button', { name: '重新运行' }).click()
  await expect.poll(() => workers.length).toBe(2)
  expect(workers[0].url()).not.toBe(workers[1].url())
  await expect(frame.locator('.log')).toHaveText('5')
  await page.getByRole('button', { name: /加法/ }).click()
  await expect(frame.locator('.exports')).toHaveText('已导出接口：add、default、sum')
  await expect(frame.locator('.log')).toHaveText('5')
  await page.getByRole('button', { name: '查看源码' }).click()
  await expect(iframe).toHaveCount(0)
  await expect(page.getByLabel('小程序源码')).toHaveText(module)
  const downloading = page.waitForEvent('download')
  await page.getByRole('button', { name: '下载 .mjs' }).click()
  const download = await downloading
  expect(download.suggestedFilename()).toBe('加法.mjs')
  expect(await readFile(await download.path(), 'utf8')).toBe(module)
  await page.getByRole('button', { name: '沙箱试跑' }).click()
  await expect(frame.locator('.exports')).toContainText('default')
})

test('无输出、语法错误、执行异常及刷屏均有可见结果', async ({ page }) => {
  const { frame } = await mount(page,
    ['仅导出', 'export default function twice(n) { return n * 2 }'],
    ['特殊导出', 'export function then() { throw new Error("不应自动调用") }'],
    ['语法坏稿', 'export const broken ='],
    ['异常稿', 'console.warn("开始"); throw new Error("缺少输入")'],
    ['刷屏', 'for (let i = 0; i < 100000; i++) console.log(i)'],
    ['长文本', 'for (let i = 0; i < 30; i++) console.log("甲".repeat(10000))'])
  const status = frame.getByRole('status')
  await expect(frame.locator('.log')).toContainText('未产生 console 输出')
  await expect(frame.locator('.exports')).toContainText('default')
  await page.getByRole('button', { name: /特殊导出/ }).click()
  await expect(frame.locator('.exports')).toContainText('then')
  await page.getByRole('button', { name: /语法坏稿/ }).click()
  await expect(status).toContainText(/运行出错.*SyntaxError/)
  await page.getByRole('button', { name: /异常稿/ }).click()
  await expect(frame.locator('.warn')).toHaveText('开始')
  await expect(status).toContainText('缺少输入')
  await page.getByRole('button', { name: /刷屏/ }).click()
  await expect(status).toContainText('输出已截断')
  await expect(frame.locator('.log')).toHaveCount(80)
  await page.getByRole('button', { name: /长文本/ }).click()
  await expect(status).toContainText('输出已截断')
  await expect(frame.locator('.log').first()).toContainText('…')
  expect((await frame.locator('#out').textContent()).length).toBeLessThanOrEqual(16_384)
})

test('死循环限时终止，运行中可切换作品并释放 Worker', async ({ page }) => {
  const { frame } = await mount(page, ['死循环', 'console.log("开始"); while (true) {}'], ['恢复', 'console.log(42)'])
  await expect(frame.locator('.log')).toHaveText('开始')
  await expect(page.getByRole('button', { name: '重新运行' })).toBeEnabled()
  await expect(frame.getByRole('status')).toContainText('运行超时，已终止', { timeout: 6_000 })
  await expect.poll(() => page.workers().length).toBe(0)
  await page.getByRole('button', { name: '重新运行' }).click()
  await expect.poll(() => page.workers().length).toBe(1)
  await page.getByRole('button', { name: /恢复/ }).click()
  await expect(frame.locator('.log')).toHaveText('42')
  await expect(frame.getByRole('status')).toContainText('沙箱试跑成功')
  await expect.poll(() => page.workers().length).toBe(0)
})

test('脚本保持隔离，标题和源码不解析成标签，CSP 拦截联网及字符串执行', async ({ page }) => {
  const markup = '</script><b id="unexpected">未转义</b>'
  const { frame, requests } = await mount(page, [markup, [
    'console.log(' + JSON.stringify(markup) + ')',
    'console.log(origin, typeof document, typeof Worker, typeof postMessage)',
    'try { await fetch("https://creative.test/blocked") } catch { console.log("联网已阻止") }',
    'try { eval("1+2") } catch (e) { console.log(e.name) }',
  ].join('\n')])
  await expect(frame.getByRole('status')).toContainText('沙箱试跑成功')
  await expect(frame.locator('#unexpected')).toHaveCount(0)
  await expect(frame.locator('.log')).toHaveText([markup, 'null undefined undefined undefined', '联网已阻止', 'EvalError'])
  expect(requests).toEqual([])
})

test('经保存校验的小游戏支持点击、键盘、画布更新、重开和源码回切，旧稿也禁止联网', async ({ page }) => {
  const game = `<!doctype html><html lang="zh"><head><title>计分</title></head>
    <body><button id="score">0</button><canvas width="10" height="10"></canvas>
    <script>
      const button = document.getElementById("score")
      const ctx = document.querySelector("canvas").getContext("2d")
      let count = 0
      function score() { button.textContent = String(++count); ctx.fillRect(0, 0, count, 1) }
      button.addEventListener("click", score)
      window.addEventListener("keydown", e => { if (e.key === "ArrowRight") score() })
    </script></body></html>`
  const saved = validateCreativeArtifact('game', game)
  expect(saved?.body).toContain("worker-src 'none'")
  const legacy = game.replace('let count = 0', `let count = 0
    fetch("https://creative.test/blocked").catch(() => { button.textContent = origin + " 离线" })`)
  const broken = game.replace('let count = 0', 'throw new Error("记分初始化失败")')
  const { frame, requests } = await mount(page, ['计分板', saved.body, 'game'], ['历史作品', legacy, 'game'], ['故障作品', broken, 'game'])
  const score = frame.getByRole('button')
  await score.click()
  await expect(score).toHaveText('1')
  await score.press('ArrowRight')
  await expect(score).toHaveText('2')
  expect(await frame.locator('canvas').evaluate(c => c.getContext('2d').getImageData(1, 0, 1, 1).data[3])).toBe(255)
  await page.getByRole('button', { name: '重新开始' }).click()
  await expect(score).toHaveText('0')
  await page.getByRole('button', { name: '查看源码' }).click()
  await expect(page.getByLabel('小游戏源码')).toHaveText(saved.body)
  await page.getByRole('button', { name: '沙箱试玩' }).click()
  await score.click()
  await expect(score).toHaveText('1')
  await page.getByRole('button', { name: /历史作品/ }).click()
  await expect(score).toHaveText('null 离线')
  expect(requests).toEqual([])
  await page.getByRole('button', { name: /故障作品/ }).click()
  await expect(frame.getByRole('alert')).toContainText('记分初始化失败')
})
