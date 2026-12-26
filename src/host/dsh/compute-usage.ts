import { AsyncLocalStorage } from 'node:async_hooks'
import { COMPUTE_TASKS, type ComputeTask } from '../../contracts/compute.ts'

const tasks = new AsyncLocalStorage<ComputeTask>()

export function usageTask(value: unknown): ComputeTask {
  return COMPUTE_TASKS.find(task => task === value) ?? 'other'
}

/** Wrap the operation itself, including stream consumption for lazy generators. */
export function withUsageTask<T>(task: ComputeTask, work: () => T): T {
  return tasks.run(usageTask(task), work)
}

// Only the fixed labels cross the accounting boundary. Session IDs, contacts and prompts stay out.
const purposes = new Map<string, ComputeTask>([
  ['coverage', 'review'], ['creative', 'writing'], ['diary', 'writing'],
  ...COMPUTE_TASKS.map(task => [task, task] as const),
])

export function currentUsageTask(sessionId = ''): ComputeTask {
  const explicit = tasks.getStore()
  if (explicit !== undefined) return explicit
  // platform-session-map, background-model and chat-attachments use disjoint prefixes.
  if (/^companion-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu.test(sessionId)) return 'chat'
  const purpose = /^companion-([a-z]+)-[a-zA-Z0-9_-]{1,96}$/u.exec(sessionId)?.[1]
  return purpose ? purposes.get(purpose) ?? 'other' : 'other'
}
