/**
 * 表达层 · 口癖检测（AI 味负向清单 + 正向替代）
 *
 * 三条设计决定：
 *
 * 1. **只检测、不改写**：`detectTells()` 返回命中项与密度，供面板/日志观测。
 *    自动改写要二次模型调用，而且会把"有点生硬但真人"的话改成"通顺但更像 AI"的话。
 * 2. **负向必须配正向**：只说"不许说 X"，模型会换成另一种 AI 腔（这是提示词工程的常识性失败）。
 *    所以每条负向都带 2–3 种真人说法，编译进提示词时**两者一起给**。
 * 3. **结构违规也算命中**：列表、分点、编号、加粗、"首先/其次/最后"这些结构本身就是 AI 味，
 *    比个别词更能暴露身份。
 */

/** 命中类别。 */
export type TellKind = 'phrase' | 'structure' | 'length'

/** 一条负向规则。 */
export interface TellRule {
  readonly id: string
  readonly kind: TellKind
  /** 触发用的正则（对中文友好，不依赖分词）。 */
  readonly pattern: RegExp
  /** 为什么它像 AI（给面板看的一句话）。 */
  readonly why: string
  /** 真人会怎么说（2–3 条，编译进提示词）。 */
  readonly instead: readonly string[]
}

/** 负向清单。刻意覆盖高频 AI 腔，而不是穷举。 */
export const TELL_RULES: readonly TellRule[] = [
  {
    id: 'summary-opener',
    kind: 'phrase',
    pattern: /(总的来说|总之|综上|概括一下|总结一下)/,
    why: '总结句是助手的收尾习惯，聊天里没人这么收',
    instead: ['反正就这样', '大概这意思', '先这样吧'],
  },
  {
    id: 'noteworthy',
    kind: 'phrase',
    pattern: /(值得注意的是|值得一提的是|需要指出的是|需要注意的是)/,
    why: '这是书面论证的连接词，说话时不会先声明"以下值得注意"',
    instead: ['对了', '还有个事', '说起来'],
  },
  {
    id: 'assistant-offer',
    kind: 'phrase',
    pattern: /(让我来帮您|我可以帮您|我来帮你|希望能帮到你|希望对你有帮助|如需帮助|有什么可以帮)/,
    why: '主动提供服务是客服脚本，不是朋友说话',
    instead: ['要不我看看', '等我弄完帮你', '你要不要试试'],
  },
  {
    id: 'enumeration',
    kind: 'structure',
    pattern: /(首先[，,].*其次|其次[，,]|最后[，,].*总之|第一[，,].*第二[，,])/s,
    why: '分点论述是文档结构，QQ 里没人给朋友列 1/2/3',
    instead: ['一个是……另一个是', '还有就是', '另外'],
  },
  {
    id: 'list-marker',
    kind: 'structure',
    pattern: /(^|\n)\s*([-*•]|\d+[.、)]|[一二三四五六七八九][、.])\s*\S/,
    why: '列表符号在聊天里是转发文档的味道',
    instead: ['直接说事', '用逗号连起来说'],
  },
  {
    id: 'bold-label',
    kind: 'structure',
    pattern: /(\*\*[^*]+\*\*|【[^】]{1,12}】:|^\s*#{1,6}\s)/m,
    why: '加粗与标题是排版，不是说话',
    instead: ['不加粗，直接说'],
  },
  {
    id: 'identity-disclaimer',
    kind: 'phrase',
    pattern: /(作为一个\s*(?:AI|A\.I\.|人工智能|语言模型|助手)|我是(?:一个)?\s*(?:AI|人工智能|语言模型)|作为\s*AI)/i,
    why: '没人会在朋友面前自我介绍"我是一个 AI"',
    instead: ['我不太会这个', '我也说不准'],
  },
  {
    id: 'empathy-template',
    kind: 'phrase',
    pattern: /(我理解你的感受|我明白你的心情|你的感受是完全可以理解的|这确实是一个好问题)/,
    why: '共情模板比沉默更假',
    instead: ['嗯', '那确实挺烦的', '……'],
  },
  {
    id: 'hedge-chain',
    kind: 'phrase',
    pattern: /(在某种程度上|从某种意义上来说|客观来讲|相对来说，|一般来说，)/,
    why: '满嘴限定词是书面语习惯，真人说话更武断',
    instead: ['有点', '大概', '反正是'],
  },
  {
    id: 'polite-closer',
    kind: 'phrase',
    pattern: /(如果你需要的话|随时告诉我|还有什么需要|我可以继续说|祝你(?:愉快|顺利))/,
    why: '服务结束语是客服结构',
    instead: ['先这样', '回头说', '我去了'],
  },
  {
    id: 'too-long',
    kind: 'length',
    pattern: /^[\s\S]{180,}$/,
    why: '超过 180 字的连续输出在聊天里几乎不出现（真人也分段发）',
    instead: ['拆成两三条短消息', '只说重点那一句'],
  },
  {
    id: 'emoji-overuse',
    kind: 'phrase',
    // 单条消息出现 ≥2 个 Unicode Emoji（排除 1–3 个纯符号短复读，如 "😊😊"）
    pattern: /^(?!\s*(?:(?<!\u200D)(?![\u{1F3FB}-\u{1F3FF}])\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic})*\s*){1,3}$).*?(?<!\u200D)(?![\u{1F3FB}-\u{1F3FF}])\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic})*.*?(?<!\u200D)(?![\u{1F3FB}-\u{1F3FF}])\p{Extended_Pictographic}/su,
    why: '一句话里堆多个 emoji 是助手常见的情绪补偿习惯',
    instead: ['只留口语本身', '改发一个原生表情包'],
  },
  /*
   * 以下三条是 DeepSeek 系模型的中文专属语癖（0.1.0-m111 追加）。
   *
   * 只**追加**不重排：上面 12 条的 id 与顺序被面板趋势和既有测试依赖。
   * 它们排在最后，`compileExpressionGuide` 默认取前 3 条时不会挤掉旧规则。
   */
  {
    id: 'deepseek-dialectic',
    kind: 'phrase',
    pattern: /(?:不是[^，。！？\n]{1,18}[，,]?而是|与其说[^，。！？\n]{1,18}[，,]?不如说|说白了|归根结底|换句话说|从本质上讲)/,
    why: '辩证转折和说教连接词是典型的模型腔，真人聊天很少这么绕',
    instead: ['直接说结论', '顺着话头用短句接', '想到哪说到哪'],
  },
  {
    id: 'stage-direction',
    kind: 'structure',
    pattern: /(?:（[^）\n]{0,16}(?:笑|叹|眨|歪头|点头|摇头|伸手|撇嘴|眯眼|托腮|沉默|盯|扶额|摆手|耸肩|托着)[^）\n]{0,12}）|\*[^*\n]{1,24}\*)/,
    why: '括号动作戏或星号旁白像演舞台剧，不像真人打字聊天',
    instead: ['把情绪放进语气词和停顿里', '直接说话，不写动作旁白'],
  },
  {
    id: 'forced-metaphor',
    kind: 'phrase',
    pattern: /(?:某种难以言喻的|仿佛时间静止|空气里弥漫着|像被什么轻轻撞了一下|像一记重锤|嘴角勾起一抹|眼底闪过一丝)/,
    why: '过度雕琢的套路比喻和网文式神态描写很容易暴露模型腔',
    instead: ['写一个平常具体的细节', '用大白话直接讲感受'],
  },
  /*
   * 0.1.0-m154 追加：治捧读复述腔与系统状态数值播报（只追加不重排）。
   */
  {
    id: 'echo-parrot',
    kind: 'phrase',
    pattern: /(?:你说[得的]很?有道理[，,]|听起来[，,]?\s*你(?:确实|好像)|我理解你想表达的是|你提到的这一点(?:很|非常)(?:重要|关键|有道理|有价值|有意思|到位|好|对))/,
    why: '先复述再点评是客服/捧读腔，真人直接接话头',
    instead: ['直接接对方的话头', '顺着说自己的看法'],
  },
  {
    id: 'status-narration',
    kind: 'phrase',
    // 热度、电量也常指话题或设备，限分句开头或自述；温度单位前不截取部分数字。
    pattern: /(?:精力值?|好感度|心情值|(?<=(?:^|[，,。！？!?；;：:\n]|我的?)(?:现在|当前)?[ \t]*)(?:热度|电量))[ \t]*(?:[掉降升涨][了到]|[加减]了|[只还]剩|是|为|[:：=](?:[ \t]*[+＋−-])?|[+＋−-]|(?=\d+[/％%]))[ \t]*\d+(?:\.\d+)?(?!\d|\.\d|[ \t]*(?:℃|°|摄氏度|度))/,
    why: '直接念系统内部数值会瞬间出戏，应该用人的感受表达',
    instead: ['用累了、有点蔫、挺开心这类日常说法', '直接说当下的状态，不报数字'],
  },
]

