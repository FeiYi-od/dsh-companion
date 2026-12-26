import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

const data = {
  since: '2027-01-06', until: '2027-01-06',
  models: [{
    provider: '本地测试', model: 'mock-text', calls: 12, measuredCalls: 12,
    inputTokens: 15000, outputTokens: 3200, totalTokens: 20200,
    cacheReadTokens: 1800, cacheWriteTokens: 200, cacheKnownInputTokens: 16800,
    estimatedUsd: .7312, priceSource: 'configured',
    rates: { input: 1.25, output: 3, cacheRead: .1, cacheWrite: .25 },
  }],
  features: [
    { task: 'vision', calls: 2, input: 500, output: 60, cacheRead: 0, cacheWrite: 0, costUsd: null, unpricedCalls: 2 },
    { task: 'chat', calls: 9, input: 12500, output: 2400, cacheRead: 1600, cacheWrite: 150, costUsd: .6312, unpricedCalls: 1 },
    { task: 'writing', calls: 1, input: 2000, output: 740, cacheRead: 200, cacheWrite: 50, costUsd: .1, unpricedCalls: 0 },
  ],
  compute: {
    budget: { tier: 'balanced', pressure: true, cpuCores: 8, cpuPercent: 68.3, totalMiB: 16384, availableMiB: 4096,
      gpuTotalMiB: 8192, gpuFreeMiB: 1024, parallel: 4, gpuSlots: 1, cacheMiB: 0.5 },
    queue: { running: 3, waiting: 5, gpuRunning: 1, rows: [
      { task: 'vision', running: 1, waiting: 4, completed: 0, failed: 0, avgMs: 0, avgWaitMs: 0 },
      { task: 'chat', running: 2, waiting: 1, completed: 8, failed: 1, avgMs: 2150, avgWaitMs: 350 },
    ] },
    routes: [
      { task: 'chat', model: 'mock-text' },
      { task: 'vision', model: 'mock-vision-' + 'abc'.repeat(18) },
      { task: 'review', model: 'mock-review' },
      { task: 'other', model: 'https://fixture.invalid/private?key=synthetic-secret' },
    ],
  },
}

