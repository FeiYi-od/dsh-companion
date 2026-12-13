import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

test('four channel logins use separate tickets, wait for confirmation and stop after closing', async ({page}) => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { StrictMode } from 'react'
      import { PlatformsPage } from './client/pages/platforms/PlatformsPage.tsx'
      import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
      document.head.appendChild(document.createElement('style')).textContent = DESIGN_SYSTEM_CSS
      const image = document.createElement('canvas').toDataURL()
      const ids = ['douyin','wechat','zhihu','xiaoheihe']
      const calls = window.calls = []
      const replies = {}
      const state = {}
      window.fetch = async (url, opts) => {
        const ok = data => Response.json({data})
        const id = ids.find(id => String(url).endsWith('/'+id+'/proxy'))
        if (!id) {
          if (String(url).includes('qrcode')) calls.push('wrong-route')
          return ok({ plugins: [], source: {owner:'example',repo:'plugins',branch:'main'}, items: ids.map(id => ({id,kind:state[id]?'connected':'disconnected'})) })
        }
        const req = JSON.parse(opts.body)
        calls.push({id,...req})
        if(req.path==='/login/sms/request') return ok({sent:true})
        if(req.path==='/login/sms') { replies[id]=3; return ok({submitted:true}) }
        if(req.path==='/relay') return ok({relay:req.body.enabled})
        if(req.method==='POST') {
          replies[id]=0
          if(id==='douyin') return ok({phase:'logging-in'})
          if(id==='wechat') return ok({ticket:'wx',qrBase64:image.split(',')[1]})
          if(id==='zhihu') return ok({key:'zh',image})
          return ok({ticket:'hh',image})
        }
        if (id==='douyin') {
          if (++replies[id]===1) return ok({phase:'qrcode', qrcodeBase64:image})
          if (replies[id]===2) return ok({phase:'qrcode', qrStatus:'confirmed'})
          if (replies[id]===3) {replies[id]=2; return ok({phase:'verification',verification:'mobile-sms'})}
          state[id]=true
          return ok({phase:'online',loggedIn:true,uid:'999',relay:false})
        }
        if (id==='wechat') return ok({status:'expired'})
        state[id]=true
        return ok({status:'confirmed'})
      }
      createRoot(document.getElementById('fixture')).render(<StrictMode>
        <div className="dshc-root" data-dshc-glass="full"><PlatformsPage transport={{kind:'http',csrfToken:()=> 'test'}}/></div>
      </StrictMode>)
    ` }, bundle: true, write: false, jsx: 'automatic',
  })
  await page.setViewportSize({width:375,height:812})
  await page.setContent('<div id="fixture"></div>')
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const modal = page.getByRole('dialog')
  const button = name => modal.getByRole('button',{name,exact:true})
  const calls = () => page.evaluate(()=>window.calls)
  const show = async name => {
    const card = page.locator('.dshc-platform-card').filter({has:page.getByRole('heading',{name,exact:true})})
    await card.getByRole('button',{name:'扫码登录'}).click()
    const img = modal.getByRole('img',{name:name+'登录二维码'})
    await expect(img).toBeVisible()
    expect(await img.evaluate(e=>e.naturalWidth>0 && e.getBoundingClientRect().width>=200)).toBe(true)
  }
  await show('抖音')
  await expect(modal.getByText(/手机已确认/)).toBeVisible()
  await expect(button('开启自动回复')).toHaveCount(0)
  await expect(button('获取短信验证码')).toBeVisible()
  expect((await calls()).filter(r=>r.method==='POST')).toHaveLength(1)
  await button('获取短信验证码').click()
  await modal.getByLabel('抖音验证码').fill('123456')
  await button('提交验证码').click()
  await expect(button('开启自动回复')).toBeVisible()
  expect((await calls()).filter(r=>r.method==='POST').map(r=>r.path)).toEqual(['/login/qr','/login/sms/request','/login/sms'])
  await button('开启自动回复').click()
  await expect(button('关闭自动回复')).toBeVisible()
  await button('完成').click()
  for (const [name,id,query,path] of [
    ['知乎','zhihu',{key:'zh'},'/login/qr'],['小黑盒','xiaoheihe',{ticket:'hh'},'/login/qr/status'],
    ['微信','wechat',{ticket:'wx'},'/login/qr/status'],
  ]) {
    await show(name)
    const retry = id==='wechat'
    await button(retry?'重新获取':'完成').click()
    expect((await calls()).filter(c=>c.id===id && c.method==='GET')).toEqual([{id,method:'GET',path,query}])
    if(retry){
      await expect(modal.getByRole('img')).toBeVisible()
      await button('取消').click()
    }
  }
  const before = await calls()
  await page.waitForTimeout(2200)
  expect(await calls()).toEqual(before)
  expect(before).not.toContain('wrong-route')
})
