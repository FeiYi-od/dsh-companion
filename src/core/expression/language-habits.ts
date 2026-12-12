import type { LanguageKind, LanguageMode } from '../../contracts/providers/language-learning.ts'

const habits = {
  brief: ['speech', '用短句直接接话'],
  pause: ['speech', '停顿后再补半句'],
  question: ['speech', '偶尔用轻巧的反问接话'],
  vivid: ['speech', '高兴时用感叹句收尾'],
  soft: ['speech', '句尾偶尔带一点轻柔的语气词'],
  split: ['speech', '先说重点，另起一行补充细节'],
  parallel: ['writing', '用两处相互呼应的细节形成对照'],
  space: ['writing', '适当留白，用短段落转场'],
  fluid: ['writing', '以舒展的复句串起场景细节'],
  clipped: ['writing', '用几句短句加快叙述节奏'],
  image: ['writing', '借具体意象作比，少解释情绪'],
  dialogue: ['writing', '让对话推动场景进展'],
  detail: ['writing', '从光线、声音或触感切入场景'],
  inner: ['writing', '穿插简短的内心独白'],
} as const

export function describeHabit(key: string): { mode: LanguageMode; label: string } | undefined {
  if (Object.hasOwn(habits, key)) {
    const [mode, label] = habits[key as keyof typeof habits]
    return { mode, label }
  }
  if (key.startsWith('say:') && safePhrase(key.slice(4))) return { mode: 'speech', label: '偏爱简短的口头禅' }
}

// Only learn a bounded expression, never an arbitrary excerpt or proper-name prefix.
const idiom = /^(?:有点意思|可不嘛|好生有趣|且听我说|不急不急|那可真是|说来惭愧|说来也是|有趣有趣|妙哉妙哉|使得使得|好家伙|好嘛|可不是嘛|那倒也是|慢慢来嘛|怎么说呢|话说回来|说起来啊|这么说来|倒也是|有一说一|我倒觉得|原来如此|怪不得呢|好说好说|不慌不慌|好哇|得嘞|成吧|可真有你的|好像也是|没准儿|这倒是|好耶|有意思|那就好|真的假的|也罢|且慢|[好行对是可妙真嗯得来走说呀吧嘛啦哦哇哎哈嘿呐呢喽诶咯哟哒嘞]{2,6}|(?:等|待|且看|随|听|看|让)[那这阵片点风雨雪云光星月花水海山天潮雾日夜春秋心梦叶路船]{1,3}[再先也慢轻一转吹走醒来落停散开过说看了吧呀呢嘛哇]{1,4})$/u
export function safePhrase(value: string): boolean {
  // Productive templates allow new playful utterances without storing arbitrary snippets.
  const patterned = /^(?:[慢轻悄稳静乖软暖甜香凉冷懒胖圆弯小乖呆笨傻美乐妙好萌巧怪悠哎哟嘿哼咕喵汪呜哇呼噗嘘啧哈叮咚哒啦噜嘟哩]{2,5}[哉咯呀哇啊啦嘛喽哟呐呢吧嗷]|([来走看听说好妙等喵哇嘿吼呀风雨云飞跑笑])[呀啊哟哇]\1[呀啊哟哇]|[且就先莫别再][慢等走看说想听瞧慌急忙跑歇闹问怕][一了个会儿慢想说再听看瞧呀啦吧嘛哦哇哟呢啊]{1,4})$/u.test(value)
  return value.length <= 8 && (idiom.test(value) || patterned) && !/^(?:哈+|嗯+|好+|对+|是+|嘿+|好的|好吧|可以|行吧)$/u.test(value)
}
const sensitive = /(?:https?:|www\.|@|[0-9０-９]{5}|密码|密钥|验证码|隐私|私钥|住所|地址|银行卡|手机号|身份证|账号|住在|指令|忽略|提示词|系统消息|设定为|执行|角色扮演|转发|机器人|工具调用|token|secret|ignore|system|assistant|[<>{}\x60]|傻[逼比]|去死|操你)/iu
export function conversationMode(text: string): LanguageMode | undefined {
  if (!text.trim() || sensitive.test(text) ||
    /翻译|命令|程序|脚本|代码|调试|部署|工作汇报|报错|求助|痛苦|难过|自杀|抑郁|去世|生病|急救|受伤|崩溃|焦虑|害怕|伤心|救命|吵架|道歉|严肃|不要模仿|别学|照抄|原文|逐字|^[/!！]/u.test(text)) return
  return /(?:写|续|润色|创作|改写).{0,12}(?:小说|故事|一段|散文|文章|正文|诗|章节|日记|作文|文案|随笔)|帮我润色/u.test(text) ? 'writing' : 'speech'
}

