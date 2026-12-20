import type {LifeMap,Room} from './extensions.ts'
import type {HomeInvite} from './home.ts'

/** 每个动作依次对应帮助按钮、回应、记忆摘要、频繁点按时的提醒与打断反馈。 */
export const homeCues={
  idle:['击个掌','啪！手心刚好碰在一起，尾巴高兴地翘起来了。','一起击掌','等一下，让我歇会儿。','想放空一会儿，先别戳啦。'],
  code:['递小黄鸭','她把小黄鸭放在键盘旁，开始一行行讲给它听。','递来小黄鸭陪她理思路','等我敲完这一行，好吗？','刚理清的思路断了……让我先自己写一会儿。'],
  read:['帮她翻页','她顺着你翻开的那页往下读，又把书往你这边挪了挪。','一起翻页看书','等等，我还没记住读到哪儿了。','又找不到刚才那行了……让我静静看一会儿吧。'],
  eat:['递纸巾','她接过纸巾擦擦嘴角，笑着把点心往你这边推。','吃饭时帮忙递纸巾','嘴里还有一口呢，慢一点。','差点呛到了……等我吃完再闹吧。'],
  cook:['帮忙尝味道','她盛了一小勺汤，轻轻吹凉，等你尝尝咸淡。','陪她下厨尝味道','锅还在火上呢，别碰我胳膊。','差点把汤洒出来了，先让我把火关小。'],
  wash:['帮忙擦碗','她把冲净的盘子递给你，两个人一起把碗碟叠好。','一起擦干碗碟','轻点，手上都是泡沫。','碗差点滑下去啦，先别闹。'],
  brush:['递毛巾','她接过软毛巾，擦掉了发梢的小水珠。','洗漱时递毛巾','等我把脸洗完呀。','水都溅到眼睛里了，给我一点时间吧。'],
  sleep:['掖掖被子','她抱紧了被子，呼吸慢慢平稳。','掖好被子','她皱了皱眉，再点下去就要醒了。','唔……我被吵醒了。刚才睡得好好的，有点想哭。'],
} as const
/** 住宅实际活动，供宿主与画布共用。 */
export type HomeAction=keyof typeof homeCues

/** 按正在执行的日程判断动作。起床和整理床铺不属于睡眠。 */
export function actionFor(room:Room,title:string,kind?:string):HomeAction{
  switch(room){
    case 'bath':return 'brush'
    case 'kitchen':
      // 清洗食材属于备餐，洗餐具和收拾台面才使用洗碗动作。
      return /收拾|清理|(?:洗|刷|整理)(?:锅|碗|盘|杯|餐桌|灶台|厨房|台面)|餐具|\b(?:wash|dishwashing)\b/iu.test(title)?'wash':'cook'
    case 'table':return 'eat'
    case 'bed':
      if(/起床|睡醒|醒来|叠被|收拾床|整理床|铺床|睡不着|失眠|wake.?up/iu.test(title))return 'idle'
      if(/读书|阅读|看书|小说|写代码|编程|打游戏|玩电脑/iu.test(title))return actionFor('desk',title,kind)
      if(/睡前|睡觉前|准备睡|准备入睡|准备就寝|想睡|困了|床边休息/iu.test(title))return 'idle'
      return /入睡|睡觉|熟睡|沉睡|安睡|睡眠|小睡|午睡|夜睡|早睡|睡个|睡一|睡到|补觉|午觉|午休|小憩|就寝|眯一觉|闭眼一会|打盹|酣睡|^睡$|\b(?:sleep(?:ing)?|nap)\b/iu.test(title)
        ||/^(?:sleep|nap)$/iu.test(kind??'')?'sleep':'idle'
    case 'desk':
      if(/[读看翻].{0,4}书|闲书|小说|阅读(?!代码|源码)|\breading\b/iu.test(title))return 'read'
      if(/代码|源码|编程|程序|脚本|软件|开发|调试|单测|单元测试|终端|\b(?:code|coding|programming|debug(?:ging)?|bugs?)\b/iu.test(title))return 'code'
      if(/办公|邮件|报表|电脑|上网|游戏|工具箱|工作|写报告|日常推进|\b(?:office|work(?:ing)?|focus)\b/iu.test(title))return 'code'
      if(/书桌|笔记|随笔|预习|复习|翻阅|作业|上课|学习|\bread\b/iu.test(title))return 'read'
      return /^(?:work|office|focus|code|coding|programming)$/iu.test(kind??'')?'code':'read'
    default:return 'idle'
  }
}

/** 临时邀请优先于原来的日程，结束后立刻再以日程为准。 */
export function currentHomeAction(map:LifeMap,invite?:HomeInvite):HomeAction{
  const invited={snack:'eat',book:'read',soup:'cook',nap:'sleep',bubbles:'idle'} as const
  if(invite)return invited[invite]
  const live=map.stops.reduce<LifeMap['stops'][number]|undefined>((last,s)=>s.state==='current'&&(!last||s.from>last.from)?s:last,undefined)
  return actionFor(map.room,map.activity,live?.activityKind)
}
