/** Fixed public vocabulary. Never include prompts or private endpoints. */
export const COMPUTE_TASKS = [
  'chat','proactive','memory','review','schedule','vision','video',
  'asr','tts','image','writing','repair','other',
] as const
/** Stable accounting key shared by the queue and the usage ledger. */
export type ComputeTask = typeof COMPUTE_TASKS[number]

/** Current effective machine limits. Unknown device readings remain null. */
export interface ComputeBudget {
  tier:'compact'|'balanced'|'performance'
  pressure:boolean
  cpuCores:number
  cpuPercent:number|null
  totalMiB:number
  availableMiB:number
  gpuTotalMiB:number|null
  gpuFreeMiB:number|null
  parallel:number
  gpuSlots:number
  cacheMiB:number
}
/** One functional category in the selected usage window, including unknown prices. */
export interface ComputeFeature {
  task:ComputeTask
  calls:number
  input:number
  output:number
  cacheRead:number
  cacheWrite:number
  costUsd:number|null
  unpricedCalls:number
}
/** Bounded counters and mean service times for this runtime only. */
export interface ComputeQueueSnapshot {
  running:number
  waiting:number
  gpuRunning:number
  rows:{task:ComputeTask,running:number,waiting:number,completed:number,failed:number,avgMs:number,avgWaitMs:number}[]
}
/** Public read-only model settings, hardware estimates and live workload. */
export interface ComputeSnapshot {
  live?:boolean
  budget:ComputeBudget
  queue:ComputeQueueSnapshot
  routes:{task:ComputeTask,model:string}[]
}
