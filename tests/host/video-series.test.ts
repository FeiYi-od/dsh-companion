import test from 'node:test'
import assert from 'node:assert/strict'
import {directoryOf,chooseEpisode,episodeRequest} from '../../src/host/dsh/douyin-series.ts'
import {bilibiliCollection,bilibiliContinuation,bilibiliPage} from '../../src/core/media/bilibili-video.ts'
import {extractSharedLinks} from '../../src/host/dsh/shared-link-inbox.ts'

test('合集只选择同一目录中唯一匹配的一集，拒绝广告推荐和伪造来源',()=>{
  const url=(n:number)=>'https://www.douyin.com/video/'+(100000+n)
  const first={url:url(1),title:'海洋 第1集'}
  const next={url:url(2),title:'海洋 第二集'}
  const related=[{url:url(9),title:'其他 第2集'}]
  const d=directoryOf(first.url,{series:[next,first,next],related})
  assert.equal(chooseEpisode(d)?.url,next.url)
  assert.equal(chooseEpisode(d,3),undefined)
  assert.equal(chooseEpisode(directoryOf(first.url,{series:[next],related})),undefined)
  assert.equal(chooseEpisode(directoryOf(first.url,{series:[first,next,...related],related})),undefined)
  assert.equal(chooseEpisode(directoryOf(first.url,{series:[first,{url:'https://bad.invalid/video/100002',title:'第2集'}],related})),undefined)
  assert.deepEqual(episodeRequest('海洋 第十二集'),{topic:'海洋',number:12})
  assert.deepEqual(episodeRequest('下一集'),{topic:'最近',number:undefined})
})
test('B 站待看清单区分分 P，只有所属分区能提供合集的下一项',()=>{
  const id='BV1NG3y6AEBa',second='BV1NG3y6AEBb'
  const url='https://www.bilibili.com/video/'+id+'/'
  const pages=[url,url+'?p=1',url+'?p=2'].map(u=>extractSharedLinks(u)[0]!.canonicalKey)
  assert.equal(pages[0],pages[1])
  assert.notEqual(pages[0],pages[2])
  assert.equal(bilibiliPage(url+'?p=2&from=test'),2)
  const video={bvid:id,author:'',title:'',owner:'',duration:'',summary:'',parts:['一期','二期']}
  assert.equal(bilibiliContinuation(video,1),url+'?p=2')
  assert.equal(bilibiliContinuation(video,2),undefined)
  const section={episodes:[{bvid:id},{bvid:second}]}
  const collection=bilibiliCollection(id,{sections:[section]})
  assert.equal(bilibiliContinuation({...video,parts:[],collection},1),url.replace(id,second))
  assert.equal(bilibiliCollection(id,{sections:[section,section]}),undefined)
})