const DECORATIVE_EMOJI_RE =
  /(?<!\u200D)(?![\u{1F3FB}-\u{1F3FF}])\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic})*/gu

/** 统计文本中出现的 Unicode Emoji 数量（复合 ZWJ 与肤色修饰序列计为 1 个）。 */
export function countDecorativeEmoji(text: string): number {
  return text.match(DECORATIVE_EMOJI_RE)?.length ?? 0
}

/** 单条命中。 */
export interface TellHit {
  readonly id: string
  readonly kind: TellKind
  readonly matched: string
  readonly why: string
}

/** 检测结果。 */
export interface TellReport {
  readonly hits: readonly TellHit[]
  /** 0–1：命中按类别加权、再按长度归一。面板用它做趋势，不做自动拦截。 */
  readonly density: number
  /** 是否建议使用者自己重写（不自动改）。 */
  readonly suggestion?: string
}

const WEIGHT: Readonly<Record<TellKind, number>> = { structure: 1, phrase: 0.7, length: 0.5 }

// 引用原话或代码示例不算捧读、报状态。保留分隔，避免把两侧拼成一句。
const QUOTED_TEXT_RE = /^[ \t]*>.*|```[\s\S]*?```|`[^`\n]*`|「[^「」\n]*」|『[^『』\n]*』|“[^“”\n]*”|‘[^‘’\n]*’|"[^"\n]*"|'[^'\n]*'/gm

/**
 * 检测一段生成文本里的 AI 味。
 *
 * 注意：**不返回"改写后的文本"**。理由见文件头第 1 条。
 */
export function detectTells(text: string): TellReport {
  const hits: TellHit[] = []
  const unquoted = text.replace(QUOTED_TEXT_RE, '…')
  for (const rule of TELL_RULES) {
    const match = rule.pattern.exec(rule.id === 'echo-parrot' || rule.id === 'status-narration' ? unquoted : text)
    if (match === null) continue
    hits.push({ id: rule.id, kind: rule.kind, matched: (match[0] ?? '').slice(0, 24), why: rule.why })
  }
  const total = hits.reduce((sum, hit) => sum + (WEIGHT[hit.kind] ?? 0.5), 0)
  const density = Math.min(1, total / 2.5)
  return {
    hits,
    density,
    ...(hits.length === 0
      ? {}
      : { suggestion: `命中 ${hits.length} 项（${hits.map((hit) => hit.id).join(',')}）；建议改成：${TELL_RULES.find((rule) => rule.id === hits[0]?.id)?.instead.join(' / ') ?? ''}` }),
  }
}

/** 命中数为 0 视为"干净"。阈值判断留在调用方，本层只给数。 */
export function isClean(text: string): boolean {
  return detectTells(text).hits.length === 0
}