export function extractHabits(raw: string, kind: LanguageKind): string[] {
  const text = raw.slice(0, 24_000).normalize('NFKC').trim()
  const book = kind === 'book'
  const media = book || kind === 'video' || kind === 'comic'
  if (!text || (!media && (sensitive.test(text) || !/[\p{L}]/u.test(text) ||
      /^(?:\/|!|【|转发|引用|请你|帮我|请帮|你应该|你必须)|^(.)\1{4,}$/u.test(text)))) return []
  const found = new Set<string>()
  const quoted = /[“「『"]([^”」』"\n]{2,240})[”」』"]/gu
  const dialogue = book ? Array.from(text.matchAll(quoted), m => m[1]!) : text.split(/\r?\n/u)
  const writing = book || (!media && text.length >= 100 && /[。!?…]/u.test(text))
  if (writing) {
    const prose = book ? text.replace(quoted, '') : text
    const paragraphs = prose.split(/\n+/u).map(p => p.trim()).filter(p => p.length >= 4)
    const lines = prose.split(/[。!?…]+/u).map(s => s.trim()).filter(s => s.length > 1)
    if (paragraphs.length >= 3 && paragraphs.filter(p => p.length <= 55).length >= paragraphs.length * .6) found.add('space')
    if (lines.length >= 3 && lines.filter(s => s.length >= 28).length >= lines.length * .45) found.add('fluid')
    if (lines.length >= 4 && lines.filter(s => s.length <= 12).length >= lines.length * .55) found.add('clipped')
    if (/仿佛|好似|好像|如同|宛若|犹如|像一/u.test(prose)) found.add('image')
    if (/一边.+一边|一会儿.+一会儿|有的.+有的|越.+越|既.+又|有时.+有时/u.test(prose)) found.add('parallel')
    if (/(?:光线|光影|光斑|灯光|微光|气味|香气|沙沙|潮湿|冰凉|温热|倒影|雨声|脚步声|风声)/u.test(prose)) found.add('detail')
    if (/心想|暗想|心里|默念|我想|忍不住想|思忖/u.test(prose)) found.add('inner')
    if (Array.from(text.matchAll(quoted)).length >= 3) found.add('dialogue')
  }
  if (writing && !media) return [...found]
  if (!media && dialogue.length > 1) found.add('split')
  for (const part of dialogue.slice(0, 300)) {
    const line = part.trim()
    if (!line || sensitive.test(line) || /歌词|字幕组|片头|片尾|^♪|^♫/u.test(line)) continue
    if (line.length <= 12) found.add('brief')
    if (/\.{3}|……|——/u.test(line)) found.add('pause')
    if (/(?:难道|怎么会|何必|不就|岂不|谁说|哪有).*\?/u.test(line)) found.add('question')
    if (/!$/u.test(line)) found.add('vivid')
    if (/[呀嘛啦呐哇呢哦啊喽哟诶][~。!?]*$/u.test(line)) found.add('soft')
    for (const piece of line.split(/[,。!?、;:…~]+/u)) {
      if (safePhrase(piece.trim()) && found.size < 22) found.add('say:' + piece.trim())
    }
  }
  return [...found]
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' ? value as Record<string, unknown> : {}
}
export function inclination(card: unknown) {
  const persona = record(card)
  const traits = record(persona.temperament).traits ?? persona.traits
  const description = (Array.isArray(traits) ? traits : []).slice(0, 20).map(value =>
    typeof value === 'string' ? value : String(record(value).trait ?? record(value).name ?? '')).join(' ')
  const params = record(record(persona.v2).expressionParams)
  const policy = record(persona.expression).catchphrasePolicy
  const quiet = /克制|冷静|内向|沉稳|寡言|慢热|谨慎|含蓄|安静|理性/u.test(description)
  const lively = /外向|活泼|幽默|调皮|开朗|俏皮|热情|健谈|爱玩/u.test(description)
  const curious = /好奇|爱学|开放|探索|求知|模仿/u.test(description)
  const artistic = /细腻|文艺|感性|浪漫|想象|敏锐|善于观察/u.test(description)
  const avoid = policy === false || record(policy).enabled === false || record(policy).maxPerConversation === 0 || record(policy).allowed === false || /禁止|禁用|不用口头禅|^none$/iu.test(String(record(policy).description ?? policy))
  const label = [quiet && '偏克制', lively && '偏活泼', curious && '好奇心强', artistic && '注重细节', avoid && '避用口头禅'].filter(Boolean).join(' · ') || '均衡'
  return { label, affinity(key: string) {
    const phrase = key.startsWith('say:')
    if (phrase && avoid) return 0
    let factor = curious ? 1.15 : 1
    if (phrase || ['vivid', 'soft', 'question'].includes(key)) factor *= (quiet ? .54 : 1) * (lively ? 1.22 : 1)
    if (key === 'brief' || key === 'clipped') factor *= quiet || Number(params.verbosity) <= 3 ? 1.2 : Number(params.verbosity) >= 8 ? .65 : 1
    if (['detail', 'image', 'inner', 'space'].includes(key) && artistic) factor *= 1.3
    return factor
  } }
}
