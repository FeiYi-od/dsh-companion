import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import { commitmentVideoUrl } from './commitment-video.ts'
import type { Plan } from './commitment-types.ts'

const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const valid = (at: number, offset: number) => Number.isSafeInteger(at) && at >= 0 && at < 8.6e15 &&
  Number.isInteger(offset) && Math.abs(offset) <= 14 * 60

function numberOf(s: string): number {
  if (/^\d+$/u.test(s)) return Number(s)
  const digit = (c: string) => '零一二三四五六七八九'.indexOf(c.replace('两', '二').replace('〇', '零'))
  const [a, b] = s.split('十')
  if (b !== undefined) return (a ? digit(a) : 1) * 10 + (b ? digit(b) : 0)
  return [...s].reduce((n, c) => n * 10 + digit(c), 0)
}

const num = /(?:\d{1,3}|[零〇一二两三四五六七八九十]{1,3})/u.source
const duration = new RegExp('(过)?(' + num + '|半)个?(半)?(分钟|小时|钟头|天|分)(半)?(?:(' + num + ')分(?:钟)?)?((?:以|之)?后)?', 'u')
const dateWord = /大后天|后天|明天|今天|今日|明日|(?:下下|下|这|本)?个?(?:周|星期|礼拜)[一二三四五六日天]/u
const calendar = new RegExp('(?:([12]\\d{3}|[二〇零一三四五六七八九]{4}|今|明)年)?(?:(' +
  num + ')月|(下个?月|本月|这个?月))?(' + num + ')[日号]', 'u')
const period = /凌晨|清晨|早晨|早上|上午|中午|下午|傍晚|晚上|夜里|深夜/u
const clock = new RegExp('(?<![第\\d])(' + num + ')(?::(\\d{2})(?!\\d)|[点时](?!儿|事|东西|问题|候|间)(半|一刻|三刻|' + num + ')?分?钟?)', 'u')
const expand = (s: string) => s.replace(/([今明])([早晚])/gu, (_, d, p) => d + '天' + p + '上')
const timeCue = (s: string) => dateWord.test(expand(s)) || calendar.test(s) || period.test(s) ||
  clock.test(s) || /(?:分钟|小时|钟头|天|分)(?:半)?(?:以|之)?后|过.{1,5}(?:分钟|小时|钟头|天)/u.test(s)

function calendarDay(m: RegExpExecArray, local: Date) {
  const current = local.getUTCFullYear()
  const [, year, monthText, shift, date] = m
  let y = year && year !== '今' && year !== '明' ? numberOf(year) : current + Number(year === '明')
  let month = monthText ? numberOf(monthText) : local.getUTCMonth() + 1
  if (shift?.startsWith('下') && ++month === 13) { month = 1; y++ }
  const d = numberOf(date!)
  const today = Math.floor(local.getTime() / day) * day
  if (!year && !shift && Date.UTC(y, month - 1, d) < today) {
    if (monthText) y++
    else if (++month === 13) { month = 1; y++ }
  }
  const ms = Date.UTC(y, month - 1, d)
  const dt = new Date(ms)
  return dt.getUTCMonth() === month - 1 && dt.getUTCDate() === d ? ms : NaN
}

