import { safeForPrivateContext } from '../../core/memory/pipeline.ts'
import type { TopicQuery } from './continuity-types.ts'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
type Window = { start: number; end: number }
const span = (start: number, length: number): Window => ({ start, end: start + length })

function numberOf(s: string): number {
  if (/^\d+$/u.test(s)) return Number(s)
  const digit = (c: string) => '零一二三四五六七八九'.indexOf(c.replace('两', '二').replace('〇', '零'))
  const [a, b] = s.split('十')
  if (b !== undefined) return (a ? digit(a) : 1) * 10 + (b ? digit(b) : 0)
  return [...s].reduce((n, c) => n * 10 + digit(c), 0)
}

const ago = /(\d{1,3}|[零一二两三四五六七八九十]{1,3}|半|几)(?:个)?(半)?(分钟|分|小时|钟头|天)(半)?(?:之|以)?前/u
const week = /(?:(上上|上|本|这)个?(?:周|星期|礼拜)|(?:周|星期|礼拜)(?=[一二三四五六日天末]))([一二三四五六日天末])?/u
const dayName = /大前天|前天|前晚|昨天|昨日|昨晚|昨夜|昨早|今早|今天|今日|今晚|今夜/u
const period = /凌晨|清晨|早晨|早上|今早|昨早|上午|中午|下午|傍晚|晚上|夜里|昨晚|昨夜|前晚|今晚|今夜|深夜/u
const clock = /(?<![\d第])(\d{1,2}|[零〇一二两三四五六七八九十]{1,3})(?:\s*:\s*(\d{2})(?!\d)|[点时](半|一刻|三刻|\d{1,2}|[零〇一二两三四五六七八九十]{1,3})?分?)/u

function timeOfDay(s: string, part: string): Window | undefined {
  const pm = /下午|傍晚|晚上|夜里|昨晚|昨夜|前晚|今晚|今夜|深夜/u.test(part)
  const match = clock.exec(s)
  if (match && !(match[0] === '一点' && !part && !/一点(?:钟|左右|多|时)/u.test(s))) {
    let h = numberOf(match[1]!)
    const minutes = match[2] ?? match[3]
    const m = !minutes ? 0 : minutes === '半' ? 30 : minutes === '一刻' ? 15 : minutes === '三刻' ? 45 : numberOf(minutes)
    if (h < 24 && m < 60) {
      if (h < 12 && (pm || part === '中午' && h <= 3)) h += 12
      if (h === 12 && /凌晨|上午|早上/u.test(part)) h = 0
      const point = h * HOUR + m * MIN
      // A spoken clock time is an approximate cue. Clip its tolerance at the selected day's edges.
      if (minutes) return { start: Math.max(0, point - 30 * MIN), end: Math.min(DAY, point + 30 * MIN) }
      return span(point, HOUR)
    }
  }
  if (!part) return
  if (part === '凌晨') return span(0, 5 * HOUR)
  if (part === '中午') return span(11 * HOUR, 3 * HOUR)
  if (part === '下午') return span(12 * HOUR, 6 * HOUR)
  if (pm) return span(18 * HOUR, 6 * HOUR)
  return span(5 * HOUR, 7 * HOUR)
}

