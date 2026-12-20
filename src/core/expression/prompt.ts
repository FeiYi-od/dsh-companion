/**
 * 表达层 · 提示词编译（把三份规则压成一段 ≤400 字的约束文本）
 *
 * 为什么是 400 字：这段**每轮都发**，且它属于稳定层，会进 cache-first 的前缀。
 * 太长会挤掉生活段与记忆段的预算；太短则约束不住（只剩"说人话"这种废话）。
 *
 * 编译策略：
 * - **形状规则**优先（句数/字数/标点/分段/提问/表情）——它们决定"看起来像不像打字"；
 * - **负向清单**只挑最能暴露身份的三条 + 对应正向替代（两者必须成对出现）；
 * - 其余负向项留在 `anti-tell.ts` 里做**检测**，不进提示词（省字数，检测比提醒有效）。
 *
 * 槽位：`persona`。语体规则是**稳定文本**，放稳定前缀才能被 KV 缓存命中；
 * 放进生活段那种每轮变化的块里，缓存前缀会被打碎。
 */
import type { EmojiPolicy } from '../../contracts/native-sticker.ts'
import { DEFAULT_EMOJI_POLICY, STYLE_RULES, emojiPolicyHint, type ExpressionScene, type StyleRule } from './style-profile.ts'
import { TELL_RULES } from './anti-tell.ts'

/** 本段占用的槽位（五个槽位里唯一合适的稳定槽）。 */
export const EXPRESSION_GUIDE_SLOT = 'persona' as const

/** 本段在 prompt 里的 sectionId。 */
export const EXPRESSION_GUIDE_SECTION_ID = 'expression-guide'

/** 正文字数上限（不含空白）。 */
export const EXPRESSION_GUIDE_MAX_CHARS = 400

/** 编译输入。 */
export interface ExpressionGuideInput {
  /** 只给当前场景；省略则全部五个场景都给。 */
  readonly scene?: ExpressionScene
  /** 是否附带正向替代示例（默认 true；关掉只用于测试"只有禁词的失败态"）。 */
  readonly includePositive?: boolean
  /** 负向清单里挑几条（默认 3）。 */
  readonly tellCount?: number
  /** 聊天优先提醒复读与状态播报，同时保持检测器原有规则顺序。 */
  readonly chatPriority?: boolean
  /** Emoji 克制策略档位（默认 restrained）。 */
  readonly emojiPolicy?: EmojiPolicy
  /** 目标平台是否支持原生表情包（用于选择“发原生表情包”或“用口语”引导）。 */
  readonly supportsNativeStickers?: boolean
}

/** 按码点计数（与生活段的口径一致，避免 emoji 被算成两个字）。 */
function charCount(text: string): number {
  return [...text.replace(/\s/g, '')].length
}

/** 场景的中文名（进提示词用；比英文枚举省字，模型也更好读）。 */
const SCENE_LABEL: Readonly<Record<ExpressionScene, string>> = {
  private: '私聊',
  group: '群聊',
  mentioned: '被点到',
  proactive: '主动开口',
  emotional: '情绪化',
}

/**
 * 一个场景压成一行。
 *
 * 格式刻意用 `私聊:≤3句/单句≤24字/可分段` 这种紧凑写法：五个场景加起来必须塞进 400 字预算，
 * 而 400 字里还要留位置给"不要/要"那一对。散文式描述在这里是奢侈的。
 */
function sceneLine(rule: StyleRule): string {
  const parts = [`≤${rule.maxSentences}句`, `单句≤${rule.maxCharsPerSentence}字`]
  parts.push(rule.allowParagraphs ? '可分段' : '不分段')
  if (!rule.allowQuestion) parts.push('不反问')
  if (!rule.allowEmoji) parts.push('不带表情')
  return `${SCENE_LABEL[rule.scene]}:${parts.join('/')}`
}

/**
 * 编译约束文本。
 *
 * 输出结构固定三段（形状 / 不要 / 要），便于命中缓存与人工审阅。
 */
