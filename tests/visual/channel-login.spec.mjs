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
    if (name === '微信') {
      await expect(modal.getByText(/非官方个人号后端/)).toBeVisible()
      expect((await calls()).filter(r=>r.id==='wechat' && r.method==='POST')).toHaveLength(0)
      await button('了解风险，申请二维码').click()
    }
    const img = modal.getByRole('img',{name:name+'登录二维码'})
    await expect(img).toBeVisible()
    expect(await img.evaluate(e=>e.naturalWidth>0 && e.getBoundingClientRect().width>=200)).toBe(true)
  }
  await show('抖音')
  await expect(modal.getByText(/手机已确认/)).toBeVisible()
  await expect(button('开启自动回复')).toHaveCount(0)
  // 手机确认后只请求一次短信，在冷却期内禁止手工重发。
  await expect(modal.getByText(/短信已发送/)).toBeVisible()
  await expect(modal.getByRole('button',{name:/秒后可重发/})).toBeDisabled()
  expect((await calls()).filter(r=>r.method==='POST').map(r=>r.path)).toEqual(['/login/qr','/login/sms/request'])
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
    if(id==='wechat'){
      await expect(modal.getByText(/已停止查询/)).toBeVisible()
      await expect(modal.getByRole('img')).toHaveCount(0)
      await expect(button('重新获取')).toHaveCount(0)
      expect((await calls()).filter(r=>r.id==='wechat' && r.method==='POST')).toHaveLength(1)
      await button('取消').click()
    } else await button('完成').click()
    expect((await calls()).filter(c=>c.id===id && c.method==='GET')).toEqual([{id,method:'GET',path,query}])
  }
  const before = await calls()
  await page.waitForTimeout(2200)
  expect(await calls()).toEqual(before)
  expect(before).not.toContain('wrong-route')
})

test('微信面板只轮询状态，离线后清理资料，查看登录选项不会触发扫码', async ({page}) => {
  const bundle = await build({
    stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client'
      import { WechatPanel } from './client/pages/platforms/WechatPanel.tsx'
      const calls = window.calls = []
      window.online = true
      window.fetch = async (_, opts) => {
        const req = JSON.parse(opts.body)
        calls.push(req.path)
        if (req.path === '/account/sync') {
          window.syncs = [...(window.syncs || []), req.body]
          return Response.json({data:{submitted:true}})
        }
        const data = {
          '/state': { connected:true, loggedIn:window.online, backend:'agent-wechat',
            ...(window.online ? { selfWxid:'wxid_me' } : {}) },
          '/profile': {wxid:'wxid_me', nickname:'test'},
          '/config': {backend:'agent-wechat', endpointUrl:'http://127.0.0.1:6174', wsUrl:''},
          '/contacts': {contacts:[{wxid:'wxid_test',nickname:'SampleFriend'}]},
          '/groups': {groups:[]}, '/stickers': [],
        }[req.path]
        return Response.json({data})
      }
      createRoot(document.getElementById('fixture')).render(<WechatPanel transport={{kind:'http',csrfToken:()=> 'test'}}/>)
    ` }, bundle: true, write: false, jsx: 'automatic',
  })
  await page.clock.install()
  await page.setContent('<div id="fixture"></div>')
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const calls = () => page.evaluate(() => window.calls)
  await expect(page.getByText('已连接并登录真实账号')).toBeVisible()
  await page.clock.fastForward(31_000)
  expect(await calls()).toEqual(['/state', '/config', '/profile', '/state'])
  await page.getByRole('button',{name:'读取汇总'}).click()
  await expect(page.getByText('SampleFriend')).toBeVisible()
  await page.getByRole('button',{name:'同步联系人'}).click()
  await expect(page.getByText(/已提交同步任务/)).toBeVisible()
  await page.getByRole('button',{name:'同步表情'}).click()
  expect(await page.evaluate(()=>window.syncs)).toEqual([
    {part:'contacts',accountId:'wxid_me'}, {part:'stickers',accountId:'wxid_me'},
  ])
  await page.evaluate(() => { window.online = false })
  await page.clock.fastForward(31_000)
  await expect(page.getByText('SampleFriend')).toHaveCount(0)
  await page.getByRole('button',{name:'查看登录选项'}).click()
  await expect(page.getByRole('dialog')).toContainText('安全提醒')
  expect((await calls()).slice(4)).toEqual(['/contacts','/groups','/stickers','/account/sync','/account/sync','/state'])
})
