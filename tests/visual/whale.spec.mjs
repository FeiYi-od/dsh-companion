import { test, expect } from '@playwright/test'
import { buildSync } from 'esbuild'
const source=`
import {createRoot} from 'react-dom/client'
import {InteractiveWhaleBackdrop} from './client/design-system/components/InteractiveWhaleBackdrop.tsx'
import {OverviewPage} from './client/pages/overview/OverviewPage.tsx'
import {DESIGN_SYSTEM_CSS} from './client/design-system/styles.generated.ts'
const style=document.createElement('style')
style.textContent=DESIGN_SYSTEM_CSS
document.head.appendChild(style)
const api={stats:async()=>({total:79})}
const panelApi={lifeCalendar:async()=>({blocks:[],body:{mood:'calm',energy:82},now:{dateKey:'2026-12-13',placeName:'书房',activity:'读一本新小说'}})}
createRoot(document.getElementById('fixture')).render(
<div className="dshc-root dshc-shell" data-dshc-theme="light" data-dshc-glass="full" data-dshc-preset="cobaltLace" style={{height:'100vh'}}>
<div className="dshc-ambient"><span className="dshc-ambient__blob dshc-ambient__blob--1"/></div>
<InteractiveWhaleBackdrop/>
<div className="dshc-content"><div className="dshc-shell__frame"><div className="dshc-grow dshc-stack dshc-shell__body">
<header className="dshc-shell__header dshc-overview-header"><h1>今日概览</h1></header>
<OverviewPage api={api} panelApi={panelApi} onNavigate={()=>{}} />
</div></div></div></div>)
`
const js=buildSync({stdin:{contents:source,resolveDir:process.cwd(),loader:'tsx'},jsx:'automatic',bundle:true,write:false}).outputFiles[0].text
test.beforeEach(async ({page}) => {
  await page.setViewportSize({ width: 390, height: 680 })
  await page.setContent('<body style="margin:0"><div id="fixture"></div></body>')
  await page.evaluate(js)
})

test('whale swims one continuous lap, pauses in background and returns to the hero', async ({ page }) => {
  const stage = page.locator('.dshc-whale-stage')
  await expect(stage).toHaveAttribute('data-crystal', 'true')
  await page.locator('.dshc-overview__whale').click({ position: { x: 40, y: 30 } })
  await expect(stage).toHaveAttribute('data-swimming', 'true')
  const route = page.locator('.dshc-whale__route')
  const hide = hidden => page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { value, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  await hide(true)
  const paused = await route.evaluate(el => el.style.transform)
  await page.waitForTimeout(180)
  expect(await route.evaluate(el => el.style.transform)).toEqual(paused)
  await hide(false)
  const fps = await page.evaluate(() => new Promise(resolve => {
    const start = performance.now()
    let frames = 0
    function count(now) {
      frames++
      if (document.querySelector('.dshc-whale-stage').dataset.swimming === 'true') requestAnimationFrame(count)
      else resolve({ fps: frames * 1000 / (now - start), duration: now - start })
    }
    requestAnimationFrame(count)
  }))
  console.log('Full lap', fps)
  expect(fps.duration).toBeGreaterThan(10500)
  await expect(stage).toHaveAttribute('data-swimming', 'false')
  await expect(stage.locator('button')).toHaveAttribute('tabindex','-1')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('reduced motion retains a static whale', async ({page}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const stage = page.locator('.dshc-whale-stage')
  await expect(stage).toHaveAttribute('data-berth', 'false')
  await page.locator('.dshc-overview__whale').click({ position: { x: 40, y: 30 } })
  await expect(stage).toHaveAttribute('data-swimming', 'false')
  await expect(stage.locator('canvas')).toBeHidden()
  await page.locator('.dshc-overview__whale').press('ArrowUp')
  await expect(stage).not.toHaveAttribute('data-gesture','spout')
})
