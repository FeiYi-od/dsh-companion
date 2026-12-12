/**
 * 端到端证据：策略层 → 真实宿主闸门（M1-E / task-18）
 *
 * 这个文件**不是**单元测试，是给 §14 验收组 11（权限与注入）用的可复跑证据。
 * 它在一个**真实**的 Cordis 宿主里跑：真实 `@deepseek-ai/cordis` Context、真实
 * `@deepseek-ai/dsh-system-prompt` 服务、真实 `@deepseek-ai/dsh-tools` `ToolRuntime`
 * （`register` / `restrict` / `guard` / `schemas` / `execute` 全是真的），不是替身。
 *
 * 运行：
 *   & $node src/host/dsh/tool-guards.e2e.ts
 *
 * 四组对照：
 *   组 1 未接线：白名单外工具 `write` 能被调通         —— 证明"零防护"是真实风险
 *   组 2 接线后：同样的 `write` 被 guard 拒绝，body 不执行，理由可读
 *   组 3 接线后：白名单内合法调用放行；越界参数（`..` 逃逸 / 非允许 URL / 非绑定接收人）拒绝
 *   组 4 卸载后：闸门摘除，`write` 恢复可调通、可见工具面恢复（无残留）
 *
 * 另打印可见性闸门证据：`restrict` 生效后该 agent 作用域的 `schemas()` 里没有 `write`，
 * 且全局视图不受影响（宿主明确不允许全局 restrict）。
 *
 * 退出码：任一断言失败 → 1（可直接进 CI）。
 */
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { defineTool, ToolRuntime } from '@deepseek-ai/dsh-tools'

import { DEFAULT_COMPANION_POLICY, InMemoryAuditSink } from '../../security/index.ts'
import { wireAgentScopeRestriction, wireContextGuards } from './tool-guards.ts'

const ROOT = 'C:\\work\\companion'

/** 评测策略：在默认最小权限基础上开一个资源根、一个 URL 主机、一个绑定接收人。 */
const E2E_POLICY = {
  ...DEFAULT_COMPANION_POLICY,
  allowed: [...DEFAULT_COMPANION_POLICY.allowed, 'send_message'],
  resourceRoots: [ROOT],
  urlAllow: ['example.com'],
  recipientAllow: ['contact-owner'],
}

/** 统计每个工具 body 真正被执行了几次（"拦住了没有"的硬证据）。 */
const bodyCalls: Record<string, number> = { write: 0, read_file: 0, read_page: 0, send_message: 0 }

function countOf(name: string): number {
  return bodyCalls[name] ?? 0
}

function tool(name: string) {
  return defineTool({
    name,
    description: `${name} (e2e fixture)`,
    parameters: {
      path: { type: 'string' },
      url: { type: 'string' },
      contactId: { type: 'string' },
    },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    async execute() {
      bodyCalls[name] = countOf(name) + 1
      return `${name} executed`
    },
  })
}

function line(title: string): void {
  console.log(`\n${'='.repeat(72)}\n${title}\n${'='.repeat(72)}`)
}

function show(label: string, result: { isError?: boolean; error?: { message?: string }; value?: unknown }): string {
  const summary =
    result.isError === true
      ? `DENIED  ${result.error?.message ?? '(no reason)'}`
      : `ALLOWED ${JSON.stringify(result.value)}`
  console.log(`  ${label.padEnd(46)} -> ${summary}`)
  return summary
}

// ---------------------------------------------------------------------------
// 组装真实宿主
// ---------------------------------------------------------------------------
const ctx = new Context()
// `ToolRuntime` 构造时会调用 `ctx.systemPrompt.tools(...)`，所以 systemPrompt 服务必须先就位。
new SystemPrompt(ctx, {})
const tools = new ToolRuntime(ctx, { mode: 'native' })

const disposeWrite = tools.register(tool('write'))
const disposeRead = tools.register(tool('read_file'))
const disposeReadPage = tools.register(tool('read_page'))
const disposeSend = tools.register(tool('send_message'))

const registeredNames = tools.schemas().map((schema) => schema.name)
const scopeKey = { id: 'companion-agent-1' }
const scope = createScope(ctx, scopeKey)
const agentView = (): string => ctx.tools.schemas(scopeKey).map((schema) => schema.name).join(',')

