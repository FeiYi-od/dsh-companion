// Node.js 22+. Pack verified original files unchanged, without a running server.
const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto')
process.chdir(__dirname)
const read=f=>fs.readFileSync(path.join('素材',f))
const checked=JSON.parse(read('来源.json'))
for(const entry of checked){
 if(crypto.createHash('sha256').update(read(entry.file)).digest('hex')!==entry.sha256)throw Error('素材校验失败 '+entry.file)
}
const rows=[
 ['主视图','front','正面',[0,0,539,624]],['主视图','side','侧面',[539,0,418,624]],
 ['主视图','back','背面',[958,0,490,624]],['主视图','sheet','完整设定图'],
 ['表情','C10','大笑'],['表情','C12','微笑'],['表情','C15','嘟嘴'],['表情','C17','惊讶'],['表情','C19','眨眼'],['表情','C78','犯困'],['表情','C80','感动'],['表情','C82','得意'],['表情','C84','吃醋'],['表情','C50','比心'],['表情','C51','点赞'],['表情','C52','疑惑'],
 ['姿势','C23','挥手'],['姿势','C25','合十'],['姿势','C27','抱膝'],['姿势','C21','叉腰'],['姿势','C90','奔跑'],['姿势','C92','跳跃'],
 ['细节','C31','服装'],['细节','C33','装饰'],['细节','C40','鲸尾'],['细节','C42','鳍耳'],
 ['补充立绘','C04','正面'],['补充立绘','C05','侧面'],['补充立绘','C06','背面'],['补充立绘','C07','侧身'],['补充立绘','C49','半身']
]
const sets=rows.map(([group,id,name,rect])=>({group,id,name,...(rect?{rect}:{}),asset:id.startsWith('C')?id:'sheet'}))
const assets={}
for(const {asset} of sets){
 if(assets[asset])continue
 const entry=checked.find(x=>x.file===(asset==='sheet'?'01-大肥鱼参考.png':asset+'.jpg'))
 if(!entry)throw Error(asset)
 assets[asset]={file:'素材/'+entry.file,sha256:entry.sha256,url:entry.url}
}
const refs={
 site:'https://treapgogo.github.io/deepseek-whale-girl/',
 sheet:'https://treapgogo.github.io/deepseek-whale-girl/assets/dafeiyu-chibi-character-sheet.png',
 extras:'https://github.com/AATINF/deepseek-whale-girl-assets',
 workflow:'https://treapgogo.github.io/deepseek-whale-girl/workflows.html',
 source:'https://github.com/TreapGoGo/deepseek-whale-girl#代码内容与素材许可'
}
const pack={schema:'companion.static-reference.v1',persona:'deepseek',name:'Q 版大肥鱼',defaultView:'front',primaryReference:'sheet',sheetSize:[1448,1086],sets,assets,refs,
 credits:['TreapGoGo/deepseek-whale-girl','AATINF/deepseek-whale-girl-assets','hyq13886640 · ComfyUI'],
 usage:'本地参考。网站源代码许可不涵盖设定图，公开再分发前按来源分别核对。'}
const images=Object.fromEntries(Object.entries(assets).map(([id,{file}])=>[id,'data:image/'+(id==='sheet'?'png':'jpeg')+';base64,'+fs.readFileSync(file).toString('base64')]))
const workflows=Object.fromEntries([42,777,20260929].map(seed=>[seed,JSON.parse(read('seed'+seed+'.json'))]))
// Each self-contained view references the same byte-identical PNG. No resampling.
fs.mkdirSync('三视图',{recursive:true})
for(const item of sets.filter(it=>it.rect)){
 const [x,y,w,h]=item.rect
 const xml='<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'">'+
 '<title>Q 版大肥鱼 · '+item.name+'</title><desc>TreapGoGo/deepseek-whale-girl · '+refs.sheet+'</desc>'+
 '<svg width="'+w+'" height="'+h+'" overflow="hidden"><image x="'+(-x)+'" y="'+(-y)+'" width="'+pack.sheetSize[0]+'" height="'+pack.sheetSize[1]+'" xlink:href="'+images.sheet+'"/></svg></svg>'
 item.viewFile='三视图/大肥鱼-'+item.name+'.svg'
 fs.writeFileSync(item.viewFile,xml)
}
fs.writeFileSync('角色清单.json',JSON.stringify(pack,null,2))
const data=JSON.stringify({pack,images,workflows}).replaceAll('<','\\u003c')
const html=fs.readFileSync('工坊模板.html.in','utf8').replace('/*__RESOURCE__*/null',()=>data)
fs.writeFileSync('打开形象工坊.html',html)
console.log(sets.length,'views',Object.keys(assets).length,'assets',Object.keys(workflows).length,'workflows')