let script
test.beforeAll(async () => {
  const result = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { TokenUsagePage } from './client/pages/token-usage/TokenUsagePage.tsx'
    import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
    import css from './client/pages/token-usage/token-usage.css'
    document.head.appendChild(document.createElement('style')).textContent = DESIGN_SYSTEM_CSS + css
    const root = createRoot(document.querySelector('#fixture'))
    window.unmount = () => root.unmount()
    root.render(
      <div className="dshc-root" data-dshc-glass="full">
        <TokenUsagePage transport={window.transport} />
      </div>
    )
  ` }, loader: { '.css': 'text' }, bundle: true, write: false, jsx: 'automatic' })
  script = result.outputFiles[0].text
})

async function mount(page, width, payload = data, ipc = false) {
  await page.setViewportSize({ width, height: 950 })
  await page.route('**/*', route => route.abort())
  await page.setContent('<!doctype html><html lang="zh"><body><div id="fixture"></div></body></html>')
  await page.evaluate(({ snapshot, ipc }) => {
    window.days = []
    window.liveQueries = []
    window.liveData = structuredClone(snapshot.compute)
    delete window.liveData.live
    window.fetch = async (url, options) => {
      const target = new URL(String(url), 'https://fixture.invalid')
      if (target.pathname !== '/dsh-companion/models/usage' || (options?.method || 'GET') !== 'GET') {
        throw Error('Unexpected request')
      }
      if (target.searchParams.has('live')) {
        window.liveQueries.push(target.search)
        if (window.liveReply) return window.liveReply()
        return Response.json({ data: window.liveData })
      }
      const days = target.searchParams.get('days')
      window.days.push(days)
      if (window.fullReply) return window.fullReply()
      const view = structuredClone(snapshot)
      if (days === '7') {
        view.features = []
        Object.assign(view.compute.budget, { pressure: false, tier: 'compact', cacheMiB: 1, gpuFreeMiB: null, gpuTotalMiB: null, cpuPercent: null })
        view.compute.queue = { running: 0, waiting: 0, gpuRunning: 0, rows: [] }
        view.compute.routes = []
      }
      if (days === '30') {
        delete view.features
        delete view.compute
      }
      return Response.json({ data: view })
    }
    window.transport = ipc ? {
      kind: 'ipc', nonce: () => 'fixture',
      invoke: async (path, _body, query) => {
        const response = await window.fetch('/dsh-companion/' + path + '?' + new URLSearchParams(query))
        return response.json()
      },
    } : { kind: 'http', csrfToken: () => 'fixture' }
  }, { snapshot: payload, ipc })
  await page.addScriptTag({ content: script })
}

for (const width of [360, 820, 1360]) test('算力、路由与功能费用 · ' + width, async ({ page }, info) => {
  await mount(page, width)
  const usage = page.getByRole('region', { name: '模型用量', exact: true })
  const current = usage.getByRole('region', { name: '当前算力' })
  await expect(current).toContainText('平衡档')
  for (const label of ['资源紧张', '数据库页缓存 0.5 MiB', '68%', '可用 4 GiB / 16 GiB', '可用 1 GiB / 8 GiB', '3 / 4', '1 / 1']) {
    await expect(current).toContainText(label)
  }
  await expect(current.locator('dt').filter({ hasText: '排队中' }).locator('+ dd')).toHaveText('5')
  const queue = current.getByRole('table', { name: '队列与路由' })
  const chat = queue.locator('tbody tr').filter({ hasText: '聊天' })
  for (const label of ['mock-text', '8 / 1', '350 ms', '2.15 秒']) await expect(chat).toContainText(label)
  await expect(queue.locator('tbody tr').filter({ hasText: '图片识别' }).locator('td').last()).toHaveText('—')
  await current.getByText(/其他功能的首选模型/).click()
  await expect(current.getByText('mock-review')).toBeVisible()
  await expect(usage).not.toContainText('synthetic-secret')
  const costs = usage.getByRole('region', { name: '功能用量' })
  await expect(costs).toContainText('3 次请求未估价')
  const top = costs.locator('tbody tr').first()
  for (const label of ['聊天', '$0.6312', '12,500 / 2,400', '1,600 / 150', '1 次未估价']) await expect(top).toContainText(label)
  const unpriced = costs.locator('tbody tr').filter({ hasText: '图片识别' })
  await expect(unpriced).toContainText('未估价')
  await expect(unpriced).not.toContainText('$0')
  await expect(usage.getByText('模型明细', { exact: true })).toBeVisible()
  expect(await usage.evaluate(el => Math.max(...[el, ...el.querySelectorAll('table, tr, td, th, dl, .dshc-compute__glass')]
    .map(n => n.scrollWidth - n.clientWidth)))).toBeLessThanOrEqual(2)
  await usage.screenshot({ path: info.outputPath('compute.png') })
})

test('切换范围、手动刷新、无显存读数与旧版响应', async ({ page }) => {
  await mount(page, 390)
  const range = page.getByLabel('统计范围')
  await expect(page.getByText('资源紧张')).toBeVisible()
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect.poll(() => page.evaluate(() => window.days)).toEqual(['1', '1'])
  await range.selectOption('7')
  await expect(page.getByText('负载正常')).toBeVisible()
  await expect(page.getByText('数据库页缓存 1 MiB')).toBeVisible()
  await expect(page.getByText('暂无数据', { exact: true })).toBeVisible()
  await expect(page.getByText(/暂无功能用量记录/)).toBeVisible()
  await expect(page.getByText('mock-review')).toHaveCount(0)
  await range.selectOption('30')
  await expect(page.getByText('模型明细', { exact: true })).toBeVisible()
  await expect(page.getByText('当前算力')).toHaveCount(0)
  await expect(page.getByText('功能用量')).toHaveCount(0)
  await page.getByText(/查看参考单价/).click()
  await expect(page.getByText(/写缓存 \$0.25/)).toBeVisible()
  expect(await page.evaluate(() => window.days)).toEqual(['1', '1', '7', '30'])
})

test('格式错误的金额不能按零展示或回显敏感内容', async ({ page }) => {
  const invalid = structuredClone(data)
  invalid.features[0].costUsd = 'synthetic-secret'
  await mount(page, 460, invalid)
  await expect(page.getByText(/功能用量或算力数据格式有误/)).toBeVisible()
  await expect(page.locator('body')).not.toContainText('synthetic-secret')
})

async function observePanel(page, visible) {
  // 让真实 IntersectionObserver 完成一轮布局通知，再推进模拟时间。
  await page.evaluate(expected => new Promise(resolve => {
    const observer = new IntersectionObserver(entries => {
      if (entries.at(-1).isIntersecting === expected) {
        observer.disconnect()
        resolve()
      }
    })
    observer.observe(document.querySelector('.dshc-compute__glass'))
  }), visible)
}

async function timedPanel(page, live = true, ipc = false) {
  await page.clock.install({ time: new Date('2027-01-06T08:00:00Z') })
  await page.clock.pauseAt(new Date('2027-01-06T08:01:00Z'))
  const initial = structuredClone(data)
  if (live) initial.compute.live = true
  await mount(page, 1220, initial, ipc)
  await expect(page.getByText('平衡档')).toBeVisible()
  await observePanel(page, true)
}

const queries = page => page.evaluate(() => [window.days, window.liveQueries])
const waiting = page => page.locator('dt').filter({ hasText: '排队中' }).locator('+ dd')

async function expectFirstPoll(page) {
  const [days, live] = await queries(page)
  expect(days, '轮询不应拉取完整账单。若出现 null，请检查路由是否丢失 live 参数').toEqual(['1'])
  expect(live, '首轮应恰好发出一次 ?live=1 请求').toEqual(['?live=1'])
}

test('实时算力每五秒只读轻量快照，历史费用不重绘，隐藏及卸载后无请求', async ({ page }) => {
  await timedPanel(page)
  await expect(page.getByText('每 5 秒更新')).toBeVisible()
  await expect(page.getByText('已知费用估算')).toBeVisible()
  await page.evaluate(() => {
    window.historyChanges = 0
    const observer = new MutationObserver(() => window.historyChanges++)
    for (const el of document.querySelectorAll('.dshc-token-usage__stats, .dshc-compute__note, .dshc-token-usage__table-wrap')) {
      observer.observe(el, { subtree: true, childList: true, characterData: true, attributes: true })
    }
    window.liveData.queue.waiting = 2
    Object.assign(window.liveData.budget, { cacheMiB: 4, pressure: false })
  })
  await page.clock.runFor(4999)
  expect(await queries(page)).toEqual([['1'], []])
  await page.clock.runFor(1)
  await expectFirstPoll(page)
  await expect(waiting(page)).toHaveText('2')
  await expect(page.getByText('数据库页缓存 4 MiB')).toBeVisible()
  await page.evaluate(() => {
    window.liveData.queue.waiting = 0
    Object.assign(window.liveData.budget, { tier: 'performance', cacheMiB: 12 })
  })
  await page.clock.runFor(5000)
  await expect(waiting(page)).toHaveText('0')
  await expect(page.getByText('数据库页缓存 12 MiB')).toBeVisible()
  expect(await page.evaluate(() => window.historyChanges)).toBe(0)
  expect(await queries(page)).toEqual([['1'], ['?live=1', '?live=1']])
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(20000)
  expect((await queries(page))[1]).toHaveLength(2)
  await page.evaluate(() => {
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await page.clock.runFor(5000)
  expect((await queries(page))[1]).toHaveLength(3)
  await page.evaluate(() => { document.querySelector('#fixture').hidden = true })
  await observePanel(page, false)
  await page.clock.runFor(15000)
  expect((await queries(page))[1]).toHaveLength(3)
  await page.evaluate(() => { document.querySelector('#fixture').hidden = false })
  await observePanel(page, true)
  await page.clock.runFor(5000)
  expect((await queries(page))[1]).toHaveLength(4)
  await page.evaluate(() => window.unmount())
  await page.clock.runFor(30000)
  expect(await queries(page)).toEqual([['1'], Array(4).fill('?live=1')])
})

test('无 live 标记的旧面板不启动轮询', async ({ page }) => {
  await timedPanel(page, false)
  await page.clock.runFor(60000)
  expect(await queries(page)).toEqual([['1'], []])
  await expect(page.getByText('每 5 秒更新')).toHaveCount(0)
})

test('IPC 实时更新遇到暂时错误保留快照，恢复后正常显示，权限失效清空', async ({ page }) => {
  await timedPanel(page, true, true)
  await page.evaluate(() => {
    window.liveReply = () => Response.json({ error: { code: 'TIMEOUT', message: 'synthetic-private' } })
  })
  await page.clock.runFor(5000)
  await expect(page.getByText(/更新失败，显示上次结果/)).toBeVisible()
  await expect(waiting(page)).toHaveText('5')
  await page.evaluate(() => { window.liveReply = undefined; window.liveData.queue.waiting = 1 })
  await page.clock.runFor(5000)
  await expect(waiting(page)).toHaveText('1')
  await page.evaluate(() => {
    window.liveReply = () => Response.json({ error: { code: 'IPC_NONCE_INVALID', message: 'synthetic-private' } })
  })
  await page.clock.runFor(5000)
  await expect(page.getByText(/访问权限已失效/)).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/mock-text|synthetic-private|功能用量/)
  expect(await queries(page)).toEqual([['1'], Array(3).fill('?live=1')])
})

test('慢请求不重入，切换日期后丢弃旧结果，后续仍能更新', async ({ page }) => {
  await timedPanel(page)
  await page.evaluate(() => {
    window.liveReply = () => new Promise(resolve => {
      window.finish = () => {
        window.liveReply = undefined
        resolve(Response.json({ data: window.liveData }))
      }
    })
  })
  await page.clock.runFor(16000)
  await expectFirstPoll(page)
  await page.getByLabel('统计范围').selectOption('7')
  await expect(page.getByText('精简档')).toBeVisible()
  await observePanel(page, true)
  await page.clock.runFor(10000)
  expect(await queries(page)).toEqual([['1', '7'], ['?live=1']])
  await page.evaluate(() => window.finish())
  await page.clock.runFor(100)
  await expect(waiting(page)).toHaveText('0')
  await expect(page.getByText('精简档')).toBeVisible()
  await page.clock.runFor(4900)
  await expect(waiting(page)).toHaveText('5')
  expect(await queries(page)).toEqual([['1', '7'], ['?live=1', '?live=1']])
})

for (const status of [401, 403]) test('实时请求遇到 ' + status + ' 立即清除整页私有数据并停止轮询', async ({ page }) => {
  await timedPanel(page)
  await page.evaluate(code => {
    window.liveReply = () => Response.json({ error: { message: 'synthetic-denied-private' } }, { status: code })
  }, status)
  await page.clock.runFor(5000)
  await expectFirstPoll(page)
  await expect(page.getByText(/访问权限已失效/)).toBeVisible()
  await expect(page.locator('body')).not.toContainText(/mock-text|synthetic-denied-private|\$0.6312|当前算力|模型明细|功能用量/)
  await page.clock.runFor(15000)
  expect(await queries(page)).toEqual([['1'], ['?live=1']])
})

test('手动刷新被拒绝后清除上次报告和算力', async ({ page }) => {
  await timedPanel(page)
  await page.evaluate(() => {
    window.fullReply = () => Response.json({ error: { code: 'ROLE_TOO_LOW' } }, { status: 403 })
  })
  await page.getByRole('button', { name: '刷新', exact: true }).click()
  await expect(page.getByText(/访问权限已失效/)).toBeVisible()
  await page.clock.runFor(10000)
  await expect(page.locator('body')).not.toContainText(/mock-text|功能用量|当前算力|显示上次/)
  expect(await queries(page)).toEqual([['1', '1'], []])
})
