import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

test('version check, verified update, reconnect, current and channel download states', async ({page}) => {
  const bundle = await build({
    stdin: {
      resolveDir: process.cwd(), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client'
        import { VersionCheck } from './client/pages/overview/VersionCheck.tsx'
        import { PlatformsPage } from './client/pages/platforms/PlatformsPage.tsx'
        import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
        const style = document.createElement('style')
        style.textContent = DESIGN_SYSTEM_CSS
        document.head.appendChild(style)
        let applied = false
        const latest = '0.1.0-m110'
        const read = async () => applied
          ? { current: latest, latest, phase: 'current', canApply: false }
          : { current: '0.1.0-m99', latest, phase: 'ready', canApply: true }
        const apply = async v => {
          applied = v === latest
          return { current: '0.1.0-m99', latest, phase: 'applying', canApply: false }
        }
        const plugins = [
          { id: 'one', name: '已装通道', installed: true, installedVersion: '1.0.1' },
          { id: 'two', name: '可升级通道', installed: true, installedVersion: '0.9.8' },
          { id: 'three', name: '缓存通道', downloaded: true },
          { id: 'four', name: '新通道' },
        ].map(p => ({ ...p, version: '1.0.1' }))
        window.fetch = async url => {
          if (String(url).includes('/plugins/download')) return new Response(new Uint8Array([31,139]))
          return Response.json({data: { items: [], plugins, source:{ owner:'example', repo:'channels', branch:'main' } }})
        }
        createRoot(document.getElementById('fixture')).render(
          <div className="dshc-root" data-dshc-glass="full">
            <header className="dshc-shell__header dshc-overview-header"><VersionCheck visible read={read} apply={apply}/></header>
            <PlatformsPage transport={{kind:'http',csrfToken:()=> 'test'}}/>
          </div>)
      `,
    }, bundle: true, write: false, jsx: 'automatic',
  })
  await page.setViewportSize({width: 375,height: 820})
  await page.setContent('<div id="fixture"></div>')
  await page.addScriptTag({content: bundle.outputFiles[0].text})
  await page.getByRole('button',{name:'一键更新'}).click()
  await expect(page.getByText(/正在更新并重启服务/)).toBeVisible()
  await expect(page.getByText('已更新至最新版本')).toBeVisible()
  await expect(page.getByRole('button',{name:'一键更新'})).toHaveCount(0)
  await expect(page.locator('.dshc-plugin-card').nth(0).getByRole('button')).toBeDisabled()
  await expect(page.getByRole('button',{name:'下载新版'})).toBeEnabled()
  await expect(page.getByText('另存副本')).toHaveCount(1)
  await page.getByRole('button',{name:/一键下载/}).click()
  await expect(page.getByText('另存副本')).toHaveCount(2)
  await expect(page.getByRole('button',{name:/一键下载/})).toHaveCount(0)
})
