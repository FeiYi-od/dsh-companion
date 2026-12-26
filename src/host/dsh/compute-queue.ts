import { AsyncLocalStorage } from 'node:async_hooks'
import { COMPUTE_TASKS, type ComputeBudget, type ComputeQueueSnapshot, type ComputeTask } from '../../contracts/compute.ts'

type Options = {
  gpu?: boolean | undefined
  signal?: AbortSignal | undefined
  interactive?: boolean | undefined
}
type Totals = { completed: number; failed: number; ms: number; wait: number }
type Slot = { stack: Frame[]; gpu: boolean }
type Frame = {
  task: ComputeTask; slot: Slot; ownsGpu: boolean; active: boolean
  signal: AbortSignal | undefined
}
type Job = {
  task: ComputeTask; gpu: boolean; priority: boolean; queued: number; bypasses: number
  parent: Frame | undefined; signal: AbortSignal | undefined
  resume: ReturnType<typeof AsyncLocalStorage.snapshot>
  work: () => Promise<unknown>; resolve: (value: unknown) => void; reject: (reason: unknown) => void
  abort: () => void; cancelled: boolean
}

const maxWaiting = 128
const reserved = 8
const burst = 4
const maxDepth = 32
const chatGraceMs = 5000
const priorityTasks = new Set<ComputeTask>(['chat', 'asr', 'tts'])
const cancelled = () => new DOMException('计算任务已取消', 'AbortError')
const elapsed = (since: number) => Math.max(0, Date.now() - since)
const count = (n: number) => Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 1

function failedResult(value: unknown) {
  if (value === null || typeof value !== 'object') return false
  // An arbitrary returned object may expose throwing accessors. Metrics must
  // never change the outcome or serialise the result.
  try { return Object.getOwnPropertyDescriptor(value, 'ok')?.value === false } catch { return false }
}

/** Each queue has its own async context. Only a still-active ancestor can lend
 * a slot. The snapshot contains fixed task names and numeric aggregates only. */
