import { expect, test } from '@playwright/test'
import { adaptivePanel } from './harness/adaptive-panel.mjs'

test.use({ offline: true, timezoneId: 'Asia/Shanghai' })
const button = (page, name) => page.getByRole('button', { name, exact: true })
const empty = () => ({
  ok: true, settings: { recognition: true, search: false, review: true, topics: true },
  refs: [], reviews: [], topics: [],
})
let js
test.beforeAll(async () => { js = await adaptivePanel() })

// 使用真实导航和 HTTP transport。所有请求都在浏览器内拦截，不依赖本地宿主。
async function open(page, respond, mobile = false) {
  const requests = [], external = [], portraits = [], errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.origin !== 'https://panel.invalid') {
      external.push(url.href)
      return route.abort()
    }
    if (url.pathname === '/') return route.fulfill({
      contentType: 'text/html', headers: { 'set-cookie': 'dsh_panel_csrf=test-token; Path=/' },
      body: '<body style="margin:0"><main style="height:100vh"></main></body>',
    })
    if (request.resourceType() === 'image') {
      portraits.push(url.pathname + url.search)
      return route.fulfill({ contentType: 'image/png',
        body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64') })
    }
    if (url.pathname === '/dsh-companion/companion/growth') {
      expect(request.method()).toBe('POST')
      expect(request.headers()['x-dsh-csrf']).toBe('test-token')
      expect(request.postDataBuffer().length).toBeLessThanOrEqual(256 * 1024)
      const body = request.postDataJSON()
      requests.push(body)
      return route.fulfill({ json: await respond(body, requests.length) })
    }
    const data = url.pathname.includes('/appearance/')
      ? { preset: 'cobaltLace', mode: 'light', glass: 'full' }
      : { items: [], total: 0 }
    return route.fulfill({ json: { data } })
  })
  if (mobile) await page.setViewportSize({ width: 320, height: 740 })
  await page.goto('https://panel.invalid/')
  await page.addScriptTag({ content: js })
  if (mobile) await page.getByLabel('切换页面').selectOption('growth')
  else {
    await button(page, '角色').click()
    await button(page, '陪伴成长').click()
  }
  await expect(page.getByRole('heading', { level: 1, name: '陪伴成长' })).toBeVisible()
  return { requests, external, portraits, errors }
}

test('窄屏从读取失败恢复，空库不填充数据，设置只提交修改项', async ({ page }, info) => {
  const view = empty()
  const { requests, external, errors } = await open(page, ({ action, ...patch }, n) => {
    if (n === 1) return { data: { ok: false, reason: '服务尚未就绪' } }
    if (action === 'settings') Object.assign(view.settings, patch)
    return view
  }, true)
  await expect(page.getByRole('alert')).toContainText('服务尚未就绪')
  await expect(page.getByRole('switch')).toHaveCount(0)
  await button(page, '重新读取').click()
  await expect(page.locator('.dshc-growth-empty')).toHaveCount(3)
  await expect(page.locator('.dshc-growth li, .dshc-growth img')).toHaveCount(0)
  await expect(page.getByText(/不向搜索引擎发送图片/)).toBeVisible()
  for (const [key, name] of Object.entries({ search: '联网查找', recognition: '形象识别', review: '每日复盘', topics: '话题跟进' })) {
    const toggle = page.getByRole('switch', { name })
    const next = !view.settings[key]
    await toggle.click()
    await expect(toggle).toBeChecked({ checked: next })
    expect(requests.at(-1)).toEqual({ action: 'settings', [key]: next })
  }
  await button(page, '说明').click()
  await expect(page.getByRole('dialog')).toContainText('不向搜索引擎发送图片')
  await page.keyboard.press('Escape')
  await button(page, '添加形象').click()
  await expect(page.getByRole('form')).toBeVisible()
  await checkWidth(page)
  await page.screenshot({ path: info.outputPath('mobile.png') })
  expect(external).toEqual([])
  expect(errors).toEqual([])
})

async function checkWidth(page) {
  expect(await page.locator('.dshc-growth, .dshc-growth *').evaluateAll(nodes =>
    nodes.filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className))).toEqual([])
}

