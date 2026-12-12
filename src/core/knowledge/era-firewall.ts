/**
 * 时代防火墙（Era Firewall）。
 *
 * ## 这个文件解决的核心问题
 *
 * 用户的原话：
 * > 避免古风角色突然冒出网络热梗，或者像示例角色这样泡在故纸堆里的慢热修复师
 * > 满嘴「家人们谁懂啊」
 *
 * 关键洞察：**同一个世界观里，不同人设懂的梗也完全不同。**
 * 现代都市的两个角色，一个网瘾大学生、一个文博修复师，对「绝绝子」的反应
 * 应该是完全相反的 —— 一个秒懂接梗，一个真的不知道你在说什么。
 *
 * 所以这里有**两道闸**，顺序不能反：
 * ```
 * 第一道  题材闸：这个词在这个世界存不存在？（古风没有"多巴胺"）
 * 第二道  人设闸：就算存在，这个人懂不懂？（修复师不懂新梗）
 * ```
 *
 * ## 为什么"不懂"比"懂"更重要
 *
 * 让模型装懂很容易（它什么都懂），难的是让它**装不懂**。
 * 而装不懂恰恰是反差萌的来源 —— 一个严肃的修复师认真地问
 * 「你说的『破防』是字面意思吗？什么破了？」
 */

import type { Genre } from './genre.ts'
import { lexiconOf, scanLexicon } from './genre-lexicon.ts'

/**
 * 遇到超纲概念时的处理方式。
 *
 * ```
 * natural-ignorance    自然不懂并反问 —— 适合低网感、性格直的人
 * worldview-translate  用本世界概念强行脑补 —— 适合博学、爱解释的人
 * pretend-know         假装懂了糊过去 —— 适合好面子、不愿示弱的角色
 * ```
 * `pretend-know` 是刻意留的：不是所有角色都愿意承认自己不懂。
 */
export type AnachronismHandling = 'natural-ignorance' | 'worldview-translate' | 'pretend-know'

export const ANACHRONISM_HANDLINGS: readonly AnachronismHandling[] = [
  'natural-ignorance',
  'worldview-translate',
  'pretend-know',
]

/**
 * 网感的档位。
 *
 * 用档位而不是直接拿 0-100 去比，因为**百分比本身没有语义** ——
 * 用户填 25 和填 30 有什么行为差异？说不出来。
 * 分档之后每一档都有明确的行为契约，面板上也能解释清楚。
 */
export type SavvinessTier = 'offline' | 'low' | 'medium' | 'high'

export function savvinessTier(savviness: number): SavvinessTier {
  if (savviness < 15) return 'offline'
  if (savviness < 40) return 'low'
  if (savviness < 70) return 'medium'
  return 'high'
}

/**
 * 每一档能听懂的热度**下限**（0-100）：低于它就不懂。
 *
 * ## 方向很重要
 *
 * `popularity` 是**传播热度** —— 越高说明越多人用，也就越容易碰到。
 * 所以网感低的人是"只懂高热度的国民级梗，不懂冷门的"，门槛是**下限**：
 * ```
 * offline  95  只有 yyds 这种国民级才懂
 * low      88  懂广泛传播过的
 * medium   65  懂大部分
 * high      0  什么都懂
 * ```
 *
 * 写反（当成上限）会得到完全错误的画像：网感低的人反而懂所有冷门梗。
 */
export function popularityFloor(tier: SavvinessTier): number {
  switch (tier) {
    case 'offline':
      return 95
    case 'low':
      return 88
    case 'medium':
      return 65
    case 'high':
      return 0
  }
}

/** 一道热梗词条（来自定时抓取，或内置包）。 */
export interface SlangEntry {
  readonly term: string
  readonly meaning: string
  readonly usageScene?: string
  /** 抽象 / 搞笑 / 职场自嘲 / 日常温和 —— 决定它适合哪种人设。 */
  readonly vibe?: string
  /** 0-100，传播广度。 */
  readonly popularity: number
}

/** 判定结果。 */
export type TermVerdict =
  | { readonly kind: 'knows'; readonly entry: SlangEntry }
  | { readonly kind: 'unfamiliar'; readonly entry: SlangEntry }
  | { readonly kind: 'unknown'; readonly term: string }

/**
 * 干净的一道闸：**这个人懂不懂这个梗**。
 *
 * 判定顺序（顺序很重要）：
 * ```
 * ① 词条根本不在库里        → unknown（她不知道该不该懂，按字面处理）
 * ② 热度超过她的网感上限    → unfamiliar（她真的不懂）
 * ③ 否则                    → knows
 * ```
 * 注意 `offline` 档也不是"什么都不懂"—— 95 以上的国民级她还是知道的，
 * 只是反应会慢半拍、可能用错。
 */
export function judgeSlangTerm(term: string, library: readonly SlangEntry[], savviness: number): TermVerdict {
  const hit = library.find((entry) => entry.term === term)
  if (hit === undefined) return { kind: 'unknown', term }

  const floor = popularityFloor(savvinessTier(savviness))
  if (hit.popularity < floor) return { kind: 'unfamiliar', entry: hit }
  return { kind: 'knows', entry: hit }
}

/**
 * 从一段用户输入里找出**可能撞墙**的词。
 *
 * 只做子串匹配，不做分词 —— 梗本身就是短词（「破防」「绝绝子」），
 * 分词反而会把它们切碎。宁可多报（被漏掉的代价更大）。
 */
export function findSlangInText(text: string, library: readonly SlangEntry[]): readonly SlangEntry[] {
  return library.filter((entry) => entry.term.length > 0 && text.includes(entry.term))
}

/* ── 组装认知边界提示 ───────────────────────────────────────────────────── */

