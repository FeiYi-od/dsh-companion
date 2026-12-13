import { test, expect } from '@playwright/test'
import { buildSync } from 'esbuild'

const js = buildSync({
  stdin: {
    loader: 'tsx', resolveDir: process.cwd(), contents: `
      import { createRoot } from 'react-dom/client'
      import { ProbePanel } from './client/panel.tsx'
      import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
      createRoot(document.getElementById('fixture')).render(<ProbePanel css={DESIGN_SYSTEM_CSS}/>)
    `,
  }, jsx: 'automatic', bundle: true, write: false,
}).outputFiles[0].text

async function mount(page, glass = 'full') {
  let refreshes = 0
  let saved = {preset:'cobaltLace',mode:'light',glass}
  const errors = []
  page.on('pageerror', e => errors.push(e.message))
  await page.route('**/*', async route => {
    const url = new URL(route.request().url())
    if (url.pathname === '/') return route.fulfill({contentType: 'text/html',
      body:'<body style="margin:0"><div style="height:100vh" id="fixture"></div></body>'})
    let data = { items: [], total: 79 }
    if (url.pathname.endsWith('/appearance/save')) saved = route.request().postDataJSON()
    if (url.pathname.includes('/appearance/')) data = saved
    if (url.pathname.endsWith('/life/calendar')) data = {
      now: { activity: '在窗边读书', dateKey: '2026-12-13', placeName: '书房' },
      body: { mood: '平静', energy: 82, sleepDebtMin: 0 },
      blocks: ['整理书架','在窗边读书','去公园散步','准备午餐','午间小憩'].map((title, i) => ({
        title, blockId: String(i), startIso: new Date(Date.UTC(2026,11,13,i+8)).toISOString(),
        endIso: new Date(Date.UTC(2026,11,13,i+9)).toISOString(),
      })),
    }
    if (url.pathname.endsWith('/version/status')) {
      if (url.searchParams.get('refresh') === '1') refreshes++
      data = {phase:'current', current:'0.1.0-m133', latest:'0.1.0-m133', canApply:false}
    }
    return route.fulfill({json:{data}})
  })
  await page.goto('http://panel.test/')
  await page.addScriptTag({content:js})
  await expect(page.locator('.dshc-overview-header')).toBeVisible()
  return { refreshes: () => refreshes, errors }
}

test('header checks for updates, migrates old glass choice and fits narrow screens', async ({page},info) => {
  const state = await mount(page, 'solid')
  const header = page.locator('.dshc-overview-header')
  await expect(header.locator('.dshc-toolbar button')).toHaveText(['完整玻璃','半透明'])
  await expect(header.getByText('半透明')).toHaveAttribute('aria-pressed','true')
  await header.getByText('完整玻璃').click()
  await expect(header.getByText('已更新至最新版本')).toBeVisible()
  await header.getByText('检查更新').click()
  await expect.poll(state.refreshes).toEqual(1)
  for (const width of [1360, 940, 390, 320]) {
    await page.setViewportSize({width,height:760})
    await expect(header.getByText('检查更新')).toBeInViewport()
    await expect.poll(() => header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await expect(header.getByText('半透明')).toBeInViewport()
    if ([1360,390].includes(width)) {
      await page.waitForTimeout(500)
      await page.screenshot({path:info.outputPath('overview-' + width + '.png')})
    }
  }
  const nav = page.locator('.dshc-shell__mobile-nav select')
  await nav.selectOption('appearance')
  await expect(page.getByText('实色',{exact:true})).toHaveCount(0)
  await expect(page.getByText('半透明',{exact:true})).toBeVisible()
  await nav.selectOption('capabilities')
  await expect(page.getByText('检查更新')).toHaveCount(0)
  expect(state.errors).toEqual([])
})

test('whale greets, follows, returns, spouts, rolls and leaves links interactive', async ({page},info) => {
  await page.setViewportSize({width:1360,height:760})
  const state = await mount(page)
  const stage = page.locator('.dshc-whale-stage')
  const whale = page.locator('.dshc-whale-berth')
  await expect(stage).toHaveAttribute('data-berth','true')
  await whale.hover()
  await expect(stage).toHaveAttribute('data-gesture','greet')
  const center = await whale.boundingBox()
  await page.mouse.down()
  await page.mouse.move(center.x - 260,center.y + 250,{steps:7})
  await expect(stage).toHaveAttribute('data-gesture','follow')
  await page.waitForTimeout(250)
  const body = await stage.locator('canvas').boundingBox()
  expect(body.x + body.width/2).toBeLessThan(center.x - 150)
  await page.mouse.up()
  await expect(stage).toHaveAttribute('data-gesture','return')
  await expect(stage).toHaveAttribute('data-gesture','idle')
  await expect(stage).toHaveAttribute('data-swimming','false')
  await whale.hover()
  await page.mouse.down()
  await expect(stage).toHaveAttribute('data-gesture','spout')
  await page.waitForTimeout(430)
  const top = await page.locator('.dshc-overview-header').evaluate(el => el.getBoundingClientRect().bottom)
  const droplets = await stage.locator('.dshc-whale-drop').evaluateAll(nodes =>
    nodes.filter(el => Number(el.style.opacity) > .2).map(el => el.getBoundingClientRect().top))
  expect(droplets.length).toBeGreaterThan(4)
  expect(Math.min(...droplets)).toBeGreaterThan(top)
  await page.screenshot({path:info.outputPath('spray.png')})
  await page.mouse.up()
  await expect(stage).toHaveAttribute('data-swimming','false')
  await expect(stage).toHaveAttribute('data-gesture','greet')
  await page.locator('.dshc-overview__whale').press('ArrowUp')
  await expect(stage).toHaveAttribute('data-gesture','spout')
  await whale.click()
  await expect(stage).toHaveAttribute('data-swimming','true')
  await whale.click()
  await expect(stage).toHaveAttribute('data-gesture','roll')
  await page.getByRole('button',{name:'查看日程'}).click()
  await expect(stage).toHaveAttribute('data-swimming','false')
  expect(state.errors).toEqual([])
})

test('touch long press does not launch an extra lap', async ({browser}) => {
  const page = await browser.newPage({hasTouch:true,viewport:{width:390,height:780}})
  try {
    await mount(page)
    const stage = page.locator('.dshc-whale-stage')
    await expect(stage).toHaveAttribute('data-berth','true')
    const whale = page.locator('.dshc-whale-berth')
    const r = await whale.boundingBox()
    const touch = await page.context().newCDPSession(page)
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x+r.width/2,y:r.y+r.height/2}]})
    await expect(stage).toHaveAttribute('data-gesture','spout')
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await page.waitForTimeout(300)
    await expect(stage).toHaveAttribute('data-swimming','false')
    await expect(stage).toHaveAttribute('data-gesture','idle')
    await touch.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:r.x+r.width/2,y:r.y+r.height/2}]})
    await touch.send('Input.dispatchTouchEvent',{type:'touchMove',touchPoints:[{x:145,y:345}]})
    await expect(stage).toHaveAttribute('data-gesture','follow')
    await touch.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]})
    await expect(stage).toHaveAttribute('data-gesture','return')
    await expect(stage).toHaveAttribute('data-gesture','idle')
    await whale.tap()
    await expect(stage).toHaveAttribute('data-swimming','true')
  } finally { await page.close() }
})
