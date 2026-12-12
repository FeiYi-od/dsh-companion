/**
 * 宿主适配 · 插件生命周期与安全闸门挂载点（M1-F / task-19）
 *
 * 作用域：本文件是**唯一**把安全闸门挂到宿主生命周期上的地方。task-18 已经写好
 * `wireContextGuards()` / `wireAgentScopeRestriction()`，但没人调用 = 运行时仍是零防护；
 * 本文件补的就是这一公里：
 *
 * - 插件 `apply(ctx)` 期间装**全局执行门禁**（`guard`，单调拒绝）；
 * - 每个 agent 创建时，在**该 agent 的 scoped ctx** 上装**可见性闸门**（`restrict`）——
 *   宿主明确拒绝全局 restrict（`a context-global restriction would mask every agent`）；
 * - agent 释放时摘除该 agent 的闸门；插件卸载时摘除全部（含全局 guard）。
 *
 * 失败语义（关键，已核验的宿主行为）：
 * - `agent/created` 是 **serial** 事件：监听器抛错会**使 agent 创建失败**。因此本文件
 *   绝不向宿主抛异常；装闸门失败时降级为**该 agent 的 deny-all guard**（fail-closed），
 *   既不静默放行，也不把整个宿主拖垮，并把故障记进 `faults()` 供面板展示。
 * - 卸载幂等：重复 `dispose()` 不再动作。
 *
 * 超时行为：同步注册，无 IO；`agent/created` 监听器里不许 `await`（否则会把 agent 创建拖慢）。
 */
import type { AudienceRole } from '../../contracts/identity.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { AuditSink, CompanionToolPolicy, QuotaLedger } from '../../security/index.ts'
import { DEFAULT_COMPANION_POLICY, makeAuditRecord } from '../../security/index.ts'
import { wireAgentScopeRestriction, wireContextGuards } from './tool-guards.ts'

/** 装配选项。 */
export interface LifecycleOptions {
  readonly policy?: CompanionToolPolicy
  readonly audit?: AuditSink
  readonly ledger?: QuotaLedger
  readonly now?: () => number
  /** 提供后仅对符合可信会话绑定的 agent 限权，不影响宿主其他会话。 */
  readonly isCompanionAgent?: (agent: Agent) => boolean
  /**
   * 按 agent id 解析「谁在发指令」（2026-11-09）。
   *
   * `ToolExecution` 不带会话字段（见文件头第 3 条已核验约束），所以 role
   * 只能由装配侧注入 —— 它手上才有 session ↔ contact 的映射。
   *
   * 返回 `undefined` = 不知道是谁 → 不过主人闸门（面板与内部调用走这条）。
   */
  readonly roleOfAgentId?: (agentId: string) => AudienceRole | undefined
}

/** 一个 agent 的挂载故障。 */
export interface LifecycleFault {
  readonly agentId: string
  readonly reason: string
  /** 是否已用 deny-all 兜底（false 表示连兜底都没装上，必须由上层处置）。 */
  readonly failedClosed: boolean
}

/** 生命周期句柄。 */
export interface LifecycleHandle {
  /** 摘除全部闸门（幂等）。 */
  dispose(): void
  /** 已装可见性闸门的 agent id（测试与面板诊断用）。 */
  wiredAgents(): readonly string[]
  /** 挂载故障记录（挂载失败不等于放行，见文件头的失败语义）。 */
  faults(): readonly LifecycleFault[]
  /** 在会话建立绑定后安装该 agent 的作用域门禁。 */
  activateAgent(agent: Agent): void
}

/**
 * 把安全闸门挂到宿主生命周期上。
 *
 * @param ctx 插件 `apply(ctx)` 拿到的宿主上下文
 * @param options 策略、审计、限流
 * @returns 卸载句柄与诊断读取器
 *
 * 失败语义：全局 guard 装不上时**直接抛错**（插件应停在故障态，不允许"没装门禁还继续跑"）；
 * 单个 agent 的 restrict 装不上时降级为 deny-all 并记 fault，不抛错。
 * 超时行为：同步。
 */
