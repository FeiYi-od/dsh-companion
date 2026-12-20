import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {emptyMediaProfile} from '../../src/contracts/media.ts'
import {gpuChoices} from '../../src/host/dsh/gpu-assistant.ts'
import {createMediaStudio} from '../../src/host/dsh/media-studio.ts'
import {photoRequest} from '../../src/host/dsh/chat-photo.ts'
import {cleanPng} from '../../src/host/dsh/png-privacy.ts'

test('按单卡总量推荐，优先复用已安装模型，缺少加载节点不引导下载',()=>{
  const report={name:'GPU',total:16*2**30,free:1024**3,checkpoints:[],unets:[],clips:[],vaes:[],
    mossNative:true,mossLoader:true,qwen:false,helper:false,installed:[]}
  const get=(gib:number)=>gpuChoices({...report,total:gib*2**30}).models.find(m=>m.recommended)?.id
  assert.deepEqual([0,4,8,12,16,24].map(get),[undefined,'sd15','animagine','moss-int8','moss-int8','moss-bf16'])
  assert.equal(gpuChoices({...report,mossPath:'D:/models/SFT'}).models[0]?.id,'moss-hf')
  assert.equal(gpuChoices({...report,mossNative:false,checkpoints:['animagineXL40_v4Opt.safetensors']}).models[0]?.id,'animagine')
  assert.equal(gpuChoices({...report,unets:['moss_image_sft_int8_convrot.safetensors']}).models[0]?.installed,false)
})
test('参考图按角色与世界隔离，过期版本、关闭平台及换地址保护',async t=>{
  const root=mkdtempSync(join(tmpdir(),'gpu-owner-'))
  t.after(()=>rmSync(root,{recursive:true,force:true}))
  let who='a'
  const studio=createMediaStudio(root,()=>who)
  const raw=emptyMediaProfile()
  const prefs=studio.handle('selfie',{...raw,action:'media-save',local:{...raw.local,
    enabled:true,model:'edit',baseUrl:'http://127.0.0.1:8188'}})
  assert.ok('status'in prefs&&prefs.status==='profile')
  const view=()=>studio.handle('selfie',{action:'media-album'})
  const current=view()
  const save={...current,action:'media-album-save',qq:true,wechat:false,refs:['/9gA/9k=']}
  assert.ok('status'in studio.handle('selfie',save))
  assert.ok('reason'in studio.handle('selfie',save))
  assert.equal(studio.photo('wechat'),undefined)
  const handle=studio.photo('qq')
  assert.ok(handle?.current())
  who='b'
  assert.equal(handle.current(),false)
  const other=view()
  assert.ok('status'in other&&other.status==='album'&&!other.qq&&!other.refs.length)
  who='a'
  studio.handle('selfie',{...prefs.profile,action:'media-save',local:{...prefs.profile.local,baseUrl:'http://127.0.0.1:8189'}})
  assert.equal(handle.current(),false)
  assert.equal(studio.photo('qq'),undefined)
  assert.ok('reason'in await studio.gpu({action:'media-gpu',baseUrl:'https://example.org',version:prefs.profile.version}))
})
test('自拍请求只接受明确的原话，PNG 传输前移除生成提示和定位元数据',()=>{
  for(const s of ['别发张自拍','她说发张自拍','为什么不能发张自拍','发张自拍到群里','〔引用〕发张自拍'])assert.equal(photoRequest(s),undefined)
  assert.equal(photoRequest('能不能给我发张自拍？'),'selfie')
  assert.equal(photoRequest('看看今天的穿搭'),'outfit')
  const chunk=(name:string)=>Buffer.from('00000000'+Buffer.from(name).toString('hex')+'00000000','hex')
  const start=Buffer.from('89504e470d0a1a0a','hex')
  const build=(...chunks:string[])=>Buffer.concat([start,...chunks.map(chunk)])
  assert.deepEqual(cleanPng(build('IHDR','tEXt','eXIf','IDAT','zTXt','iTXt','IEND')),build('IHDR','IDAT','IEND'))
})
