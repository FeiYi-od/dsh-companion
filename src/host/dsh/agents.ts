/**
 * 宿主适配 · Agent 生命周期（M1-G / task-21，§02.5）
 *
 * 作用域：把"某条底座会话要说话/要被打断"翻译成宿主 Agent 动作。**这一层只做投递与状态回报**：
 *
 * - **不重试**：一次投递只调用一次 `followup()`/`steer()`，结果如实返回（`DeliveryResult`）。
 *   重试属于上层策略（会话层/主动消息队列），在这一层重试会变成重试风暴，且与出站的
 *   `uncertain` 语义打架（§04.8）。
 * - **不猜会话映射**：`conversationId → dshSessionId` 由调用方给（`AgentBinding`），
 *   本层不做任何推断（§05.1 第五层标识独立）。
 * - **串行按会话**：同一 `dshSessionId` 的投递串成一条链，不同会话并行；链只保证"提交顺序"，
 *   不保证"处理完成"——回合推进由宿主 Agent 自己负责。
 * - **取消不是回滚**：`cancel()` 只请求中止；已提交进 inbox 的消息按宿主语义处理
 *   （`keepInbox` 可保留），本层不承诺撤销已投递内容，只在结果里如实标注 `CANCELLED`。
 *
 * 与安全闸门的关系：本层**不装**闸门。闸门由 `src/host/dsh/lifecycle.ts` 在 `agent/created`
 * 时自动装上（task-19 已接线）。因此本层必须走 `ctx.agents.create()/resume()` 这条**统一入口**，
 * 不能自己 new Agent——否则闸门不会覆盖到它。
 *
 * 失败语义（返回值即状态，不抛异常，除编程错误）：
 * - `MODEL_UNAVAILABLE`：创建/恢复时宿主拒绝（无可用模型、适配器未注册）；
 * - `SESSION_RESUME_FAILED`：冷会话恢复失败（会话不存在/日志损坏）；
 * - `NOT_BOUND`：调用方给的绑定缺字段；
 * - `DISPOSED`：适配器已 dispose；
 * - `CANCELLED`：取消请求已发出。
 *
 * 超时行为：所有方法都接受 `timeoutMs`；超时返回 `code: 'TIMEOUT'` 并**不**重试。
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'

import type { ConversationId, DshSessionId } from '../../contracts/common.ts'
import type { ModelRoute, ModelTask } from './model-routing.ts'

/**
 * 契约品牌的 `DshSessionId` → 宿主品牌的 `SessionId` 的**唯一转换点**。
 *
 * 语义：两者都是字符串品牌，但属于不同的所有者（契约 vs 宿主），不能互相冒充；在边界处
 * 显式经宿主的品牌构造器转换，避免"看起来能直接传"的隐式耦合。转换不做任何校验。
 */
function toHostSessionId(id: DshSessionId): SessionId {
  return SessionId(String(id))
}

/** 调用方给出的会话→宿主 session 绑定（本层不推断）。 */
export interface AgentBinding {
  readonly conversationId: ConversationId
  readonly dshSessionId: DshSessionId
  /** 冷启动时是否尝试恢复既有 session（否则新建）。 */
  readonly resume?: boolean
  /** 仅对本适配器创建的 Agent 选择任务模型；缺省聊天。 */
  readonly modelTask?: ModelTask
}

/** 投递结果（如实回报，不含重试意图）。 */
export interface DeliveryResult {
  readonly accepted: boolean
  readonly sessionId: DshSessionId
  /** 投递后的宿主状态（`idle` / `running`）。 */
  readonly status: string
  /** 该会话链上尚未落地的投递数（含本次）。 */
  readonly pending: number
  readonly code?: DeliveryCode
  readonly detail?: string
}

/** 结果码。 */
export type DeliveryCode =
  | 'NOT_BOUND'
  | 'DISPOSED'
  | 'MODEL_UNAVAILABLE'
  | 'SESSION_RESUME_FAILED'
  | 'TIMEOUT'
  | 'CANCELLED'

/** 一次会话的适配状态。 */
interface SessionSlot {
  agent: Agent
  /** 串行链：只保证提交顺序。 */
  chain: Promise<void>
  pending: number
}

