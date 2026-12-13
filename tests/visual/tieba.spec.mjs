import { test, expect } from '@playwright/test'
import { buildSync } from 'esbuild'

const js = buildSync({
  stdin: { loader:'tsx', resolveDir:process.cwd(), contents:`
    import { createRoot } from 'react-dom/client'
    import { TiebaPanel } from './client/pages/platforms/TiebaPanel.tsx'
    import { DESIGN_SYSTEM_CSS } from './client/design-system/styles.generated.ts'
    const style = document.createElement('style')
    style.textContent = DESIGN_SYSTEM_CSS
    document.head.appendChild(style)
    window.sent=[]
    let state={mode:'read',enabled:true,interval:300,loggedIn:false,saved:false}
    const transport={kind:'ipc', invoke:async (url,{path,query,body})=>{
      const row={tid:'123',pid:'345',floor:1,title:'分享书单',senderName:'读者',text:'窗边的书架'}
      if(path==='/forum') return {data:{items:[row],more:query.page===1}}
      if(path==='/posts') return {data:{title:'分享书单',items:[row]}}
      if(path==='/login/cookie') state={...state,loggedIn:true,saved:true,uid:'7',uname:'账号'}
      if(path==='/config') state={...state,...body}
      if(path==='/send') window.sent.push(body)
      if(path==='/logout') state={...state,loggedIn:false,saved:false,uid:undefined}
      return {data:state}
    }}
    createRoot(document.getElementById('fixture')).render(<TiebaPanel transport={transport} onChanged={()=>{}}/>)
  `},jsx:'automatic',bundle:true,write:false,
}).outputFiles[0].text

test('visitor reads pages and logged-in public replies require confirmation',async ({page},info)=>{
  await page.setViewportSize({width:600,height:900})
  await page.setContent('<div class="dshc-root" data-dshc-theme="light" data-dshc-glass="full" data-dshc-preset="cobaltLace" style="padding:18px" id="fixture"></div>')
  await page.addScriptTag({content:js})
  const button=name=>page.getByRole('button',{name,exact:true})
  await expect(page.getByText('访客阅读')).toBeVisible()
  await page.getByPlaceholder('吧名、帖子编号或链接').fill('图书')
  await button('打开').click()
  await button('下一页').click()
  await expect(button('下一页')).toBeDisabled()
  await button('分享书单').click()
  await expect(page.getByText('1 楼')).toBeVisible()
  await page.locator('input[type=password]').fill('test input')
  await button('验证并登录').click()
  await expect(page.locator('input[type=password]')).toHaveCount(0)
  await button('打开').click()
  await button('分享书单').click()
  await expect(page.locator('textarea')).toHaveCount(0)
  await page.getByLabel('贴吧回复模式').selectOption('mentions')
  await expect(button('保存收件设置')).toBeDisabled()
  await page.getByLabel(/我允许陪伴角色/).check()
  await expect(button('保存收件设置')).toBeEnabled()
  await page.getByLabel('贴吧回复模式').selectOption('manual')
  await button('保存收件设置').click()
  await page.locator('textarea').fill('推荐一本书')
  await button('预览回复').click()
  await page.locator('textarea').fill('读到一本好书')
  await expect(button('确认公开发布')).toHaveCount(0)
  await button('预览回复').click()
  expect(await page.evaluate(()=>window.sent)).toEqual([])
  await page.screenshot({path:info.outputPath('tieba.png')})
  await button('确认公开发布').click()
  await expect(page.getByText(/贴吧已接收回复/)).toBeVisible()
  expect(await page.evaluate(()=>window.sent)).toEqual([{uid:'7',text:'读到一本好书',conversation:'tieba:thread:123',confirm:true}])
  await button('退出并清除本地账号').click()
  await expect(page.locator('textarea')).toHaveCount(0)
  await expect(page.locator('input[type=password]')).toHaveValue('')
})
