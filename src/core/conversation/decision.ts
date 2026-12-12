/**
 * 决策层 · 确定性前置门 + 回合决策对象
 *
 * 作用域：**"这条消息要不要进语义决策"**与**"决定之后做什么"**这两件事的形状。
 * 本层纯函数、零依赖、不调模型。
 *
 * 设计原则（来自 `docs/companion-design-migration.md` §5，写成代码里的护栏而不是文档里的建议）：
 * 1. **平台事实不进模型**：消息是不是机器人自己发的、有没有引用机器人、是不是系统/通知/命令/
 *    回调/表情事件——这些是平台给的字段，用语义模型判断既贵又不准。所以先跑确定性门。
 * 2. **决策对象零数字**：全部字段是枚举。数字一旦进决策对象，就会有人写
 *    `if (confidence > 0.7) send()`，然后某天 0.71 把不该发的话发出去。
 * 3. **置信度不在这里**：它属于传输层元数据，**不能单独授予任何动作**。本类型的字段集是封闭的，
 *    `parseReplyDecision` 对多余字段直接拒绝——这就是"confidence 进不来"的机制保证。
 *
 * 失败语义：`parseReplyDecision` 返回 `Result`；形状不符（多余字段/非枚举值/含数字）→ `INVALID_ARGUMENT`。
 * 超时行为：纯计算。
 */
import type { Result } from '../../contracts/common.ts'

/** 这一轮用户说话说完了没有（影响"等"还是"接"）。 */
export type TurnState = 'complete' | 'unfinished' | 'uncertain'

/** 决定做什么。 */
export type ReplyAction = 'reply' | 'wait' | 'silent' | 'interject' | 'clarify'

/** 回的意图（不是内容）。 */
export type ReplyIntent = 'answer' | 'acknowledge' | 'ask' | 'comfort' | 'explain' | 'summarize'

/** 语气档位。 */
export type ReplyStyle = 'brief' | 'normal' | 'detailed' | 'serious' | 'playful'

/** 呈现形态。首版只有 `text` 可用，其余值保留给语音/图片通道接入后使用。 */
export type ReplyForm = 'text' | 'voice' | 'text_voice' | 'image'

/** 分段方式。 */
export type SegmentMode = 'single' | 'natural' | 'keep_together'

/** 需要哪类工具（只要类别，不要具体工具名——具体工具由权限层决定）。 */
export type ToolNeed = 'none' | 'memory' | 'vision' | 'tts' | 'image' | 'external'

/** 取值表（运行时校验与面板展示共用；改这里等于改契约）。 */
export const TURN_STATE_VALUES: readonly TurnState[] = ['complete', 'unfinished', 'uncertain']
export const REPLY_ACTION_VALUES: readonly ReplyAction[] = ['reply', 'wait', 'silent', 'interject', 'clarify']
export const REPLY_INTENT_VALUES: readonly ReplyIntent[] = [
  'answer',
  'acknowledge',
  'ask',
  'comfort',
  'explain',
  'summarize',
]
export const REPLY_STYLE_VALUES: readonly ReplyStyle[] = ['brief', 'normal', 'detailed', 'serious', 'playful']
export const REPLY_FORM_VALUES: readonly ReplyForm[] = ['text', 'voice', 'text_voice', 'image']
export const SEGMENT_MODE_VALUES: readonly SegmentMode[] = ['single', 'natural', 'keep_together']
export const TOOL_NEED_VALUES: readonly ToolNeed[] = ['none', 'memory', 'vision', 'tts', 'image', 'external']

/** 决策对象的字段集（封闭；多一个字段就拒绝——这是"数字进不来"的机制）。 */
export const DECISION_FIELDS = [
  'turnState',
  'action',
  'intent',
  'style',
  'form',
  'segmentMode',
  'toolNeed',
  'reasonCodes',
] as const