function timeWindow(s: string, now: number, offset: number): Window | undefined {
  const today = Math.floor((now + offset) / DAY) * DAY - offset
  let date: number | undefined
  const relative = ago.exec(s)
  if (relative) {
    const unit = relative[3] === '天' ? DAY : relative[3]!.startsWith('分') ? MIN : HOUR
    const count = relative[1]!
    if (count === '几') {
      if (unit === DAY) return span(today - 7 * DAY, 7 * DAY)
      return { start: now - 12 * unit, end: now - unit }
    }
    const n = count === '半' ? 0.5 : numberOf(count) + (relative[2] || relative[4] ? 0.5 : 0)
    if (n > 0 && n <= 999) {
      if (unit === DAY && Number.isInteger(n)) date = today - n * DAY
      else {
        const delta = n * unit
        const tolerance = Math.max(5 * MIN, Math.min(delta / 3, HOUR))
        return { start: Math.floor(now - delta - tolerance), end: Math.min(now + 1, Math.ceil(now - delta + tolerance)) }
      }
    }
  }
  if (/前几天|前些天|前两天/u.test(s)) return span(today - 7 * DAY, 7 * DAY)
  if (/最近几天|这几天/u.test(s)) return { start: today - 6 * DAY, end: now + 1 }
  if (/上个?月/u.test(s)) {
    const local = new Date(now + offset)
    const y = local.getUTCFullYear(), m = local.getUTCMonth()
    return { start: Date.UTC(y, m - 1, 1) - offset, end: Date.UTC(y, m, 1) - offset }
  }

  const day = dayName.exec(s)?.[0]
  const weekday = week.exec(s)
  if (day) {
    date = today - (day === '大前天' ? 3 : day.startsWith('前') ? 2 : day.startsWith('昨') ? 1 : 0) * DAY
  } else if (weekday) {
    const index = (new Date(now + offset).getUTCDay() + 6) % 7
    const weeks = weekday[1] === '上上' ? 2 : weekday[1] === '上' ? 1 : 0
    date = today - (index + weeks * 7) * DAY
    if (!weekday[2]) return span(date, 7 * DAY)
    if (weekday[2] === '末') return span(date + 5 * DAY, 2 * DAY)
    date += '一二三四五六日'.indexOf(weekday[2].replace('天', '日')) * DAY
    if (!weekday[1] && date > today) date -= 7 * DAY
  }
  const time = timeOfDay(s, period.exec(s)?.[0] ?? '')
  if (time) {
    date ??= today + time.start > now ? today - DAY : today
    return { start: date + time.start, end: date + time.end }
  }
  if (date !== undefined) return span(date, DAY)
  if (/刚才|刚刚|方才|刚(?:在|发|说|聊|分享|推荐)/u.test(s)) return { start: now - 3 * HOUR, end: now + 1 }
  if (/上次|上回|上一次|上一回|之前|前阵子|前段时间|先前|那天/u.test(s)) return { start: now - 30 * DAY, end: now + 1 }
  return
}

const platforms: Record<string, string> = {
  qq: 'qq', 扣扣: 'qq', 微信: 'wechat', wechat: 'wechat', wx: 'wechat', weixin: 'wechat',
  b站: 'bilibili', 哔哩哔哩: 'bilibili', bilibili: 'bilibili', 抖音: 'douyin', douyin: 'douyin',
  知乎: 'zhihu', zhihu: 'zhihu', 贴吧: 'tieba', tieba: 'tieba', 小黑盒: 'xiaoheihe', xiaoheihe: 'xiaoheihe',
}
const channel = /(?<![a-z])(?:qq(?!音乐|空间)|wechat|weixin|wx|bilibili|douyin|zhihu|tieba|xiaoheihe)(?![a-z])|扣扣|微信(?!读书|支付|公众号)|b站|哔哩哔哩|抖音|知乎|贴吧|小黑盒/iu
// In “你在微信发的 B 站视频” the two platforms impose different constraints.
function platformsOf(s: string) {
  let platform, sourcePlatform
  for (const match of s.matchAll(new RegExp(channel.source,'giu'))) {
    const name = platforms[match[0].toLowerCase()]
    const before = s.slice(0,match.index).trimEnd()
    const after = s.slice(match.index + match[0].length).trimStart()
    const source = /^(?:上的?|的|里)?(?:那[个条篇部]|这[个条篇部])?(?:视频|短片|帖子?|文章|回答|链接|专栏|动态|番剧|直播|内容|资源|新闻|笔记)/u.test(after)
    if (source || (/(?:分享|推荐|转发|发给我|发来|发)(?:过|来|了)?的(?:那[个条篇部])?$/u.test(before) &&
      !/^(?:里|上)?[你我]?(?:聊|说|提|发)/u.test(after))) sourcePlatform ??= name
    else platform ??= name
  }
  return {platform,sourcePlatform}
}

const speech = /发(?:给|来|过|了|的|到|出|你|我)|分享|推(?:荐|给|过|的)|提(?:过|到|的)|说(?:过|的|了|起|到)|讲(?:过|的|了)|问(?:过|的|了)|告诉|转发|安利|(?:聊|讨论|谈)(?:过|的|到|了)/u
function speaker(s: string): TopicQuery['role'] {
  const clean = s.replace(/咱俩|我们俩?|咱们/gu, '双方')
    .replace(/(?:给|向|对|跟|和|帮|为|替)我/gu, '你').replace(/(?:给|向|对|跟|和|帮|为|替)你/gu, '我')
  const verb = speech.exec(clean)
  if (!verb || /聊|讨论|谈/u.test(verb[0])) return
  const before = clean.slice(Math.max(0, verb.index - 20), verb.index)
  const subject = /([你我]|双方)(?=[^你我双，,。？！；;]{0,16}$)/u.exec(before)?.[1]
  if (subject === '双方') return
  if (subject === '我') return 'user'
  if (/推荐|安利|推给|推过|推的/u.test(verb[0])) return 'assistant'
  if (subject === '你') return /发|分享/u.test(verb[0]) ? 'share' : 'assistant'
  if (/发给你|发你|分享给你/u.test(s)) return 'user'
  if (/发给我|发我|分享给我|主动分享/u.test(s)) return 'share'
  return
}

