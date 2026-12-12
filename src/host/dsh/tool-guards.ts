/**
 * 宿主适配 · 工具闸门接线（M1-E / task-18）
 *
 * 作用域：把 `src/security/` 的策略层真正接到 DSH 的 `ctx.tools` 上。**这是唯一允许 import
 * `@deepseek-ai/*` 的安全相关文件**（`docs/architecture.md` R3）。
 *
 * 两道闸门（与宿主已核验语义一一对应，见 `docs/baseline-and-sources.md` §4）：
 * 1. **可见性** `tools.restrict({allow, deny})`：只影响**调用方作用域继承的工具面**，
 *    且**只能在 scoped context 上调用**（在全局 ctx 上调用会抛
 *    `tools.restrict() requires a scoped context (agent.ctx)`）；同时它**拒绝未注册的名字**
 *    （`names unknown global tool "x"`）。因此本接线做两件事：
 *    - 在 `agent/created` 时用该 agent 的 scoped ctx 安装；
 *    - 安装前先把策略与**当前已注册工具名**求交，避免"策略里写了但宿主没这工具"直接抛错。
 * 2. **执行门禁** `tools.guard(guard)`：单调拒绝，返回理由即拒绝；可在全局 ctx 安装，
 *    卸载时 disposer 干净摘除。
 *
 * 三条已核验约束（写在代码里，避免后来人踩）：
 * - `tools/pre-execute` **不能**改写 `exec.arguments` → 参数授权只能判"允/拒"，本文件不提供改参出口；
 * - 工具定义的 `timeoutMs` 只是声明，注册表不强制 → 超时策略必须另装包装层；
 * - `ToolExecution` **不携带调用路径字段** → 路径分类是粗粒度推断（有 `parent` 视为 ptc，
 *   否则 native-tool；MCP 工具按其名字约定判定），`TODO(待核验)` 见 §已知限制。
 *
 * 失败语义：任一闸门安装失败 → 回滚已装部分并抛错（不留半开状态，§06.6）。
 * 超时行为：同步注册；`guard` 是同步函数，不许在里面做 IO。
 */
import type { AudienceRole } from '../../contracts/identity.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution, ToolRuntime } from '@deepseek-ai/dsh-tools'
import type { AuditSink, CallPath, CompanionToolPolicy, HostToolRegistry, QuotaLedger, ToolCallView } from '../../security/index.ts'
import {
  DEFAULT_COMPANION_POLICY,
  decideToolCall,
  installCompanionGuards,
  restrictFilter,
} from '../../security/index.ts'

/**
 * 从真实 `ToolExecution` 推断调用路径。
 *
 * 语义：`parent` 存在 ⇒ 来自 `run_code` 的嵌套子调用（PTC）；否则为模型直呼（native-tool）；
 * 名字以 `mcp__`/`mcp:` 开头按 MCP 归类。**这是推断，不是宿主给的字段**。
 */
export function inferCallPath(execution: Pick<ToolExecution, 'name' | 'parent'>): CallPath {
  if (execution.parent !== undefined) return 'ptc'
  if (/^mcp[_:]/i.test(execution.name)) return 'mcp'
  return 'native-tool'
}

/**
 * 把宿主执行对象映射成策略层视图。
 *
 * 失败语义：`arguments` 非对象时按空对象处理（策略层会因为缺参数而拒绝，属于安全默认）。
 * 超时行为：同步。
 */
export function toToolCallView(
  execution: Readonly<ToolExecution>,
  scope: string,
  subject: string,
  audienceRole?: AudienceRole,
): ToolCallView {
  const args =
    typeof execution.arguments === 'object' && execution.arguments !== null
      ? (execution.arguments as Readonly<Record<string, unknown>>)
      : {}
  return {
    toolName: execution.name,
    path: inferCallPath(execution),
    args,
    scope,
    subject,
    traceId: execution.callId,
    ...(audienceRole === undefined ? {} : { audienceRole }),
  }
}

/** 真实 `ToolRuntime` 的最小视图（便于测试替身与作用域注入）。 */
export interface ToolSurface {
  restrict(filter: { readonly allow?: readonly string[]; readonly deny?: readonly string[] }): () => void
  guard(guard: (execution: Readonly<ToolExecution>) => string | undefined): () => void
  schemas(scope?: object): { readonly name: string }[]
}

