import { test, expect } from '@playwright/test'
import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'

// Mount the real page with an isolated API. No model calls, credentials or host service.
test.beforeEach(async ({ page }) => {
  const bundle = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../../', import.meta.url)),
      loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { CreativeWorksPage } from './client/pages/life-creative/CreativeWorksPage.tsx'
        const job = {
          jobId: 'job1', projectId: 'p1', projectTitle: '夜航', mode: 'next',
          status: 'running', stage: 'preparing', tokenLimit: 24000, elapsedMs: 0,
          startedAt: new Date().toISOString(),
        }
        const overview = {
          items: [], settings: { perRunTokenLimit: 24000 },
          plans: [{ projectId: 'p1', title: '夜航', outline: [], completedChapters: 0, artifactKind: 'fiction' }],
        }
        let started = false
        let refreshes = 0
        window.saves = []
        window.jobPolls = 0
        window.overviews = 0
        const api = {
          async lifeCreativeJobs() {
            if (++window.jobPolls === 1) return { activeJobs: [job], recentJobs: [job] }
            return { activeJobs: [], recentJobs: [{ ...job, status: 'succeeded', stage: 'done' }] }
          },
          async lifeCreativeOverview() {
            window.overviews++
            if (!started) return overview
            if (++refreshes === 1) throw new Error('temporary failure')
            return { ...overview, recentJobs: [{ ...job, status: 'succeeded', stage: 'done' }] }
          },
          async runLifeCreative() {
            started = true
            return { ok: true, state: 'running', job }
          },
          async saveLifeCreativeSettings(perRunTokenLimit) {
            window.saves.push(perRunTokenLimit)
            return { perRunTokenLimit }
          },
        }
        createRoot(document.getElementById('fixture')).render(<CreativeWorksPage api={api} />)
      `,
    },
    bundle: true, write: false, jsx: 'automatic', platform: 'browser',
  })
  await page.setContent('<main id="fixture"></main>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
})

test('启动创作后第一次刷新失败仍显示运行中，并继续轮询至完成', async ({ page }) => {
  await page.getByRole('button', { name: '立即试写一期' }).click()
  const running = page.getByLabel('后台正在运行的创作任务')
  await expect(running).toBeVisible({ timeout: 2000 })
  await expect.poll(() => page.evaluate(() => window.jobPolls)).toBe(1)
  expect(await page.evaluate(() => window.overviews)).toBe(1)
  await expect(page.getByText(/已完成创作《夜航》/)).toBeVisible({ timeout: 9500 })
  expect(await page.evaluate(() => window.overviews)).toBe(3)
  await expect(running).toHaveCount(0)
})

test('创作预算拒绝小数，不截断或部分解析输入', async ({ page }) => {
  const input = page.getByLabel('自定义单次 Token 上限')
  const save = page.getByRole('button', { name: '保存上限' })
  await input.fill('4800.5')
  await save.click()
  await expect(page.getByText(/之间的整数/)).toBeVisible({ timeout: 2000 })
  await input.fill('4801')
  await save.click()
  await expect(page.getByText(/单次创作 Token 上限已更新/)).toBeVisible()
  expect(await page.evaluate(() => window.saves)).toEqual([4801])
})