/** 一条回合决策。**所有字段都是枚举，没有数字**。 */
export interface ReplyDecision {
  readonly turnState: TurnState
  readonly action: ReplyAction
  readonly intent: ReplyIntent
  readonly style: ReplyStyle
  readonly form: ReplyForm
  readonly segmentMode: SegmentMode
  readonly toolNeed: ToolNeed
  /** 简短原因码（≤8 条、每条 ≤64 字），用于解释"为什么这样决"。不是自由文本。 */
  readonly reasonCodes: readonly string[]
}

/** 默认决策：正常回一句。 */
export const DEFAULT_REPLY_DECISION: ReplyDecision = {
  turnState: 'complete',
  action: 'reply',
  intent: 'answer',
  style: 'normal',
  form: 'text',
  segmentMode: 'natural',
  toolNeed: 'none',
  reasonCodes: [],
}

/* ------------------------------------------------------------------ */
/* 前置门                                                              */
/* ------------------------------------------------------------------ */

/**
 * 入站事实（全部来自平台字段，不需要语义理解）。
 *
 * 字段名用我们自己的词汇；`eventKind` 覆盖 OneBot v11 的事件大类。
 */
export interface InboundFacts {
  /** 发送者本身就是机器人账号。 */
  readonly senderIsBot?: boolean
  /** 这条消息是机器人自己发的（回环）。 */
  readonly isSelfMessage?: boolean
  /** 引用了机器人自己的消息。 */
  readonly quotesBotMessage?: boolean
  /** 通过 reply/at/mention 引用了机器人。 */
  readonly referencesBotMessage?: boolean
  /** 事件大类。`message` 才是需要决策的对话事件。 */
  readonly eventKind?: 'message' | 'notice' | 'command' | 'callback' | 'reaction' | 'system' | 'unknown'
  /** 上层（安全策略/白名单）已经判定跳过。 */
  readonly ruleSkip?: boolean
}

/** 跳过原因码。 */
export type SkipReasonCode = 'robot-message' | 'robot-reference' | 'explicit-event-rule' | 'facts-invalid'

/** 跳过原因的说明（面板与日志共用）。 */
export const SKIP_REASON_TEXT: Readonly<Record<SkipReasonCode, string>> = {
  'robot-message': '发送方是机器人或就是自己（回环）',
  'robot-reference': '引用/提到了机器人自己的消息',
  'explicit-event-rule': '系统/通知/命令/回调/表情事件，本来就不该触发对话回复',
  'facts-invalid': '入站事实不完整，按跳过处理（宁可不说）',
}

/**
 * 确定性前置门：返回 `null` 表示"需要进语义决策"，返回原因码表示"直接跳过，别花模型"。
 *
 * 顺序即优先级：机器人 → 机器人引用 → 事件大类 → 事实非法。
 * **仅用于判断"要不要决策"，不判断"怎么回"**——后者是枚举决策对象的职责。
 */
export function deterministicSkip(facts: unknown): SkipReasonCode | null {
  if (typeof facts !== 'object' || facts === null || Array.isArray(facts)) return 'facts-invalid'
  const typed = facts as InboundFacts
  if (typed.senderIsBot === true || typed.isSelfMessage === true) return 'robot-message'
  if (typed.quotesBotMessage === true || typed.referencesBotMessage === true) return 'robot-reference'
  if (typed.ruleSkip === true) return 'explicit-event-rule'
  const kind = typed.eventKind
  if (kind !== undefined && kind !== 'message') return 'explicit-event-rule'
  return null
}

/* ------------------------------------------------------------------ */
/* 解析与校验                                                          */
/* ------------------------------------------------------------------ */

function invalid(message: string, detail?: Record<string, string | number | boolean>): Result<never> {
  return {
    ok: false,
    error: { code: 'INVALID_ARGUMENT', message, retryable: false, ...(detail ? { detail } : {}) },
  }
}