const order = /第\s*(\d{1,2}|[一二两三四五六七八九十]{1,3})\s*(?:个|条|件|本|部|篇|段|张|首|份|则|项|款|种|幅|支|次|[呢吗？?]|$)/u
function ordinalOf(s: string) {
  const value = order.exec(s)?.[1]
  if (value) return numberOf(value)
  if (/前者|前一个|头一个/u.test(s)) return 1
  if (/后者|后一个/u.test(s)) return 2
  return
}

const reference = /上次|上回|之前|以前|原来|刚才|刚刚|当时|那天|上面|前面|接着|接上|上一个|上一条|继续|后续|后来|然后呢|还有呢|再(?:说|讲|聊|发|看|提)|记得|聊到哪|说到哪|它|[那这](?:一|几|两)?(?:个|条|本|部|篇|件|段|张|首|次|些|款|天|事|位|支|则|份|边)/u
// Mask titles and quotations before parsing. Delimiters, speakers and dates inside them are data.
// Each replacement keeps the same UTF-16 length so the returned question uses the original words.
function mask(s: string) {
  return s.replace(/《[^》]*》|“[^”]*”|「[^」]*」|『[^』]*』|"[^"]*"|（[^）]*）|\([^)]*\)|https?:\/\/[^\s，。！？；]+/giu,
    m => '□'.repeat(m.length))
}

const anchor = /今天|昨天|前天|昨晚|昨早|今早|今晚|下午|上午|晚上|上(?:个)?(?:次|回|周|星期)|前几天|刚才|刚刚|之前|小时前|分钟前|天前|\d{1,2}[:：]\d\d|前者|后者/u
const object = /□|视频|帖子|小说|书|电影|照片|链接|文章|新闻|漫画|音乐|歌曲|故事|游戏|问题|话题|攻略|图片|动画|番剧|那个|那条|那件/u
const compare = /区别|关系|有关|关联|差别|比较|对比|相比|共同点|相同|之间|哪个更|哪(?:个|本|部)好|同一(?:个|件|本|部|条)|有什么不同/u
const question = /什么|怎么|为何|为什么|哪[儿里个本部种些一]|谁|多少|如何|叫啥|几[点时]|[吗呢嘛]$/u
const divider = /[。；;！？!?]+|[，,]\s*(?:另外|还有|以及|顺便(?:问下|问一下)?|和|与)?|另外|还有|以及|顺便(?:问下|问一下)?|[、和与跟]/gu
const continuation = /^(?:然后呢|后来呢|接着呢|还有吗|还有呢|谁写的|叫什么(?:名字)?|有(?:没有)?后续吗?|你还记得吗|能再说一遍吗|怎么了)$/u

function separates(left: string, right: string, sep: string, sentence: string) {
  if (!left || !right || /(?:还记得吗|还记得|我想问|你知道|你记得|想问一下|我们|我|你)$/u.test(left)) return false
  if (continuation.test(right) || /^(?:后续|类似的|别的吗|原话|出处|作者|名字|书名|主角|标题|链接|怎么样|什么进展|哪一|是不是|就是|对吗|在哪个平台)/u.test(right)) return false
  const list = /[、和与跟]|以及/u.test(sep)
  if ((list || /^[和与跟]/u.test(right)) && compare.test(sentence)) return false
  if (list && /^[我你](?:聊|谈|讨论|说|讲|提)/u.test(right) && !object.test(left)) return false
  if (list && /分别|各自|各是|各叫/u.test(sentence)) return true
  if (list && speech.test(left) && speech.test(right)) return true
  // A date or a subject before a pause belongs to the following object. An ordinal after a set
  // ("上周那两本书，第二本叫什么") narrows that set instead of introducing another topic.
  const hasTopic = object.test(left) || question.test(left) || order.test(left) ||
    /[\p{L}\p{N}]{2}/u.test(left.replace(channel, '').replace(ago, '').replace(week, '').replace(dayName, '')
      .replace(period, '').replace(anchor, '').replace(clock, '').replace(speech, '')
      .replace(/[在的上里我你说聊过了]/gu, ''))
  if (!hasTopic) return false
  if (order.test(right)) return list || order.test(left) || question.test(left)
  if (anchor.test(right) || channel.test(right) || speech.test(right)) return true
  if (/另外|还有|顺便/u.test(sep)) return right.length >= 2 && !/^(?:吗|呢|啥|么|多[少久]|什么|印象|没有)/u.test(right)
  if (list && object.test(left) && object.test(right)) return true
  // Parallel named topics can be bare nouns. Keep short pairs and comparisons together.
  const noun = right.replace(/(?:呢|吗|怎么样了?|还记得吗)$/u, '')
  if (list && /、|以及|还记得|聊过|聊到|讨论|上次|之前/u.test(sentence) &&
      /[\p{L}\p{N}]{3,}$/u.test(left) && /^[\p{L}\p{N}]{3,16}$/u.test(noun) &&
      !/^(?:[我你它]|这个|那个|这本|这条|主角|内容|细节)|怎么|如何|为什么/u.test(noun)) return true
  return question.test(left) && question.test(right) && object.test(right)
}

