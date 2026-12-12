/**
 * 学习框架入口（`src/core/life/study/`）。
 *
 * 三段：计划（plan）→ 资料端口（material-source）→ 每日日志（daily）。
 * 上层只依赖 `MaterialSource` 接口，所以"以后接联网检索"只换实现。
 */
export { findCourse, nextChapter, parseStudyPlan } from './plan.ts'
export type { StudyChapter, StudyCourse, StudyPlan, StudyPoint, StudyProgress, StudySourceRef } from './plan.ts'

export {
  chainMaterialSources,
  createInMemoryMaterialSource,
  createLocalMaterialSource,
  createNetworkMaterialSource,
} from './material-source.ts'
export type { MaterialDoc, MaterialReader, MaterialSource } from './material-source.ts'

export { MAX_QUOTE_CHARS, computeMastery, findQuote, planStudyDay } from './daily.ts'
export type { MasteryInput, MasteryLevel, StudyDayResult, StudyLog, VerifiedPoint } from './daily.ts'
