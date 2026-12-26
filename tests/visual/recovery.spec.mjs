import { expect, test } from '@playwright/test'
import { adaptivePanel } from './harness/adaptive-panel.mjs'

test.use({ offline: true, timezoneId: 'Asia/Shanghai' })
const at = Date.UTC(2026, 11, 26, 7, 35)
const alertPath = '/dsh-companion/platforms/alerts'
const base = () => ({
  config: { autoReconnectFirst: true, enabled: false, telegramConfigured: true,
    telegramChatId: 'secret-chat-id', telegramTokenMask: 'secret-token', webhookConfigured: true,
    webhookUrlMask: 'https://secret-hook.invalid/.../****' },
  platforms: [{ platform: 'qq', everConnected: true, lastState: 'connected' },
    { platform: 'wechat', everConnected: true, lastState: 'unconfigured', lastReason: 'secret-host-error' }],
  events: [{ id: 'secret-key', at: new Date(at).toISOString(), platform: 'qq', kind: 'alert-failed', summary: 'secret-details' }],
})
const signal = (service, feature, state, time = at) => ({ service, feature, state, at: time })
const event = { service: 'wechat', feature: 'login', action: 'manual', phase: 'paused', kind: 'auth', at }
const incident = {
  ...event, firstAt: at - 600000, attempts: 2, recurrences: 3, history: [
    { ...event, action: 'retry', phase: 'retrying', at: at - 600000 },
    { ...event, action: 'notify', phase: 'waiting', at: at - 300000 },
  ],
}
const snapshot = () => ({
  ...base(),
  recovery: {
    signals: [signal('qq', 'login', 'ok'), signal('qq', 'receive', 'ok', at - 60000),
      signal('qq', 'send', 'failed'), signal('qq', 'send', 'ok', at - 60000),
      signal('qq', 'receipt', 'pending'), signal('wechat', 'login', 'failed'),
      signal('bilibili', 'browse', 'ok'), signal('model', 'model', 'unknown'),
      signal('sandbox', 'sandbox', 'failed'), signal('secret-person', 'login', 'ok')],
    incidents: [
      incident,
      { ...incident, service: 'qq', feature: 'send', action: 'reconnect', phase: 'waiting', kind: 'network',
        nextAt: at + 300000, history: [] },
      { ...incident, service: 'model', feature: 'model', kind: 'model', action: 'fallback', phase: 'recovered',
        nextAt: at + 300000, history: [] },
    ],
    open: 2, resolved: 1, legacyOpen: 2,
    legacy: [{ module: 'clock', code: 'CLOCK_DRIFT', count: 4, at },
      { module: 'secret-module', code: 'https://secret.invalid', count: 1, at }],
  },
})
const button = (page, name) => page.getByRole('button', { name, exact: true })
const section = (page, name) => page.getByRole('region', { name, exact: true })
let js
test.beforeAll(async () => { js = await adaptivePanel() })

async function open(page, respond, mobile = false) {
  const calls = [], external = [], errors = []
  page.on('pageerror', err => errors.push(err.message))
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== 'https://panel.invalid') {
      external.push(url.origin)
      return route.abort()
    }
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html', headers: { 'set-cookie': 'dsh_panel_csrf=offline; Path=/' },
      body: '<body style="margin:0"><main style="height:100vh"></main></body>',
    })
    if (url.pathname.startsWith(alertPath)) {
      const path = url.pathname.slice(alertPath.length)
      const body = request.method() === 'POST' ? request.postDataJSON() : null
      calls.push({ path, method: request.method(), body })
      if (path && path !== '/save') return route.abort()
      const data = respond(body, calls.length)
      return data ? route.fulfill({ json: { data } }) : route.fulfill({ status: 403, json: { error: { message: 'secret-error' } } })
    }
    if (url.pathname.endsWith('/platforms/plugins/catalog')) {
      return route.fulfill({ json: { data: { plugins: [], source: { owner: 'offline', repo: 'sample', branch: 'main' } } } })
    }
    const data = url.pathname.includes('/appearance/')
      ? { preset: 'cobaltLace', mode: mobile ? 'dark' : 'light', glass: 'full' }
      : { items: [], total: 0 }
    return route.fulfill({ json: { data } })
  })
  if (mobile) await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('https://panel.invalid/')
  await page.addScriptTag({ content: js })
  if (mobile) await page.getByLabel('切换页面').selectOption('connection-alerts')
  else {
    await button(page, '连接').click()
    await button(page, '掉线提醒').click()
  }
  await expect(section(page, '连接守护总览')).toBeVisible()
  return { calls, errors, external }
}

async function fits(page) {
  expect(await page.locator('.dshc-ca-page, .dshc-ca-page *').evaluateAll(elements =>
    elements.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1 && !el.closest('thead'))
      .map(el => el.tagName + '.' + el.className))).toEqual([])
}