/** 该作用域要装哪些闸门。 */
export type GateSelection = 'both' | 'guard-only' | 'visibility-only'

/** 接线依赖。 */
export interface WireOptions {
  readonly policy?: CompanionToolPolicy
  readonly audit?: AuditSink
  readonly ledger?: QuotaLedger
  readonly now?: () => number
  /** 该作用域的可读名字（写进审计，`'bot'` 或 `agent:<id>`）。 */
  readonly scopeLabel?: string
  /** 该作用域的调用主体（工具名/调用者标识）。 */
  readonly subject?: string
  /**
   * 装哪几道闸门。默认 `'both'`；全局 ctx 只能用 `'guard-only'`（宿主拒绝全局 restrict），
   * agent 作用域用 `'visibility-only'`。
   */
  readonly gates?: GateSelection
  /**
   * 按作用域解析「谁在发指令」（2026-11-09）。
   *
   * 装配侧注入：`contact:<id>` / `group:<id>` 各自映射到 owner / allowed_contact /
   * guest。**不注入时不过主人闸门**（面板与内部调用走这条路）。
   */
  readonly roleOfScope?: (scope: string) => AudienceRole | undefined
}

/** 接线结果。 */
export interface WiredToolGuards {
  /** 逆序调用即可完全摘除。 */
  readonly disposers: readonly (() => void)[]
  /** 该作用域最终可见的工具名（策略与已注册集合的交集）。 */
  readonly visibleTools: readonly string[]
  /** 策略明确拒绝且宿主确实注册了的工具名（面板展示"被藏了什么"用）。 */
  readonly hiddenTools: readonly string[]
  /** 策略里写了但宿主没注册的名字（被跳过，不抛错）。 */
  readonly unknownPolicyNames: readonly string[]
  /** 实际装上的闸门。 */
  readonly installedGates: readonly ('restrict' | 'guard')[]
  /** 因为作用域语义而刻意没装的闸门（不是故障，别当失败）。 */
  readonly skippedGates: readonly ('restrict' | 'guard')[]
}

/**
 * 把真实工具表适配成 `HostToolRegistry`。
 *
 * @param surface 作用域内的工具表（`scopeCtx.tools`；`restrict` 必须是 scoped 的）
 * @param registeredNames 当前**已注册**的全局工具名（用于求交，避免 restrict 抛错）
 * @param options 作用域与主体标签
 */
export function adaptToolSurface(
  surface: ToolSurface,
  registeredNames: readonly string[],
  options: WireOptions = {},
): {
  readonly registry: HostToolRegistry
  readonly unknownPolicyNames: readonly string[]
  readonly visibleTools: readonly string[]
  readonly hiddenTools: readonly string[]
} {
  const policy = options.policy ?? DEFAULT_COMPANION_POLICY
  const filter = restrictFilter(policy)
  const known = new Set(registeredNames)
  const allow = filter.allow.filter((name) => known.has(name))
  const deny = filter.deny.filter((name) => known.has(name))
  const unknownPolicyNames = [...filter.allow, ...filter.deny].filter((name) => !known.has(name))
  const scopeLabel = options.scopeLabel ?? 'bot'
  const subject = options.subject ?? 'companion'
  const gates = options.gates ?? 'both'

  const registry: HostToolRegistry = {
    restrict:
      gates === 'guard-only'
        ? // 宿主明确拒绝全局 restrict（会遮蔽所有 agent），全局层刻意不装可见性闸门。
          () => () => {}
        : (mask) => {
            const scopedAllow = (mask.allow ?? []).filter((name) => known.has(name))
            const scopedDeny = (mask.deny ?? []).filter((name) => known.has(name))
            // 宿主对空 filter 直接抛错；这里显式跳过，保证"没有可限制项"不是故障。
            if (scopedAllow.length === 0 && scopedDeny.length === 0) return () => {}
            return surface.restrict({
              ...(scopedAllow.length > 0 ? { allow: scopedAllow } : {}),
              ...(scopedDeny.length > 0 ? { deny: scopedDeny } : {}),
            })
          },
    guard:
      gates === 'visibility-only'
        ? () => () => {}
        : (guard) =>
          surface.guard((execution) =>
            guard(toToolCallView(execution, scopeLabel, subject, options.roleOfScope?.(scopeLabel))),
          ),
  }

  return { registry, unknownPolicyNames, visibleTools: allow, hiddenTools: deny }
}

