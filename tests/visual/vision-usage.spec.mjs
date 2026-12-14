import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

test('视频理解模型独立保存，保留图片和精细识图配置', async ({page}) => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { ModelSettingsPage } from './client/pages/ModelSettingsPage.tsx'
    import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
    document.head.appendChild(document.createElement('style')).textContent = DESIGN_SYSTEM_CSS
    const provider = 'example'
    const model = id => ({ provider, model:id })
    window.fetch = async (url,opts) => {
      const ok = data => Response.json({data})
      if(String(url).endsWith('/save')) return ok(window.saved=JSON.parse(opts.body))
      if(String(url).endsWith('/catalog')) return ok({providers:[{provider,name:provider,registered:true,
        models:['photo','movie','ocr'].map(id=>({id,name:id}))}]})
      return ok({configured:true,vision:model('photo'),visionDetail:model('ocr')})
    }
    createRoot(document.querySelector('#fixture')).render(<div className="dshc-root"><ModelSettingsPage/></div>)
  ` }, bundle:true,write:false,jsx:'automatic' })
  await page.route('http://fixture.test/', route => route.fulfill({contentType:'text/html',body:'<div id="fixture"></div>'}))
  await page.goto('http://fixture.test/')
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const video=page.locator('select').filter({has:page.locator('option',{hasText:'沿用原有文字和识图设置'})})
  await video.selectOption('example::movie')
  await page.getByRole('button',{name:'保存模型设置'}).click()
  await expect(page.getByText('配置已保存。')).toBeVisible()
  expect(await page.evaluate(()=>[window.saved.vision.model,window.saved.visionDetail.model,window.saved.video.model])).toEqual(['photo','ocr','movie'])
  await video.selectOption('')
  await page.getByRole('button',{name:'保存模型设置'}).click()
  await expect.poll(()=>page.evaluate(()=>Object.hasOwn(window.saved,'video'))).toBe(false)
})

for (const width of [375, 1190, 1536]) test('视觉配置和真实用量分开标示 ' + width, async ({ page }, info) => {
  const bundle = await build({ stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
    import { createRoot } from 'react-dom/client'
    import { TokenUsagePage } from './client/pages/token-usage/TokenUsagePage.tsx'
    import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
    document.head.appendChild(document.createElement('style')).textContent = DESIGN_SYSTEM_CSS
    const base = { provider:'opencode-go', calls:0, measuredCalls:0, inputTokens:0, outputTokens:0,
      totalTokens:0, cacheReadTokens:0, cacheWriteTokens:0, cacheKnownInputTokens:0,
      priceSource:'opencode-reference', estimatedUsd:null }
    window.fetch = async url => {
      const active = String(url).includes('days=7')
      return Response.json({data:{since:'2026-12-01',until:'2026-12-07',models:[
        { ...base,model:'hy4-preview',visionRoles:['vision'],imageInput:'skipped',rates:{input:.834,output:2.501,cacheRead:.042} },
        { ...base,model:'qwen3.8-flash',visionRoles:['visionDetail'],imageInput:'supported',rates:{input:.15,output:.47,cacheRead:.016,cacheWrite:.2},
          ...(active ? { calls:5,measuredCalls:5,inputTokens:600,outputTokens:400,totalTokens:1000,estimatedUsd:.000278 } : {}) },
      ]}})
    }
    createRoot(document.querySelector('#fixture')).render(<div className="dshc-root" data-dshc-glass="full"><TokenUsagePage transport={{kind:'http',csrfToken:()=> 'fixture'}}/></div>)
  ` }, bundle:true,write:false,jsx:'automatic' })
  await page.setViewportSize({width,height:1080})
  await page.setContent('<div id="fixture"></div>')
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  await expect(page.getByText('本期未调用').filter({visible:true})).toHaveCount(2)
  await expect(page.getByText(/宿主未声明图片输入/).filter({visible:true})).toBeVisible()
  await page.getByLabel('统计范围').selectOption('7')
  await expect(page.getByText(/1 \/ 1 个已调用模型/)).toBeVisible()
  await expect(page.getByText('本期未调用').filter({visible:true})).toHaveCount(1)
  await page.getByText(/查看参考单价/).click()
  await expect(page.getByText(/输出 \$2.501/)).toBeVisible()
  await expect(page.getByText(/写缓存 \$0.20/)).toBeVisible()
  const section=page.getByRole('region',{name:'模型用量'})
  expect(await section.evaluate(el=>Math.max(...[el,...el.querySelectorAll('.dshc-token-usage__table-wrap,.dshc-token-usage__card')].map(n=>n.scrollWidth-n.clientWidth)))).toBeLessThanOrEqual(2)
  await section.screenshot({path:info.outputPath('usage.png')})
})
