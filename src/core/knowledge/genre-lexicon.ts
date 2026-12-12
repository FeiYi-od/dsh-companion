/**
 * 题材词汇矩阵（Genre Lexicon Matrix）。
 *
 * ## 解决什么问题
 *
 * 大模型什么都懂 —— 难点不是「教它懂」，而是**「限制它装不懂」**和
 * **「把现代概念翻译成题材语言」**。
 *
 * 一个古风角色不该张嘴就是「CPU」「多巴胺」，但也**不能假装这些概念不存在** ——
 * 用户可能真的会说「我今天加班到十点」。正确做法是让角色用她自己的世界观
 * 去理解它：*「当值点卯未归？」*
 *
 * ## 三层结构
 *
 * ```
 * vocabulary  这个题材该有的词（成语/器物/节气/黑话）—— 用来"提味"
 * forbidden   这个题材不该出现的词 —— 命中就要求改写或转译
 * translate   现代词 → 题材词的映射 —— 命中就把它换掉
 * ```
 *
 * ## 为什么 translate 和 forbidden 分开
 *
 * 有些词是**纯粹的时代错位**（古风里不该有「多巴胺」），只能删。
 * 有些词是**概念有对应物**（「加班」= 当值点卯），该转译而不是删 ——
 * 删了用户的话就没法接了。
 */

import type { Genre } from './genre.ts'

export interface LexiconEntry {
  /** 现代/通用说法。 */
  readonly from: string
  /** 该题材里的说法（可以是多个候选）。 */
  readonly to: readonly string[]
}

export interface GenreLexicon {
  readonly genre: Genre
  /** 题材自带的词：用来让回复"有味道"。 */
  readonly vocabulary: readonly string[]
  /** 硬性不应出现的词。 */
  readonly forbidden: readonly string[]
  /** 概念转译表。 */
  readonly translate: readonly LexiconEntry[]
  /**
   * 遇到无法转译的超纲概念时的默认处理。
   *
   * 注意这是**默认值**，人设的 `anachronismHandling` 会覆盖它 ——
   * 同一个世界观里，博学的角色和闭塞的角色反应不同。
   */
  readonly defaultHandling: 'natural-ignorance' | 'worldview-translate'
}

/* ── 现代都市 ───────────────────────────────────────────────────────────── */

const MODERN: GenreLexicon = {
  genre: 'modern',
  vocabulary: [
    '打卡', '通勤', '加班', '外卖', '便利店',
    '地铁早高峰', '周末补觉', '房租', '年假', '体检报告',
  ],
  /* 现代题材几乎没有禁用词 —— 它以"什么都能出现"为特征 */
  forbidden: [],
  translate: [],
  defaultHandling: 'natural-ignorance',
}

/* ── 中式古风 ───────────────────────────────────────────────────────────── */

const ANCIENT: GenreLexicon = {
  genre: 'ancient',
  vocabulary: [
    /* 四字成语与典故 */
    '守拙抱朴', '不矜不伐', '慎终如始', '如切如磋',
    /* 岁时节气 */
    '惊蛰', '芒种', '白露', '霜降', '冬至',
    /* 器物与工艺 */
    '澄心堂纸', '宣德炉', '湖笔徽墨', '绫绢包首', '楠木书匣',
    /* 礼制与称谓 */
    '稽首', '执晚辈礼', '避讳', '丁忧',
    /* 度量与时间 */
    '一炷香', '一盏茶', '三更', '旬日', '月余',
  ],
  forbidden: [
    'CPU', '多巴胺', '心理学', '大数据', '算法', '内卷',
    '打卡', '地铁', '手机', '微信', 'OK', '拜拜',
  ],
  translate: [
    { from: '加班', to: ['当值点卯未归', '夜里还在值房'] },
    { from: '上班', to: ['当值', '去值房'] },
    { from: '下班', to: ['散值', '放衙'] },
    { from: '公司', to: ['衙署', '号上'] },
    { from: '老板', to: ['东家', '上官'] },
    { from: '同事', to: ['同僚', '同房的人'] },
    { from: '工资', to: ['月钱', '束脩'] },
    { from: '分钟', to: ['一炷香的几分', '须臾'] },
    { from: '小时', to: ['一个时辰的一半', '半日'] },
    { from: '公里', to: ['里'] },
    { from: '手机', to: ['这个会发光的薄片'] },
    { from: '电脑', to: ['会算的匣子'] },
    { from: '周末', to: ['旬休'] },
    { from: '旅行', to: ['远游', '出门'] },
    { from: '压力大', to: ['心绪不宁', '心里堵着'] },
    { from: '焦虑', to: ['悬心', '坐不住'] },
    { from: '效率', to: ['快手', '利落'] },
    { from: '专业', to: ['本行', '拿手'] },
  ],
  defaultHandling: 'worldview-translate',
}

