/**
 * 端到端证据：回合结束适配（M1-H / task-24，§02.6）
 *
 * 真实宿主服务：`@deepseek-ai/cordis` Context、真实 `AgentRegistry`（存活检查用）、
 * 真实 `session/event` 派发路径（`ctx.emit('session/event', …)`，与宿主 loop 同一条）。
 * 替身只有 AgentFactory（真实实现在 `dsh-agent-loop`，需真模型；本仓库未安装）。
 *
 * 运行：
 *   & $node src/host/dsh/session-events.e2e.ts
 *
 * 覆盖四项要求：
 *   A｜投递 → 回合结束 → 钩子被调用**一次且仅一次**（重复 `turn/end` 被幂等键挡掉）
 *   B｜三个订阅者，其中一个**同步抛错**、一个**异步 reject**，第三个仍执行；且派发不阻塞
 *   C｜重启续读：`replay(afterSeq)` 不重复、不遗漏；跳号时 `skippedTurns` 可观测（不静默）
 *   D｜迟到丢弃：桥已 dispose / agent 已不在注册表 → 不再回调
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { InMemoryTurnLog, createSessionEventBridge } from './session-events.ts'
import type { TurnSettled } from './session-events.ts'

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

// ---------------------------------------------------------------------------
// 真实宿主 + 最小可注册 agent
// ---------------------------------------------------------------------------
const ctx = new Context()
new SystemPrompt(ctx, {})
new ToolRuntime(ctx, { mode: 'native' })
new AgentRegistry(ctx)

const factory: AgentFactory = {
  async createAgent(ownerCtx: Context, options: { sessionId?: string }) {
    const scope = createScope(ownerCtx, { id: `scope-${String(options.sessionId)}` })
    const agent = {
      id: options.sessionId,
      ctx: scope.ctx,
      session: { id: String(options.sessionId) as never },
      status: 'idle',
      options: {},
      followup() {},
      steer() {},
      cancel() {},
      async whenIdle() {},
      async runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>) {
        return task(new AbortController().signal)
      },
      send() {},
      inject() {},
    } as unknown as Agent
    // 真实 AgentHandle.dispose() 会把 agent 从注册表摘掉；替身也必须如此，
    // 否则 D 组"迟到丢弃"会假通过（agent 永远 live）。
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    return { agent, dispose: async () => { detach() } }
  },
  async resume(ownerCtx: Context, options: { resumeSessionId?: string }) {
    return factory.createAgent(ownerCtx, { sessionId: String(options.resumeSessionId) as never })
  },
}
ctx.agents.setFactory(factory)

const SESSION = 'session-h'
const handle = await ctx.agents.create({ sessionId: SessionId(SESSION) })
const liveSession = { id: SESSION }

line('宿主就绪')
console.log(`  真实 AgentRegistry + session/event 派发；agent live = ${String(ctx.agents.get(SessionId(SESSION)) !== undefined)}`)

// ---------------------------------------------------------------------------
// A：一次且仅一次
// ---------------------------------------------------------------------------
const log = new InMemoryTurnLog()
const bridge = createSessionEventBridge(ctx, { log })
const seenA: TurnSettled[] = []
bridge.onTurnSettled((record) => {
  seenA.push(record)
})

line('A｜投递 → 回合结束 → 钩子只被调用一次（重复 turn/end 被幂等键挡掉）')
ctx.emit('session/event', liveSession as never, { type: 'turn/start', data: { turn: 1 } } as never)
ctx.emit('session/event', liveSession as never, { type: 'step/start', data: { turn: 1, step: 1 } } as never)
ctx.emit('session/event', liveSession as never, { type: 'tool/result', data: { name: 'read_file' } } as never)
ctx.emit('session/event', liveSession as never, { type: 'assistant/message', data: { messageId: 'msg-1' } } as never)

console.log(`  emit 之后、microtask 之前：handler 调用次数 = ${seenA.length}（应 0，证明派发不阻塞）`)
assert.equal(seenA.length, 0, 'A 期望派发是异步的（emit 立即返回）')

ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 1, reason: 'idle' } } as never)
ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 1, reason: 'idle' } } as never) // 重复投递
await tick()
console.log(`  回合 1 结算后：handler 调用 ${seenA.length} 次；stats=${JSON.stringify(bridge.stats())}`)
assert.equal(seenA.length, 1, 'A 期望恰好一次（重复 turn/end 被拦）')
const first = seenA[0]
assert.equal(first?.turn, 1)
assert.equal(first?.seq, 1)
assert.equal(first?.dedupeKey, `${SESSION}#1`)
assert.equal(first?.finalTextRef, 'msg-1', 'A 期望带上助手最终文本引用')
assert.deepEqual(first?.toolSummary.names, ['read_file'], 'A 期望带上工具活动摘要')
assert.equal(first?.steps, 1)
assert.equal(first?.skippedTurns, 0)
assert.equal(bridge.turnsOf(SESSION), 1, 'A 期望账本回合数 = 1')

// 桥是**进程单例**：两个活着的桥共享同一份日志时，第二个桥会把第一个桥已写入的回合判成"重复"
// 而不再派发（这正是"恰好一次"的代价，也是它该有的语义）。因此下面换组时先摘掉当前桥。
bridge.dispose()

// ---------------------------------------------------------------------------
// B：失败隔离 + 非阻塞
// ---------------------------------------------------------------------------
const visitOrder: string[] = []
const errors: string[] = []
const bridgeB = createSessionEventBridge(ctx, {
  log,
  onError: (error, where) => errors.push(`${where}:${(error as Error).message}`),
})
bridgeB.onTurnSettled(() => {
  visitOrder.push('boom-sync')
  throw new Error('订阅者 1 同步抛错')
})
bridgeB.onTurnSettled(async () => {
  visitOrder.push('boom-async')
  throw new Error('订阅者 2 异步 reject')
})
bridgeB.onTurnSettled(() => {
  visitOrder.push('survivor')
})

line('B｜三个订阅者：同步抛错 + 异步 reject，第三个仍执行（且不阻塞派发）')
ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 2, reason: 'idle' } } as never)
console.log(`  emit 之后立即：order=${JSON.stringify(visitOrder)}（应空）`)
// 注意：`assert.deepEqual(x, [])` 在 @types/node 里是 `asserts actual is []`，会把数组收窄成 `never[]`，
// 后续 `includes('…')` 就会报 TS2345。所以这里用长度断言，不做类型收窄。
assert.equal(visitOrder.length, 0, 'B 期望派发不阻塞')
await tick()
await tick()
console.log(`  当前 order=${JSON.stringify(visitOrder)}；errors=${JSON.stringify(errors)}`)
assert.ok(visitOrder.includes('survivor'), 'B 期望第三个订阅者仍被执行')
assert.equal(visitOrder.length, 3, 'B 期望三个订阅者都被调度到')
assert.ok(errors.some((item) => item.startsWith('handler:订阅者 1')), 'B 期望同步错误被隔离并上报')
assert.ok(errors.some((item) => item.startsWith('handler:订阅者 2')), 'B 期望异步 reject 被隔离并上报')
bridgeB.dispose()

// ---------------------------------------------------------------------------
// C：重启续读（不重复、不遗漏、跳号可观测）
// ---------------------------------------------------------------------------
line('C｜重启续读：replay 不重复不遗漏；跳号写入 skippedTurns（不静默）')
const bridgeOld = createSessionEventBridge(ctx, { log })
const seenOld: TurnSettled[] = []
bridgeOld.onTurnSettled((record) => {
  seenOld.push(record)
})
ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 3, reason: 'idle' } } as never)
await tick()
assert.equal(seenOld.length, 1)
const cursorBeforeRestart = bridgeOld.lastSeqOf(SESSION)
console.log(`  重启前：回合 3 已结算，游标 = ${cursorBeforeRestart}`)
bridgeOld.dispose()

// 停机期间"漏了回合 4"（模拟：宿主侧结算过但没有桥在听 → 只能靠 turn 跳号发现）
const bridgeNew = createSessionEventBridge(ctx, { log })
const seenNew: TurnSettled[] = []
bridgeNew.onTurnSettled((record) => {
  seenNew.push(record)
})
const replayEmpty = bridgeNew.replay(SESSION, cursorBeforeRestart)
console.log(`  重启后 replay(afterSeq=${cursorBeforeRestart}) = ${replayEmpty.length} 条（应 0，不重复）`)
assert.equal(replayEmpty.length, 0, 'C 期望重启后不重复派发已消费回合')
assert.equal(bridgeNew.turnsOf(SESSION), 3, 'C 期望账本从 3 继续（不重置）')

ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 5, reason: 'idle' } } as never)
await tick()
const replayed = bridgeNew.replay(SESSION, cursorBeforeRestart)
console.log(`  回合 5 结算后 replay = [${replayed.map((r) => `t${r.turn}/seq${r.seq}/skip${r.skippedTurns}`).join(', ')}]`)
assert.equal(replayed.length, 1, 'C 期望只补出未消费的那一条')
assert.equal(replayed[0]?.turn, 5)
assert.equal(replayed[0]?.seq, 4, 'C 期望游标连续递增（3 → 4）')
assert.equal(replayed[0]?.skippedTurns, 1, 'C 期望把跳过的回合 4 记成 skippedTurns=1（可观测，不静默）')
assert.equal(seenNew.length, 1, 'C 期望新桥只派发新回合')

// ---------------------------------------------------------------------------
// D：迟到丢弃
// ---------------------------------------------------------------------------
line('D｜迟到丢弃：桥 dispose 后 / agent 不在注册表时不回调')
bridgeNew.dispose()
ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 6, reason: 'idle' } } as never)
await tick()
console.log(`  桥 dispose 后：新桥 handler 调用 ${seenNew.length} 次（应仍为 1）`)
assert.equal(seenNew.length, 1, 'D 期望 dispose 后不再派发')

const bridgeGone = createSessionEventBridge(ctx, { log })
const seenGone: TurnSettled[] = []
bridgeGone.onTurnSettled((record) => {
  seenGone.push(record)
})
await handle.dispose() // agent 离开注册表
ctx.emit('session/event', liveSession as never, { type: 'turn/end', data: { turn: 7, reason: 'idle' } } as never)
await tick()
console.log(`  agent 已 dispose：handler 调用 ${seenGone.length} 次；stats=${JSON.stringify(bridgeGone.stats())}`)
assert.equal(seenGone.length, 0, 'D 期望 agent 不在注册表时丢弃')
assert.ok(bridgeGone.stats().dropped >= 1, 'D 期望丢弃被计数')

bridgeGone.dispose()
bridge.dispose()

line('汇总')
console.log('  A 一次且仅一次:                 PASS（重复 turn/end 幂等拦掉；摘要/引用齐备）')
console.log('  B 失败隔离 + 非阻塞:            PASS（同步抛错 + 异步 reject 都不影响第三个订阅者）')
console.log('  C 重启续读不重复不遗漏:         PASS（replay 幂等；跳号记 skippedTurns）')
console.log('  D 迟到结果丢弃:                 PASS（dispose / agent 消失 → dropped 计数）')