export interface CognitiveBoundaryInput {
  readonly genre: Genre
  /** 0-100。 */
  readonly internetSavviness: number
  readonly anachronismHandling: AnachronismHandling
  /** 用户这句话里命中的梗（已经被 `findSlangInText` 找出来的）。 */
  readonly hitSlang?: readonly SlangEntry[]
  /** 职业/爱好词库标签（会拼成一句"她熟悉这些"）。 */
  readonly domainLoreTags?: readonly string[]
}

/**
 * 拼一段认知边界指令，塞进人设的最前面。
 *
 * ## 为什么必须分"三档语气"写
 *
 * 「请保持古风」这种指令模型会当成风格参考，写出半古半今的东西。
 * 真正管用的是**明确的行为契约**：
 * ```
 * 你知道什么      → 给她底气
 * 你不知道什么    → 给她限制
 * 不知道时怎么做  → 给她出口（这条最关键）
 * ```
 * 第三条不给，模型会选择"装作懂"——因为它默认那样最安全。
 */
export function buildCognitiveBoundaryPrompt(input: CognitiveBoundaryInput): string {
  const lexicon = lexiconOf(input.genre)
  const lines: string[] = []

  /* ① 时代限制：哪些词不能用，哪些要换 */
  const violations = scanLexicon(
    /* 用词汇表自己扫一遍没意义，这里只看 forbidden 是否存在 */
    lexicon.forbidden.join(' '),
    input.genre,
  )
  if (lexicon.forbidden.length > 0) {
    lines.push(`不要使用这些词：${lexicon.forbidden.slice(0, 12).join('、')}。`)
  }
  if (lexicon.translate.length > 0) {
    const samples = lexicon.translate
      .slice(0, 6)
      .map((entry) => `「${entry.from}」→「${entry.to[0] ?? entry.from}」`)
      .join('，')
    lines.push(`遇到现代说法时换成你世界的说法，例如 ${samples}。`)
  }
  void violations

  /* ② 网感：她懂多少 */
  const tier = savvinessTier(input.internetSavviness)
  if (tier === 'offline' || tier === 'low') {
    lines.push('你不熟悉网络流行语。听到新词时不要假装听懂，按字面意思理解或直接问对方是什么意思。')
  } else if (tier === 'medium') {
    lines.push('你懂一些常见的网络说法，但最新的梗不一定跟得上。')
  } else {
    lines.push('你熟悉当下的网络说法，可以自然地用缩写和谐音梗，但不要每句都用。')
  }

  /* ③ 命中梗的具体处置：这是整段里最有效的一条 */
  for (const entry of input.hitSlang ?? []) {
    const verdict = judgeSlangTerm(entry.term, [entry], input.internetSavviness)
    if (verdict.kind === 'knows') {
      lines.push(`对方用了「${entry.term}」（${entry.meaning}），你知道这个说法，可以自然接话。`)
      continue
    }
    /*
     * 关键一条：**明确告诉模型她不知道，并给出三种行为出口**。
     * 只说"她不知道"模型会回避；给了出口它才会演出来。
     */
    const behavior =
      input.anachronismHandling === 'natural-ignorance'
        ? '直接问对方是什么意思，或者按字面意思理解（可能闹出可爱的误会）'
        : input.anachronismHandling === 'worldview-translate'
          ? '用你熟悉的领域概念去猜它的意思'
          : '含糊地应一声，不追问，但也不装作用得很熟'
    lines.push(`对方用了「${entry.term}」（含义：${entry.meaning}），但你不懂这个说法。${behavior}。`)
  }

  /* ④ 专业厚度：她在这个领域是内行 */
  if (input.domainLoreTags !== undefined && input.domainLoreTags.length > 0) {
    lines.push(`你熟悉这些领域：${input.domainLoreTags.join('、')}。聊到相关话题时可以说出具体细节，但不要主动科普。`)
  }

  if (lines.length === 0) return ''
  return ['【认知边界】', ...lines].join('\n')
}

/* ── 用典与玩梗频率 ─────────────────────────────────────────────────────── */

export interface ExpressionFlavor {
  /** 用典/成语概率 0-1。 */
  readonly idiomAllusionRate: number
  /** 主动玩梗概率 0-1。 */
  readonly memeUsageRate: number
  readonly jargonDensity: 'low' | 'medium' | 'high'
}

/**
 * 把频率参数翻译成一句可执行的话。
 *
 * 为什么不直接把数字给模型：模型对「用典概率 0.3」没有概念，
 * 会要么完全不用要么每句都用。**分档描述**它才抓得住。
 */
export function describeFlavor(flavor: ExpressionFlavor): string {
  const parts: string[] = []

  if (flavor.idiomAllusionRate <= 0.05) {
    parts.push('说话平实，不用成语典故')
  } else if (flavor.idiomAllusionRate < 0.25) {
    parts.push('偶尔用一个成语，不刻意')
  } else if (flavor.idiomAllusionRate < 0.5) {
    parts.push('习惯用书面语和成语，但不堆砌')
  } else {
    parts.push('说话有文气，常引典故，但别掉书袋')
  }

  if (flavor.memeUsageRate <= 0.02) {
    parts.push('几乎不玩梗')
  } else if (flavor.memeUsageRate < 0.15) {
    parts.push('很少主动玩梗，别人玩梗时反应慢半拍')
  } else {
    parts.push('爱接梗玩梗')
  }

  const density =
    flavor.jargonDensity === 'low'
      ? '很少说行话'
      : flavor.jargonDensity === 'high'
        ? '张口就是行话，外人听不太懂'
        : '偶尔冒一句行话'
  parts.push(density)

  return `${parts.join('；')}。`
}
