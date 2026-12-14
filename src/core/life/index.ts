/**
 * 生活层入口（`src/core/life/`）。
 *
 * 对外只暴露：引擎、账本、时间工具、以及各子块的公共类型。
 * 平台无关：本目录**不导入任何 DSH SDK**（`docs/architecture.md` 的依赖方向），
 * 只依赖 `src/contracts/` 与本目录/世界层的实现。
 */
export { LifeEngine } from './engine.ts'
export type {
  CompleteInput,
  LifeEngineOptions,
  LifeEngineSnapshot,
  LifeStateView,
  ViewerContext,
} from './engine.ts'

export { LifeLedger, defaultTrustFor } from './ledger.ts'
export type { FactInput, FactKind, LedgerOptions, LedgerSnapshot } from './ledger.ts'

export { applyEffort, applyRest, baselineEnergyAt, decayToward, initialBody, isRunningLow, moodLabel } from './body.ts'
export type { BodyState, EffortInput } from './body.ts'

export { canTransition, continuousLimitFor, describeDelta, splitByBodyLimit } from './activity.ts'
export type { ActivityPlanInput, SplitPlan } from './activity.ts'

export { applyProgress, overdueProjects, projectsFromPersona, setBlockers, setMilestone } from './projects.ts'
export type { ProjectMilestone, ProjectState } from './projects.ts'

export { findUndeclaredOverlaps, nextBlockAfter, parseWeekSchedule, scheduledMinutesBetween } from './schedule.ts'
export type { DeclaredConflict, ScheduleBlock, WeekSchedule } from './schedule.ts'

export { applyOfflinePlan, planOfflineAdvance } from './offline.ts'
export type { OfflineAdvancePlan, OfflineApplyResult, OfflineStep } from './offline.ts'

export { checkSuccess, drawOnce, makeRng } from './random.ts'
export type { DrawRequest } from './random.ts'

export { addMinutes, DAY_MS, diffMinutes, HOUR_MS, isWithinDailyWindow, MINUTE_MS, minuteOfDay, parseClock, parseIso, toIso } from './time.ts'

// 一天怎么过（task-51）：把 advanceTo 与 runScheduledBlock 按日程串起来
export { nextDate, runDay, runDays } from './day-runner.ts'
export type { DayBlockOutcome, DayRunSummary } from './day-runner.ts'

// 日程视图（task-51）：本地日期归组、跨周状态、块与活动的关联
export { blockPanelStatus, blocksForDate, calendarActivityLinkage, calendarBlocksFrom, localDateKey, localDateKeyOf, scheduleCoverage, shiftWeekSchedule, weekScopedBlockId } from './schedule-view.ts'
export type { BlockPanelStatus, CalendarBlockPhase, CalendarBlockView, CalendarDayView, ScheduleDayView } from './schedule-view.ts'

export { synthesizeWeek, parsePracticeFrequency } from './schedule-synth.ts'
export type { ScheduleSynthInput, ScheduleSynthResult, SynthBlock, SynthDay, BlockProvenance } from './schedule-synth.ts'

export { realizeBlockOutcome, replanRemainingDay } from './dynamic-replanner.ts'
export type {
  RealizeBlockContext,
  RealizedBlockOutcome,
  ReplanRemainingDayInput,
  ReplanResult,
  ScheduleDisruptionEvent,
  ScheduleDisruptionTrigger,
} from './dynamic-replanner.ts'

export { BROWSE_PLATFORM_KEYS } from './generation-settings.ts'
export type { BrowsePlatformKey } from './generation-settings.ts'
export type { PlatformAffinityBoost } from './rotating-schedule.ts'
