/**
 * 表达层入口（`src/core/expression/`）。
 *
 * 边界：纯领域、零依赖、不调模型。产物是**约束文本**与**检测结果**，不是回复正文。
 */
export { STYLE_RULES, pickScene, styleFor } from './style-profile.ts'
export type { ExpressionScene, StyleRule } from './style-profile.ts'

export { TELL_RULES, detectTells, isClean } from './anti-tell.ts'
export type { TellHit, TellKind, TellReport, TellRule } from './anti-tell.ts'

export {
  DEFAULT_ROTATION,
  createRotationState,
  effectiveWeight,
  pickForm,
  recordInjection,
  rotationSnapshot,
} from './variation.ts'
export type { ExpressionForm, FormUsage, RotationConfig, RotationPick, RotationState } from './variation.ts'

export {
  EXPRESSION_GUIDE_MAX_CHARS,
  EXPRESSION_GUIDE_SECTION_ID,
  EXPRESSION_GUIDE_SLOT,
  compileExpressionGuide,
  compileExpressionGuideChecked,
} from './prompt.ts'
export type { CompiledGuide, ExpressionGuideInput } from './prompt.ts'