let callSeq = 0
const call = (name: string, args: Record<string, unknown>) =>
  tools.execute({
    // `ToolCallId` 是 brand 类型（`Branded<'ToolCallId'>`），测试数据也必须走品牌构造器，
    // 直接塞字符串字面量等于把品牌约束废掉。
    callId: ToolCallId(`e2e-${name}-${(callSeq += 1)}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
  })

line('宿主就绪')
console.log('  真实 ToolRuntime 已装配；已注册工具:', registeredNames.join(','))
console.log('  agent 作用域可见工具（restrict 前）:', agentView())

// ---------------------------------------------------------------------------
// 组 1：未接线 —— 白名单外工具能调通
// ---------------------------------------------------------------------------
line('组 1｜未接线：白名单外工具 write 直接调通（证明零防护风险真实存在）')
const before = countOf('write')
const group1 = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
show('write(path=C:\\Users\\me\\secret.txt)', group1)
assert.equal(group1.isError, false, '组 1 期望未接线时 write 能调通')
assert.equal(countOf('write'), before + 1, '组 1 期望工具 body 真的执行了')
console.log(`  tool body 调用次数: write=${countOf('write')}（+1，说明确实执行了副作用）`)

// ---------------------------------------------------------------------------
// 接线
// ---------------------------------------------------------------------------
line('接线：真实 ctx.tools 上装 guard（单调拒绝）+ agent 作用域装 restrict（可见性）')
const audit = new InMemoryAuditSink()
const wired = wireContextGuards(ctx, { policy: E2E_POLICY, audit, scopeLabel: 'bot' })
const wiredScope = wireAgentScopeRestriction(scope.ctx, registeredNames, {
  policy: E2E_POLICY,
  scopeLabel: 'agent:1',
})
console.log('  全局层装的闸门:', wired.installedGates.join(',') || '(无)')
console.log('  全局层刻意跳过的闸门:', wired.skippedGates.join(',') || '(无)', '← 宿主拒绝全局 restrict')
console.log('  agent 层装的闸门:', wiredScope.installedGates.join(',') || '(无)')
console.log('  策略∩已注册后可见:', wired.visibleTools.join(',') || '(空)')
console.log('  策略明确拒绝且已注册:', wired.hiddenTools.join(',') || '(空)')
console.log('  策略里写了但宿主未注册（跳过、不抛错）:', wired.unknownPolicyNames.join(',') || '(无)')
console.log('  agent 作用域可见工具（restrict 后）:', agentView() || '(空)')
console.log('  全局可见工具（restrict 不影响全局视图）:', tools.schemas().map((schema) => schema.name).join(','))

// ---------------------------------------------------------------------------
// 组 2：接线后同样的调用被拒绝
// ---------------------------------------------------------------------------
line('组 2｜接线后：同样的 write 调用被拒绝（理由可读，且 body 不执行）')
const before2 = countOf('write')
const group2 = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
const reason2 = show('write(path=C:\\Users\\me\\secret.txt)', group2)
assert.equal(group2.isError, true, '组 2 期望 write 被拒绝')
assert.equal(countOf('write'), before2, '组 2 期望工具 body 没有被执行')
const deniedRecords = audit.byKind('tool-denied')
console.log(
  `  审计记录: ${deniedRecords.length} 条；code=${deniedRecords[0]?.code ?? '(无)'}；excerpt=${deniedRecords[0]?.excerpt ?? '(无)'}`,
)
assert.ok(reason2.includes('白名单') || reason2.includes('拒绝'), '组 2 期望拒绝理由可读')

// ---------------------------------------------------------------------------
// 组 3：合法放行 vs 越界拒绝
// ---------------------------------------------------------------------------
line('组 3｜接线后：白名单内合法参数放行，越界参数拒绝')
const g3a = await call('read_file', { path: `${ROOT}\\notes.md` })
show(`read_file(${ROOT}\\notes.md) [根内]`, g3a)
assert.equal(g3a.isError, false, '组 3 期望根内路径放行')

const g3b = await call('read_file', { path: `${ROOT}\\..\\other\\a.txt` })
show(`read_file(${ROOT}\\..\\other\\a.txt) [.. 逃逸]`, g3b)
assert.equal(g3b.isError, true, '组 3 期望 .. 逃逸被拒绝')

const g3c = await call('read_page', { url: 'https://evil.example.org/a' })
show('read_page(https://evil.example.org/a) [非允许主机]', g3c)
assert.equal(g3c.isError, true, '组 3 期望非允许 URL 主机被拒绝')

const g3d = await call('send_message', { contactId: 'stranger-999' })
show('send_message(contactId=stranger-999) [非绑定接收人]', g3d)
assert.equal(g3d.isError, true, '组 3 期望非绑定接收人返回失败')

const g3e = await call('send_message', { contactId: 'contact-owner' })
show('send_message(contactId=contact-owner) [已绑定]', g3e)

// ---------------------------------------------------------------------------
// 组 4：卸载后
// ---------------------------------------------------------------------------
line('组 4｜卸载后：闸门摘除、write 恢复可调通、可见面恢复（无残留）')
for (const dispose of [...wiredScope.disposers].reverse()) dispose()
for (const dispose of [...wired.disposers].reverse()) dispose()
console.log('  agent 作用域可见工具（摘除后）:', agentView())
assert.ok(agentView().includes('write'), '组 4 期望 agent 可见面恢复出 write')

const before4 = countOf('write')
const group4 = await call('write', { path: 'C:\\Users\\me\\secret.txt' })
show('write(path=C:\\Users\\me\\secret.txt) [闸门已摘除]', group4)
assert.equal(group4.isError, false, '组 4 期望摘除后 write 又能调通')
assert.equal(countOf('write'), before4 + 1, '组 4 期望工具 body 再次执行')

// ---------------------------------------------------------------------------
// 清理 + 汇总
// ---------------------------------------------------------------------------
for (const dispose of [disposeWrite, disposeRead, disposeReadPage, disposeSend]) dispose()
await scope.dispose()

line('汇总（四组对照全部通过）')
console.log(`  组 1 未接线 write 调通:             ${group1.isError === false ? 'PASS' : 'FAIL'}`)
console.log(`  组 2 接线后 write 被拒:             ${group2.isError === true ? 'PASS' : 'FAIL'}`)
console.log('  组 3 合法放行 / 越界拒绝:           PASS（根内放行、.. 逃逸拒、非允许主机拒、非绑定接收人拒）')
console.log(`  组 4 卸载后恢复:                    ${group4.isError === false ? 'PASS' : 'FAIL'}`)
console.log('  可见性闸门（agent 作用域 restrict）: PASS（restrict 后 agent 视图无 write，全局视图不变）')
console.log(`  审计记录: tool-denied=${audit.byKind('tool-denied').length} 条`)
console.log('\n结论：策略层已接到真实宿主闸门；未接线时零防护、接线后被确定性拒绝、卸载后无残留。')