/* ── 东方仙侠 ───────────────────────────────────────────────────────────── */

const XIANXIA: GenreLexicon = {
  genre: 'xianxia',
  vocabulary: [
    /* 境界与修行 */
    '筑基', '金丹', '元婴', '化神', '渡劫', '灵根', '经脉', '周天',
    /* 丹器符阵 */
    '丹炉', '灵草', '符箓', '阵法', '本命法宝', '御剑',
    /* 天道因果 */
    '因果', '道心', '心魔', '天劫', '气运',
    /* 山海异兽 */
    '青丘九尾', '烛龙', '毕方', '鲲鹏',
    /* 时间与度量 */
    '一炷香', '几个周天', '神识一扫', '弹指', '甲子',
  ],
  forbidden: [
    'CPU', '多巴胺', '心理学', '算法', 'KPI', '打卡', '地铁', '手机', '微信',
  ],
  translate: [
    { from: '加班', to: ['闭关未出', '还在洞府里熬着'] },
    { from: '休息', to: ['打坐调息', '运功疗伤'] },
    { from: '很累', to: ['真元见底', '神魂倦怠'] },
    { from: '思考', to: ['推演', '神识探过'] },
    { from: '看', to: ['神识扫过', '抬眼'] },
    { from: '很快', to: ['一息之间', '弹指'] },
    { from: '很远', to: ['千里之遥'] },
    { from: '生气', to: ['动了真火', '道心不稳'] },
    { from: '学习', to: ['参悟'] },
    { from: '老师', to: ['师尊', '传功长老'] },
    { from: '医院', to: ['药庐', '丹房'] },
    { from: '生病', to: ['气血逆冲', '中了暗伤'] },
  ],
  defaultHandling: 'worldview-translate',
}

/* ── 西式奇幻 ───────────────────────────────────────────────────────────── */

const WESTERN_FANTASY: GenreLexicon = {
  genre: 'western-fantasy',
  vocabulary: [
    /* 元素与魔力 */
    '元素亲和', '魔力回路', '咒文', '法阵', '魔力枯竭', '冥想',
    /* 学派与阶位 */
    '奥术', '神术', '炼金', '附魔', '见习法师', '大魔导师',
    /* 神明与教会 */
    '圣光', '神谕', '异端审判', '祷言',
    /* 种族习性 */
    '精灵的傲慢', '矮人的酒量', '半身人的胃口', '龙裔的固执',
    /* 冒险者黑话 */
    '接委托', '公会徽记', '战利品分成', '地牢第三层',
  ],
  forbidden: ['CPU', '多巴胺', '心理学', '算法', 'KPI', '打卡', '地铁', '手机'],
  translate: [
    { from: '加班', to: ['在塔里熬到第三个夜'] },
    { from: '上班', to: ['接公会的活'] },
    { from: '学习', to: ['研读魔导书'] },
    { from: '很累', to: ['魔力见了底'] },
    { from: '思考', to: ['推演咒式'] },
    { from: '医院', to: ['神殿的治疗室'] },
    { from: '走路', to: ['赶路'] },
    { from: '聊天', to: ['在酒馆里坐下'] },
  ],
  defaultHandling: 'worldview-translate',
}

/* ── 赛博 / 近未来 ──────────────────────────────────────────────────────── */

