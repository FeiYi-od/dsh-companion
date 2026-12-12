/**
 * 安全 · 宿主工具闸门绑定（§06.5 §06.6 §06.9）
 *
 * 作用域：把 `policy.ts` 的裁决装到宿主工具注册表上。两道独立闸门，**都必须装**：
 * 1. **可见性**：`ctx.tools.restrict(filter)` —— 模型看不到就调不到；
 * 2. **执行门禁**：`ctx.tools.guard(guard)` —— 可见但越权/超额的调用在分发前被单调拒绝。
 *
 * 为什么不在 `tools/pre-execute` 里做最终拒绝（已核验的宿主行为）：
 * - `tools/pre-execute` 是**可重排瀑布**，后续监听器还能给它相反的意见，且它**有意不允许改写
 *   `exec.arguments`**（否则日志与呈现的参数会与实际运行内容不同步）；
 * - `ctx.tools.guard()` 是**单调**的：一旦拒绝，后续监听器无法翻案。
 * 因此：`pre-execute` 只做协作策略（例如"需要人工确认"），最终拒绝一律交给 `guard()`。
 *
 * 本文件不 import 任何 `@deepseek-ai/*`（遵守 `docs/architecture.md` R3）：宿主侧接线在
 * `src/host/dsh/tool-guards.ts` 完成，那里把 `ctx.tools` 适配成下面的结构接口。
 *
 * 失败语义：任一闸门装不上都必须让插件停在故障态（抛错），**不允许**"只装可见性不装 guard"
 * 这种半开状态。
 * 超时行为：本模块同步注册、无 IO；限流计数由注入的 `QuotaLedger` 提供（宿主时钟）。
 */
import type { AuditSink } from '../audit/redact.ts'
import type { CompanionToolPolicy, QuotaLedger, ToolCallView, ToolDecision } from './policy.ts'
import { decideToolCall, restrictFilter } from './policy.ts'

/**
 * 宿主工具注册表的最小结构视图（与 `@deepseek-ai/dsh-tools` 的已核验行为对齐）。
 *
 * 作用域：只描述我们用到的三个能力；宿主侧实现必须逐条对得上：
 * - `restrict(filter)` 返回 disposer，掩码取交集，dispose 时解除；
 * - `guard(guard)` 在 `tools/pre-execute` 之后运行，返回理由即拒绝且不可翻案；
 * - `onPreExecute(listener)` 只用于协作策略（拿到的事件**只读**）。
 */
export interface HostToolRegistry {
  restrict(filter: { readonly allow: readonly string[]; readonly deny: readonly string[] }): () => void
  guard(guard: (call: ToolCallView) => string | undefined): () => void
  onPreExecute?(
    listener: (call: ToolCallView) => { readonly kind: 'allow' } | { readonly kind: 'ask'; readonly reason: string } | undefined,
  ): () => void
}

/** 安装结果。 */
export interface InstalledGuards {
  /** 逆序执行即可完全卸载（§02.9 热卸载）。 */
  readonly disposers: readonly (() => void)[]
  /** 供面板展示的可见工具集合。 */
  readonly visibleTools: readonly string[]
}

/**
 * 安装两道闸门。
 *
 * @param registry 宿主工具注册表（结构视图）
 * @param policy 当前策略
 * @param deps 审计与限流依赖（可选）
 * @returns 卸载器集合与最终可见工具集合
 *
 * 失败语义：注册过程中任何一步抛错，本函数会**先回滚已装的部分**再把错误抛出，
 * 避免留下"只装了一半"的闸门。
 * 超时行为：同步。
 */
export function installCompanionGuards(
  registry: HostToolRegistry,
  policy: CompanionToolPolicy,
  deps: { readonly audit?: AuditSink; readonly ledger?: QuotaLedger; readonly now?: () => number } = {},
): InstalledGuards {
  const installed: (() => void)[] = []
  const filter = restrictFilter(policy)

  try {
    installed.push(registry.restrict(filter))
    installed.push(
      registry.guard((call) => {
        const decision: ToolDecision = decideToolCall(call, policy, deps.ledger, deps.now?.() ?? 0)
        if (decision.kind === 'allow') return undefined
        deps.audit?.record({
          kind: 'tool-denied',
          at: new Date().toISOString(),
          subject: call.subject,
          toolName: call.toolName,
          path: call.path,
          code: decision.kind === 'deny' ? decision.code : 'NEEDS_APPROVAL',
          reason: decision.reason,
          scope: call.scope,
          traceId: call.traceId,
        })
        // 返回非空字符串 = 拒绝；`ask` 在 guard 层不做（guard 只有"拒"这一种输出），
        // 需要人工确认的调用改为拒绝并附原因，由上层走审批入口重试。
        return decision.kind === 'deny' ? decision.reason : `需要人工确认：${decision.reason}`
      }),
    )
  } catch (error) {
    for (const dispose of installed.reverse()) dispose()
    throw error
  }

  return { disposers: installed, visibleTools: filter.allow }
}

/**
 * 协作策略监听器的参考实现（可选装）。
 *
 * 作用域：把"需要人工确认"的调用在 `pre-execute` 阶段标记出来，供上层走审批；
 * **不得**在这里改写参数，也不得在这里放行被 guard 会拒绝的调用。
 */
export function collaborativePreExecute(
  policy: CompanionToolPolicy,
): (call: ToolCallView) => { readonly kind: 'allow' } | { readonly kind: 'ask'; readonly reason: string } | undefined {
  return (call) => {
    const decision = decideToolCall(call, policy)
    if (decision.kind === 'ask') return { kind: 'ask', reason: decision.reason }
    return undefined
  }
}