export function compileExpressionGuide(input: ExpressionGuideInput = {}): string {
  const scenes = input.scene === undefined ? (Object.keys(STYLE_RULES) as ExpressionScene[]) : [input.scene]
  const tellCount = Math.max(0, Math.min(5, input.tellCount ?? 3))
  const includePositive = input.includePositive !== false

  const lines: string[] = []
  lines.push('像跟熟人发消息一样打字，想到哪说到哪，别端着。')
  if (scenes.length > 1) {
    for (const scene of scenes) lines.push(sceneLine(STYLE_RULES[scene]))
  } else {
    lines.push(sceneLine(STYLE_RULES[scenes[0] as ExpressionScene]))
  }

  const tells = promptTells(input, tellCount)
  const tellsLine =
    tells.length === 0 ? undefined : `不要：${tells.map((rule) => TELL_LABEL[rule.id] ?? rule.id).join('/')}`
  const positivesLine =
    tells.length === 0 || !includePositive
      ? undefined
      : `要像这样：${tells.flatMap((rule) => rule.instead.slice(0, 1)).join(' / ')}`
  const emojiLine = emojiPolicyHint(input.emojiPolicy ?? DEFAULT_EMOJI_POLICY, input.supportsNativeStickers)
  const closer =
    '直接接茬，别先重复对方刚说过的话。别用"不是…而是…"、排比或硬打比方，别加括号动作戏。句号能省就省，说完就停，别总结也别上价值。'

  // 组装顺序即优先级：形状规则与 emoji 策略优先保留，"不要/要"与收尾句按预算裁剪
  const ordered = [
    lines[0] as string,
    ...lines.slice(1),
    ...[tellsLine, positivesLine, emojiLine, closer].filter((line): line is string => line !== undefined),
  ]
  let text = ordered.join('\n')
  if (charCount(text) <= EXPRESSION_GUIDE_MAX_CHARS) return text

  // 超预算时按优先级从后往前丢：先丢收尾句，再丢"不要/要"这一对，最后保留形状规则与 emoji 指引
  const withoutCloser = ordered.slice(0, -1)
  text = withoutCloser.join('\n')
  if (charCount(text) <= EXPRESSION_GUIDE_MAX_CHARS) return text
  const shapeWithEmoji = [lines[0] as string, ...lines.slice(1), emojiLine]
  text = shapeWithEmoji.join('\n')
  if (charCount(text) <= EXPRESSION_GUIDE_MAX_CHARS) return text
  return [lines[0] as string, ...lines.slice(1)].join('\n')
}

function promptTells(input: ExpressionGuideInput, limit: number) {
  const rules = TELL_RULES.filter(rule => rule.kind !== 'length')
  if (input.chatPriority) {
    const focus = new Set(['echo-parrot', 'status-narration'])
    rules.sort((a, b) => Number(focus.has(b.id)) - Number(focus.has(a.id)))
  }
  return rules.slice(0, limit)
}

/** 负向规则在提示词里的简写（比 id 好读，比正则省字）。 */
const TELL_LABEL: Readonly<Record<string, string>> = {
  'summary-opener': '总结句',
  'noteworthy': '值得注意的是这类连接词',
  'assistant-offer': '服务话术（我能帮您…）',
  enumeration: '首先/其次/最后',
  'list-marker': '列表符号与编号',
  'bold-label': '加粗与标题',
  'identity-disclaimer': '自我声明是 AI',
  'empathy-template': '共情模板',
  'hedge-chain': '满嘴限定词',
  'polite-closer': '客服结束语',
  'emoji-overuse': '堆砌 emoji',
  'deepseek-dialectic': '不是…而是…/说白了这类辩证说教',
  'stage-direction': '括号动作戏与旁白',
  'forced-metaphor': '硬拗比喻与套路神态',
  'echo-parrot': '先复述再点评的捧读腔',
  'status-narration': '直接报精力/热度等内部数值',
}

/** 编译结果（带可断言的元数据）。 */
export interface CompiledGuide {
  readonly text: string
  readonly chars: number
  readonly scenes: readonly ExpressionScene[]
  readonly positiveExamples: readonly string[]
  readonly withinBudget: boolean
}

/** 编译 + 自检：调用方可以直接断言 `withinBudget`。 */
export function compileExpressionGuideChecked(input: ExpressionGuideInput = {}): CompiledGuide {
  const text = compileExpressionGuide(input)
  const scenes = input.scene === undefined ? (Object.keys(STYLE_RULES) as ExpressionScene[]) : [input.scene]
  const tells = promptTells(input, Math.max(0, Math.min(5, input.tellCount ?? 3)))
  const positiveExamples = input.includePositive === false ? [] : tells.flatMap((rule) => rule.instead.slice(0, 1))
  const chars = charCount(text)
  return { text, chars, scenes, positiveExamples, withinBudget: chars <= EXPRESSION_GUIDE_MAX_CHARS }
}
