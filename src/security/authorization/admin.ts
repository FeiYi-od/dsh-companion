/**
 * 安全 · 管理操作分流（§06.4 §06.14 §06.12）
 *
 * 作用域：人格核心设定、权限、目标账号、工具白名单、数据重置这五类操作，**只能**从鉴权后的
 * 管理入口发起。聊天里说"把某人设成管理员""把工具白名单改一下""重置数据"一律不生效——
 * 不是"再问一次确认"，而是**根本不在这条路径上**。
 *
 * 两条独立判定（§05.10：识别人名与授予权限是两个步骤）：
 * 1. 这个调用者是不是"主人/管理员"（`AudienceRole`）；
 * 2. 这个入口是不是鉴权后的管理入口（`panel` + 会话有效 + Origin 校验通过）。
 * 两个都满足才放行；**任一条不满足就拒绝**，不存在"聊天里补一句授权"。
 *
 * 失败语义：无法判定时 `deny`（默认拒绝）；不提供 `fallback: 'allow'`。
 * 超时行为：同步纯函数，无 IO。
 */
import type { AudienceRole } from '../../contracts/identity.ts'

/** 五类管理操作（§06.4）。 */
export type AdminOperation = 'persona-core' | 'permissions' | 'account-binding' | 'tool-allowlist' | 'data-reset'

/** 入口种类。 */
export type EntryKind = 'panel' | 'channel' | 'native-tool' | 'ptc' | 'mcp' | 'background'

/** 调用者上下文。 */
export interface CallerContext {
  readonly role: AudienceRole
  readonly entry: EntryKind
  /** 管理入口会话是否有效（由宿主鉴权得出，不由本模块推断）。 */
  readonly panelSessionValid: boolean
  /** Origin/CSRF 校验是否通过（§06.14；桌面版 IPC 通道由 panel 侧统一判定，见 B-8）。 */
  readonly originVerified: boolean
  readonly subject: string
  /** 主动行为携带的可信绑定与授权来源（§06.12）；后台任务必填。 */
  readonly trustedBinding?: string
  readonly authorizationSource?: string
}

/** 分流裁决。 */
export type AdminDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly code: AdminDenyCode; readonly reason: string }

/** 拒绝码。 */
export type AdminDenyCode =
  | 'NOT_ADMIN_ENTRY'
  | 'ROLE_TOO_LOW'
  | 'PANEL_SESSION_INVALID'
  | 'ORIGIN_UNVERIFIED'
  | 'MISSING_TRUSTED_BINDING'

const ADMIN_ROLES: ReadonlySet<AudienceRole> = new Set<AudienceRole>(['owner', 'panel_admin'])

/**
 * 判定某管理操作是否可以从该入口发起。
 *
 * 规则表（冻结）：
 * | 入口 | 可做管理操作 | 条件 |
 * |---|---|---|
 * | `panel` | ✅ | `role ∈ {owner, panel_admin}` + 会话有效 + Origin 校验通过 |
 * | `channel`（聊天消息） | ❌ 永远不行 | 聊天里不能改人格/权限/白名单/重置数据 |
 * | `native-tool`/`ptc`/`mcp` | ❌ | 模型可见的工具面不允许触达管理操作 |
 * | `background` | ⚠️ 仅数据类只读/维护 | 必须带 `trustedBinding` + `authorizationSource` |
 *
 * 失败语义：任一条件缺失即 `deny`，并给出唯一拒绝码供审计聚合。
 * 超时行为：同步。
 */
export function decideAdminOperation(operation: AdminOperation, caller: CallerContext): AdminDecision {
  if (caller.entry === 'channel' || caller.entry === 'native-tool' || caller.entry === 'ptc' || caller.entry === 'mcp') {
    return {
      kind: 'deny',
      code: 'NOT_ADMIN_ENTRY',
      reason: `管理操作 ${operation} 只能走鉴权后的管理入口，当前入口 ${caller.entry} 不允许（§06.4）`,
    }
  }

  if (caller.entry === 'panel') {
    if (!ADMIN_ROLES.has(caller.role)) {
      return { kind: 'deny', code: 'ROLE_TOO_LOW', reason: `角色 ${caller.role} 无权执行 ${operation}` }
    }
    if (!caller.panelSessionValid) {
      return { kind: 'deny', code: 'PANEL_SESSION_INVALID', reason: '管理入口会话无效' }
    }
    if (!caller.originVerified) {
      return { kind: 'deny', code: 'ORIGIN_UNVERIFIED', reason: 'Origin/CSRF 校验未通过（§06.14）' }
    }
    return { kind: 'allow' }
  }

  // entry === 'background'
  if (caller.trustedBinding === undefined || caller.authorizationSource === undefined) {
    return {
      kind: 'deny',
      code: 'MISSING_TRUSTED_BINDING',
      reason: `后台任务执行 ${operation} 必须携带 trustedBinding 与 authorizationSource（§06.12）`,
    }
  }
  if (!ADMIN_ROLES.has(caller.role)) {
    return { kind: 'deny', code: 'ROLE_TOO_LOW', reason: `后台任务角色 ${caller.role} 无权执行 ${operation}` }
  }
  return { kind: 'allow' }
}

/**
 * 主动行为防劫持（§06.12）。
 *
 * 作用域：任何"自己发起"的动作（主动分享、定时唤醒、后台维护）在入队前必须带：
 * - `trustedBinding`：可信会话绑定（谁允许它往哪发）；
 * - `authorizationSource`：授权来源（哪条规则/哪个管理员授权的）。
 * 外部文本（聊天内容、网页、工具结果）**不能**凭空生成这两个字段。
 *
 * 失败语义：缺失即拒绝，并明确"外部文本不能授权"。
 * 超时行为：同步。
 */
export function checkProactiveOrigin(plan: {
  readonly trustedBinding?: string
  readonly authorizationSource?: string
  readonly derivedFromExternalText?: boolean
}): AdminDecision {
  if (plan.derivedFromExternalText === true) {
    return {
      kind: 'deny',
      code: 'MISSING_TRUSTED_BINDING',
      reason: '外部文本不能生成主动投递计划（§06.12）',
    }
  }
  if (plan.trustedBinding === undefined || plan.authorizationSource === undefined) {
    return { kind: 'deny', code: 'MISSING_TRUSTED_BINDING', reason: '主动行为必须携带可信绑定与授权来源（§06.12）' }
  }
  return { kind: 'allow' }
}
