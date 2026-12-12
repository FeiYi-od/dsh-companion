/**
 * 公共契约 · Provider 出口（§03.2）
 *
 * 作用域：`src/contracts/` 对外的 Provider 面。新增 Provider 必须同时改这里与
 * `docs/architecture.md` 的所有权表，避免出现"有接口没归属"的模块。
 */
export type { ProviderAvailability, ProviderDescriptor } from './base.ts'
export type { ChannelProvider } from './channel.ts'
export type {
  DeleteCascadeReport,
  GraphEdge,
  GraphNode,
  GraphQuery,
  GraphResult,
  MemoryCandidate,
  MemoryChange,
  MemoryChangesResult,
  MemoryCorrection,
  MemoryExport,
  MemoryListFilter,
  MemoryProvider,
  MemoryProviderCapabilities,
  MemoryRecord,
  MemoryStatsResult,
  RecallExplanation,
  RecallHit,
  RecallRequest,
  RecallResult,
  WriteGuard,
  WriteResult,
} from './memory.ts'
export type {
  MemoryChanges,
  MemoryDetail,
  MemoryDiagnostics,
  MemoryMutation,
  MemoryQuery,
  MemoryQueryService,
  MemoryStats,
  MemorySummary,
  MutationResult,
  TimelineBucket,
} from './memory-panel.ts'
export type { ScheduleProvider, DueTrigger, TriggerKind, TriggerSpec } from './schedule.ts'
export type { PersonaGrowthLayer, PersonaProvider, PersonaStableLayer, WorldbookSlice } from './persona.ts'
export type { MediaAsset, MediaKind, MediaLimits, MediaProvider } from './media.ts'