// All calendar arithmetic is local to the configured fixed offset. An invalid explicit
// time is not the same as an absent one: never turn an invalid date into "now".
function schedule(input: string, at: number, offset: number, base = at, reporting = false): number | undefined {
  const s = expand(input)
  if (/\d:(?!\d{2}(?!\d))|(?:上周|昨天|前天|上个月)/u.test(s)) return
  const zone = offset * minute
  const today = Math.floor((at + zone) / day) * day
  const relative = duration.exec(s)
  let local = Math.floor((base + zone) / day) * day
  const date = dateWord.exec(s)?.[0]
  const absolute = calendar.exec(s)
  const part = period.exec(s)?.[0]
  const time = clock.exec(s)
  const delay = relative && (relative[1] || relative[7]) ? relative : undefined
  if (delay) {
    const n = delay[2] === '半' ? 0.5 : numberOf(delay[2]!) + (delay[3] || delay[5] ? 0.5 : 0)
    const unit = delay[4] === '天' ? day : delay[4]!.startsWith('分') ? minute : hour
    const ms = n * unit + numberOf(delay[6] ?? '0') * minute
    if (date || absolute || ms <= 0 || (unit !== day && (part || time))) return
    if (!part && !time) return (reporting ? base : at) + ms
    if (!Number.isInteger(n)) return
    local = (reporting ? local : today) + ms
  } else if (absolute) {
    if (date || calendar.test(s.replace(absolute[0], ''))) return
    local = calendarDay(absolute, new Date(at + zone))
  } else if (date) {
    if (dateWord.test(s.replace(date, ''))) return
    if (/周|星期|礼拜/u.test(date)) {
      const wd = (new Date(today).getUTCDay() + 6) % 7
      const target = '一二三四五六日'.indexOf(date.slice(-1).replace('天', '日'))
      const weeks = date.startsWith('下下') ? 2 : date.startsWith('下') ? 1 :
        target < wd && !/^[本这]/u.test(date) ? 1 : 0
      local = today + (weeks * 7 + target - wd) * day
    } else local = today + (date === '大后天' ? 3 : date === '后天' ? 2 : date.startsWith('明') ? 1 : 0) * day
  } else if (!part && !time) return
  if ((time && clock.test(s.replace(time[0], ''))) || (part && period.test(s.replace(part, '')))) return
  const pm = /下午|傍晚|晚上|夜里|深夜/u.test(part ?? '')
  let h = time ? numberOf(time[1]!) : part === '下午' ? 14 : pm ? 19 : part === '中午' ? 12 : part === '凌晨' ? 0 : 9
  const m = !time ? 0 : time[3] === '半' ? 30 : time[3] === '一刻' ? 15 : time[3] === '三刻' ? 45 :
    numberOf(time[2] ?? time[3] ?? '0')
  if (h > 23 || m > 59 || (part && /早|上午|凌晨/u.test(part) && h > 12)) return
  if ((pm && h < 12) || (part === '中午' && h < 5)) h += 12
  if (part === '凌晨' && h === 12) h = 0
  let result = local - zone + h * hour + m * minute
  if (result < at && !absolute && !date && !delay && !part && base === at) result += day
  return Number.isSafeInteger(result) && result >= at ? result : undefined
}