test('形象仅在保存时提交压缩 JPEG，可重试和确认移除，内置形象只读', async ({ page }, info) => {
  const view = empty()
  view.refs.push({ id: 'builtin', self: true, builtin: true, name: '角色', variant: '原版', image: 'https://external.invalid/a.jpg' })
  const { requests, external, errors } = await open(page, ({ action, ...args }, n) => {
    if (action === 'addRef') {
      if (n === 2) return { data: { ok: false, reason: '保存失败' } }
      view.refs.push({ ...args, id: 'new', builtin: false })
    }
    if (action === 'removeRef') view.refs = view.refs.filter(item => item.id !== args.id)
    return { data: view }
  })
  await expect(page.getByText('她自己 · 内置')).toBeVisible()
  await expect(button(page, '移除 角色 原版')).toHaveCount(0)
  await button(page, '添加形象').click()
  await page.getByLabel('形象归属').selectOption('friend')
  await page.getByLabel('名字').fill(' 朋友 ')
  await page.getByRole('textbox', { name: '版本' }).fill(' 新装 ')
  const input = page.locator('.dshc-growth-form input[type=file]')
  const file = { name: 'private.png', mimeType: 'image/png', buffer: Buffer.from('<svg/>') }
  await input.setInputFiles(file)
  await expect(page.getByRole('alert')).toContainText('JPEG')
  await expect(button(page, '保存形象')).toBeDisabled()
  const png = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 1100
    canvas.height = 800
    const ctx = canvas.getContext('2d')
    const pixels = ctx.createImageData(canvas.width, canvas.height)
    for (let i = 0; i < pixels.data.length; i += 65536) crypto.getRandomValues(pixels.data.subarray(i, i + 65536))
    ctx.putImageData(pixels, 0, 0)
    return canvas.toDataURL().split(',')[1]
  })
  await input.setInputFiles({ ...file, buffer: Buffer.from(png, 'base64') })
  await expect(button(page, '保存形象')).toBeEnabled()
  await page.screenshot({ path: info.outputPath('upload.png') })
  await page.setViewportSize({ width: 320, height: 740 })
  await checkWidth(page)
  expect(requests).toEqual([{ action: 'view' }])
  await button(page, '保存形象').click()
  await expect(page.getByRole('alert')).toContainText('保存失败')
  await button(page, '保存形象').click()
  await expect(button(page, '移除 朋友 新装')).toBeVisible()
  const { image, ...fields } = requests[2]
  expect(fields).toEqual({ action: 'addRef', self: false, name: '朋友', variant: '新装' })
  expect(image.startsWith('data:image/jpeg;base64,/9j/')).toBe(true)
  await expect.poll(() => page.locator('.dshc-growth-refs img').evaluate(img => img.naturalWidth)).toBeGreaterThan(0)
  await button(page, '移除 朋友 新装').click()
  await checkWidth(page)
  expect(requests).toHaveLength(3)
  await button(page, '确认移除').click()
  await expect(page.locator('.dshc-growth-refs li')).toHaveCount(1)
  expect(requests.at(-1)).toEqual({ action: 'removeRef', id: 'new' })
  expect(external).toEqual([])
  expect(errors).toEqual([])
})

test('同一角色可保留不同版本，加载和刷新均不向搜索引擎发图', async ({ page }) => {
  const view = empty()
  view.settings.search = true
  const original = { id: 'default', self: true, builtin: true, name: '本人', variant: '初始', image: '' }
  view.refs.push(original)
  const { requests, external } = await open(page, ({ action, ...args }) => {
    if (action === 'addRef') view.refs.push({ ...args, id: 'another', builtin: false })
    return { ok: true, value: view }
  })
  await button(page, '为 本人 添加版本').click()
  await expect(page.getByLabel('名字')).toHaveValue(original.name)
  await page.getByRole('textbox', { name: '版本' }).fill('夏装')
  await page.getByLabel('形象特征').fill(' 蓝发、鳍耳，蓝发 ')
  await page.getByLabel('关系').fill('本人')
  await page.getByLabel('作者').fill('绘师')
  await page.getByLabel('画风').fill('水彩')
  const png = await page.evaluate(() => document.createElement('canvas').toDataURL().split(',')[1])
  await page.locator('.dshc-growth-form input[type=file]').setInputFiles({
    name: 'self.png', mimeType: 'image/png', buffer: Buffer.from(png, 'base64'),
  })
  await button(page, '保存形象').click()
  await expect(page.locator('.dshc-growth-refs li')).toHaveCount(2)
  await button(page, '刷新').click()
  await expect(button(page, '刷新')).toBeEnabled()
  expect(requests[1]).toMatchObject({ self: true, action: 'addRef', variant: '夏装', name: original.name,
    features: ['蓝发', '鳍耳'], relation: '本人', author: '绘师', style: '水彩' })
  await expect(page.getByRole('region', { name: '本人的形象' })).toContainText('2 个版本')
  expect(requests[2]).toEqual({ action: 'view' })
  expect(external).toEqual([])
})

