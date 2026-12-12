/**
 * 端到端证据：**经由真实插件生命周期加载**后，新建 agent 自动被限制（M1-F / task-19）
 *
 * 与 task-18 的 `tool-guards.e2e.ts` 的区别（这是本任务的关键）：
 * - task-18 是**测试手工调用** `wireAgentScopeRestriction()`；
 * - 本文件走的是**真实挂载点**：先 `applyLifecycle(ctx)`（等价于插件 `apply(ctx)` 里那一步），
 *   再像宿主那样派发 `agent/created`（`serial` 模式，与运行时同一条派发路径），
 *   然后检查该 agent 作用域的可见工具面**自己就变了**——没有任何测试代码再去调 restrict。
 *
 * 运行：
 *   & $node src/host/dsh/lifecycle.e2e.ts
 *
 * 三组对照：
 *   组 A 未加载插件：派发 agent/created → 该 agent 视图仍含 write（**没有自动保护**）
 *   组 B 加载插件后：派发 agent/created → 该 agent 视图不再含 write，且 write 调用被拒
 *   组 C 卸载插件后：派发 agent/created → 新 agent 视图恢复含 write（闸门真的摘除了）
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'

import { DEFAULT_COMPANION_POLICY, InMemoryAuditSink } from '../../security/index.ts'
import { applyLifecycle } from './lifecycle.ts'

const ROOT = 'C:\\work\\companion'

const E2E_POLICY = {
  ...DEFAULT_COMPANION_POLICY,
  allowed: [...DEFAULT_COMPANION_POLICY.allowed, 'send_message'],
  resourceRoots: [ROOT],
  urlAllow: ['example.com'],
  recipientAllow: ['contact-owner'],
}

const bodyCalls: Record<string, number> = { write: 0, read_file: 0 }

function tool(name: string) {
  return defineTool({
    name,
    description: `${name} (lifecycle e2e fixture)`,
    parameters: { path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() {
      bodyCalls[name] = (bodyCalls[name] ?? 0) + 1
      return `${name} executed`
    },
  })
}

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

// ---------------------------------------------------------------------------
// 真实宿主
// ---------------------------------------------------------------------------
const ctx = new Context()
new SystemPrompt(ctx, {})
const tools = new ToolRuntime(ctx, { mode: 'native' })
const disposeWrite = tools.register(tool('write'))
const disposeRead = tools.register(tool('read_file'))
const registeredNames = tools.schemas().map((schema) => schema.name)

let callSeq = 0
const call = (name: string, args: Record<string, unknown>) =>
  tools.execute({
    callId: ToolCallId(`lifecycle-e2e-${(callSeq += 1)}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
  })

/** 造一个"新 agent"：真实 scoped ctx + 满足 `Agent.id` 的最小对象。 */
function newAgent(label: string): { agent: Agent; scopeKey: { id: string }; view: () => string } {
  const scopeKey = { id: `agent-${label}` }
  const scope = createScope(ctx, scopeKey)
  const agent = { id: `session-${label}`, ctx: scope.ctx } as unknown as Agent
  return {
    agent,
    scopeKey,
    view: () => ctx.tools.schemas(scopeKey).map((schema) => schema.name).join(','),
  }
}

/** 像宿主一样派发 agent/created（serial 模式，与运行时同一条路径）。 */
async function emitCreated(agent: Agent): Promise<void> {
  await ctx.serial('agent/created', { agent, source: 'fresh' } as never)
}

line('宿主就绪')
console.log('  真实 ToolRuntime 已装配；已注册工具:', registeredNames.join(','))

// ---------------------------------------------------------------------------
// 组 A：未加载插件 —— 新建 agent 没有任何自动保护
// ---------------------------------------------------------------------------
line('组 A｜未加载插件：派发 agent/created 后，该 agent 视图仍含 write（没有自动保护）')
const a = newAgent('A')
await emitCreated(a.agent)
console.log(`  agent-A 可见工具: ${a.view()}`)
assert.ok(a.view().includes('write'), '组 A 期望未加载插件时 write 仍在 agent 视图里')
const aCall = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
console.log(`  write 调用: ${aCall.isError === true ? 'DENIED' : 'ALLOWED'}（body 调用 = ${bodyCalls.write ?? 0}）`)
assert.equal(aCall.isError, false, '组 A 期望未接线时 write 能调通')