export function applyLifecycle(ctx: Context, options: LifecycleOptions = {}): LifecycleHandle {
  const policy = options.policy ?? DEFAULT_COMPANION_POLICY
  const audit = options.audit
  const listeners: (() => void)[] = []
  const perAgent = new Map<string, (() => void)[]>()
  const faults: LifecycleFault[] = []
  let disposed = false

  // 1) 全局层：只装执行门禁（宿主拒绝全局 restrict）。
  const globalWired = options.isCompanionAgent === undefined ? wireContextGuards(ctx, {
    policy,
    ...(audit === undefined ? {} : { audit }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    ...(options.now === undefined ? {} : { now: options.now }),
    scopeLabel: 'bot',
    subject: 'companion-host',
    /*
     * 全局层永远视为主人 —— 这里的调用是插件自己发起的（生命周期探测、
     * 后台任务），不是聊天里的人让它干的。
     */
    ...(options.roleOfAgentId === undefined ? {} : { roleOfScope: () => 'owner' as const }),
  }) : undefined

  /** 读当前已注册的工具名：每个 agent 创建时**重新读**，因为工具集可能后于插件装载。 */
  const registeredNames = (): string[] => (ctx.tools as unknown as ToolRuntime).schemas().map((schema) => schema.name)

  const wireAgent = (agent: Agent): void => {
    if (disposed || (options.isCompanionAgent !== undefined && !options.isCompanionAgent(agent))) return
    const agentId = String(agent.id)
    if (perAgent.has(agentId)) return
    try {
      const wired = wireAgentScopeRestriction(agent.ctx, registeredNames(), {
        policy,
        ...(audit === undefined ? {} : { audit }),
        scopeLabel: `agent:${agentId}`,
        subject: 'companion-host',
      })
      try {
        const guard = options.isCompanionAgent === undefined ? undefined : wireContextGuards(agent.ctx, {
          policy,
          ...(audit === undefined ? {} : { audit }),
          ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
          ...(options.now === undefined ? {} : { now: options.now }),
          scopeLabel: `agent:${agentId}`,
          subject: 'companion-host',
          ...(options.roleOfAgentId === undefined
            ? {}
            : { roleOfScope: () => options.roleOfAgentId?.(agentId) }),
        })
        perAgent.set(agentId, [...wired.disposers, ...(guard?.disposers ?? [])])
      } catch (error) {
        for (const dispose of [...wired.disposers].reverse()) dispose()
        throw error
      }
      audit?.record(
        makeAuditRecord({
          kind: 'permission-changed',
          subject: `agent:${agentId}`,
          reason: `可见工具面收敛：${wired.visibleTools.join(',') || '(空)'}`,
          before: 'host-default-tool-surface',
          after: wired.visibleTools.join(',') || '(empty)',
        }),
      )
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      // fail-closed：可见性装不上就给这个 agent 装 deny-all，绝不放行。
      let failedClosed = false
      try {
        const disposeDenyAll = (agent.ctx.tools as unknown as ToolRuntime).guard(
          () => `安全闸门安装失败，已按拒绝一切工具兜底：${reason}`,
        )
        perAgent.set(agentId, [disposeDenyAll])
        failedClosed = true
      } catch {
        failedClosed = false
      }
      faults.push({ agentId, reason, failedClosed })
      audit?.record(
        makeAuditRecord({
          kind: 'permission-changed',
          subject: `agent:${agentId}`,
          reason: `可见性闸门安装失败（failedClosed=${failedClosed}）：${reason}`,
        }),
      )
    }
  }

  // 2) agent/created：serial 事件，返回类型是 `undefined | Promise<undefined>`，**不得抛错**
  //    （抛错或 reject 会让 agent 创建失败，这是宿主已核验的行为）。
  listeners.push(
    ctx.on('agent/created', (payload): undefined => {
      if (disposed) return undefined
      wireAgent(payload.agent)
      return undefined
    }),
  )

  // 3) agent/disposed：清理该 agent 的闸门（agent.ctx 自身也会 unwind，这里是显式兜底）。
  listeners.push(
    ctx.on('agent/disposed', (payload) => {
      const agentId = String(payload.agent.id)
      for (const dispose of [...(perAgent.get(agentId) ?? [])].reverse()) dispose()
      perAgent.delete(agentId)
    }),
  )

  return {
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const disposeList of perAgent.values()) {
        for (const dispose of [...disposeList].reverse()) dispose()
      }
      perAgent.clear()
      for (const dispose of [...listeners].reverse()) dispose()
      for (const dispose of [...(globalWired?.disposers ?? [])].reverse()) dispose()
    },
    wiredAgents(): readonly string[] {
      return [...perAgent.keys()]
    },
    faults(): readonly LifecycleFault[] {
      return faults
    },
    activateAgent(agent: Agent): void { wireAgent(agent) },
  }
}