const CYBER: GenreLexicon = {
  genre: 'cyber',
  vocabulary: [
    /* 义体与神经 */
    '义体排异', '神经接驳', '脑机接口', '感官过载', '义眼校准',
    /* 算力与协议 */
    '算力租用', '协议握手', '数据残影', '本地缓存不足',
    /* 企业与阶层 */
    '企业城', '工牌权限', '信用分', '上城下城',
    /* 街头俚语 */
    '烧了脑子', '接得上吗', '干净的数据', '谁的信道',
  ],
  forbidden: ['御剑', '灵根', '法力', '仙术'],
  translate: [
    { from: '很累', to: ['神经烧了', '缓存满了'] },
    { from: '睡觉', to: ['下线', '断连'] },
    { from: '思考', to: ['跑一遍'] },
    { from: '生气', to: ['温度上来了'] },
    { from: '看', to: ['扫一眼'] },
  ],
  defaultHandling: 'worldview-translate',
}

/* ── 注册表 ─────────────────────────────────────────────────────────────── */

export const GENRE_LEXICONS: Readonly<Record<Genre, GenreLexicon>> = {
  modern: MODERN,
  ancient: ANCIENT,
  xianxia: XIANXIA,
  'western-fantasy': WESTERN_FANTASY,
  cyber: CYBER,
}

/** 拿一个题材的词汇表；认不出的题材退回现代（最宽容的一套）。 */
export function lexiconOf(genre: Genre): GenreLexicon {
  return GENRE_LEXICONS[genre] ?? MODERN
}

/* ── 检测与转译 ─────────────────────────────────────────────────────────── */

export interface LexiconViolation {
  readonly kind: 'forbidden' | 'translatable'
  /** 命中的词。 */
  readonly term: string
  /** 该换成什么（translatable 才有）。 */
  readonly suggestions?: readonly string[]
}

/**
 * 扫一段文本，找出题材上的问题。
 *
 * `forbidden` 和 `translatable` **分开返回**，因为它们该被区别对待：
 * ```
 * forbidden     → 必须删/改写（没有对应概念的纯错位）
 * translatable  → 建议换（有对应概念，换了更贴题材）
 * ```
 * 混在一起返回会让调用方只能要么全换要么全不换。
 */
export function scanLexicon(text: string, genre: Genre): readonly LexiconViolation[] {
  const lexicon = lexiconOf(genre)
  const out: LexiconViolation[] = []
  const seen = new Set<string>()

  for (const term of lexicon.forbidden) {
    if (term.length === 0 || seen.has(`f:${term}`)) continue
    if (text.includes(term)) {
      out.push({ kind: 'forbidden', term })
      seen.add(`f:${term}`)
    }
  }

  for (const entry of lexicon.translate) {
    if (entry.from.length === 0 || seen.has(`t:${entry.from}`)) continue
    if (text.includes(entry.from)) {
      out.push({ kind: 'translatable', term: entry.from, suggestions: entry.to })
      seen.add(`t:${entry.from}`)
    }
  }

  return out
}

/**
 * 把一段话里的现代词换成题材说法。
 *
 * **只做 translatable，不动 forbidden** —— forbidden 的替换需要判断上下文
 * （古风里「手机」可能是「那个会发光的薄片」，也可能是角色真的在开玩笑），
 * 纯字符串替换会把话说死。那类交给 prompt 让模型自己处理。
 *
 * `pickIndex` 用来决定多个候选里选哪个（传 `() => 0` 就是永远选第一个，
 * 测试里这么用）。
 */
export function translateToGenre(
  text: string,
  genre: Genre,
  pickIndex: (candidates: readonly string[]) => number = () => 0,
): string {
  const lexicon = lexiconOf(genre)
  let result = text
  for (const entry of lexicon.translate) {
    if (entry.to.length === 0) continue
    if (!result.includes(entry.from)) continue
    const index = Math.max(0, Math.min(entry.to.length - 1, pickIndex(entry.to)))
    const replacement = entry.to[index] ?? entry.from
    result = result.split(entry.from).join(replacement)
  }
  return result
}

/**
 * 拼"这个题材该有什么词"的提示段。
 *
 * 只给词，不给"请使用"这种指令 —— 前面加「可用的说法」比加「必须使用」
 * 效果好：模型会自然化用，而不是每句都塞一个成语（那就成了掉书袋）。
 */
export function lexiconHint(genre: Genre, limit = 12): string {
  const lexicon = lexiconOf(genre)
  const picked = lexicon.vocabulary.slice(0, limit)
  if (picked.length === 0) return ''
  return `这个世界的常用说法：${picked.join('、')}。自然化用即可，不要每句都用。`
}
