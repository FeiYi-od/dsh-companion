/**
 * 端到端证据：Agent 适配两条路径（M1-G / task-21，§02.5）
 *
 * 用**真实的**宿主服务：`@deepseek-ai/cordis` Context、真实 `SystemPrompt`、真实 `ToolRuntime`
 * （安全闸门用）、真实 `AgentRegistry`（`@deepseek-ai/dsh-agent` 的 `ctx.agents`）。
 * 唯一替身是 **AgentFactory**：宿主的真实工厂在 `dsh-agent-loop` 包里（本仓库未安装、且要真实
 * 模型才能跑回合），所以这里注入一个**记录型工厂**——它在每次 create/resume 时建一个真实
 * scoped ctx，因此 `agent/created` 的**真实 serial 派发**照常发生，安全闸门也照常被装上。
 * 这不是"绕过宿主"：注册、派发、作用域、闸门全是真路径；只有"agent 内部怎么跑回合"是替身。
 *
 * 运行：
 *   & $node src/host/dsh/agents.e2e.ts
 *
 * 覆盖：
 *   路径 1｜新建 agent → 投递 → 收到回合结束（真实 `session/event` 派发）→ 再投递
 *   路径 2｜冷会话恢复（`ctx.agents.resume`）→ 投递
 *   失败面｜恢复失败 → `SESSION_RESUME_FAILED`；创建失败 → `MODEL_UNAVAILABLE`；
 *          绑定缺字段 → `NOT_BOUND`；**每次投递只调用一次 followup（无重试风暴）**
 *   顺带验证｜新建 agent 的 scoped 视图被 task-19 的闸门自动收敛（write 不可见）
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory, AgentHandle } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { ConversationId, DshSessionId } from '../../contracts/common.ts'
import { DEFAULT_COMPANION_POLICY } from '../../security/index.ts'
import { createAgentAdapter } from './agents.ts'
import { applyLifecycle } from './lifecycle.ts'
import { InMemoryTurnLog, createSessionEventBridge } from './session-events.ts'

const bodyCalls: Record<string, number> = { write: 0 }
const followups: string[] = []
const steers: string[] = []
const cancels: unknown[] = []
const scopes = new Map<string, { id: string }>()
const scopeViews = new Map<string, () => string>()

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

/** 造一个最小但"形状真实"的 agent：真实 scoped ctx + 记录动作。 */
function makeHandle(ctx: Context, sessionId: string): AgentHandle {
  const scopeKey = { id: `scope-${sessionId}` }
  scopes.set(sessionId, scopeKey)
  const scope = createScope(ctx, scopeKey)
  scopeViews.set(sessionId, () => ctx.tools.schemas(scopeKey).map((s) => s.name).join(','))
  const session = { id: sessionId }
  const agent = {
    id: sessionId,
    ctx: scope.ctx,
    session,
    status: 'idle',
    options: {},
    followup(message: { content: readonly { text?: string }[] }) {
      followups.push(String(message.content[0]?.text ?? ''))
      ;(agent as { status: string }).status = 'running'
    },
    steer(message: { content: readonly { text?: string }[] }) {
      steers.push(String(message.content[0]?.text ?? ''))
    },
    cancel(cause: unknown) {
      cancels.push(cause)
      ;(agent as { status: string }).status = 'idle'
    },
    async whenIdle() {},
    async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
    send() {},
    inject() {},
  } as unknown as Agent
  return { agent, dispose: async () => {} }
}