/** 适配器选项。 */
export interface AgentAdapterOptions {
  /** 默认投递超时（毫秒）。缺省 5000。 */
  readonly defaultTimeoutMs?: number
  /** 未配置时保留宿主默认。变更对已创建的 Agent 不生效，重新创建时读取。 */
  readonly selectModel?: (task: ModelTask) => ModelRoute | undefined
  /**
   * 回合数读取器（**唯一来源**）：传 `sessionEventBridge.turnsOf`。
   *
   * 为什么必须注入：回合结束由 `session-events.ts` 的桥统一结算并写日志；本层如果自己再数一遍
   * `session/event`，面板的"回合数"与实际触发次数必然分叉（task-24 的硬要求）。
   * 缺省返回 0 —— **宁可显示 0，也不另开一套计数**。
   */
  readonly readTurns?: (sessionId: string) => number
}

/** 适配器接口。 */
export interface AgentAdapter {
  /** 确保该绑定对应的 agent 存在（复用 / 新建 / 冷恢复）。 */
  ensure(binding: AgentBinding, options?: { readonly timeoutMs?: number }): Promise<DeliveryResult>
  /** 投递一条用户消息（一次调用一次 followup，不重试）。 */
  deliver(binding: AgentBinding, text: string, options?: { readonly timeoutMs?: number }): Promise<DeliveryResult>
  /** 紧急打断（`steer`）：只用于"当前步骤边界"，不替代取消。 */
  steer(binding: AgentBinding, text: string, options?: { readonly timeoutMs?: number }): Promise<DeliveryResult>
  /** 请求取消当前活动（`keepInbox` 决定是否保留排队输入）。 */
  cancel(binding: AgentBinding, options?: { readonly keepInbox?: boolean }): Promise<DeliveryResult>
  /** 只读状态（不创建 agent）。 */
  status(binding: AgentBinding): { readonly exists: boolean; readonly status?: string; readonly pending: number; readonly turns: number }
  /** 释放：摘除订阅、清空链与计时器。 */
  dispose(): void
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, onTimeout: () => Error): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/**
 * 创建 Agent 适配器。
 *
 * @param ctx 宿主上下文（必须已有 `agents` 服务与 `tools` 服务）
 * @param options 默认超时
 *
 * 失败语义：不抛业务异常；构造期只建立订阅。
 * 超时行为：见各方法。
 */
