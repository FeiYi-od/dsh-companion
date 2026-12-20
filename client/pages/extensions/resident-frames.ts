import type {Pose} from './home-activity.ts'

export type ResidentSheet='source'|'a'|'b'|'c'|'d'|'seat'|'desk'
export type IdleFrame='blink'|'doze'|'waveIn'|'waveOut'

// 一次动作只在换格时重绘。停留时间从恢复站姿后开始计算。
export const idleDelay=(roll:number)=>35_000+Math.floor(roll*40_000)
export function idleSequence(roll:number):readonly (readonly [IdleFrame,number])[]{
  if(roll<.58)return [['blink',155]]
  if(roll<.9)return [['waveIn',310],['waveOut',240],['waveIn',220],['waveOut',325]]
  return [['doze',1850]]
}

export interface ResidentFrame {
  pose:Pose
  onSofa?:boolean
  atLaptop?:boolean
  time:number
  distance:number
  left:boolean
  tapAge:number
  taps:number
  gesture?:'pet'|'cheer'|'knock'|'tail'|undefined
  reaction?:'stir'|'awake'|'annoyed'|'comfort'|undefined
  idle?:IdleFrame
  compact:boolean
  still:boolean
}

// 每帧记录图集格号、脚点在格内的横纵坐标，以及该帧的原画比例尺。
// 围裙、发梢和尾鳍在身体外，不能拿非透明外框的中心当脚点。
type Cel=readonly [cell:number,x:number,y:number,scale:number]
type Motion=readonly [sheet:ResidentSheet,...frames:Cel[]]
export const motions={
  idle:['source',[0,254,611,600]],
  code:['a',[0,261,503,530],[3,261,503,530]],
  read:['a',[1,251,503,530],[4,251,503,530]],
  eat:['a',[2,239,503,530],[5,239,503,530]],
  cook:['b',[0,263,498,492],[3,263,499,492]],
  wash:['b',[1,247,498,492],[4,247,499,492]],
  brush:['b',[2,236,498,492],[5,236,499,492]],
  sleep:['c',[0,312,559,540],[2,309,561,540]],
  wave:['c',[1,293,605,596],[3,293,605,596]],
  walk:['d',[0,267,598,592],[1,245,604,592],[2,259,602,592],[3,246,609,592]],
} as const satisfies Record<Pose|'wave',Motion>

// 休息时交给合成层轻微浮动，画布保持最后一帧。只有走路和招手需要高频刷新。
export function residentRate(pose:Pose,engaged:boolean,compact:boolean){
  if(pose==='walk')return compact?12:30
  if(engaged)return compact?10:20
  if(pose==='idle')return 0
  if(pose==='read'||pose==='eat')return compact?2:4
  if(pose==='sleep')return compact?2:5
  return compact?5:10
}

export function chooseFrame(f:ResidentFrame){
  const t=f.still?0:f.time
  const {reaction,gesture}=f
  const recent=f.tapAge>=0&&f.tapAge<2.05
  const impact=(recent||f.still)&&(gesture==='knock'||gesture==='tail')?gesture:undefined
  // 情绪由宿主决定。过了触碰动画的时间窗也不能擅自睡回去、打盹或招手。
  const tap=!f.still&&recent&&!reaction&&!impact
  const idle=f.pose==='idle'&&!f.still&&!f.compact&&!recent&&!reaction?f.idle:undefined
  const upset=reaction==='awake'||reaction==='annoyed'
  const seated=upset&&f.pose==='sleep'
  const pose=upset&&f.pose!=='walk'?'idle':
    f.pose==='idle'&&(tap||idle==='waveIn'||idle==='waveOut')?'wave':f.pose
  const motion=motions[pose]
  let i=0
  if(!f.still){
    switch(pose){
      // 距离决定步态，速度随路径缓入缓出。镜像只改变朝向。
      case 'walk':i=Math.floor(f.distance/24)%4;break
      case 'wave':i=tap?Math.floor(f.tapAge*4)%2:Number(idle==='waveOut');break
      case 'code':i=Number(tap?f.tapAge<.26:t%3.7>3.53);break
      case 'read':i=Number(tap||t%5.2>4.35);break
      case 'eat':i=Number(tap||t%2.55>1.48);break
      case 'brush':i=Number(tap||t%1.2>.68);break
      case 'cook':i=Number(tap||t%2.15>1.38);break
      case 'wash':i=Number(tap||t%1.67>.91);break
      case 'sleep':i=Number(tap||t%10>7.65);break
    }
  }
  // 两个睡姿分别是安睡和拉紧被子，静态模式也应区分。
  if(pose==='sleep'&&reaction)i=Number(reaction==='stir')
  const [sheet,...frames]=motion
  // 只有确实到达沙发才使用坐姿。醒来坐起、走动和其他房间的待机独立处理。
  if(f.onSofa&&f.pose==='idle'){
    const wave=pose==='wave'&&(tap?f.tapAge<1.55:idle==='waveIn')
    const cel:Cel=wave?[1,378,875,875]:[0,443,875,875]
    return {pose,sheet:'seat' as const,cel,tap,t,idle,reaction,impact,seated,mirror:false}
  }
  if(f.atLaptop&&pose==='code'){
    const cel:Cel=[0,610,1370,1180]
    return {pose,sheet:'desk' as const,cel,tap,t,idle,reaction,impact,seated,mirror:false}
  }
  const cel:Cel=frames[i]??frames[0]
  return {pose,sheet,cel,tap,t,idle,reaction,impact,seated,
    mirror:pose==='walk'?!f.left:pose!=='idle'&&pose!=='wave'&&pose!=='sleep'&&!f.left}
}