/**
 * 在给定作用域上装好两道闸门（唯一的对外入口）。
 *
 * @param surface 作用域工具表：`ctx.tools`（**必须是 scoped ctx**，否则 `restrict` 会抛错）
 * @param registeredNames 已注册全局工具名（`ctx.tools.schemas().map(s => s.name)`）
 * @param options 策略/审计/标签
 *
 * 失败语义：`installCompanionGuards` 内部已实现"装一半失败即回滚"；本函数把未知名字降级为
 * 返回字段而不是异常（策略比宿主宽是正常情况）。
 * 超时行为：同步。
 */
export function wireToolGuards(
  surface: ToolSurface,
  registeredNames: readonly string[],
  options: WireOptions = {},
): WiredToolGuards {
  const policy = options.policy ?? DEFAULT_COMPANION_POLICY
  const { registry, unknownPolicyNames, visibleTools, hiddenTools } = adaptToolSurface(surface, registeredNames, options)
  const installed = installCompanionGuards(registry, policy, {
    ...(options.audit === undefined ? {} : { audit: options.audit }),
    ...(options.ledger === undefined ? {} : { ledger: options.ledger }),
    ...(options.now === undefined ? {} : { now: options.now }),
  })
  const gates = options.gates ?? 'both'
  return {
    disposers: installed.disposers,
    visibleTools,
    hiddenTools,
    unknownPolicyNames,
    installedGates: gates === 'both' ? ['restrict', 'guard'] : gates === 'guard-only' ? ['guard'] : ['restrict'],
    skippedGates: gates === 'both' ? [] : gates === 'guard-only' ? ['restrict'] : ['guard'],
  }
}

/**
 * 便捷入口：直接吃一个 cordis `Context`（宿主插件里调用）。
 *
 * 语义：用在 `apply(ctx)` 里装执行门禁；**可见性闸门**要按 agent 作用域装，
 * 见 `wireAgentScopeRestriction()`。
 *
 * 失败语义：同 `wireToolGuards`。
 */
export function wireContextGuards(ctx: Context, options: WireOptions = {}): WiredToolGuards {
  const tools = ctx.tools as unknown as ToolRuntime
  const registered = tools.schemas().map((schema) => schema.name)
  // 全局 ctx 只能装执行门禁：宿主拒绝全局 restrict（会遮蔽所有 agent）。
  return wireToolGuards(tools as unknown as ToolSurface, registered, { ...options, gates: 'guard-only' })
}

/**
 * 按 agent 作用域装可见性闸门（`agent/created` 时调用一次）。
 *
 * 为什么要这样：宿主明确拒绝在全局上下文调用 `restrict()`
 * （`a context-global restriction would mask every agent`），所以每个 agent 自己的 scoped ctx
 * 才是正确落点。返回的 disposer 必须在 agent 释放时调用。
 *
 * @param agentCtx 该 agent 的 scoped context（`agent.ctx`）
 * @param registeredNames 全局已注册工具名（`ctx.tools.schemas().map(s => s.name)`）
 * @param options 策略与标签
 */
export function wireAgentScopeRestriction(
  agentCtx: Context,
  registeredNames: readonly string[],
  options: WireOptions = {},
): WiredToolGuards {
  const tools = agentCtx.tools as unknown as ToolRuntime
  return wireToolGuards(tools as unknown as ToolSurface, registeredNames, { ...options, gates: 'visibility-only' })
}

/**
 * 单次裁决（供不适合装 guard 的调用路径复用，例如面板触发的直接 Provider 调用，§06.9）。
 *
 * 失败语义：与 `decideToolCall` 一致——信息不全即拒绝。
 */
export function decideForHostCall(
  execution: Readonly<ToolExecution>,
  options: WireOptions = {},
): ReturnType<typeof decideToolCall> {
  const scopeLabel = options.scopeLabel ?? 'bot'
  const view = toToolCallView(execution, scopeLabel, options.subject ?? 'companion', options.roleOfScope?.(scopeLabel))
  return decideToolCall(view, options.policy ?? DEFAULT_COMPANION_POLICY, options.ledger, options.now?.() ?? 0)
}
