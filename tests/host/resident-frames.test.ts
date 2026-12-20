import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {existsSync,readFileSync} from 'node:fs'
import {test} from 'node:test'
import {chooseFrame,motions,type ResidentFrame} from '../../client/pages/extensions/resident-frames.ts'
import {poses} from '../../client/pages/extensions/home-activity.ts'

const frame=(changes:Partial<ResidentFrame>={})=>chooseFrame({
  pose:'idle',time:0,distance:0,left:true,tapAge:Infinity,taps:0,compact:false,still:false,...changes,
})

test('休息时只展示原设正面，互动结束自动复位',()=>{
  const image=new URL('../../assets/resident/source.png',import.meta.url)
  if(existsSync(image)){
    const src=readFileSync(image)
    assert.equal(createHash('sha256').update(src).digest('hex'),'539548dbdf78a6488b9baca3af07521fe422c62bd8dee6e5664a1880754325b6')
  }
  assert.equal(frame().sheet,'source')
  assert.equal(frame({tapAge:.1}).pose,'wave')
  assert.equal(frame({tapAge:.4}).cel[0],3)
  assert.equal(frame({tapAge:2.05}).sheet,'source')
})

test('沙发坐姿不会因点击、轻抚、情绪或待机招手而站起',()=>{
  for(const onSofa of [true,false]){
    const rest=frame({onSofa})
    assert.equal(rest.sheet,onSofa?'seat':'source')
    for(const tapAge of [0,.8,1.8,3]){
      for(const gesture of ['knock','tail','pet','cheer'] as const){
        if(onSofa)assert.equal(frame({onSofa,tapAge,gesture}).sheet,'seat')
      }
    }
    assert.equal(frame({onSofa,idle:'waveIn'}).sheet,onSofa?'seat':'c')
    assert.equal(frame({onSofa,reaction:'annoyed'}).sheet,rest.sheet)
    assert.equal(frame({onSofa,pose:'walk'}).sheet,'d')
    assert.equal(frame({onSofa,pose:'sleep'}).sheet,'c')
  }
  assert.equal(frame({onSofa:true,tapAge:.2}).cel[0],1)
  assert.equal(frame({onSofa:true,tapAge:2}).cel[0],0)
  assert.equal(frame({onSofa:true,tapAge:.2,still:true}).cel[0],0)
})

test('小屋书桌使用背坐姿，阅读和其他住宅保留相应原画',()=>{
  for(const tapAge of [.1,Infinity]){
    assert.equal(frame({pose:'code',atLaptop:true,tapAge}).sheet,'desk')
    assert.equal(frame({pose:'code',tapAge}).sheet,'a')
    assert.equal(frame({pose:'read',atLaptop:true,tapAge}).sheet,'a')
  }
})

test('步态只随里程推进，转向不重置脚步，节能模式保留四帧',()=>{
  for(const left of [true,false]){
    const at=(distance:number,time=0)=>frame({pose:'walk',distance,left,time,compact:true})
    assert.deepEqual([0,23,24,48,72,96].map(d=>at(d).cel[0]),[0,0,1,2,3,0])
    assert.equal(at(24).mirror,!left)
    assert.equal(at(24).cel,at(24,99).cel)
    assert.equal(at(24).sheet,'d')
  }
})

test('睡眠点击只拉被子，其他居家活动保留原动作，静态模式一律不换帧',()=>{
  for(const pose of poses){
    const tap=frame({pose,tapAge:.1})
    if(pose!=='idle'){
      assert.equal(tap.pose,pose)
      assert.notDeepEqual(tap.cel,frame({pose}).cel)
    }
    assert.deepEqual(frame({pose,time:15,still:true,tapAge:.1}),frame({pose}))
  }
  assert.equal(frame({pose:'sleep',tapAge:1}).cel[0],2)
})

test('图集尺寸与格号一致，脚点在格内，每格只对应一个动作帧',()=>{
  for(const [sheet,count] of [['a',6],['b',6],['c',4],['d',4]] as const){
    const file=new URL('../../assets/resident/'+sheet+'.png',import.meta.url)
    const image=existsSync(file)?readFileSync(file):undefined
    const side=image?image.readUInt32BE(20)/2:Infinity
    if(image)assert.equal(image.readUInt32BE(16),side*count/2)
    const cells:number[]=[]
    for(const [name,...cels] of Object.values(motions)){
      if(name!==sheet)continue
      for(const [cell,x,y,units] of cels){
        assert(x>0&&x<side&&y>0&&y<side&&units>0)
        cells.push(cell)
      }
    }
    assert.deepEqual(cells.sort(),Array.from({length:count},(_,i)=>i))
  }
})
