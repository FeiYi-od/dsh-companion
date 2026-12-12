/**
 * 分享层入口（`src/core/life/sharing/`）。
 *
 * 职责边界：**只产出投递意图与表达草稿**，不发送、不写通道、不改契约。
 */
export {
  filterEvidenced,
  isStale,
  isVerified,
  materialsFromFacts,
  pickMaterials,
} from './materials.ts'
export type { MaterialPoolInput } from './materials.ts'

export { shareCandidates } from './candidates.ts'
export type { NoCandidateReason, ShareCandidateResult, ShareCandidateView } from './candidates.ts'

export { buildIntentKey, composeShare, draftToRecord } from './compose.ts'
export type { ComposeInput, ShareDraft, SharePersonaSlice } from './compose.ts'

export { buildContinuityAnswer, checkNarrativeConsistency, traceShareChain } from './trace.ts'
export type {
  ConsistencyConflict,
  ConsistencyInput,
  ContinuityAnswer,
  ShareChain,
  TraceInput,
} from './trace.ts'