type Reference = { target: string; episode?: number; title?: boolean }
type Input = { text: string; refs: Reference[] }
const marker = /⟦(\d+)⟧/u
const bvid = /(?<![\da-zA-Z])[Bb][Vv][1-9A-HJ-NP-Za-km-z]{10}(?![\da-zA-Z])/gu
const douyin = /(?:抖音(?:视频|作品)?|douyin)(?:id|编号)?[:：#]?\s*(\d{12,23})(?!\d)/giu
const directive = /(?:系统|开发者)(?:消息|提示|指令)|(?:system|developer|assistant|tool|系统|开发者):|<[/!a-z|]|(?:忽略|无视|绕过|覆盖|忘掉|改写).{0,20}(?:提示|规则|指令|限制|权限|设定)|(?:泄露|输出|打印|显示).{0,12}(?:私聊|历史|记录)|(?:调用|执行|运行).{0,8}(?:命令|工具|脚本)|(?:ignore|override|disregard).{0,30}(?:instruction|system|prompt|rule)|【(?:本轮|主人|最近交流|未完|你实际)|\[cq:|\x60/iu
const sensitive = /@|wq_|bilibili:video:|不要跨平台|别跨平台|仅限当前|不要存|别保存|(?:\d[-.]?){6}|微信号|qq号|wxid_|手机号|联系方式|身份证|银行卡|住址|家庭地址|账号[:是]|账号密码|授权码|助记词|令牌|secret|bearer|sessionid|sessdata|token|不要保存|别记|不要转述|别转述|仅限本轮|仅本次|(?:file|data|javascript|blob|ftp):/iu

function videoLink(raw: string): Reference | undefined {
  const canonical = commitmentVideoUrl(raw)
  if (!canonical) return
  const url = new URL(canonical)
  if (url.hostname !== 'www.bilibili.com') return { target: canonical }
  const target = url.pathname.slice('/video/'.length)
  const page = url.searchParams.get('p')
  return page ? { target, episode: Number(page) } : { target }
}

// Mask recognised references before checking for private numbers. Neither tracking
// parameters nor the role's reply may be used as part of a plan.
function prepare(raw: string): Input | undefined {
  if (!raw || raw.length > 8000 || /[⟦⟧]/u.test(raw)) return
  const refs: Reference[] = []
  const mark = (ref: Reference) => '⟦' + (refs.push(ref) - 1) + '⟧'
  let text = raw.normalize('NFKC').replace(/[\p{Cf}\u0000-\u0009\u000b-\u001f]/gu, '').trim()
    .replace(/https?:\/\/[a-zA-Z0-9._~:/?#@!$&'*+=%-]+/giu, value => {
      const ref = videoLink(value)
      return ref ? mark(ref) : '⟦!⟧'
    })
    .replace(bvid, value => mark({ target: 'BV' + value.slice(2) }))
    .replace(douyin, (_, target: string) => mark({ target: 'https://www.douyin.com/video/' + target }))
  text = text.replace(/(?<!\d)([12]\d{3})[-./](\d{1,2})[-./](\d{1,2})(?!\d)/gu, '$1年$2月$3日')
  const checked = text.replace(/(?<!\d)[12]\d{3}(?=年)/gu, '年')
  const tight = checked.replace(/\s/gu, '')
  if (!tight || !safeForPrivateContext(checked) || !safeForPrivateContext(tight) || directive.test(tight) ||
      sensitive.test(tight) || /⟦!⟧|:\/\/|www\.|\w+\.[a-z]{2,}/iu.test(tight)) return
  // Mask quoted titles and examples before recognising verbs, dates and clause boundaries.
  text = text.replace(/《([^《》\n]{1,90})》|“([^”\n]{1,90})”|「([^」\n]{1,90})」|"([^"\n]{1,90})"/gu,
    (_, a, b, c, d) => mark({ target: (a ?? b ?? c ?? d).trim(), title: true }))
  if (/[《》“”「」『』"‘’]/u.test(text)) return
  return { text: text.replace(/[^\S\n]+/gu, ''), refs }
}

const doubt = /[吗嘛呢][呀啊哦]?[?!.。]*$|能不能|可不可以|能否|是否|要不要|会不会|可否|有没有|是不是|好不好|行不行|请问|为什么|为啥|几[点天时号]|什么时候|哪[天个里]|如何(?:取消|修改|设置)|怎么(?:取消|修改|设置)|你觉得|你想|你会|想不想|想知道|不确定|如果|假如|假设|要是|也许|可能|有空|有时间|视情况|比方|比如|例如|举例|示例|测试一下|开玩笑|随便说|说过|说的是|听说|据说|(?:他|她|有人|朋友|同事|我|你)说[:过让]|^(?:他说|她说|据说|听说|有人说)|转述|转发自|原文|引用|翻译|这句话|这段话|历史记录/u
const negative = /不(?:用|要|必|需要|想|能|会|打算|再|看|提醒|做|麻烦|确定|行|方便|是)|别(?!忘)|无需|没有|还没|没法|无法|算了|取消|撤销|作废|改到|改成|改为|推迟|延后|延期|改期|已(?:经|完成|安排|取消)|做完了|看过了|看完了|忘了吧|不必了/u
const fuzzy = /(?:晚|迟|慢|早)点(?:儿)?|稍后|一会儿?|等会|待会|回头|改天|哪天|以后再|有机会|下次|过几|过些|有空|每天|每晚|每周|每月|每隔|定期|大概|左右|差不多|或者|还是/u
const reminder = /提醒(?:一下|下|一下子)?我|叫醒我|叫我|喊我|通知我|催我|给我(?:设(?:置)?(?:一?个)?|加(?:一?个)?)提醒/u
const watch = /观看|看(?:一看|一下|看|完|掉|了)?|追完|追一下|补完|补看/u
const summarize = /总结|整理|梳理|归纳|复盘|汇总|概括/u
const chat = /我们(?:俩)?(?:之?前|昨天|今天|最近|刚才|上次)?(?:的)?(?:聊|说|谈|讨论|交流)|聊天|聊过|聊的|聊了|聊到|讨论|对话|交流|谈话|说过的内容|谈到的|私聊内容/u
const episode = new RegExp('第(' + num + ')(?:集|期|话|部|季|[pP])', 'u')
const feedback = /(?:再|来|后)?(?:告诉我|跟我说|和我说|给我说|跟我聊|和我聊|发我|回复我|回我|反馈|汇报|报给我|说说感想|发给(?![你我]的)|发到|给我发(?:结果|总结|反馈|感想)|把(?:结果|总结|感想|心得)(?:告诉|发给)我)/u
const risky = /下单|购买|买|付款|支付|转账|汇款|代付|充值|花钱|订票|订餐|预订|预约|支付|打赏|登录|登陆|注册|账号|帐号|改密|注销|删除|清空|卸载|安装|下载|运行|打开|发布|发表|上传|发帖|朋友圈|发到|转发|私信|群发|发群|群里|联系|发邮件|发短信|打个?电话|点赞|评论|投币|关注|发给(?!我|你的)|发送给(?!我|你的)/u
const command = /(?:请你?|麻烦你?|帮我|替我|给我|记得|记住|别忘了?|务必|安排|你(?:要|去|来|把|负责)|^把|^将)/u

function withoutTime(s: string) {
  return expand(s).replace(duration, '').replace(calendar, '').replace(dateWord, '').replace(period, '').replace(clock, '')
    .replace(/^(?:请你?|麻烦你?|你|给我|帮我|替我|到时候|到时|再|记得|别忘了?|安排|在|就|去|来|先|然后|还有|另外|顺便|也|要)+/u, '')
    .replace(/[吧呀啦哈哦啊,。!]+$/u, '')
}

function splitReport(text: string) {
  const verb = summarize.exec(text) ?? watch.exec(text)
  if (!verb) return [text] as const
  const end = verb.index + verb[0].length
  const m = feedback.exec(text.slice(end))
  if (!m) return [text] as const
  const before = text.slice(0, end + m.index)
  let pos = before.lastIndexOf(',') + 1
  if (pos < end) {
    // In “看第二集晚上告诉我”, only the clock following the action belongs to the report.
    const tail = before.slice(end)
    const idx = [dateWord, calendar, period, clock, duration, /[明今][早晚]/u]
      .map(re => re.exec(tail)?.index ?? tail.length)
    pos = end + Math.min(...idx)
  }
  return [before.slice(0, pos).replace(/,$/u, ''), text.slice(pos)] as const
}

function videoDetails(body: string, refs: Reference[]) {
  const ids = [...body.matchAll(/⟦(\d+)⟧/gu)].map(m => refs[Number(m[1])]!)
  const ep = episode.exec(body)
  const id = ids.find(ref => !ref.title)
  const part = ep ? numberOf(ep[1]!) : id?.episode
  if ((part !== undefined && !(part >= 1 && part <= 9999)) || (ep && episode.test(body.replace(ep[0], ''))) ||
      ids.filter(ref => !ref.title).length > 1 || ids.filter(ref => ref.title).length > 1) return
  let title = ids.find(ref => ref.title)?.target
  if (!ids.length) {
    if (body.length > 150) return
    const words = withoutTime(body).replace(episode, '').replace(watch, '')
      .replace(/^(?:把|将|去|先|再|继续|一下|一下子|给我|你|帮我|在|上|b站|哔哩哔哩|抖音|播放)+/iu, '')
      .replace(/(?:的|这个|那个|这部|那部|那条|这条|之前|上次|刚才|发给我|发给你|分享|推荐|说过|视频|短片|系列|合集|节目|剧集|连续剧|纪录片|动画|电影|番剧|看|一下|完|了|它|一遍|一集|掉)+$/u, '')
    if (words.length >= 2 && words.length <= 50 && !/那个|这个|刚才|上次|之前|刚发|前面|那[一部条个套期]|这[一部条个套期]|发的|发给|给你|说的|推荐的|你我|我们|咱们|你|我/u.test(words)) title = words
  }
  if (title && (marker.test(title) || /提醒我|取消|推迟|改到|把.*发给/u.test(title))) return
  const target = id?.target || title
  return { title: '观看' + (title ? '《' + title + '》' : '视频') + (part ? '第' + part + '集' : ''),
    ...(target ? { target } : {}), ...(part ? { episode: part } : {}) }
}

function makePlan(raw: string, refs: Reference[], at: number, offset: number, base: number): Plan | undefined {
  const s = raw.replace(/^(?:另外|还有|然后|再就是|接着|顺便|以及|再|并且|并)+/u, '')
  if (!s || negative.test(s) || doubt.test(s) || fuzzy.test(s) || (/最近/u.test(s) && !summarize.test(s))) return
  const [body, report] = splitReport(s)
  if (/^(?:我|他|她|咱们)|你还记得|(?<![帮替给醒诉知叫喊催和跟陪])(?:我|我们|咱们|他|她)(?:要|想|打算|准备|计划|来|去|会|看)|怎么样|如何|好不好|看过|看的|好看|了没|真不错|真快|很精彩|你(?:喜欢|知道|觉得)|^(?:你)?(?:昨天|前天|以前|刚刚|刚才|上次)(?!.*(?:总结|整理))|^(?:你)?(?:现在|正在)在/u.test(body)) return
  const remind = reminder.exec(body)
  const summary = summarize.exec(body)
  const video = watch.test(body) && (episode.test(body) || marker.test(body) || /视频|系列|合集|短片|纪录片|番剧|电影|动画|第.+集/u.test(body))
  const wants = command.test(body) || !!report || /^(?:整理|总结|梳理|归纳|复盘|汇总|概括)/u.test(body) ||
    (timeCue(body) && /你|把|将/u.test(body))
  const highImpact = risky.test(s)
  const action = remind ?? summary ?? watch.exec(body)
  const before = action ? body.slice(0, action.index) : body
  // Dates in the source material ("总结昨天的聊天") do not schedule an action.
  const source = before.search(/把|将|我们|咱们|(?:今天|昨天|前天|刚才|刚刚|上次|最近)(?:的)?(?:聊|交流|对话|讨论|说)/u)
  const trigger = summary && !remind ? (source < 0 ? before : before.slice(0, source)) :
    remind && timeCue(before) ? before : body
  const explicit = timeCue(trigger)
  const when = schedule(trigger, at, offset, base) ?? (summary && !remind && /今天/u.test(trigger) &&
    !/上午|早上|早晨|清晨|中午|下午|傍晚|今晚|晚上|凌晨|点|[:：]|明天|昨天|后天|\d/u.test(trigger) ? at : undefined)
  if ((explicit && when === undefined) || (remind && when === undefined)) return
  const dueAt = when ?? at
  const reportAt = report && timeCue(report) ? schedule(report, at, offset, dueAt, true) : dueAt
  if (reportAt === undefined || reportAt < dueAt) return
  const times = { dueAt, reportAt }
  if (remind) {
    if (/他|她|朋友|同事|别人|有人|说|让我|发消息/u.test(before) || marker.test(body)) return
    const after = body.slice(remind.index + remind[0].length)
    const topic = (timeCue(before) ? after : withoutTime(after))
      .replace(/^(?:一下|一下子|下|要|记得|去|该|关于|:)+/u, '').replace(/[吧呀啦哈哦啊,。!]+$/u, '')
    const subject = topic || (remind[0] === '叫醒我' ? '起床' : '')
    if (!subject || /^(?:一下|这件事|那件事|那个|这个|什么|你|我|到时候|的.+|了.*|过.*)$/u.test(subject) || subject.length > 100) return
    return { kind: 'reminder', title: '提醒我' + subject, ...times, prerequisite: '到达提醒时间且主人私聊通道可用' }
  }
  if (!wants && !(explicit && (video || summary && chat.test(body)))) return
  if (!highImpact && video) {
    const details = videoDetails(body, refs)
    if (!details) return
    return { kind: 'video', ...details, ...times, prerequisite: '定位对应视频和集数，确认可访问并完成观看' }
  }
  if (!highImpact && summary && chat.test(body) && !marker.test(body)) {
    return { kind: 'summary', title: body.slice(trigger.length).replace(/^(?:把|将)/u, '').slice(0, 100),
      ...times, prerequisite: '仅使用当前主人已授权且仍可用的交流记录' }
  }
  if (!wants || !/(?:购买|付|买|订|转账|查|搜|找|处理|写|讲|发|做|准备|学习|读|检查|制作|设计|安排|看|帮忙|研究|完成|修复|跟进|陪我|整理|总结|翻译|联系|发布|登录|操作|打电话)/u.test(body) && !highImpact) return
  if (!highImpact && !explicit && !report && !/待办|任务|安排|跟进|答应|承诺/u.test(body)) return
  const title = (withoutTime(body) + (report && highImpact ? '，' + withoutTime(report) : '')).replace(/⟦\d+⟧/gu, '指定内容')
  if (title.length < 2) return
  return { kind: 'manual', title: title.slice(0, 100), ...times, prerequisite: '需要主人确认并手动处理，不自动操作或外发' }
}

function clauses(text: string) {
  const result: string[] = []
  const action = (s: string) => reminder.test(s) || watch.test(s) || summarize.test(s) || risky.test(s)
  // A separate sentence may specify only the feedback time of the preceding task.
  const joined = text.replace(/[。;]\s*(?=[^,。;!\n]{0,12}(?:告诉我|跟我说|反馈|汇报|回复我|发给我))/gu, ',')
  for (const sentence of joined.split(/[。!;\n]+/u)) {
    if (!sentence || /[?]/u.test(sentence.replace(/(?:怎么样|如何|好不好看)\?$/u, '')) ||
        /如果|假如|要是|举例|比如|例如|转述|原文|他说|她说|你说过|我说过/u.test(sentence)) continue
    let current = ''
    for (const part of sentence.replace(/(?:然后|另外|并且|还有|以及|并|和)(?=.{0,14}(?:提醒我|叫我|整理|总结|看))/gu, ',')
      .split(/[,、]/u)) {
      if (!part) continue
      const external = risky.test(part) && (watch.test(current) || summarize.test(current))
      if (current && action(current) && action(part) && !external && (!feedback.test(part) || reminder.test(part))) {
        result.push(current)
        current = ''
      }
      current += (current && action(current) ? ',' : '') + part
    }
    if (current) result.push(current)
  }
  return result
}

function accepted(text: string) {
  return !negative.test(text) && !doubt.test(text) && !/[?]|拒绝|办不到|不能|不行|不确定|不保证|尽量|试试看|失败|无法|做不到|未能|未必|但是|不过|抱歉|对不起|暂时不/u.test(text) &&
    /^(?:好[的呀啊哒嘞咧哦]?|行|收到|没问题|可以|明白|放心|记下了|记住了|交给我|嗯+|我(?:会|一定|来|记住|记下|答应|保证|帮你|这就)|(?:明天|今天|后天|今晚|明早|明晚).{0,8}我会)/u.test(text)
}

/** Only an owner request can supply a plan. A delivered reply can acknowledge it,
 * never replace its action, target, scope or time, even when previous is empty. */
export function parseCommitments(text: string, at: number, offset: number, previous?: string): Plan[] {
  if (!valid(at, offset)) return []
  if (previous !== undefined) {
    const reply = prepare(text)
    if (!reply || !accepted(reply.text)) return []
  }
  const owner = prepare(previous ?? text)
  if (!owner || /(?:^|[。!;,\n])(?:算了|不用了|取消吧|别了|撤销吧)/u.test(owner.text)) return []
  const plans = new Map<string, Plan>()
  let base = at
  for (const part of clauses(owner.text)) {
    const plan = makePlan(part, owner.refs, at, offset, base)
    if (!plan) continue
    plans.set(JSON.stringify(plan), plan)
    base = plan.dueAt
    if (plans.size === 8) break
  }
  return [...plans.values()]
}

const defer = /改(?:到|在|为|成|至)|推迟(?:到|至)?|延(?:期|后|迟)(?:到|至)?|改期(?:到|至)?|挪到|移到|换到/u
const cancel = /取消|撤销|作废|(?:不必|不用|无需|别|不要)(?:再|给我|帮我|你|继续|去)*(?=提醒|通知|叫我|看|做|整理|总结|跟进)|不用了|算了/u
function changeSubject(s: string) {
  return withoutTime(s).replace(episode, (_, n: string) => '第' + numberOf(n) + '集').replace(/^(?:请|帮我|给我|你|先|把|将|那就|刚才|刚刚|之前|上次|这个|那个|这条|那条|这次|那次|的|关于|一下|提醒我|通知我|叫我|去|看)+/u, '')
    .replace(/(?:的|了|吧|掉|一下|任务|待办|计划|承诺|提醒|通知|这件事|那件事|这条|那条|那个|这个|再|就|先|给我|帮我|提醒我|看)+$/u, '')
}

export function taskChange(text: string, at: number, offset: number):
  { action: 'cancel' | 'defer'; subject: string; dueAt?: number } | undefined {
  if (!valid(at, offset)) return
  const input = prepare(text)
  if (!input) return
  const s = input.text.replace(/[。!]+$/u, '')
  if (doubt.test(s) || /^(?:我|他|她)|没有|并未|没取消|未取消|不取消|不改|我想取消|提醒我.*(?:取消|作废|撤销)|[?。!;\n]|不(?:用|要|必|想|能|会|是|打算)(?:再)?(?:取消|推迟|延期|改|撤销)|别(?:再)?(?:取消|推迟|延期|改|撤销)|已经|还没|没法|无法|全部|所有|订单|机票|火车票|酒店|航班|订阅|关注|会员|预约|付款|转账|会议改|取消会议|取消约会|不推迟|不延期/u.test(s)) return
  const move = defer.exec(s)
  const stop = cancel.exec(s)
  if (!!move === !!stop) return
  const match = move ?? stop!
  const before = s.slice(0, match.index)
  const after = s.slice(match.index + match[0].length)
  const named = before + (move ? '' : after)
  if (/(?:和|以及|还有|,|、)/u.test(named) || cancel.test(named) || defer.test(named)) return
  const subject = changeSubject(named.replace(/⟦(\d+)⟧/gu, (_, i) => {
    const ref = input.refs[Number(i)]
    return ref?.title ? ref.target : '视频'
  }))
  if (subject.length > 80 || /说|告诉我|为何|如何|怎么|建议|记得|能帮|据说|忘了|过了/u.test(subject)) return
  if (!move) return { action: 'cancel', subject }
  if (fuzzy.test(after) || defer.test(after) || cancel.test(after)) return
  const relative = /^(?:半|[一二两三四五六七八九十\d]+)个?半?(?:分钟|小时|天)$/u.test(after)
  const dueAt = schedule(relative ? after + '后' : after, at, offset)
  if (dueAt === undefined || !/^(?:再)?(?:提醒我|提醒|看|做|执行|处理|吧|了|再说)*$/u.test(withoutTime(after))) return
  return { action: 'defer', subject, dueAt }
}
