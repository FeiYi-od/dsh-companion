import { expect, test } from '@playwright/test'
import { adaptivePanel } from './harness/adaptive-panel.mjs'

test.use({ offline: true, timezoneId: 'Asia/Shanghai' })
let js
test.beforeAll(async () => { js = await adaptivePanel() })
const button = (root, name) => root.getByRole('button', { name, exact: true })
const preview = {
  day: '2026-12-26', used: 7, desire: 76, state: '聊得正起劲', reason: '你刚刚追问了下一集。',
  interests: ['深海探险', '水彩手绘', '城市散步'], pending: 2,
}

async function open(page, options = {}) {
  const calls = [], errors = []
  let enabled = true
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== 'https://panel.invalid') {
      errors.push(url.href)
      return route.abort()
    }
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html', headers: { 'set-cookie': 'dsh_panel_csrf=test-token; Path=/' },
      body: '<body style="margin:0"><main style="height:100vh"></main></body>',
    })
    const path = url.pathname.replace('/dsh-companion/', '')
    if (path.startsWith('capabilities/') || path.startsWith('sharing/')) {
      calls.push([req.method(), path + url.search, req.postDataJSON()])
    }
    const ok = data => route.fulfill({ json: { data } })
    if (path === 'capabilities/get' || path === 'capabilities/save') {
      if (path === 'capabilities/save') {
        expect(req.headers()['x-dsh-csrf']).toBe('test-token')
        enabled = req.postDataJSON().enabled
      }
      if (options.fail) return route.fulfill({ status: 503, json: { error: { message: '试算暂不可用' } } })
      const data = Object.fromEntries(['mergeReplies', 'qqTyping', 'lifeStudy', 'lifeEvents', 'webRead', 'onlineStudy',
        'languageLearning'].map(key => [key, { enabled: key !== 'languageLearning', available: true }]))
      return ok({ ...data, proactiveShare: { enabled, available: options.available ?? true, preview: options.preview ?? preview } })
    }
    if (path === 'sharing/history') return ok(options.history ?? { items: [] })
    if (path === 'sharing/watch-queue') return ok({ items: options.watch ?? [] })
    if (path === 'appearance/get') return ok({ preset: 'cobaltLace', mode: options.mode ?? 'light', glass: 'full' })
    return ok({ items: [], total: 0 })
  })
  if (options.mobile) await page.setViewportSize({ width: 320, height: 800 })
  await page.goto('https://panel.invalid/')
  await page.addScriptTag({ content: js })
  if (options.mobile) await page.getByLabel('切换页面').selectOption('capabilities')
  else await button(page, '设置').click()
  const monitor = page.getByRole('region', { name: '自适应分享' })
  await expect(monitor).toBeVisible()
  return { calls, errors, monitor }
}

async function checkWidth(page, selector) {
  expect(await page.locator(selector).evaluateAll(nodes => nodes
    .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className))).toEqual([])
}

test('试算只读，失败保留快照，主动消息开关不提交频率', async ({ page }, info) => {
  const options = {}
  const { calls, errors, monitor } = await open(page, options)
  const toggle = monitor.getByRole('switch', { name: '主动消息' })
  const meter = monitor.getByRole('meter', { name: '分享意愿' })
  const dryRun = button(monitor, '试算，不发送')
  await expect(toggle).toBeChecked()
  await expect(meter).toHaveAttribute('aria-valuenow', '76')
  await expect(monitor).toContainText('聊得正起劲')
  await expect(monitor).toContainText(preview.reason)
  await expect(monitor).toContainText('已分享 7 次')
  await expect(monitor).toContainText('暂存 2 条')
  await expect(monitor).toContainText('深海探险')
  await expect(page.locator('.dshc-quick')).not.toContainText(/额度|每天最多|至少间隔|频次|24 小时|48 小时/)
  await expect(monitor.locator('select, input[type=number], input[type=range]')).toHaveCount(0)
  await page.screenshot({ path: info.outputPath('monitor.png'), animations: 'disabled' })
  options.fail = true
  await dryRun.click()
  await expect(page.getByRole('alert')).toContainText('试算失败')
  await expect(meter).toHaveAttribute('aria-valuenow', '76')
  options.fail = false
  options.preview = { ...preview, desire: 0, state: '暂不打扰', reason: '你正在开会。', interests: [], pending: 0 }
  await dryRun.click()
  await expect(page.getByText('试算完成，未发送消息。')).toBeVisible()
  await expect(meter).toHaveAttribute('aria-valuenow', '0')
  await expect(monitor).toContainText('你正在开会。')
  await expect(monitor).toContainText('暂无话题')
  await expect(monitor).not.toContainText('深海探险')
  expect(calls).toEqual(Array(3).fill(['GET', 'capabilities/get', null]))
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(monitor).toContainText('主动消息已关闭')
  expect(calls.slice(3)).toEqual([['POST', 'capabilities/save', { key: 'proactiveShare', enabled: false }]])
  expect(errors).toEqual([])
})