/** 枚举字段描述（字段名 → 允许取值 → 缺省值）。 */
const ENUM_FIELDS: readonly (readonly [string, readonly string[], string])[] = [
  ['turnState', TURN_STATE_VALUES, DEFAULT_REPLY_DECISION.turnState],
  ['action', REPLY_ACTION_VALUES, DEFAULT_REPLY_DECISION.action],
  ['intent', REPLY_INTENT_VALUES, DEFAULT_REPLY_DECISION.intent],
  ['style', REPLY_STYLE_VALUES, DEFAULT_REPLY_DECISION.style],
  ['form', REPLY_FORM_VALUES, DEFAULT_REPLY_DECISION.form],
  ['segmentMode', SEGMENT_MODE_VALUES, DEFAULT_REPLY_DECISION.segmentMode],
  ['toolNeed', TOOL_NEED_VALUES, DEFAULT_REPLY_DECISION.toolNeed],
]

/**
 * 严格解析一条决策。
 *
 * 拒绝条件（每条都有对应理由）：
 * - 字段集不精确匹配 → 防 `confidence` 之类的数字混进来；
 * - 任一值不是枚举 → 防自由文本（也就是防提示注入搭车）；
 * - 任何非字符串值（含数字）→ 同上，数字会诱发"阈值授权"；
 * - `reasonCodes` 超长/超条数 → 防止把整段话塞进"原因"。
 *
 * 字段缺省时按默认值补齐（模型少给一个字段不该让整轮失败），但**给了错值就拒绝**。
 */
export function parseReplyDecision(raw: unknown): Result<ReplyDecision> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return invalid('决策必须是对象')
  }
  const record = raw as Record<string, unknown>

  const extra = Object.keys(record).filter((key) => !(DECISION_FIELDS as readonly string[]).includes(key))
  if (extra.length > 0) {
    return invalid(
      `决策含未授权字段：${extra.join(',')}（字段集封闭；置信度等数字不得进入决策对象，它不能单独授予动作）`,
      { extraFields: extra.length }
    )
  }

  const values: Record<string, string> = {}
  const badFields: string[] = []
  for (const [key, allowed, fallback] of ENUM_FIELDS) {
    const raw_value = record[key]
    if (raw_value === undefined) {
      values[key] = fallback
      continue
    }
    if (typeof raw_value !== 'string' || !allowed.includes(raw_value)) {
      badFields.push(key)
      continue
    }
    values[key] = raw_value
  }
  if (badFields.length > 0) {
    return invalid(`决策字段取值非法：${badFields.join(',')}（只接受约定枚举，不接受自由文本或数字）`, {
      badFields: badFields.length,
    })
  }

  const reasonCodes = record['reasonCodes']
  const codes: string[] = []
  if (reasonCodes !== undefined) {
    if (!Array.isArray(reasonCodes)) return invalid('reasonCodes 必须是数组')
    if (reasonCodes.length > 8) return invalid('reasonCodes 最多 8 条')
    for (const code of reasonCodes) {
      if (typeof code !== 'string' || code.length === 0 || [...code].length > 64) {
        return invalid('reasonCodes 的每一条必须是非空且不超过 64 字的字符串')
      }
      codes.push(code)
    }
  }

  const decision: ReplyDecision = {
    turnState: values['turnState'] as TurnState,
    action: values['action'] as ReplyAction,
    intent: values['intent'] as ReplyIntent,
    style: values['style'] as ReplyStyle,
    form: values['form'] as ReplyForm,
    segmentMode: values['segmentMode'] as SegmentMode,
    toolNeed: values['toolNeed'] as ToolNeed,
    reasonCodes: codes,
  }

  if (hasNumericField(decision)) return invalid('决策对象不得包含数字字段')
  return { ok: true, value: decision }
}

/** 决策里是否出现数字（递归查一遍，防止将来嵌套结构塞进来）。 */
export function hasNumericField(value: unknown): boolean {
  if (typeof value === 'number') return true
  if (Array.isArray(value)) return value.some((item) => hasNumericField(item))
  if (typeof value === 'object' && value !== null) {
    return Object.values(value as Record<string, unknown>).some((item) => hasNumericField(item))
  }
  return false
}

/** 这条决策意味着"这一轮不说话"吗。 */
export function isSilent(decision: ReplyDecision): boolean {
  return decision.action === 'silent'
}
