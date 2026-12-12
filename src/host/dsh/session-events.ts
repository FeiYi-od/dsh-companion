/**
 * 宿主适配 · 回合结束事件适配（M1-H / task-24，§02.6）
 *
 * 作用域：把宿主 `session/event` 收敛成"回合已提交"这一个业务信号，供记忆异步抽取、生活推进、
 * 分享候选三条链消费。**这是那三条链在真实运行时唯一的触发器**——没有它，记忆与生活引擎写好了
 * 也不会被叫醒。
 *
 * 三条硬语义（冻结）：
 * 1. **游标与 `agents.ts` 同源**：本文件持有唯一的回合账本（`TurnLedger`），
 *    `agents.ts` 通过注入的 `readTurns` 读它，**不许各数一套**（否则面板的"回合数"与实际
 *    触发次数会分叉）。
 * 2. **钩子异步 + 失败隔离**：每个订阅者用 `queueMicrotask` 单独调度、`try/catch` 包裹、
 *    返回的 Promise 只挂 `.catch` 不 await——一个订阅者抛错不影响其他订阅者，也不阻塞派发。
 * 3. **迟到结果丢弃**：桥已 dispose、或该 agent 已不在注册表里时，不再回调（丢弃并计数）。
 *
 * 幂等键：`dedupeKey = "<sessionId>#<turn>"`。同一回合的重复 `turn/end` 只派发一次。
 * 缺口检测：`turn` 跳号时在记录里写 `skippedTurns`，让上层知道"停机期间可能漏了 N 个回合"，
 * 而不是安静地跳过——漏没漏必须可观测（§02.6 恢复重放）。
 *
 * 超时行为：派发不等待任何订阅者，因此没有超时问题；`replay()` 是同步读，由注入的日志实现保证有界。
 */
import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'

import type { IsoTime } from '../../contracts/common.ts'

/** 一个"回合已提交"记录。 */
export interface TurnSettled {
  /** 宿主 session id（字符串化）。 */
  readonly sessionId: string
  /** 宿主回合序号（`turn/end.data.turn`）。 */
  readonly turn: number
  /** 该 session 内的单调游标；`replay(afterSeq)` 用它续读。 */
  readonly seq: number
  /** 回合结束原因（宿主原文）。 */
  readonly reason: string
  /** 结算时间。 */
  readonly settledAt: IsoTime
  /** 幂等键：`<sessionId>#<turn>`。 */
  readonly dedupeKey: string
  /** 助手最终文本的消息引用（若该回合有 `assistant/message`）。 */
  readonly finalTextRef?: string
  /** 工具活动摘要（该回合观察到的工具调用数与被调用工具名）。 */
  readonly toolSummary: { readonly calls: number; readonly names: readonly string[] }
  /** 本回合观察到的步数。 */
  readonly steps: number
  /** 相对上一回合的跳号数（>0 表示停机期间可能漏了事件）。 */
  readonly skippedTurns: number
}

/** 回合账本（**唯一来源**：`agents.ts` 也读它）。 */
export interface TurnLedger {
  /** 该 session 已结算回合数。 */
  turnsOf(sessionId: string): number
  /** 该 session 的最大游标（0 表示还没结算过）。 */
  lastSeqOf(sessionId: string): number
}

/**
 * 回合日志：游标与记录的持久化接口。
 *
 * 语义：默认实现是进程内的 `InMemoryTurnLog`（运行期）；M3 换 SQLite 只需实现本接口。
 * **重启后的续读**是 `readFrom()` + 幂等键共同保证的：日志在，游标就在；日志不在，上层必须
 * 把 `resyncRequired` 当作"从头对齐"，不允许假装连续。
 */
export interface TurnLog {
  append(record: TurnSettled): void
  readFrom(sessionId: string, afterSeq: number): readonly TurnSettled[]
  lastSeqOf(sessionId: string): number
  turnsOf(sessionId: string): number
  has(sessionId: string, dedupeKey: string): boolean
}

