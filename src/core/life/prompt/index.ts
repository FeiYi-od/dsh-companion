/**
 * 生活层 · Prompt 贡献入口（`src/core/life/prompt/`）
 *
 * 边界：**纯领域**。不 import 任何宿主包、不发请求、不注册 section；
 * 宿主侧（`src/host/dsh/prompt-sections.ts`）只拿这些块去注册，不参与内容拼装。
 */
export { assemblePromptSections, placeholderSection, PROMPT_SECTION_IDS } from './assemble.ts'
export type { AssembleInput, AssembledSections, AssemblyStrategy } from './assemble.ts'

export { buildLifeStateSection, DEFAULT_LIFE_STATE_BUDGET } from './life-state.ts'
export type { LifeStateSectionInput, LifeStateSectionResult } from './life-state.ts'

export {
  buildRecentExperienceSection,
  DEFAULT_RECENT_BUDGET,
  DEFAULT_RECENT_ITEMS,
} from './recent-experience.ts'
export type { RecentExperienceInput, RecentExperienceResult } from './recent-experience.ts'

export {
  contentOverlaps,
  dedupeAgainstRecall,
  fragmentsFromRecall,
  normalizeForCompare,
  recalledEventIds,
} from './dedupe.ts'
export type { DedupeCandidate, DedupeResult, RecalledFragment } from './dedupe.ts'

export { SECTION_SLOTS, charCount, fitWithinBudget, freshnessOf, refToken } from './types.ts'
export type { FitResult, PromptSectionDraft, RankedLine, SectionSlot } from './types.ts'
