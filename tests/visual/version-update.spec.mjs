import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

test('version check, verified update, reconnect, current and one-click server installation', async ({page}) => {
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
          { id: 'five', name: '缺少配置', installed:true, configured:false, installedVersion:'1.0.1' },
        ].map(p => ({ ...p, version: '1.0.1', sha256:'a'.repeat(64), installable:true }))
        let steps = 0
        const current = { id:'three',enabled:true, timestamp:Date.now() }
        window.installs = []
        window.fetch = async (url, opts) => {
          const reply = data => Response.json({data})
          if (String(url).endsWith('/plugins/installation')) {
            if (!steps) return reply({pending:false,phase:'idle',enabled:true})
            if (steps++===1) throw Error('restarting')
            plugins[2].installed = true
            plugins[2].installedVersion = '1.0.1'
            plugins[2].configured = true
            plugins[2].running = true
            return reply({...current,pending:false,phase:'installed',message:'安装完成'})
          }
          if (String(url).endsWith('/plugins/install')) {
            window.installs.push({method:opts.method,body:JSON.parse(opts.body)})
            steps=1
            return reply({...current,pending:true,phase:'queued',message:'已提交'})
          }
          if (String(url).includes('/plugins/download')) throw Error('unexpected archive download')
          return reply({ items: [], plugins, source:{owner:'example',repo:'channels',branch:'main'} })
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
  const cards=page.locator('.dshc-plugin-card')
  await expect(page.getByRole('button',{name:'一键升级'})).toBeEnabled()
  await expect(page.getByRole('button',{name:'修复接入'})).toBeEnabled()
  await expect(page.getByText(/另存副本|一键下载/)).toHaveCount(0)
  let downloads=0
  page.on('download',()=>{ downloads++ })
  await cards.nth(2).getByRole('button',{name:'一键安装'}).click()
  await expect(cards.nth(3).getByRole('button')).toBeDisabled()
  await expect(page.getByText(/等待宿主重连/)).toBeVisible()
  await expect(page.getByText('安装完成')).toBeVisible()
  await expect(cards.nth(2).getByRole('button',{name:'已安装'})).toBeDisabled()
  await expect(cards.nth(2).getByText('运行中')).toBeVisible()
  expect(await page.evaluate(()=>window.installs)).toEqual([{method:'POST',body:{id:'three',version:'1.0.1',sha256:'a'.repeat(64)}}])
  expect(downloads).toBe(0)
})