export function createAgentAdapter(ctx: Context, options: AgentAdapterOptions = {}): AgentAdapter {
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 5000
  const readTurns = options.readTurns ?? (() => 0)
  const slots = new Map<string, SessionSlot>()
  let disposed = false

  // 本层**不再**自己订阅 `session/event`：回合结算由 `session-events.ts` 的桥统一负责，
  // 这里只通过 `readTurns` 读它的账本（唯一来源，避免两套计数分叉）。

  const slotOf = (binding: AgentBinding): SessionSlot | undefined => slots.get(String(binding.dshSessionId))

  const guardBinding = (binding: AgentBinding): DeliveryResult | undefined => {
    if (binding.conversationId === undefined || binding.dshSessionId === undefined) {
      return {
        accepted: false,
        sessionId: binding.dshSessionId,
        status: 'unknown',
        pending: 0,
        code: 'NOT_BOUND',
        detail: '绑定缺 conversationId/dshSessionId（本层不推断会话映射）',
      }
    }
    if (disposed) {
      return { accepted: false, sessionId: binding.dshSessionId, status: 'disposed', pending: 0, code: 'DISPOSED' }
    }
    return undefined
  }

  /** 串行提交：只串"提交顺序"，不等待回合完成。 */
  const enqueue = (slot: SessionSlot, submit: () => void): number => {
    slot.pending += 1
    slot.chain = slot.chain.then(() => {
      submit()
      slot.pending -= 1
    })
    return slot.pending
  }

  const ensure = async (binding: AgentBinding, callOptions?: { readonly timeoutMs?: number }): Promise<DeliveryResult> => {
    const invalid = guardBinding(binding)
    if (invalid !== undefined) return invalid
    const existing = slotOf(binding)
    if (existing !== undefined) {
      return { accepted: true, sessionId: binding.dshSessionId, status: String(existing.agent.status), pending: existing.pending }
    }

    const timeoutMs = callOptions?.timeoutMs ?? defaultTimeoutMs
    try {
      const route = options.selectModel?.(binding.modelTask ?? 'chat')
      const agentOptions = route === undefined ? {} : { agentOptions: { provider: route.provider, model: route.model } }
      const handle =
        binding.resume === true
          ? await withTimeout(
              ctx.agents.resume({ resumeSessionId: toHostSessionId(binding.dshSessionId), ...agentOptions }),
              timeoutMs,
              () => new Error('TIMEOUT'),
            )
          : await withTimeout(
              ctx.agents.create({ sessionId: toHostSessionId(binding.dshSessionId), ...agentOptions }),
              timeoutMs,
              () => new Error('TIMEOUT'),
            )
      const slot: SessionSlot = { agent: handle.agent, chain: Promise.resolve(), pending: 0 }
      slots.set(String(binding.dshSessionId), slot)
      return { accepted: true, sessionId: binding.dshSessionId, status: String(handle.agent.status), pending: 0 }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const timeout = message === 'TIMEOUT'
      return {
        accepted: false,
        sessionId: binding.dshSessionId,
        status: 'unavailable',
        pending: 0,
        code: timeout ? 'TIMEOUT' : binding.resume === true ? 'SESSION_RESUME_FAILED' : 'MODEL_UNAVAILABLE',
        detail: message,
      }
    }
  }

  return {
    ensure,

    async deliver(binding, text, callOptions) {
      const invalid = guardBinding(binding)
      if (invalid !== undefined) return invalid
      const ensured = await ensure(binding, callOptions)
      if (!ensured.accepted) return ensured
      const slot = slotOf(binding)
      if (slot === undefined) {
        return { accepted: false, sessionId: binding.dshSessionId, status: 'unknown', pending: 0, code: 'MODEL_UNAVAILABLE' }
      }
      const pending = enqueue(slot, () => {
        slot.agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      })
      return { accepted: true, sessionId: binding.dshSessionId, status: String(slot.agent.status), pending }
    },

    async steer(binding, text, callOptions) {
      const invalid = guardBinding(binding)
      if (invalid !== undefined) return invalid
      const ensured = await ensure(binding, callOptions)
      if (!ensured.accepted) return ensured
      const slot = slotOf(binding)
      if (slot === undefined) {
        return { accepted: false, sessionId: binding.dshSessionId, status: 'unknown', pending: 0, code: 'MODEL_UNAVAILABLE' }
      }
      const pending = enqueue(slot, () => {
        slot.agent.steer(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
      })
      return { accepted: true, sessionId: binding.dshSessionId, status: String(slot.agent.status), pending }
    },

    async cancel(binding, cancelOptions) {
      const invalid = guardBinding(binding)
      if (invalid !== undefined) return invalid
      const slot = slotOf(binding)
      if (slot === undefined) {
        return { accepted: false, sessionId: binding.dshSessionId, status: 'idle', pending: 0, code: 'NOT_BOUND', detail: '该会话尚无 agent，无需取消' }
      }
      slot.agent.cancel('user-cancelled' as never, cancelOptions?.keepInbox === true ? { keepInbox: true } : undefined)
      return { accepted: true, sessionId: binding.dshSessionId, status: String(slot.agent.status), pending: slot.pending, code: 'CANCELLED' }
    },

    status(binding) {
      const slot = slotOf(binding)
      if (slot === undefined) return { exists: false, pending: 0, turns: 0 }
      return { exists: true, status: String(slot.agent.status), pending: slot.pending, turns: readTurns(String(binding.dshSessionId)) }
    },

    dispose() {
      if (disposed) return
      disposed = true
      slots.clear()
    },
  }
}

/**
 * 供上层复用的"统一创建入口"检查：本层**必须**走 `ctx.agents`，不允许自己 new agent，
 * 否则 `src/host/dsh/lifecycle.ts` 的 `agent/created` 闸门装不上。
 *
 * 作用域：给 code review 与测试用的一句话契约（不是运行时开关）。
 */
export const AGENT_CREATION_ENTRY = 'ctx.agents.create() | ctx.agents.resume()' as const

/**
 * 测试/装配用的工厂注入辅助：把工厂塞进真实 `ctx.agents`。
 *
 * 作用域：e2e 证据与 M2 装配（真实实现由 `dsh-agent-loop` 提供）。
 * 失败语义：`ctx.agents` 不存在时抛出（说明装配顺序错了）。
 */
export function installAgentFactory(ctx: Context, factory: AgentFactory): () => void {
  return ctx.agents.setFactory(factory)
}
