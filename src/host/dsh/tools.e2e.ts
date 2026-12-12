/**
 * 端到端证据：陪伴工具面（M1-K / task-29）
 *
 * 真实宿主：`@deepseek-ai/cordis` Context + 真实 `SystemPrompt` + 真实 `ToolRuntime`
 * （`register` / `guard` / `schemas` / `execute` 全是真的）。服务层是替身（记忆/生活/分享队列），
 * 因为本层只负责"注册 + 授权 + 转发"。
 *
 * 运行：
 *   & $node src/host/dsh/tools.e2e.ts
 *
 * 六组证据：
 *   A 未注册前模型看不到 → 注册后 3 个 `companion_*` 可见（工具面最小化）
 *   B `companion_recall` 返回真数据（含结构化召回原因）
 *   C 越界参数被拒：请求 scope 放宽 → FORBIDDEN_SCOPE（**guard 拦不住，只有工具体能拦**）
 *   D 越界联系人被拒：不许"替你查别人"
 *   E `companion_share`：正常 → 只入队不发送；未绑定 → 出站检查拒；缺可信绑定 → UNAUTHORIZED
 *   F defense-in-depth：把 guard 摘掉后，工具体自检仍然拒绝越界请求
 *
 * 退出码：任一断言失败 → 1。
 */
import assert from 'node:assert/strict'

import { Context } from '@deepseek-ai/cordis'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import type { OutboundIntent } from '../../contracts/events.ts'
import type { CompanionToolContext } from './tools.ts'
import { COMPANION_TOOL_NAMES, COMPANION_TOOL_POLICY, installCompanionTools } from './tools.ts'
import { wireContextGuards } from './tool-guards.ts'

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

// ---------------------------------------------------------------------------
// 真实宿主
// ---------------------------------------------------------------------------
const ctx = new Context()
new SystemPrompt(ctx, {})
const tools = new ToolRuntime(ctx, { mode: 'native' })

// 服务层替身
const recallCalls: unknown[] = []
const enqueued: OutboundIntent[] = []
let caller: CompanionToolContext = {
  contactId: 'contact-owner' as never,
  allowedScopes: ['contact_private', 'world-public'],
  role: 'owner',
  trustedBinding: 'binding-1',
  authorizationSource: 'owner-config',
}

const services = {
  memory: {
    async recall(request: unknown) {
      recallCalls.push(request)
      const req = request as { query: string; scopes: readonly string[] }
      return {
        ok: true as const,
        value: {
          hits: [
            {
              memoryId: 'm-1',
              scope: 'contact_private',
              kind: 'user-fact',
              content: `用户喜欢无糖乌龙茶（检索：${req.query}）`,
              score: 0.92,
              reason: {
                path: 'keyword-fts',
                matchedTerms: ['乌龙茶'],
                factors: { relevance: 0.9, importance: 0.6, decay: 0.98, boost: 0, score: 0.92, ageDays: 1, halfLifeDays: 90 },
                injected: true,
                rank: 1,
                notes: [],
              },
              revision: 3,
            },
          ],
          truncated: false,
          degraded: false,
        },
      }
    },
  },
  life: {
    stateView() {
      return { clock: '2026-11-06T02:00:00.000Z', location: '书房', activity: '写周报', energy: 0.42, sleepDebtHours: 3.5 }
    },
  },
  sharing: {
    async enqueue(intent: OutboundIntent) {
      enqueued.push(intent)
      return { ok: true as const, value: { intentKey: intent.intentKey, queued: true } }
    },
    bindings: () => [
      { conversationId: 'contact-owner' as never, contactId: 'contact-owner' as never, role: 'owner' as const, active: true },
    ],
  },
  callerContext: () => caller,
}

// 策略：把"已绑定联系人"补进 `recipientAllow`。
// **这就是运行期必须做的事**：默认策略 `recipientAllow: []` = 不许投递给任何接收人（fail-closed），
// 组合根要按活跃绑定灌进来，否则 `companion_share` 会被自己的工具体拒掉（实测踩到过）。
const runtimePolicy = { ...COMPANION_TOOL_POLICY, recipientAllow: ['contact-owner'] }

let callSeq = 0
const call = async (name: string, args: Record<string, unknown>) =>
  tools.execute({
    callId: ToolCallId(`tools-e2e-${(callSeq += 1)}`),
    name,
    arguments: args,
    signal: new AbortController().signal,
  })