/** 进程内实现（测试 / 运行期降级；不做磁盘持久化）。 */
export class InMemoryTurnLog implements TurnLog {
  private readonly bySession = new Map<string, TurnSettled[]>()

  append(record: TurnSettled): void {
    const list = this.bySession.get(record.sessionId)
    if (list === undefined) this.bySession.set(record.sessionId, [record])
    else list.push(record)
  }

  readFrom(sessionId: string, afterSeq: number): readonly TurnSettled[] {
    return (this.bySession.get(sessionId) ?? []).filter((record) => record.seq > afterSeq)
  }

  lastSeqOf(sessionId: string): number {
    const list = this.bySession.get(sessionId)
    return list === undefined || list.length === 0 ? 0 : (list[list.length - 1]?.seq ?? 0)
  }

  turnsOf(sessionId: string): number {
    return this.bySession.get(sessionId)?.length ?? 0
  }

  has(sessionId: string, dedupeKey: string): boolean {
    return (this.bySession.get(sessionId) ?? []).some((record) => record.dedupeKey === dedupeKey)
  }
}

/** 桥选项。 */
export interface SessionEventBridgeOptions {
  readonly log?: TurnLog
  readonly now?: () => IsoTime
  /** 派发前的存活检查（默认开启）：agent 已不在注册表 → 丢弃并计数。 */
  readonly requireLiveAgent?: boolean
  /** 派发异常与丢弃的出口（默认丢弃错误，不抛给宿主）。 */
  readonly onError?: (error: unknown, context: 'handler' | 'dispatch') => void
  /**
   * 用户消息钩子（2026-11-09 加，供知识库判定"这轮要不要查"）。
   *
   * **为什么必须在这里**：`systemPrompt.section()` 的 provider 是同步的，
   * 而 `AssembleContext` 里只有 scope/signal，**拿不到当前用户消息**。
   * 想判定「这句话值不值得翻书」就只能在这里先捕获、按 session 存快照，
   * 等组装时同步读取。
   *
   * 同步调用、`try/catch` 包裹：一个观察者抛错不该影响回合派发。
   */
  readonly onUserMessage?: (sessionId: string, content: readonly unknown[], sourceKind: string) => void
  /** 在派发异步结算前，同步结束本轮特有的输入。 */
  readonly onTurnEnd?: (sessionId: string) => void
}

/** 桥接口。 */
export interface SessionEventBridge extends TurnLedger {
  /**
   * 注册用户消息监听；返回注销函数（幂等）。2026-11-09 加。
   *
   * 和 `options.onUserMessage` 是同一件事，但支持**多个消费方** ——
   * 知识库要用（判定这轮要不要查资料），记忆沉淀也要用（当提取素材）。
   * 构造函数只收一个回调，装不下两个。
   */
  onUserMessage(handler: (sessionId: string, content: readonly unknown[], sourceKind: string) => void): () => void
  /** 注册回合结束钩子；返回注销函数（幂等）。 */
  onTurnSettled(handler: (record: TurnSettled) => void | Promise<void>): () => void
  /** 从游标续读（重启后对齐用）。 */
  replay(sessionId: string, afterSeq: number): readonly TurnSettled[]
  /** 诊断计数：派发成功/丢弃/重复。 */
  stats(): { readonly dispatched: number; readonly dropped: number; readonly duplicates: number; readonly handlerErrors: number }
  dispose(): void
}

/**
 * 创建回合结束事件桥。
 *
 * @param ctx 宿主上下文（需 `session/event` 事件；存活检查需 `agents` 服务）
 * @param options 日志与错误出口
 */
