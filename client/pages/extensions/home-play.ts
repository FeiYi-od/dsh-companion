import type {LifeMap,Room} from '../../../src/contracts/extensions.ts'
import type {Action,Pose} from './home-activity.ts'

export const invitations={
  bubbles:{label:'戳泡泡',action:'idle',line:'一起戳破五颗泡泡吧。'},
  snack:{label:'喂点心',action:'eat',line:'给你留了第一口，快来餐桌边。'},
  book:{label:'一起看书',action:'read',line:'往书桌边挪挪，我们看同一页。'},
  soup:{label:'一起下厨',action:'cook',line:'我来搅汤，你帮我尝尝味道？'},
  nap:{label:'哄她睡觉',action:'sleep',line:'被角留给你拉，晚点再叫我吧。'},
} as const satisfies Record<string,{label:string;action:Action;line:string}>
export type Invitation=keyof typeof invitations
export const choices=Object.keys(invitations) as Invitation[]
export const furniture:Partial<Record<Room,Invitation>>={
  lounge:'bubbles',table:'snack',desk:'book',kitchen:'soup',bed:'nap',
}

export const prompts:Record<Invitation,string>={
  snack:'请她吃点心',nap:'哄她睡觉',book:'邀请她一起看书',soup:'邀请她一起下厨',bubbles:'一起戳泡泡',
}

export function petResponse(pose:Pose){
  switch(pose){
    case 'walk':return '小心心跟着脚步，一路飘了过去。'
    case 'sleep':return '被角掖好了，她抱紧被子，睡得更香了。'
    case 'eat':return '嘴里还含着一口，眯起眼睛蹭了蹭。'
    case 'read':return '先用手指压住这一页，再靠过来一点。'
    case 'code':return '先存个档……好啦，再摸一下。'
    case 'cook':case 'wash':case 'brush':return '手上还忙着呢，先蹭蹭你的手心。'
    default:return '呆毛被揉弯了，又悄悄翘起来。'
  }
}

// 互动只在发起时的日程段内有效。刷新当前时间无需打断，换日、离家或改期立即失效。
export function playScope(scene:LifeMap){
  const active=scene.stops.filter(s=>s.state==='current').map(s=>[s.id,s.from,s.until])
  return JSON.stringify([scene.version,scene.day,scene.art.home,scene.location,scene.room,scene.activity,active])
}