export function createComputeQueue(read: () => ComputeBudget) {
  const context = new AsyncLocalStorage<Frame>()
  const slots = new Set<Slot>()
  const active = new Set<Job>()
  const pending: Job[] = []
  const totals = new Map<ComputeTask, Totals>()
  let gpuRunning = 0
  let external = 0
  let closed = false
  let draining = false
  let timer: ReturnType<typeof setTimeout> | undefined

  function limits() {
    try {
      const budget = read()
      return { parallel: count(budget.parallel), gpu: count(budget.gpuSlots) }
    } catch {
      return { parallel: 1, gpu: 1 }
    }
  }

  function parentOf(job: Job) {
    return job.parent?.active ? job.parent : undefined
  }

  function choose(parallel: number, gpu: number) {
    let foreground = -1, background = -1
    for (const [index, job] of pending.entries()) {
      const parent = parentOf(job)
      if (parent) {
        // Siblings share the borrower's slot sequentially. A descendant can
        // always take its parent's place, even after a budget reduction.
        if (parent.slot.stack.at(-1) !== parent) continue
      } else {
        if (slots.size >= parallel) continue
        if (external && !job.priority && slots.size >= parallel - 1 &&
            (parallel > 1 || elapsed(job.queued) < chatGraceMs)) continue
      }
      if (job.gpu && !parent?.slot.gpu && gpuRunning >= gpu) continue
      if (job.priority && foreground < 0) foreground = index
      if (!job.priority && background < 0) background = index
      if (foreground >= 0 && background >= 0) break
    }
    // Charge the oldest eligible job for each bypass. Unrelated CPU completions
    // must not reset the allowance of a job that needs the next free GPU slot.
    if (foreground < 0) return background
    if (background >= 0) {
      const oldest = pending[background]!
      if (oldest.bypasses >= burst) return background
      oldest.bypasses++
    }
    return foreground
  }

  function release(frame: Frame) {
    const slot = frame.slot
    frame.active = false
    frame.signal = undefined
    // A detached descendant can outlive the outer work. Keep the real resources
    // until the last borrower exits, then unwind any already finished ancestors.
    while (slot.stack.length && !slot.stack.at(-1)!.active) {
      if (slot.stack.pop()!.ownsGpu) {
        slot.gpu = false
        gpuRunning--
      }
    }
    if (!slot.stack.length) slots.delete(slot)
  }

  function account(task: ComputeTask, failed: boolean, ms: number, wait: number) {
    const row = totals.get(task) ?? { completed: 0, failed: 0, ms: 0, wait: 0 }
    if (failed) row.failed++
    else row.completed++
    row.ms += ms
    row.wait += wait
    totals.set(task, row)
  }

  function start(job: Job) {
    const parent = parentOf(job)
    const slot: Slot = parent?.slot ?? { stack: [], gpu: false }
    const frame: Frame = {
      task: job.task, slot, ownsGpu: job.gpu && !slot.gpu, active: true, signal: job.signal,
    }
    slot.stack.push(frame)
    slots.add(slot)
    if (frame.ownsGpu) {
      slot.gpu = true
      gpuRunning++
    }
    active.add(job)
    const wait = elapsed(job.queued)
    const started = Date.now()
    void context.run(frame, async () => {
      let failed = false
      try {
        const value = await job.work()
        if (!job.cancelled) {
          failed = failedResult(value)
          job.resolve(value)
        }
      } catch (error) {
        failed = true
        if (!job.cancelled) job.reject(error)
      } finally {
        job.signal?.removeEventListener('abort', job.abort)
        active.delete(job)
        if (!job.cancelled) account(job.task, failed, elapsed(started), wait)
        release(frame)
        drain()
      }
    })
  }

  function drain() {
    if (closed || draining) return
    draining = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    try {
      if (!pending.length) return
      const { parallel, gpu } = limits()
      while (!closed && pending.length) {
        const index = choose(parallel, gpu)
        if (index < 0) break
        const job = pending.splice(index, 1)[0]!
        if (job.signal?.aborted) job.abort()
        // The releasing worker, timer or abort listener can belong to a different
        // owner session. Restore the submitter's context before installing our frame.
        else job.resume(() => start(job))
      }
      if (!closed && pending.length) {
        // A budget increase or the single-slot grace deadline can make work
        // eligible even when no running job completes. No idle polling.
        const waitingForChat = external && parallel === 1 && !slots.size
        const delay = waitingForChat ? Math.min(500, Math.max(1, chatGraceMs - elapsed(pending[0]!.queued))) : 500
        timer = setTimeout(drain, delay)
        if (!waitingForChat) timer.unref()
      }
    } finally {
      draining = false
    }
  }

  function run<T>(task: ComputeTask, work: () => Promise<T>, opts: Options = {}): Promise<T> {
    const scope = context.getStore()
    const parent = scope?.active ? scope : undefined
    if (closed || opts.signal?.aborted || parent?.signal?.aborted) return Promise.reject(cancelled())
    const priority = opts.interactive ?? priorityTasks.has(task)
    if (pending.length >= (priority || parent ? maxWaiting : maxWaiting - reserved) ||
        (parent && parent.slot.stack.length >= maxDepth)) {
      return Promise.reject(Object.assign(new Error('计算队列已满'), { name: 'QueueFullError' }))
    }
    const inherited = parent?.signal
    const signal = inherited && opts.signal && inherited !== opts.signal
      ? AbortSignal.any([inherited, opts.signal]) : inherited ?? opts.signal
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        task: COMPUTE_TASKS.includes(task) ? task : 'other',
        work, resume: AsyncLocalStorage.snapshot(), gpu: opts.gpu === true, priority, parent, signal,
        queued: Date.now(), bypasses: 0, cancelled: false,
        resolve: value => resolve(value as T), reject,
        abort() {
          if (job.cancelled) return
          job.cancelled = true
          signal?.removeEventListener('abort', job.abort)
          reject(cancelled())
          const index = pending.indexOf(job)
          if (index >= 0) {
            pending.splice(index, 1)
            drain()
          }
          // Work already executing owns its slot until it actually settles.
        },
      }
      signal?.addEventListener('abort', job.abort, { once: true })
      pending.push(job)
      drain()
    })
  }

  // Host session lifetime is independent of queue.run. Count every live session
  // for display but reserve only one slot, never a GPU slot or an interactive slot.
  function interactive(): () => void {
    if (closed) return () => {}
    external++
    let held = true
    return () => {
      if (!held || closed) return
      held = false
      external--
      if (!external) drain()
    }
  }

  function snapshot(): ComputeQueueSnapshot {
    const rows: ComputeQueueSnapshot['rows'] = []
    for (const task of COMPUTE_TASKS) {
      const row = totals.get(task)
      let running = task === 'chat' ? external : 0
      for (const slot of slots) if (slot.stack.at(-1)?.task === task) running++
      const waiting = pending.filter(job => job.task === task).length
      if (!row && !running && !waiting) continue
      const completed = row?.completed ?? 0, failed = row?.failed ?? 0
      const count = completed + failed
      rows.push({ task, running, waiting, completed, failed,
        avgMs: count ? Math.round(row!.ms / count) : 0,
        avgWaitMs: count ? Math.round(row!.wait / count) : 0 })
    }
    return { running: slots.size + external, waiting: pending.length, gpuRunning, rows }
  }

  function dispose() {
    if (closed) return
    closed = true
    external = 0
    if (timer !== undefined) clearTimeout(timer)
    for (const job of pending.splice(0)) job.abort()
    for (const job of active) job.abort()
    context.disable()
  }

  return { run, interactive, snapshot, dispose }
}