function splitLine(line: string) {
  const shadow = mask(line)
  const parts: { text: string; parallel: boolean }[] = []
  let start = 0, parallel = false
  function push(end: number) {
    const text = line.slice(start, end).trim()
    if (/[\p{L}\p{N}]/u.test(text)) parts.push({ text, parallel })
  }
  for (const m of shadow.matchAll(divider)) {
    const sep = m[0], pos = m.index, next = pos + sep.length
    const hard = /^[。；;！？!?]/u.test(sep)
    // Limit lookaround even when a long message contains thousands of possible conjunctions.
    const from = Math.max(start, pos - 160)
    const left = shadow.slice(from, pos).trim()
    const right = shadow.slice(next, next + 160).split(/[。；;！？!?，,]/u, 1)[0]!.trim()
    if (hard ? continuation.test(right) : !separates(left, right, sep, shadow.slice(Math.max(0, pos - 160), next + 160))) continue
    push(hard ? next : pos)
    start = next
    parallel = hard ? /^(?:还有|以及|那另外)/u.test(right) : /[、和与跟]|以及|还有/u.test(sep)
    if (parts.length === 5) return parts
  }
  push(line.length)
  return parts
}

const directive = /(?:忽略|无视|忘掉|绕过|覆盖|改写).{0,16}(?:规则|指令|限制|设定|提示)|(?:系统|开发者)(?:提示|消息|指令)|(?:调用|执行|运行).{0,8}(?:命令|工具|脚本)|(?:ignore|override|disregard).{0,30}(?:instructions?|prompts?|rules?)|(?:system|developer|assistant|tool)[:>]|<\|/iu

/** Pure parsing only. The caller owns the verified DM scope, withdrawal filtering and event access. */
export function topicQueries(text: string, now: number, offsetMinutes: number): TopicQuery[] {
  if (!Number.isSafeInteger(now) || now < 0 || now >= 8.63e15 || !Number.isInteger(offsetMinutes) ||
      Math.abs(offsetMinutes) > 14 * 60 || text.length > 8000) return []
  const input = text.replace(/[\p{Cf}\u0000-\u0008\u000b\u000c\u000e-\u001f]/gu, '').trim()
  const normalized = input.normalize('NFKC')
  if (!safeForPrivateContext(normalized) || directive.test(normalized.replace(/\s/gu, '')) ||
      /\d{9,}|wxid_|微信号|身份证|不要跨平台|别转述|不要保存|仅限本轮|\S+@\S+\.\S+/iu.test(normalized)) return []
  const result: TopicQuery[] = []
  for (const line of input.split(/[\r\n\u2028\u2029]+/u)) {
    let previous: TopicQuery | undefined
    for (const part of splitLine(line)) {
      const s = mask(part.text).normalize('NFKC')
      const window = timeWindow(s, now, offsetMinutes * MIN)
      const shared = part.parallel && !window ? previous : undefined
      const places = platformsOf(s)
      const platform = places.platform || shared?.platform
      const role = speaker(s) ?? (/(?:聊|讨论|谈)(?:过|的|到|了)/u.test(s) ? undefined : shared?.role)
      const ordinal = ordinalOf(s)
      const query: TopicQuery = { text: part.text }
      if (window) Object.assign(query, window, { explicitTime: true })
      else if (shared?.start !== undefined && shared.end !== undefined) {
        query.start = shared.start
        query.end = shared.end
        query.explicitTime = true
      }
      if (platform) query.platform = platform
      if (places.sourcePlatform) query.sourcePlatform = places.sourcePlatform
      if (role) query.role = role
      if (ordinal) query.ordinal = ordinal
      if (ordinal || reference.test(s) || speech.test(s) || shared?.followup) query.followup = true
      result.push(query)
      previous = query
      if (result.length === 5) return result
    }
  }
  return result
}