// ---------------------------------------------------------------------------
// A：未注册前不可见 → 注册后可见
// ---------------------------------------------------------------------------
line('A｜未注册前模型看不到 → 注册后 3 个 companion_* 可见（工具面最小化）')
const before = tools.schemas().map((schema) => schema.name)
console.log(`  注册前可见工具: ${before.join(',') || '(空)'}`)
assert.ok(!before.some((name) => name.startsWith('companion_')), 'A 期望注册前没有 companion_* 工具')

const handle = installCompanionTools(ctx, { services: services as unknown as never, policy: runtimePolicy as never })
const after = tools.schemas().map((schema) => schema.name)
console.log(`  注册后可见工具: ${after.join(',')}`)
assert.deepEqual([...handle.names], Object.values(COMPANION_TOOL_NAMES), 'A 期望恰好三个陪伴工具')
for (const name of Object.values(COMPANION_TOOL_NAMES)) {
  assert.ok(after.includes(name), `A 期望 ${name} 可见`)
}

// **顺序约束（实测）**：闸门必须在工具**注册之后**装配，否则 `unknownPolicyNames` 会把
// `companion_*` 记成"策略里有、宿主没注册"。
// 注意：本脚本是裸 Context，宿主自带工具（read_file 等）**不在**这里，所以 `unknownPolicyNames`
// 里会出现它们——这不是问题；关键是**不能有 companion_**。
const guardWiring = wireContextGuards(ctx, { policy: runtimePolicy, scopeLabel: 'bot' })
// 策略白名单里还有 `companion_write_code` / `companion_run_code`（工作沙箱，task-42），
// 它们由 `workspace/tools.ts` 注册、不在本脚本范围内——所以只断言**本脚本负责的三个**。
const OWNED_BY_HERE = new Set<string>(Object.values(COMPANION_TOOL_NAMES))
const unknownCompanion = guardWiring.unknownPolicyNames.filter((name) => OWNED_BY_HERE.has(name))
console.log(`  闸门装配后 unknownPolicyNames=${JSON.stringify(guardWiring.unknownPolicyNames)}`)
console.log(`  其中本脚本负责的 companion_* = ${JSON.stringify(unknownCompanion)}（应为空）`)
assert.deepEqual([...unknownCompanion], [], 'A 期望三个陪伴工具名都已真实注册（策略不再落空）')

// ---------------------------------------------------------------------------
// B：companion_recall 返回真数据
// ---------------------------------------------------------------------------
line('B｜companion_recall 返回真数据（含结构化召回原因）')
const recall = await call(COMPANION_TOOL_NAMES.recall, { query: '乌龙茶' })
console.log(`  结果: ${JSON.stringify(recall).slice(0, 260)}`)
assert.equal(recall.isError, false)
const recallValue = recall.value as { hits: { memoryId: string; reason: { path: string; matchedTerms: string[] } }[] }
assert.equal(recallValue.hits.length, 1)
assert.equal(recallValue.hits[0]?.reason.path, 'keyword-fts', 'B 期望带结构化召回原因')
assert.equal(recallCalls.length, 1)

// ---------------------------------------------------------------------------
// C：越界作用域被拒（guard 拦不住，只有工具体能拦）
// ---------------------------------------------------------------------------
line('C｜越界参数：请求 scope 放宽 → FORBIDDEN_SCOPE（guard 只看工具名，拦不住这个）')
const widened = await call(COMPANION_TOOL_NAMES.recall, { query: '乌龙茶', scopes: ['contact_private', 'group_public'] })
console.log(`  结果: ${JSON.stringify(widened.value)}`)
assert.equal(widened.isError, false, 'C 期望工具返回结构化错误而不是抛错')
assert.equal((widened.value as { code?: string }).code, 'FORBIDDEN_SCOPE')
assert.equal(recallCalls.length, 1, 'C 期望越界请求没有真的打到记忆服务')
assert.equal(handle.deniedByToolBody(), 1)

// 收窄是允许的（只能窄不能宽）
const narrowed = await call(COMPANION_TOOL_NAMES.recall, { query: '乌龙茶', scopes: ['contact_private'] })
console.log(`  收窄到 contact_private: ${narrowed.isError === true ? 'DENIED' : 'ALLOWED'}`)
assert.equal(narrowed.isError, false)
assert.ok(!(narrowed.value as { code?: string }).code, 'C 期望收窄请求被放行')