test('候选与同名人物隔离，核对后归档，纠错和撤回均只操作选中的版本', async ({ page }, info) => {
  const view = empty()
  const local = '/dsh-companion/companion/portrait?id=likely'
  const base = { self: true, builtin: false, name: '小蓝', image: '', variant: '原版' }
  view.refs = [
    { ...base, id: 'builtin', builtin: true, image: 'https://external.invalid/a.png' },
    { ...base, id: 'other', self: false, status: 'confirmed', variant: '礼服', image: local },
    { ...base, id: 'likely', self: false, status: 'likely', variant: '日常', image: local,
      source: '参考图比对', features: ['蓝发', '鳍耳'], author: '画师', relation: '朋友', style: '素描' },
    { ...base, id: 'pending', name: '陌生角色', status: 'pending', image: '/dsh-companion/other/path',
      source: 'https://external.invalid/guess', features: ['长发'] },
    { ...base, id: 'svg', name: '未识别', status: 'pending', image: 'data:image/svg+xml,<svg/>' },
  ]
  const { requests, external, portraits, errors } = await open(page, ({ action, id, ...patch }, n) => {
    if (action === 'confirmRef') {
      if (n === 2) return { data: { ok: false, reason: '暂时无法确认' } }
      Object.assign(view.refs.find(r => r.id === id), patch, { status: 'confirmed' })
    }
    if (action === 'removeRef') view.refs = view.refs.filter(r => r.id !== id)
    return { data: view }
  })
  const library = page.getByRole('region', { name: '视觉档案' })
  const candidates = library.getByRole('region', { name: '形象候选' })
  const people = library.getByRole('region', { name: '小蓝的形象' })
  await expect(people).toHaveCount(2)
  await expect(people.first().getByRole('listitem')).toHaveCount(1)
  await expect(candidates.getByRole('listitem')).toHaveCount(3)
  await expect(candidates).toContainText('较可能')
  await expect(candidates).toContainText('待确认')
  await expect(candidates).toContainText('参考图比对')
  await expect(candidates).not.toContainText('external.invalid')
  await expect(library.locator('img')).toHaveCount(1)
  await expect(library.locator('a')).toHaveCount(0)
  await expect(button(page, '纠错 小蓝 原版')).toHaveCount(0)
  await button(page, '查看形象 小蓝 日常').click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await library.screenshot({ path: info.outputPath('profiles.png'), animations: 'disabled' })
  await button(page, '确认或纠错 小蓝 日常').click()
  const form = page.getByRole('form')
  await expect(form.locator('input[type=file]')).toHaveCount(0)
  await expect(form.getByLabel('形象特征')).toHaveValue('蓝发、鳍耳')
  await form.getByLabel('形象归属').selectOption('self')
  await form.getByLabel('版本').fill(' 便服 ')
  await form.getByLabel('形象特征').fill('蓝发，长尾、蓝发')
  await form.getByLabel('关系').fill('自身')
  await form.getByLabel('作者').fill(' 新画师 ')
  await form.getByLabel('画风').fill('水彩')
  await button(page, '确认归属').click()
  await expect(page.getByRole('alert')).toContainText('暂时无法确认')
  await expect(form.getByLabel('版本')).toHaveValue(' 便服 ')
  await page.setViewportSize({ width: 320, height: 780 })
  await checkWidth(page)
  await button(page, '确认归属').click()
  await expect(candidates.getByRole('listitem')).toHaveCount(2)
  await expect(people.first().getByRole('listitem')).toHaveCount(2)
  expect(requests[2]).toEqual({ action: 'confirmRef', id: 'likely', self: true, name: '小蓝', variant: '便服',
    features: ['蓝发', '长尾'], relation: '自身', author: '新画师', style: '水彩' })
  await button(page, '纠错 小蓝 便服').click()
  await form.getByLabel('名字').fill('小白')
  await form.getByLabel('形象归属').selectOption('friend')
  await form.getByLabel('形象特征').fill('')
  await form.getByLabel('作者').fill('')
  await button(page, '确认归属').click()
  await expect(button(page, '移除 小白 便服')).toBeVisible()
  expect(requests[3]).toEqual({ ...requests[2], self: false, name: '小白', features: [], author: '' })
  await button(page, '移除 小白 便服').click()
  await button(page, '取消').click()
  expect(requests).toHaveLength(4)
  await button(page, '移除 小白 便服').click()
  await button(page, '确认移除').click()
  await expect(library.getByRole('region', { name: '小白的形象' })).toHaveCount(0)
  expect(requests[4]).toEqual({ action: 'removeRef', id: 'likely' })
  await checkWidth(page)
  expect([...new Set(portraits)]).toEqual([local])
  expect(external).toEqual([])
  expect(errors).toEqual([])
})

