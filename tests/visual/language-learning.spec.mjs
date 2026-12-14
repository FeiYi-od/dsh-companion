import { expect, test } from '@playwright/test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

test.beforeEach(async ({ page }) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { CapabilitiesPage } from './client/pages/capabilities/CapabilitiesPage.tsx'
        import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
        const css = document.createElement('style')
        css.textContent = DESIGN_SYSTEM_CSS
        document.head.appendChild(css)
        window.calls = 0
        const state = Object.fromEntries(['mergeReplies','qqTyping','proactiveShare','lifeStudy','lifeEvents','webRead','onlineStudy','languageLearning']
          .map(k => [k, { enabled: k !== 'languageLearning', available: true }]))
        const data = {
          settings: { groups: { owner: true, people: true, books: true, screen: true }, intensity: 2, speed: 2 },
          inclination: '偏克制 · 注重细节', bans: 0,
          sources: ['主人交流','雾港来信','风筝街','一部标题比较长的小说正在连载中需要折行'].map((label,i) => ({
            id: String(i), label, index: 92 - i * 21, days: 17 - i * 3, kind: i === 0 ? 'owner' : 'book',
            status: ['growing','steady','fading','steady'][i], lastAt: Date.now(),
            trend: [18,28,35,48,60,71,92],
            habits: [{id:'a',mode:'speech',label:'用短句直接接话'},{id:'b',mode:'writing',label:'写作时适当留白'}],
          })),
        }
        const api = {
          quickCapabilities: async () => state,
          saveQuickCapability: async ({key,enabled}) => { state[key].enabled=enabled;return {...state} },
          inspectRuntime: async () => ({}),
          languageMonitor: async () => {
            window.calls++
            if (window.delayRead) await new Promise(resolve=>window.resolveRead=resolve)
            return data
          },
          languageChange: async action => {
            if(action.action==='group') data.settings.groups[action.group]=action.enabled
            return {...data}
          },
        }
        createRoot(document.getElementById('fixture')).render(<CapabilitiesPage api={api} onNavigate={()=>{}} />)
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
  })
  await page.setContent('<main class="dshc-root" data-dshc-glass="full" style="padding: 12px"><div id="fixture"></div></main>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
})

for (const width of [375, 1180]) test('语言面板 ' + width + 'px · 开关、三种外观、详情和设置', async ({ page }, info) => {
  await page.setViewportSize({ width, height: 1024 })
  const toggle = page.getByRole('switch', { name: '语言自我学习' })
  const panel = page.getByRole('region', { name: '语言影响' })
  await expect(toggle).toBeVisible()
  await expect(panel).toHaveCount(0)
  expect(await page.evaluate(() => window.calls)).toBe(0)
  await toggle.click()
  await expect(panel.getByRole('listitem')).toHaveCount(3)
  await expect(panel.getByText('写作时适当留白')).toHaveCount(0)
  await panel.screenshot({ path: info.outputPath('summary.png') })
  await panel.getByText(/查看全部/).click()
  await panel.getByRole('button', { name: '主人交流详情' }).click()
  await expect(panel.getByText(/写作时适当留白/)).toBeVisible()
  await panel.getByRole('button', { name: '学习设置' }).click()
  const group = panel.getByRole('switch', { name: '动漫与影视' })
  await group.click()
  await expect(group).not.toBeChecked()
  for (const mode of ['full', 'reduced', 'solid']) {
    await page.locator('main').evaluate((el, value) => el.dataset.dshcGlass=value, mode)
    expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBeTruthy()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy()
  }
  await toggle.click()
  await expect(panel).toHaveCount(0)
  await expect(page.getByRole('heading', { name: '运行自检' })).toBeVisible()
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  expect(await page.evaluate(() => window.calls)).toBe(1)
})

test('关闭期间迟到的查询结果无法恢复监控面板', async ({ page }) => {
  const toggle = page.getByRole('switch', { name: '语言自我学习' })
  await page.evaluate(() => window.delayRead = true)
  await toggle.click()
  await expect(page.getByText('正在读取语言影响…')).toBeVisible()
  await toggle.click()
  await page.evaluate(() => window.resolveRead())
  await expect(page.locator('.dshc-language')).toHaveCount(0)
})

test('连续消息合并回复可在通用设置切换', async ({page}) => {
  const control=page.getByRole('switch',{name:'连续消息合并回复'})
  await expect(control).toBeChecked()
  await control.click()
  await expect(control).not.toBeChecked()
  await control.click()
  await expect(control).toBeChecked()
})