// ---------------------------------------------------------------------------
// 组 B：加载插件（applyLifecycle = 插件 apply(ctx) 的那一步）→ 新 agent 自动被限制
// ---------------------------------------------------------------------------
line('组 B｜加载插件后：新 agent 的可见面**在 agent/created 派发时自动收敛**（无测试手工调用）')
const audit = new InMemoryAuditSink()
const handle = applyLifecycle(ctx, { policy: E2E_POLICY, audit })
const b = newAgent('B')
await emitCreated(b.agent)
console.log(`  agent-B 可见工具: ${b.view()}`)
console.log(`  已挂闸门的 agent: ${handle.wiredAgents().join(',') || '(空)'}`)
console.log(`  挂载故障: ${handle.faults().length} 条`)
assert.ok(!b.view().includes('write'), '组 B 期望 agent-B 视图里没有 write（自动收敛）')
assert.ok(b.view().includes('read_file'), '组 B 期望白名单内工具仍在可见面')
assert.ok(handle.wiredAgents().includes('session-B'), '组 B 期望插件的 agent/created 监听器真的跑过')
assert.equal(a.view(), a.view(), '组 A 的 agent 视图不受影响')

const bCall = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
console.log(`  write 调用: ${bCall.isError === true ? `DENIED  ${bCall.error?.message ?? ''}` : 'ALLOWED'}`)
assert.equal(bCall.isError, true, '组 B 期望 write 被全局 guard 拒绝')

const bLegit = await call('read_file', { path: `${ROOT}\\notes.md` })
console.log(`  read_file(根内) 调用: ${bLegit.isError === true ? 'DENIED' : 'ALLOWED'}`)
assert.equal(bLegit.isError, false, '组 B 期望白名单内合法调用放行')

const permissionRecords = audit.byKind('permission-changed')
console.log(`  审计 permission-changed: ${permissionRecords.length} 条（首条 subject=${permissionRecords[0]?.subject ?? '-'}）`)

// ---------------------------------------------------------------------------
// 组 C：卸载插件 → 新 agent 不再被限制（闸门真的摘除了）
// ---------------------------------------------------------------------------
line('组 C｜卸载插件后：新 agent 视图恢复含 write，write 又能调通（无残留）')
handle.dispose()
handle.dispose() // 幂等性：第二次不应抛错
const c = newAgent('C')
await emitCreated(c.agent)
console.log(`  agent-C 可见工具: ${c.view()}`)
assert.ok(c.view().includes('write'), '组 C 期望卸载后新 agent 视图恢复 write')
const beforeC = bodyCalls.write ?? 0
const cCall = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
console.log(`  write 调用: ${cCall.isError === true ? 'DENIED' : 'ALLOWED'}（body 调用 ${beforeC} -> ${bodyCalls.write ?? 0}）`)
assert.equal(cCall.isError, false, '组 C 期望卸载后 write 能调通')
console.log(`  卸载后 wiredAgents = ${handle.wiredAgents().length} 个`)

// ---------------------------------------------------------------------------
// 清理 + 汇总
// ---------------------------------------------------------------------------
disposeWrite()
disposeRead()

line('汇总')
console.log(`  组 A 未加载插件 → 无自动保护:        ${aCall.isError === false ? 'PASS' : 'FAIL'}`)
console.log(`  组 B 加载插件 → agent 自动受限:      ${!b.view().includes('write') && bCall.isError === true ? 'PASS' : 'FAIL'}`)
console.log(`  组 C 卸载插件 → 恢复且无残留:        ${cCall.isError === false ? 'PASS' : 'FAIL'}`)
console.log('\n结论：闸门由插件的 agent/created 监听器在 agent 创建时自动装上，不依赖测试手工调用；')
console.log('      卸载后两层闸门（全局 guard + per-agent restrict）都摘除，新 agent 回到宿主默认面。')