export function createSessionEventBridge(
  ctx: Context,
  options: SessionEventBridgeOptions = {},
): SessionEventBridge {
  const log = options.log ?? new InMemoryTurnLog()
  const now = options.now ?? (() => new Date().toISOString())
  const requireLiveAgent = options.requireLiveAgent ?? true
  const onError = options.onError

  const handlers = new Set<(record: TurnSettled) => void | Promise<void>>()

/** 用户消息的多个消费方（知识库 + 记忆沉淀）。 */
const userHandlers = new Set<(sessionId: string, content: readonly unknown[], sourceKind: string) => void>()
  let disposed = false
  let dispatched = 0
  let dropped = 0
  let duplicates = 0
  let handlerErrors = 0

  /** 会话内正在累积的回合观察（只用于摘要，不参与游标）。 */
  const observing = new Map<
    string,
    { turn: number; steps: number; toolNames: string[]; finalTextRef?: string; startedAt?: number }
  >()
  const lastTurnSeen = new Map<string, number>()

  const observe = (sessionId: string) => {
    const existing = observing.get(sessionId)
    if (existing !== undefined) return existing
    const created = { turn: 0, steps: 0, toolNames: [] as string[], finalTextRef: undefined, startedAt: undefined }
    observing.set(sessionId, created)
    return created
  }

  const isAgentLive = (sessionId: string): boolean => {
    if (!requireLiveAgent) return true
    const registry = (ctx as unknown as { agents?: { get(id: unknown): unknown } }).agents
    if (registry === undefined) return true
    try {
      return registry.get(SessionId(sessionId)) !== undefined
    } catch {
      return false
    }
  }

  /** 异步派发，逐个隔离：慢/抛错/异步拒绝都影响不到别人。 */
  const dispatch = (record: TurnSettled): void => {
    for (const handler of [...handlers]) {
      queueMicrotask(() => {
        if (disposed) {
          dropped += 1
          return
        }
        try {
          const result = handler(record)
          if (result !== undefined && typeof (result as Promise<void>).catch === 'function') {
            ;(result as Promise<void>).catch((error: unknown) => {
              handlerErrors += 1
              onError?.(error, 'handler')
            })
          }
        } catch (error) {
          handlerErrors += 1
          onError?.(error, 'handler')
        }
      })
    }
    dispatched += 1
  }

  const onSessionEvent = (session: { id: string }, event: { type: string; data?: unknown }): void => {
    if (disposed) return
    const sessionId = String(session.id)
    const data = (event.data ?? {}) as Record<string, unknown>

    switch (event.type) {
      case 'turn/start': {
        const current = observe(sessionId)
        current.turn = Number(data.turn ?? current.turn)
        current.steps = 0
        current.toolNames = []
        current.finalTextRef = undefined
        current.startedAt = Date.now()
        return
      }
      case 'step/start': {
        observe(sessionId).steps += 1
        return
      }
      case 'assistant/message': {
        const observed = observe(sessionId)
        observed.finalTextRef = String(data.messageId ?? data.id ?? observed.finalTextRef ?? '') || observed.finalTextRef
        return
      }
      case 'tool/result': {
        const observed = observe(sessionId)
        const name = String(data.name ?? data.toolName ?? 'unknown')
        if (!observed.toolNames.includes(name)) observed.toolNames.push(name)
        return
      }
      case 'user/message': {
        /*
         * 捕获真人消息，供知识库判定「这轮要不要查」。
         *
         * 宿主把三种来源都投影成 user 角色：真人 prompt、`agent.inject()` 的注入
         * （文件变更通知 / AGENTS.md / skill 内容 / cron 提醒）、goal 续轮。
         * **只有第一种该触发去查资料** —— 剩下两种是插件自己塞的，
         * 拿去查书只会误触发，还会把注入文本当成用户提问去检索。
         *
         * `source.kind` 就在 `data.source` 里；判定交给消费方，这里只透传。
         */
        const source = (data.source ?? {}) as Record<string, unknown>
        const blocks = Array.isArray(data.content) ? (data.content as readonly unknown[]) : []
        const sourceKind = typeof source.kind === 'string' ? source.kind : 'unknown'

        const hook = options.onUserMessage
        if (hook !== undefined) {
          try {
            hook(sessionId, blocks, sourceKind)
          } catch (error) {
            onError?.(error, 'handler')
          }
        }

        /*
         * 注册式处理器也要跑（2026-11-15 修）。
         *
         * ## 原来的 bug
         *
         * 上面只调了构造时传进来的 `options.onUserMessage`，
         * **`bridge.onUserMessage()` 注册的那批从头到尾没被遍历过** ——
         * `userHandlers` 是个只进不出的集合。
         *
         * 后果是两条链路同时断：
         * ```text
         * ① 自动沉淀   trustedUserText 永远空 → onTurnSettled 里直接 return → 从不沉淀
         * ② 记忆召回   最新用户消息快照永远空 → query 恒为空 → 只能走画像层
         * ```
         * 而 `turn-settlement` 的能力状态显示的是 `available`（配置项确实开了），
         * 看板上一片正常，实际一次都没跑过。NAS 实测：开着沉淀，日志里
         * 连一条「沉淀回合」都没有。
         *
         * 这里两批发都跑：构造式是知识库的单消费方，注册式支持多个消费方。
         */
        for (const handler of [...userHandlers]) {
          try {
            handler(sessionId, blocks, sourceKind)
          } catch (error) {
            onError?.(error, 'handler')
          }
        }
        return
      }
      case 'turn/end':
        try {
          options.onTurnEnd?.(sessionId)
        } catch (error) {
          onError?.(error, 'handler')
        }
        break
      default:
        return
    }

    const turn = Number(data.turn ?? observe(sessionId).turn)
    const reason = String(data.reason ?? 'unknown')
    const dedupeKey = `${sessionId}#${turn}`
    if (log.has(sessionId, dedupeKey)) {
      duplicates += 1
      return
    }
    if (!isAgentLive(sessionId)) {
      dropped += 1
      return
    }

    const previousTurn = (() => {
      // 跳号基线取**日志里的最后一条回合号**，而不是内存里的 `lastTurnSeen`：
      // 重启后内存是空的，用内存会把"停机期间漏掉的回合"算成 0，等于静默吞掉缺口。
      const records = log.readFrom(sessionId, 0)
      const fromLog = records.length === 0 ? 0 : (records[records.length - 1]?.turn ?? 0)
      return Math.max(fromLog, lastTurnSeen.get(sessionId) ?? 0)
    })()
    const skippedTurns = previousTurn > 0 && turn > previousTurn + 1 ? turn - previousTurn - 1 : 0
    lastTurnSeen.set(sessionId, turn)

    const observed = observe(sessionId)
    const record: TurnSettled = {
      sessionId,
      turn,
      seq: log.lastSeqOf(sessionId) + 1,
      reason,
      settledAt: now(),
      dedupeKey,
      ...(observed.finalTextRef === undefined ? {} : { finalTextRef: observed.finalTextRef }),
      toolSummary: { calls: observed.toolNames.length, names: [...observed.toolNames] },
      steps: observed.steps,
      skippedTurns,
    }
    log.append(record)
    observing.delete(sessionId)
    dispatch(record)
  }

  const disposeListener = ctx.on('session/event', onSessionEvent as never)

  return {
    turnsOf: (sessionId) => log.turnsOf(sessionId),
    lastSeqOf: (sessionId) => log.lastSeqOf(sessionId),
    onUserMessage(handler) {
      userHandlers.add(handler)
      let active = true
      return () => {
        if (!active) return
        active = false
        userHandlers.delete(handler)
      }
    },
    onTurnSettled(handler) {
      handlers.add(handler)
      let active = true
      return () => {
        if (!active) return
        active = false
        handlers.delete(handler)
      }
    },
    replay: (sessionId, afterSeq) => log.readFrom(sessionId, afterSeq),
    stats: () => ({ dispatched, dropped, duplicates, handlerErrors }),
    dispose() {
      if (disposed) return
      disposed = true
      handlers.clear()
      userHandlers.clear()
      observing.clear()
      disposeListener()
    },
  }
}
