export type HomeRequest = 'snack' | 'book' | 'soup' | 'nap' | 'bubbles' | 'pet' | 'stop'

// 只允许明确的呼语。任意截掉逗号前的文字，会把「她说，去睡觉吧」当成邀请。
const GREETING = /^(?:(?:嗨|嘿|哈喽|来吧|走吧|好啦|乖乖|乖)[，,！!~～]?|[来走][，,])/u
const ADDRESS = /^(?:大肥鱼|小肥鱼|肥鱼|小鱼鱼?|鱼鱼|鱼宝|小鲸鱼?|小蓝鲸|鲸鲸|鲸鱼娘|宝贝|宝宝|小可爱|小家伙)(?:呀|啊|哇)?[，,！!~～]?/u
const ENDING = /[吧叭呀啊啦哦噢喔哟呗嘛哈鸭]{1,3}$/u
const REQUEST = /^(?:请你?|麻烦你|你)?(?:现在就?|先|快点?|赶快|赶紧|早点)?/u
const COMPANY = /^(?:我们|咱们|咱俩)?(?:来|过来)?(?:陪我|跟我|和我)?(?:一起|一块儿?)?(?:来|去)?/u

/** 只解析当前消息的完整短句。消息来源和主人身份由调用方确认。 */
export function parseHomeRequest(text: string): HomeRequest | undefined {
  if (!text || text.length > 128 || /[\r\n\u2028\u2029]/u.test(text)) return undefined
  const line = text.replace(/[ \t　]/gu, '').replace(/(?:[。！!~～〜]|❤️?|💕|😊|🥰|🐟|🐳|🫧)+$/u, '')
  const body = line.replace(GREETING, '').replace(ADDRESS, '').replace(/^[来走][，,]/u, '').replace(ENDING, '')

  // 代词仅在这些固定方向的互动里出现，不能把「我去睡觉」或「喂她吃点心」放行。
  if (/^(?:我来|让我|来|先)?(?:给你)?(?:摸摸|摸一摸|摸一下|揉揉|拍拍)(?:你的?)?(?:小?脑袋瓜?|小?头头?)$/u.test(body)) return 'pet'
  if (/^(?:我来?|让我)?(?:喂你吃?|给你吃|请你吃)(?:点儿?|一?[块个])?(?:小?点心|小?零食|小?蛋糕|东西)$/u.test(body)) return 'snack'
  if (/^(?:我来?|让我)哄你(?:睡觉觉?|入睡)$/u.test(body)) return 'nap'

  const request = body.replace(REQUEST, '')
  if (/^(?:结束|停止|取消|退出)(?:这次|当前的?|本次)?(?:居家|住宅)?互动$/u.test(request)) return 'stop'
  if (/^该(?:去)?(?:睡觉觉?|午睡)了?$/u.test(request)) return 'nap'

  const action = request.replace(COMPANY, '')
  if (/^(?:戳戳?|戳一戳|戳破|玩玩?|玩戳)(?:几个|小)?泡泡$/u.test(action)) return 'bubbles'
  // 「看书」「睡觉」等孤立的活动名称也用于回答日程问题，需有邀请信号。
  if (line.replace(/^(?:你|我们|咱们|咱俩)/u, '') === action) return undefined
  if (/^吃(?:(?:一?点儿?|一?些)(?:好吃的|东西)|(?:一?点儿?|一?些|一?[块个])?(?:小?点心|小?零食|小?蛋糕)|饭|顿饭)$/u.test(action)) return 'snack'
  if (/^(?:书房)?(?:看看?|读读?|翻翻)(?:一?会儿?|一?本|一下|几页)?书$/u.test(action)) return 'book'
  if (/^(?:(?:厨房|下厨)?(?:做|煮)(?:个|顿|一顿)?饭|下厨|(?:煮|煲|炖|做)(?:点|个|一锅)?汤)$/u.test(action)) return 'soup'
  if (/^(?:上床|床上)?(?:好好)?(?:睡觉觉?|睡(?:个|一)?午?觉|睡一?会儿?|小睡一?会儿?|午睡|睡)$/u.test(action)) return 'nap'
  return undefined
}