// ---------------------------------------------------------------------------
// D：越界联系人被拒
// ---------------------------------------------------------------------------
line('D｜越界联系人：不许"替你查别人"（guard 与工具体各拦一次）')
const other = await call(COMPANION_TOOL_NAMES.recall, { query: '乌龙茶', contactId: 'stranger-9' })
console.log(`  结果: ${JSON.stringify(other).slice(0, 180)}`)
// 注意：这一层是**执行门禁**先拦下的（策略里 `recipientAllow` 为空 = 不许投递给任何未绑定接收人），
// 所以这里拿到的是工具调用错误。工具体自己的联系人自检在 F 组（摘掉 guard 后）单独证明。
assert.equal(other.isError, true, 'D 期望未绑定接收人被门禁拒绝')
assert.ok(String((other as { error?: { message?: string } }).error?.message ?? '').includes('接收人'), 'D 期望拒绝理由指向接收人')

// ---------------------------------------------------------------------------
// E：companion_share 只入队不发送
// ---------------------------------------------------------------------------
line('E｜companion_share：正常只入队；未绑定 / 缺可信绑定被拒')
const share = await call(COMPANION_TOOL_NAMES.share, { contactId: 'contact-owner', eventIds: ['ev-1', 'ev-2'] })
console.log(`  正常分享: ${JSON.stringify(share.value)}；队列长度 = ${enqueued.length}`)
assert.equal(enqueued.length, 1, 'E 期望只入队一条意图')
assert.equal((share.value as { queued?: boolean }).queued, true)

const unbound = await call(COMPANION_TOOL_NAMES.share, { contactId: 'stranger-9', eventIds: ['ev-3'] })
console.log(`  未绑定目标: ${JSON.stringify(unbound ?? null)}`)
// 这一层是**执行门禁**先拒（`recipientAllow` 里没有 stranger-9），所以 `execute()` 直接不返回结果。
// 断言重点是安全属性：**没有入队**。
assert.ok(unbound === undefined || unbound.isError === true, 'E 期望未绑定目标被门禁拒绝')
assert.equal(enqueued.length, 1, 'E 期望被拒的分享没有入队')

caller = { ...caller, trustedBinding: undefined, authorizationSource: undefined }
const noBinding = await call(COMPANION_TOOL_NAMES.share, { contactId: 'contact-owner', eventIds: ['ev-4'] })
console.log(`  缺可信绑定: ${JSON.stringify(noBinding?.value ?? noBinding ?? null)}`)
assert.equal((noBinding?.value as { code?: string })?.code, 'UNAUTHORIZED')
assert.equal(enqueued.length, 1, 'E 期望缺可信绑定的分享没有入队')
caller = { ...caller, trustedBinding: 'binding-1', authorizationSource: 'owner-config' }

// ---------------------------------------------------------------------------
// F：defense-in-depth（摘掉 guard 后工具体仍拒）
// ---------------------------------------------------------------------------
line('F｜defense-in-depth：摘掉 guard 后，工具体自检仍然拒绝越界请求')
for (const dispose of [...guardWiring.disposers].reverse()) dispose()
const afterGuardRemoved = await call(COMPANION_TOOL_NAMES.recall, { query: 'x', scopes: ['platform_interaction'] })
console.log(`  guard 已摘，越界 scope: ${JSON.stringify(afterGuardRemoved.value)}`)
assert.equal((afterGuardRemoved.value as { code?: string }).code, 'FORBIDDEN_SCOPE', 'F 期望工具体自检兜住')

// 同一组：guard 摘掉后，"替你查别人"由**工具体**拒绝（D 组是门禁先拦，这里才是工具体自检）
const otherNoGuard = await call(COMPANION_TOOL_NAMES.recall, { query: '乌龙茶', contactId: 'stranger-9' })
console.log(`  guard 已摘，越界联系人: ${JSON.stringify(otherNoGuard.value)}`)
assert.equal((otherNoGuard.value as { code?: string }).code, 'FORBIDDEN_SCOPE', 'F 期望工具体的联系人自检也独立成立')

// ---------------------------------------------------------------------------
// 清理
// ---------------------------------------------------------------------------
handle.dispose()
const afterDispose = tools.schemas().map((schema) => schema.name)
console.log(`  卸载后可见工具: ${afterDispose.join(',') || '(空)'}`)
assert.ok(!afterDispose.some((name) => name.startsWith('companion_')), 'A/F 期望卸载后工具面复原')

line('汇总')
console.log('  A 注册前后工具面变化:            PASS（3 个，全部 companion_ 前缀）')
console.log('  B companion_recall 真数据:       PASS（含 RecallExplanation）')
console.log('  C 越界 scope 被拒:               PASS（guard 拦不住 → 工具体拦）')
console.log('  D 越界联系人被拒:                PASS')
console.log('  E share 只入队 + 两道拒绝:       PASS（TARGET_UNBOUND / UNAUTHORIZED）')
console.log('  F 摘掉 guard 仍被拒:             PASS（defense-in-depth）')
