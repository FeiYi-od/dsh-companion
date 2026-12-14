import { expect, test } from '@playwright/test'
import { build } from 'esbuild'

for (const width of [375,1180]) test('平台管理、开关、真实记录分区和离线导入 ' + width, async ({page},info)=>{
  const bundle=await build({stdin:{resolveDir:process.cwd(),loader:'tsx',contents:`
    import {createRoot} from 'react-dom/client'
    import {PlatformsPage} from './client/pages/platforms/PlatformsPage.tsx'
    import {DESIGN_SYSTEM_CSS} from './client/design-system/styles.generated.ts'
    document.head.appendChild(document.createElement('style')).textContent=DESIGN_SYSTEM_CSS
    const config={dmEnabled:true,groupEnabled:true,groupMentionOnly:true,commentEnabled:true,noticeEnabled:false}
    const at='2026-12-14T01:00:00Z'
    const state={loggedIn:true,uid:'mock',uname:'海风',accessScopes:{web:{kind:'ok'},official:{kind:'missing'}},
      operations:[{operation:'私信列表',status:404,until:at}]}
    const activity={history:[{at,url:'https://www.douyin.com/video/1234567',title:'星空下的鲸鱼',source:'聊天分享'}],marks:[],auto:false}
    window.calls=[]
    window.fetch=async (url,opts)=>{
      const ok=data=>Response.json({data})
      if(!String(url).endsWith('/proxy'))return ok({plugins:[],source:{owner:'example',repo:'plugins',branch:'main'},items:['douyin','zhihu'].map(id=>({id,kind:'connected'}))})
      const q=JSON.parse(opts.body)
      window.calls.push(q)
      if(q.path==='/state')return ok(state)
      if(q.path==='/stats')return ok({today:{inbound:5,outbound:2,failed:0},config})
      if(q.path==='/recent')return ok({items:[{kind:'dm',who:'朋友',text:'周末看星星吗',at},{kind:'comment',text:'评论已送达',ok:true,at}]})
      if(q.path==='/agent/activity'){
        if(q.body?.enabled)activity.marks=[{...activity.history[0],kind:q.body.kind,actor:'owner'}]
        return ok(activity)
      }
      if(q.path==='/config'){Object.assign(config,q.body);return ok(config)}
      if(q.path==='/relay'){state.relay=q.body.enabled;return ok({relay:state.relay})}
      return ok({ok:false})
    }
    createRoot(document.querySelector('#fixture')).render(<div className="dshc-root" data-dshc-glass="full"><PlatformsPage transport={{kind:'http',csrfToken:()=> 'fixture'}}/></div>)
  `},bundle:true,write:false,jsx:'automatic'})
  await page.setViewportSize({width,height:950})
  await page.setContent('<div id="fixture"></div>')
  await page.addScriptTag({content:bundle.outputFiles[0].text})
  const manage=async name=>page.locator('.dshc-platform-card').filter({has:page.getByRole('heading',{name,exact:true})}).getByRole('button',{name:'管理',exact:true}).click()
  const panel=page.locator('.dshc-activity')
  const tab=label=>panel.getByRole('group').getByRole('button',{name:label,exact:true}).click()
  await manage('抖音')
  await expect(panel.getByText('星空下的鲸鱼')).toBeVisible()
  const relay=panel.getByRole('switch',{name:'自动回复'})
  await panel.getByText('自动回复',{exact:true}).click()
  await expect(relay).toBeChecked()
  await panel.locator('.dshc-activity__actions').getByText('收藏').click()
  await expect(panel.getByText('已收藏')).toBeVisible()
  await tab('收藏')
  await expect(panel.getByText(/手动标记/)).toBeVisible()
  await panel.screenshot({path:info.outputPath('douyin.png')})
  await tab('最近对话')
  await expect(panel.getByText('周末看星星吗')).toBeVisible()
  await tab('评论记录')
  await panel.getByLabel('导入平台记录').setInputFiles({name:'history.json',mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify({site:'douyin',items:[{kind:'评论',text:'本机评论示例',at:'2026-12-12'}]}))})
  await expect(panel.getByText('本机评论示例')).toBeVisible()
  expect(await page.evaluate(()=>JSON.stringify(window.calls).includes('本机评论示例'))).toBe(false)
  await manage('知乎')
  await expect(page.getByText('私信列表暂不可用')).toBeVisible()
  await expect(page.getByText('风控中')).toHaveCount(0)
  await tab('评论记录')
  await expect(panel.getByText('本机评论示例')).toHaveCount(0)
  await expect(panel.getByText('评论已送达')).toBeVisible()
  const dm=panel.getByRole('switch',{name:'监听私信'})
  await panel.getByText('监听私信',{exact:true}).click()
  await expect(dm).not.toBeChecked()
  await panel.screenshot({path:info.outputPath('zhihu.png')})
  expect(await panel.evaluate(e=>e.scrollWidth-e.clientWidth)).toBeLessThanOrEqual(2)
  expect(await page.evaluate(()=>window.calls.some(q=>q.path==='/profile'))).toBe(false)
})