test('刷新清理失效候选，支持直接移除未经确认的候选', async ({ page }) => {
  const view = empty()
  view.refs = ['甲', '乙'].map(id => ({ id, name: id, variant: '侧面', status: 'pending', image: '', self: false, builtin: false }))
  const { requests } = await open(page, ({ action, id }, n) => {
    if (n === 2) view.refs.shift()
    if (action === 'removeRef') view.refs = view.refs.filter(r => r.id !== id)
    return view
  }, true)
  await button(page, '确认或纠错 甲 侧面').click()
  await button(page, '刷新').click()
  await expect(page.getByRole('form')).toHaveCount(0)
  await button(page, '移除 乙 侧面').click()
  await button(page, '确认移除').click()
  await expect(page.locator('.dshc-growth-refs')).toHaveCount(0)
  expect(requests).toEqual([{ action: 'view' }, { action: 'view' }, { action: 'removeRef', id: '乙' }])
})

test('按日复盘、停用、完成与忽略均以回包为准，毫秒时间按本地显示', async ({ page }, info) => {
  const view = empty()
  view.reviews = [
    { day: '2026-12-18', active: false, source: 'rules', summary: '较早复盘', findings: [], guidance: [] },
    { day: '2026-12-19', active: true, source: 'model', summary: '当天摘要', findings: ['发现内容'], guidance: ['建议内容'] },
  ]
  const createdAt = Date.UTC(2026, 11, 19, 19, 45)
  view.topics = [
    { id: 'a', kind: 'promise', text: '承诺内容', status: 'open', createdAt, dueAt: createdAt + 3600000 },
    { id: 'b', kind: 'question', text: '提问内容', status: 'open', createdAt },
    { id: 'c', kind: 'followup', text: '已完成内容', status: 'done', createdAt },
    { id: 'd', kind: 'share', text: '已忽略内容', status: 'dismissed', createdAt },
  ]
  const { requests, errors } = await open(page, ({ action, id, day }) => {
    if (action === 'dismissReview') view.reviews.find(item => item.day === day).active = false
    if (id) view.topics.find(item => item.id === id).status = action === 'done' ? 'done' : 'dismissed'
    return { data: view }
  })
  const reviews = page.locator('.dshc-growth-review')
  await expect(reviews).toContainText('模型复盘 · 生效中')
  await expect(reviews).toContainText('发现内容')
  await expect(reviews).toContainText('建议内容')
  const topics = page.locator('.dshc-growth-topics li')
  await expect(topics).toHaveCount(2)
  await expect(topics.first()).toContainText(/记录于 .*03:45.*到期 .*04:45/)
  await page.screenshot({ path: info.outputPath('desktop.png') })
  await page.setViewportSize({ width: 320, height: 740 })
  await checkWidth(page)
  await page.getByLabel('复盘日期').selectOption('2026-12-18')
  await expect(reviews).toContainText('规则复盘 · 未生效')
  await expect(button(page, '停用这次复盘')).toHaveCount(0)
  await page.getByLabel('复盘日期').selectOption('2026-12-19')
  await button(page, '停用这次复盘').click()
  await expect(reviews).toContainText('模型复盘 · 未生效')
  await button(topics.first(), '完成').click()
  await expect(topics).toHaveCount(1)
  await button(topics.first(), '忽略').click()
  await expect(topics).toHaveCount(0)
  expect(requests).toEqual([{ action: 'view' }, { action: 'dismissReview', day: '2026-12-19' },
    { action: 'done', id: 'a' }, { action: 'dismiss', id: 'b' }])
  expect(errors).toEqual([])
})