test('各功能独立按最新时间展示，模型和沙箱分列，故障历史与遗留记录不混入平台', async ({ page }, info) => {
  const { calls, errors, external } = await open(page, snapshot)
  const matrix = section(page, '平台健康矩阵')
  const rows = matrix.locator('tbody tr')
  await expect(rows).toHaveCount(3)
  const qq = rows.filter({ hasText: 'QQ' })
  await expect(qq.locator('td .dshc-ca-signal > span')).toHaveText(['正常', '正常', '失败', '待确认', '未知'])
  await expect(qq.locator('time')).toHaveCount(4)
  await expect(qq.locator('time').nth(1)).toHaveAttribute('title', '2026-12-26 15:34:00')
  await expect(matrix).not.toContainText(/模型|沙箱/)
  await expect(section(page, '模型与沙箱')).toContainText(/模型调用.*未知.*沙箱运行.*失败/)
  const records = section(page, '故障与恢复')
  await expect(records).toContainText('未恢复 2 · 已恢复 1')
  const login = records.getByRole('article').filter({ hasText: '微信' })
  for (const term of ['已暂停', '影响登录', '复发 3 次', '已尝试 2 次', '15:25', '人工处理', '未安排', '手动重新登录']) {
    await expect(login).toContainText(term)
  }
  await expect(records.getByRole('article').filter({ hasText: 'QQ' })).toContainText(/重连.*15:35.*下次安排.*15:40/)
  await page.screenshot({ path: info.outputPath('recovery-desktop.png'), animations: 'disabled' })
  await login.locator('summary').click()
  await expect(login.getByRole('listitem').first()).toContainText('通知主人 · 等待中')
  await expect(login.getByRole('listitem').last()).toContainText('重试 · 重试中')
  await records.getByText('近期已恢复（1）').click()
  const resolved = records.getByRole('article').filter({ hasText: '模型' })
  await expect(resolved).toContainText('切换备用模型')
  await expect(resolved).not.toContainText('下次安排')
  await records.getByText('历史遗留（2）').click()
  await expect(records).toContainText('时钟 · 时钟偏移 · 4 次')
  await expect(records).toContainText('其他模块 · 历史异常')
  expect(await page.locator('.dshc-ca-page').innerHTML()).not.toContain('secret-')
  await expect(page.getByLabel('Telegram Chat ID', { exact: true })).toHaveValue('')
  await fits(page)
  expect(calls).toEqual([{ path: '', method: 'GET', body: null }])
  expect(external).toEqual([])
  expect(errors).toEqual([])
})

test('窄屏重连开关只改后台恢复，保留实测状态，权限失效清空，空快照不声称正常', async ({ page }, info) => {
  const data = snapshot()
  const { calls, errors, external } = await open(page, (body, n) => {
    if (body) {
      Object.assign(data.config, body)
      return { config: data.config }
    }
    if (n === 4) return null
    return n > 4 ? { ...base(), platforms: [], recovery: { incidents: [], signals: [], open: 0, resolved: 0, legacyOpen: 0 } } : data
  }, true)
  const hero = section(page, '连接守护总览')
  const faults = section(page, '故障与恢复')
  await page.setViewportSize({ width: 320, height: 1000 })
  await hero.screenshot({ path: info.outputPath('recovery-mobile.png'), animations: 'disabled' })
  await page.setViewportSize({ width: 320, height: 740 })
  await faults.locator('summary').first().click()
  await faults.screenshot({ path: info.outputPath('faults-mobile.png'), animations: 'disabled' })
  await fits(page)
  const toggle = page.getByRole('switch', { name: '自动重连开关' })
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(section(page, '核心策略开关')).toContainText('低风险')
  await expect(hero).toContainText('待确认')
  expect(calls[1]).toEqual({ path: '/save', method: 'POST', body: { autoReconnectFirst: false } })
  await button(page, '刷新状态').click()
  await expect(faults).toHaveCount(0)
  await expect(hero).toHaveCount(0)
  await button(page, '重新读取').click()
  await expect(hero).toContainText('暂无平台功能记录')
  await expect(faults).toContainText('暂无未恢复的故障记录')
  await expect(faults).toContainText('历史遗留 0 项')
  await expect(page.locator('.dshc-ca-page')).not.toContainText(/运行平稳|secret-error/)
  expect(calls.map(row => row.method)).toEqual(['GET', 'POST', 'GET', 'GET', 'GET'])
  expect(external).toEqual([])
  expect(errors).toEqual([])
})

test('旧宿主没有恢复字段时保留原入口，未配置不计作掉线', async ({ page }) => {
  const { calls, errors } = await open(page, base)
  await expect(section(page, '平台健康矩阵')).toHaveCount(0)
  await expect(section(page, '故障与恢复')).toHaveCount(0)
  await expect(page.locator('.dshc-ca-stat').filter({ hasText: '异常掉线' })).toContainText('0')
  await expect(page.locator('.dshc-ca-radar')).toContainText('未知')
  await expect(section(page, '外部推送通道接入')).toBeVisible()
  await button(page, '说明').click()
  await expect(page.getByRole('dialog')).toContainText('只控制后台恢复')
  expect(calls).toHaveLength(1)
  expect(errors).toEqual([])
})
