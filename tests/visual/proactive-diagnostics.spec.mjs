import { expect, test } from '@playwright/test'
import { adaptivePanel } from './harness/adaptive-panel.mjs'

test.use({ offline: true, timezoneId: 'Asia/Shanghai' })
let js
test.beforeAll(async () => { js = await adaptivePanel() })

const legacy = {
  day: '2026-12-26', used: 2, desire: 68, state: '想聊一聊', reason: '最近常聊画画。',
  interests: ['水彩', '速写'], pending: 7,
}
const preview = {
  ...legacy,
  lastSentAt: Date.parse('2026-12-25T16:12:00Z'),
  candidates: 4,
  breakdown: { 日常动态: 2, 发现见闻: 1, 挂念心事: 0, 小说追更: 1, 话题跟进: 2 },
  blocks: { 话题重复: 2, 休息时段: 1 },
  lastDecision: { at: Date.parse('2026-12-25T17:05:00Z'), reason: '等你休息好再聊。' },
}

async function open(page, options) {
  const requests = []
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    // 面板启动时另有一次只读的扩展查询，使用 POST 携带 view 动作。
    const viewExtensions = url.pathname === '/dsh-companion/extensions' &&
      request.method() === 'POST' && request.postDataJSON()?.action === 'view'
    if (url.origin !== 'https://panel.invalid' || (request.method() !== 'GET' && !viewExtensions)) {
      errors.push(request.method() + ' ' + url.href)
      return route.abort()
    }
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html', body: '<body style="margin:0"><main style="height:100vh"></main></body>',
    })
    const ok = data => route.fulfill({ json: { data } })
    if (url.pathname === '/dsh-companion/appearance/get') {
      return ok({ preset: 'cobaltLace', glass: 'full', mode: options.mobile ? 'dark' : 'light' })
    }
    if (url.pathname === '/dsh-companion/capabilities/get') {
      requests.push(url.pathname + url.search)
      return ok({ proactiveShare: { enabled: options.enabled ?? true, available: true, preview: options.preview } })
    }
    return ok({ items: [], total: 0 })
  })
  if (options.mobile) await page.setViewportSize({ width: 320, height: 800 })
  await page.goto('https://panel.invalid/')
  await page.addScriptTag({ content: js })
  if (options.mobile) await page.getByLabel('切换页面').selectOption('capabilities')
  else await page.getByRole('button', { name: '设置', exact: true }).click()
  const monitor = page.getByRole('region', { name: '自适应分享' })
  await expect(monitor).toBeVisible()
  const row = label => monitor.locator('dl > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd')
  const refresh = monitor.getByRole('button', { name: '试算，不发送' })
  return { monitor, row, refresh, requests, errors }
}

test('主动联系与决策各用自己的本机时间，去重总数独立于五类汇总和暂存数', async ({ page }, info) => {
  const { monitor, row, errors } = await open(page, { preview })
  await expect(monitor.getByRole('switch', { name: '主动消息' })).toBeChecked()
  await expect(monitor.getByRole('meter', { name: '分享意愿' })).toHaveAttribute('aria-valuenow', '68')
  await expect(monitor).toContainText('2026-12-26 · 当日已分享 2 次 · 暂存 7 条')
  await expect(monitor).toContainText('上次主动联系 2026/12/26 00:12')
  await expect(monitor).toContainText(legacy.reason)
  const candidates = row('本轮候选')
  await expect(candidates.locator('strong')).toHaveText('4 条（去重后）')
  await expect(candidates.locator('span')).toHaveText(['日常动态 2', '发现见闻 1', '挂念心事 0', '小说追更 1', '话题跟进 2'])
  await expect(row('拦截原因').locator('span')).toHaveText(['话题重复 2', '休息时段 1'])
  await expect(row('最近一次决策').locator('time')).toHaveText('2026/12/26 01:05')
  await expect(row('最近一次决策')).toContainText(preview.lastDecision.reason)
  await monitor.screenshot({ path: info.outputPath('diagnostics.png'), animations: 'disabled' })
  expect(errors).toEqual([])
})

test('试算区分零值和未提供的字段，切回旧版快照不保留过期诊断', async ({ page }) => {
  const options = { preview }
  const { monitor, row, refresh, requests, errors } = await open(page, options)
  await expect(row('最近一次决策')).toBeVisible()
  options.preview = { ...legacy, candidates: 0, blocks: {}, lastSentAt: 0 }
  await refresh.click()
  await expect(row('本轮候选')).toHaveText('0 条（去重后）')
  await expect(row('拦截原因')).toHaveText('暂无拦截记录')
  await expect(monitor).not.toContainText(/1970|最近一次决策|话题重复|日常动态/)
  options.preview = { ...legacy, breakdown: { 临时话题: 3 }, lastSentAt: 1e20 }
  await refresh.click()
  await expect(row('本轮候选')).toHaveText('临时话题 3')
  await expect(monitor).not.toContainText(/去重后|拦截原因|Invalid Date/)
  options.preview = legacy
  await refresh.click()
  await expect(monitor).not.toContainText(/本轮候选|上次主动联系|拦截原因|最近一次决策/)
  await expect(monitor).toContainText('暂存 7 条')
  await expect(monitor).toContainText('水彩')
  expect(requests).toEqual(Array(4).fill('/dsh-companion/capabilities/get'))
  expect(errors).toEqual([])
})

test('无效计数和时间不解释成零次、无拦截或已经发送', async ({ page }) => {
  const { monitor, row, errors } = await open(page, { preview: {
    ...legacy, candidates: -1, lastSentAt: -1,
    breakdown: { 日常动态: 2, 无效分类: 1.5 }, blocks: { 未知: null, 话题重复: 0 },
    lastDecision: { at: 1e20, reason: '稍后再决定。' },
  } })
  await expect(row('本轮候选')).toHaveText('日常动态 2')
  await expect(row('最近一次决策')).toHaveText('稍后再决定。')
  await expect(monitor.locator('time')).toHaveCount(0)
  await expect(monitor).not.toContainText(/去重后|上次主动联系|暂无拦截记录|无效分类|Invalid Date/)
  expect(errors).toEqual([])
})

test('窄屏深色面板关闭主动消息后仍可核对历史，长原因自动换行', async ({ page }, info) => {
  const reason = '已暂缓，' + 'x'.repeat(72)
  const { monitor, row, errors } = await open(page, {
    mobile: true, enabled: false,
    preview: { ...preview, blocks: { [reason]: 1 }, lastDecision: { ...preview.lastDecision, reason } },
  })
  await expect(page.locator('.dshc-shell')).toHaveAttribute('data-dshc-theme', 'dark')
  await expect(monitor.getByRole('switch', { name: '主动消息' })).not.toBeChecked()
  await expect(monitor).toContainText('主动消息已关闭')
  await expect(monitor).not.toContainText(legacy.state)
  await expect(row('拦截原因')).toContainText(reason)
  await expect(row('最近一次决策')).toContainText(reason)
  await expect(monitor).toContainText('上次主动联系')
  expect(await monitor.evaluate(root => [root, ...root.querySelectorAll('*')]
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className))).toEqual([])
  await monitor.screenshot({ path: info.outputPath('diagnostics-mobile.png'), animations: 'disabled' })
  expect(errors).toEqual([])
})