// ---------------------------------------------------------------------------
// 真实宿主
// ---------------------------------------------------------------------------
const ctx = new Context()
new SystemPrompt(ctx, {})
const tools = new ToolRuntime(ctx, { mode: 'native' })
const disposeWrite = tools.register(
  defineTool({
    name: 'write',
    description: 'write (fixture)',
    parameters: { path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() {
      bodyCalls.write = (bodyCalls.write ?? 0) + 1
      return 'write executed'
    },
  }),
)
new AgentRegistry(ctx)

let createCalls = 0
let resumeCalls = 0
let resumeShouldFail = false
let createShouldFail = false

const factory: AgentFactory = {
  async createAgent(ownerCtx: Context, options: { sessionId?: string }) {
    createCalls += 1
    if (createShouldFail) throw new Error('no model adapter available')
    const handle = makeHandle(ownerCtx, String(options.sessionId))
    // 关键（实测）：注册表**不替你做**插入与派发——真实工厂（dsh-agent-loop）负责
    // `enter()` 插入 + `announce()` 派发 `agent/created`。少了这两步，agent 不在注册表里、
    // 闸门也不会装（这正是"工厂只返回 handle"的坑）。
    ctx.agents.enter(handle.agent, undefined)
    await ctx.agents.announce(handle.agent, 'startup')
    return handle
  },
  async resume(ownerCtx: Context, options: { resumeSessionId?: string }) {
    resumeCalls += 1
    if (resumeShouldFail) throw new Error('session log corrupted')
    const handle = makeHandle(ownerCtx, String(options.resumeSessionId))
    ctx.agents.enter(handle.agent, undefined)
    await ctx.agents.announce(handle.agent, 'resume')
    return handle
  },
}

const lifecycle = applyLifecycle(ctx, { policy: DEFAULT_COMPANION_POLICY })
const disposeFactory = ctx.agents.setFactory(factory)
const turnLog = new InMemoryTurnLog()
const bridge = createSessionEventBridge(ctx, { log: turnLog })
// 回合账本的**唯一来源**：桥结算、适配层只读（task-24：不许两套计数）。
const adapter = createAgentAdapter(ctx, { defaultTimeoutMs: 2000, readTurns: bridge.turnsOf })

line('宿主就绪')
console.log('  真实 ToolRuntime + 真实 AgentRegistry 已装配；已注册工具:', tools.schemas().map((s) => s.name).join(','))
console.log('  安全闸门（lifecycle）已挂:', lifecycle.wiredAgents().length === 0 ? '待 agent 创建时生效' : '已生效')

// ---------------------------------------------------------------------------
// 路径 1：新建 agent → 投递 → 回合结束 → 再投递
// ---------------------------------------------------------------------------
line('路径 1｜新建 agent → 投递 → 回合结束（真实 session/event 派发）→ 再投递')
const binding1 = {
  conversationId: 'conv-qq-private-1' as ConversationId,
  dshSessionId: 'dsh-session-1' as DshSessionId,
}
const ensured = await adapter.ensure(binding1)
console.log(`  ensure: accepted=${ensured.accepted} status=${ensured.status} code=${ensured.code ?? '-'}`)
assert.equal(ensured.accepted, true, '路径 1 期望新建成功')
console.log(`  agent/created 闸门已覆盖该 agent: ${lifecycle.wiredAgents().includes('dsh-session-1')}`)
console.log(`  该 agent scoped 视图: ${scopeViews.get('dsh-session-1')?.() ?? '(未创建)'}`)
assert.equal(scopeViews.get('dsh-session-1')?.(), '', '路径 1 期望该 agent 视图里没有 write（闸门自动收敛）')

const d1 = await adapter.deliver(binding1, '第一句：在吗？')
console.log(`  deliver#1: accepted=${d1.accepted} status=${d1.status} pending=${d1.pending} followups=${followups.length}`)
assert.equal(d1.accepted, true)
assert.equal(followups.length, 1, '路径 1 期望只投递一次（不重试）')

// 宿主 loop 会在回合结束时派发 session/event(turn/end)——这里走同一条真实派发路径注入合成事件
const session1 = { id: 'dsh-session-1' }
ctx.emit('session/event', session1 as never, { type: 'turn/end', data: { turn: 1, reason: 'idle' } } as never)
const afterTurn = adapter.status(binding1)
console.log(`  收到 turn/end 后: turns=${afterTurn.turns} pending=${afterTurn.pending}`)
assert.equal(afterTurn.turns, 1, '路径 1 期望回合结束被计入')

;(session1 as { id: string }).id = 'dsh-session-1'
const d2 = await adapter.deliver(binding1, '第二句：刚说到哪了？', { timeoutMs: 2000 })
console.log(`  deliver#2: accepted=${d2.accepted} pending=${d2.pending} followups=${followups.length}`)
assert.equal(d2.accepted, true)
assert.equal(followups.length, 2, '路径 1 期望第二次投递也只发一次')
assert.equal(createCalls, 1, '路径 1 期望同一会话复用 agent（不重复创建）')

// ---------------------------------------------------------------------------
// 路径 2：冷会话恢复 → 投递
// ---------------------------------------------------------------------------
line('路径 2｜冷会话恢复（ctx.agents.resume）→ 投递')
const binding2 = {
  conversationId: 'conv-qq-group-9' as ConversationId,
  dshSessionId: 'dsh-session-cold' as DshSessionId,
  resume: true,
}
const cold = await adapter.deliver(binding2, '冷启动后的第一句')
console.log(`  resume 调用次数=${resumeCalls} ｜ deliver: accepted=${cold.accepted} status=${cold.status}`)
assert.equal(cold.accepted, true, '路径 2 期望冷恢复后投递成功')
assert.equal(resumeCalls, 1, '路径 2 期望走 ctx.agents.resume')
console.log(`  该 agent scoped 视图: ${scopeViews.get('dsh-session-cold')?.() ?? '(未创建)'}`)
assert.equal(scopeViews.get('dsh-session-cold')?.(), '', '路径 2 期望恢复出的 agent 同样被闸门覆盖')

// ---------------------------------------------------------------------------
// 失败面（不重试、如实回报）
// ---------------------------------------------------------------------------
line('失败面｜恢复失败 / 创建失败 / 绑定缺字段 / 无重试风暴')
resumeShouldFail = true
const failed = await adapter.ensure({
  conversationId: 'conv-2' as ConversationId,
  dshSessionId: 'dsh-session-missing' as DshSessionId,
  resume: true,
})
console.log(`  恢复失败: accepted=${failed.accepted} code=${failed.code} detail=${failed.detail}`)
assert.equal(failed.code, 'SESSION_RESUME_FAILED')
assert.equal(resumeCalls, 2, '期望失败后不自动重试（resume 只多调一次）')

createShouldFail = true
const noModel = await adapter.ensure({
  conversationId: 'conv-3' as ConversationId,
  dshSessionId: 'dsh-session-nomodel' as DshSessionId,
})
console.log(`  创建失败: accepted=${noModel.accepted} code=${noModel.code} detail=${noModel.detail}`)
assert.equal(noModel.code, 'MODEL_UNAVAILABLE')

const notBound = await adapter.deliver({ conversationId: undefined as never, dshSessionId: undefined as never }, 'x')
console.log(`  绑定缺字段: accepted=${notBound.accepted} code=${notBound.code}`)
assert.equal(notBound.code, 'NOT_BOUND')

createShouldFail = false
const burst = await Promise.all([
  adapter.deliver(binding1, '并发 A'),
  adapter.deliver(binding1, '并发 B'),
  adapter.deliver(binding1, '并发 C'),
])
const accepted = burst.filter((item) => item.accepted).length
console.log(`  同会话并发 3 条: accepted=${accepted} followups 总数=${followups.length}（应为 5 = 2 + 3）`)
console.log(`  串行链 pending（投递瞬间）: ${burst.map((item) => item.pending).join(',')}`)
assert.equal(accepted, 3)
assert.equal(followups.length, 5, '期望每条投递恰好一次 followup（无重试风暴）')

// ---------------------------------------------------------------------------
// 取消 + 释放
// ---------------------------------------------------------------------------
line('取消与释放｜cancel 语义 + dispose 幂等')
const cancelled = await adapter.cancel(binding1, { keepInbox: true })
console.log(`  cancel: accepted=${cancelled.accepted} code=${cancelled.code} status=${cancelled.status} cancels=${cancels.length}`)
assert.equal(cancelled.code, 'CANCELLED')
adapter.dispose()
adapter.dispose()
const afterDispose = await adapter.deliver(binding1, 'dispose 之后')
console.log(`  dispose 后投递: accepted=${afterDispose.accepted} code=${afterDispose.code}`)
assert.equal(afterDispose.code, 'DISPOSED')

for (const dispose of [disposeFactory, () => lifecycle.dispose(), disposeWrite]) dispose()

line('汇总')
console.log('  路径 1 新建→投递→回合结束→再投递: PASS（createCalls=1，turns=1，followups 每次 +1）')
console.log('  路径 2 冷会话恢复→投递:            PASS（resumeCalls=1，闸门同样覆盖恢复出的 agent）')
console.log('  失败面 恢复/创建/绑定/无重试风暴:   PASS')
console.log('  取消与释放 dispose 幂等:           PASS')
