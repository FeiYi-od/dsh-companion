import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createPluginInstaller } from '../../src/host/dsh/plugin-installer.ts'
import { createPluginCatalog } from '../../src/host/dsh/plugin-catalog.ts'
import { handlePanelRequest, PANEL_ROUTES, type PanelRequest, type PanelRouteDeps } from '../../src/host/dsh/client-routes.ts'

const bytes = new Uint8Array([31,139,3,4,5])
const plugin = { id:'dsh-channel-wechat', platform:'wechat', version:'0.1.1', name:'微信',
  downloadUrl:'https://raw.githubusercontent.com/FeiYi-od/dsh-channel-plugins/main/packages/dsh-channel-wechat-0.1.1.tgz',
  sha256:createHash('sha256').update(bytes).digest('hex') }
function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(),'channel-install-'))
  t.after(()=>rmSync(root,{force:true,recursive:true,maxRetries:3}))
  const home = join(root,'dsh-companion'), dataDir = join(home,'data')
  const installer = createPluginInstaller({dataDir,installHome:home,packageRoot:join(home,'plugin')})
  const folder = join(dataDir,'channel-installs')
  let downloads = 0
  const catalog = createPluginCatalog({dataDir,installer,fetch:async url => {
    if (String(url).endsWith('.tgz')) { downloads++; return new Response(bytes) }
    return Response.json({plugins:[plugin]})
  }})
  return { root,folder,dataDir,catalog,installer,downloads:()=>downloads }
}

test('host install pins exact release, reuses cache and serializes requests across restart',async t=>{
  const {folder,catalog,downloads} = setup(t)
  await catalog.download(plugin.id)
  assert.equal((await catalog.catalog()).plugins[0]?.installable,true)
  await assert.rejects(catalog.install({...plugin,version:'0.1.0'}),/官方通道/)
  await assert.rejects(catalog.install({...plugin,sha256:'0'.repeat(64)}),/官方通道/)
  const first=catalog.install({...plugin, dest:'ignored',command:'ignored'})
  await assert.rejects(catalog.install(plugin),/已有安装/)
  const status=await first
  assert.equal(status.pending,true)
  assert.equal(status.phase,'queued')
  assert.equal(downloads(),1)
  const ticket=JSON.parse(readFileSync(join(folder,'request.json'),'utf8'))
  assert.deepEqual(Object.keys(ticket).sort(),['id','job','sha256','timestamp','version'])
  assert.deepEqual(readFileSync(join(folder,ticket.job+'.tgz')),Buffer.from(bytes))
  await assert.rejects(catalog.install(plugin),/已有安装/)
  writeFileSync(join(folder,'result.json'),JSON.stringify({...ticket,phase:'installed'}))
  rmSync(join(folder,'request.json'))
  assert.equal(catalog.installation().phase,'installed')
  assert.equal(catalog.installation().pending,false)
})

test('same version can only repair missing registration, upgrades cannot downgrade',async t=>{
  const {root,installer,catalog,dataDir}=setup(t)
  const target=join(root,plugin.id,'plugin'), profile=join(root,'dsh-home/profiles/web')
  mkdirSync(target,{recursive:true})
  mkdirSync(join(profile,'node_modules'),{recursive:true})
  writeFileSync(join(target,'package.json'),JSON.stringify({name:plugin.id,version:plugin.version}))
  assert.equal(installer.inspect(plugin.id)?.configured,false)
  symlinkSync(target,join(profile,'node_modules',plugin.id),'junction')
  writeFileSync(join(profile,'package.json'),JSON.stringify({dependencies:{[plugin.id]:'link:'+target},dsh:{profile:{bundles:[plugin.id]}}}))
  assert.equal(installer.inspect(plugin.id)?.configured,true)
  await assert.rejects(catalog.install(plugin),/已安装/)
  writeFileSync(join(target,'package.json'),JSON.stringify({name:plugin.id,version:'0.2.0'}))
  await assert.rejects(catalog.install(plugin),/版本冲突/)
  writeFileSync(join(target,'package.json'),JSON.stringify({name:plugin.id,version:'0.1.0'}))
  mkdirSync(join(dataDir,'updates'))
  writeFileSync(join(dataDir,'updates/request.json'),'{}')
  await assert.rejects(catalog.install(plugin),/更新任务/)
  catalog.setSource({owner:'other',repo:'channels',branch:'main'})
  await assert.rejects(catalog.install(plugin),/官方通道/)
  assert.equal((await catalog.catalog()).plugins[0]?.installable,false)
  assert.equal(createPluginInstaller({dataDir,packageRoot:root}).enabled,false)
})

test('installation is verified owner POST only, requires CSRF and returns progress JSON',async t=>{
  const { catalog } = setup(t)
  const deps={ auth:{allowedOrigins:[],requireCsrfForWrites:false,roleOfSession:(id:string)=>id==='host:verified'?'owner':'panel_admin'},
    api:{pluginCatalog:catalog} } as unknown as PanelRouteDeps
  const base:PanelRequest={channel:'http',method:'POST',path:PANEL_ROUTES.platformsPluginsInstall,
    sessionId:'host:verified',sessionSource:'host-verified',headers:{host:'localhost:9000'},csrfCookie:'test',csrfHeader:'test',body:plugin}
  const send=(changes:Partial<PanelRequest>)=>handlePanelRequest({...base,...changes},deps)
  assert.equal((await send({method:'GET'})).status,405)
  assert.equal((await send({sessionId:'admin'})).status,403)
  assert.equal((await send({csrfHeader:'wrong'})).status,403)
  assert.equal((await send({origin:'https://example.test'})).status,403)
  const response=await send({})
  assert.equal(response.status,200)
  assert.equal(response.raw,undefined)
  assert.match(JSON.stringify(response.body),/queued/)
  assert.equal((await send({method:'GET',path:PANEL_ROUTES.platformsPluginsInstallation,sessionId:'admin'})).status,403)
  assert.match(JSON.stringify((await send({method:'GET',path:PANEL_ROUTES.platformsPluginsInstallation})).body),/queued/)
})
