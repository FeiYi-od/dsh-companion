/**
 * 表达层 · 语体规则（形状约束，不是模板）
 *
 * 认知前提：**中文 QQ 聊天语体 ≠ AI 助手语体**。真人打字的特点：
 * 短句、少连接词、不用列表、不写总结句、标点随意（常常无句号）、不解释自己为什么这么说。
 *
 * 本文件只约束**形状**（句数、单句字数、标点、是否分段/提问/表情），**不生成正文**——
 * 正文仍由模型写，我们只在提示词里给约束。这是"约束不是模板"的具体实现：
 * 如果把句子写死，就会从"AI 腔"变成"复读机腔"。
 */
import type { ConversationKind } from '../conversation/attention.ts'
import type { EmojiPolicy } from '../../contracts/native-sticker.ts'

/** 默认 Emoji 克制策略档位。 */
export const DEFAULT_EMOJI_POLICY: EmojiPolicy = 'restrained'

/** 生成写入表达引导提示词的简短 Emoji 策略提示。 */
export function emojiPolicyHint(policy: EmojiPolicy, supportsNativeStickers = true): string {
  switch (policy) {
    case 'strict':
      return supportsNativeStickers
        ? '聊天不用emoji，想表达情绪用口语或发原生表情包'
        : '聊天不用emoji，想表达情绪用口语表达'
    case 'restrained':
      return supportsNativeStickers
        ? '少用emoji，别在句尾挂表情符号，优先用原生表情包'
        : '少用emoji，别在句尾挂表情符号'
    case 'natural':
      return 'emoji偶用即可，别堆砌'
  }
}

/** 场景。五个场景的形状要求不同，不能一套规则走天下。 */
export type ExpressionScene = 'private' | 'group' | 'mentioned' | 'proactive' | 'emotional'

/** 一个场景的语体规则。 */
export interface StyleRule {
  readonly scene: ExpressionScene
  /** 最多几句（句以中文句末标点或换行计）。 */
  readonly maxSentences: number
  /** 单句最多几字（超过就该断句，或者干脆不说那么多）。 */
  readonly maxCharsPerSentence: number
  /** 允许的标点（集合之外的一律换成空格或去掉）。 */
  readonly allowedPunctuation: readonly string[]
  /** 是否允许分多段（QQ 里连发多条）。 */
  readonly allowParagraphs: boolean
  /** 是否允许反问用户。 */
  readonly allowQuestion: boolean
  /** 是否允许 emoji / 表情。 */
  readonly allowEmoji: boolean
  /** 一句话说明这个场景该是什么样（写进提示词）。 */
  readonly gist: string
}

/** 中文聊天里够用的标点集合。刻意**不包括**问号以外的全角括号与书名号：聊天里几乎不用。 */
const CHAT_PUNCTUATION = ['，', '。', '？', '！', '…', '、', '~', '—'] as const

/** 五个场景的默认规则。 */
export const STYLE_RULES: Readonly<Record<ExpressionScene, StyleRule>> = {
  private: {
    scene: 'private',
    maxSentences: 3,
    /*
     * 34 字（2026-11-12 从 24 上调）。
     *
     * ## 为什么要改
     *
     * 人设里写着「一句话 12 词左右，最多 35 词」，而这里是「单句≤24字」——
     * 两条同时进 prompt，模型看到的是**互相矛盾的字面数字**。
     * 它选了更保守的那个：实测回复 `在\n\n说吧`，两句各一个词。
     *
     * 24 字对中文日常口语**确实偏短**：正常一句完整口语通常在 20–40 字区间
     * （例如「今天路过楼下买了一杯热美式，刚到座位」约 19 字）。
     *
     * 34 字既给了自然表达的空间，又不至于让回复变成长篇 —— 这是"像打字"的上限，
     * 不是目标长度。
     */
    maxCharsPerSentence: 34,
    allowedPunctuation: CHAT_PUNCTUATION,
    allowParagraphs: true,
    allowQuestion: true,
    allowEmoji: true,
    gist: '私聊像发消息：短句、可以连发两三条、不用句号也成',
  },
  group: {
    scene: 'group',
    maxSentences: 2,
    maxCharsPerSentence: 20,
    allowedPunctuation: CHAT_PUNCTUATION,
    allowParagraphs: false,
    allowQuestion: false,
    allowEmoji: false,
    gist: '群里插话只说一两句，不解释、不追问、不带表情包式语气',
  },
  mentioned: {
    scene: 'mentioned',
    maxSentences: 3,
    maxCharsPerSentence: 22,
    allowedPunctuation: CHAT_PUNCTUATION,
    allowParagraphs: true,
    allowQuestion: true,
    allowEmoji: true,
    gist: '被点到时先接住对方的话，再给一句自己的态度，别总结',
  },
  proactive: {
    scene: 'proactive',
    maxSentences: 2,
    maxCharsPerSentence: 20,
    allowedPunctuation: CHAT_PUNCTUATION,
    allowParagraphs: false,
    allowQuestion: true,
    allowEmoji: true,
    gist: '主动开口只说一件具体的小事，不寒暄、不铺垫',
  },
  emotional: {
    scene: 'emotional',
    maxSentences: 2,
    maxCharsPerSentence: 18,
    allowedPunctuation: CHAT_PUNCTUATION,
    allowParagraphs: false,
    allowQuestion: false,
    allowEmoji: false,
    gist: '情绪上来的时候话更短，短到有点不讲道理',
  },
}

/** 由会话类型 + 是否被点 + 是否主动 + 情绪强度挑场景。顺序即优先级。 */
export function pickScene(input: {
  readonly conversationKind: ConversationKind
  readonly mentioned?: boolean
  readonly proactive?: boolean
  readonly emotionalIntensity?: number
}): ExpressionScene {
  if ((input.emotionalIntensity ?? 0) >= 2) return 'emotional'
  if (input.proactive === true) return 'proactive'
  if (input.mentioned === true) return 'mentioned'
  return input.conversationKind === 'private' ? 'private' : 'group'
}

/** 取场景规则；未知场景回落到群聊（最保守的那一档）。 */
export function styleFor(scene: ExpressionScene): StyleRule {
  return STYLE_RULES[scene] ?? STYLE_RULES.group
}
