/**
 * 对话层入口（`src/core/conversation/`）。
 *
 * 边界：**纯领域**。不导入宿主、不调模型、不碰通道。
 * 本层只回答两件事：这条消息要不要进决策（前置门），以及决策长什么样（枚举对象）。
 */
export {
  DECISION_FIELDS,
  DEFAULT_REPLY_DECISION,
  REPLY_ACTION_VALUES,
  REPLY_FORM_VALUES,
  REPLY_INTENT_VALUES,
  REPLY_STYLE_VALUES,
  SEGMENT_MODE_VALUES,
  SKIP_REASON_TEXT,
  TOOL_NEED_VALUES,
  TURN_STATE_VALUES,
  deterministicSkip,
  hasNumericField,
  isSilent,
  parseReplyDecision,
} from './decision.ts'
export type {
  InboundFacts,
  ReplyAction,
  ReplyDecision,
  ReplyForm,
  ReplyIntent,
  ReplyStyle,
  SegmentMode,
  SkipReasonCode,
  ToolNeed,
  TurnState,
} from './decision.ts'

// 注意力模型（门 1）：在刷手机吗 / 手机在不在身边
export {
  DEFAULT_ATTENTION_CONFIG,
  MOMENT_SLICE_MINUTES,
  MODEL_CALLS_PER_WINDOW,
  createAttentionState,
  deriveProximity,
  evaluateAttention,
  resolvePolicy,
  shouldEnterDecisionGate,
  windowAt,
} from './attention.ts'
export type {
  AttentionAction,
  AttentionContext,
  AttentionPolicy,
  ContextKind,
  EducationStage,
  ResolvedPolicy,
  AttentionConfig,
  AttentionInput,
  AttentionLifeSnapshot,
  AttentionQueueEntry,
  AttentionReason,
  AttentionState,
  AttentionVerdict,
  AttentionWindow,
  ConversationKind,
  InHandModel,
  InHandModelVerdict,
  ProximityBasis,
  ProximityEstimate,
} from './attention.ts'