test('窄屏兼容旧快照，重试可恢复意愿和长话题，未接入时禁用写入', async ({ page }, info) => {
  const options = { mobile: true, mode: 'dark', preview: { day: preview.day, used: 1, dailyLimit: 2, intervalHours: 4, reason: '旧额度' } }
  const { monitor, errors } = await open(page, options)
  await expect(page.locator('.dshc-shell')).toHaveAttribute('data-dshc-theme', 'dark')
  await expect(monitor).toContainText('暂时没有分享状态')
  await expect(monitor.getByRole('meter')).toHaveCount(0)
  await expect(monitor).not.toContainText('旧额度')
  options.preview = { ...preview, desire: 100, interests: ['长话题', 'a'.repeat(64)] }
  await button(monitor, '试算，不发送').click()
  await expect(monitor.getByRole('meter')).toHaveAttribute('aria-valuenow', '100')
  await checkWidth(page, '.dshc-share-monitor, .dshc-share-monitor *')
  await monitor.screenshot({ path: info.outputPath('monitor-mobile.png'), animations: 'disabled' })
  options.available = false
  await button(monitor, '试算，不发送').click()
  await expect(monitor).toContainText('尚未接入')
  await expect(monitor.getByRole('switch')).toBeDisabled()
  await expect(button(monitor, '试算，不发送')).toBeDisabled()
  expect(errors).toEqual([])
})

test('历史将已核验反馈和送达分开，旧记录与异常投递不推断回应', async ({ page }, info) => {
  const sentAt = '2026-12-25T17:00:00Z'
  const replyAt = '2026-12-25T17:30:00Z'
  const entries = [
    { feedback: '已接话', replyAt }, { feedback: '已搁置' }, { feedback: '已送达' }, { replyAt },
    { feedback: '稍后再看' }, { feedback: '不想再看' }, { deliveredState: 'uncertain', feedback: '已接话' },
    { deliveredState: 'failed' }, { deliveredState: 'queued' },
  ]
  const history = {
    today: { count: 6, deliveries: 6, replied: 3 },
    summary: { total: 9, acked: 6, failed: 2, pending: 1, outboundReady: true },
    items: entries.map((entry, i) => ({
      eventId: String(i), contentPreview: '话题 ' + i, shareKind: i === 1 ? 'life' : 'discovery',
      deliveredState: 'acked', sentAt, channel: 'qq', ...entry,
    })),
  }
  const watch = [{ queueId: '1', platform: 'web', url: 'https://bilibili.com.external.invalid/abc', resolvedTitle: '公开网页' }]
  const { calls, errors, monitor } = await open(page, { history, watch })
  await button(monitor, '分享记录').click()
  const rows = page.locator('.dshc-share-item')
  await expect(rows).toHaveCount(9)
  await expect(rows.first()).toContainText(/已送达.*已接话.*01:30/)
  await expect(rows.nth(2).getByText('已送达', { exact: true })).toHaveCount(1)
  await expect(rows.nth(3)).toContainText('未记录反馈')
  await expect(rows.nth(3)).not.toContainText('已接话')
  await expect(rows.nth(6)).toContainText('待核对')
  await expect(rows.nth(6)).not.toContainText('已接话')
  await expect(page.locator('.dshc-life-hub')).not.toContainText(/24 小时|等待回响|external.invalid/)
  await expect(page.locator('.dshc-watch-item a')).toHaveCount(0)
  await expect(page.locator('.dshc-watch-item')).toContainText('公开网页')
  const filter = page.getByLabel('按话题反馈筛选')
  await filter.selectOption('已搁置')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('话题 1')
  await page.screenshot({ path: info.outputPath('feedback.png'), animations: 'disabled' })
  await button(page, '待发或异常 (3)').click()
  await expect(rows).toHaveCount(3)
  await expect(rows.locator('.dshc-share-feedback')).toHaveCount(0)
  await filter.selectOption('稍后再看')
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('话题 4')
  await filter.selectOption('')
  await page.setViewportSize({ width: 320, height: 740 })
  await checkWidth(page, '.dshc-life-hub, .dshc-watch-card, .dshc-hub-filters, .dshc-share-feed, .dshc-share-item, .dshc-share-item *')
  await expect(page.locator('.dshc-watch-form__row')).toHaveCSS('grid-template-columns', /^[.\d]+px$/)
  expect(calls).toEqual([['GET', 'capabilities/get', null], ['GET', 'sharing/history?limit=60', null], ['GET', 'sharing/watch-queue', null]])
  expect(errors).toEqual([])
})
