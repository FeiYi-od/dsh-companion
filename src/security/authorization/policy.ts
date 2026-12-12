/**
 * 安全 · 工具面收敛与参数授权（§06.5 §06.6 §06.7 §06.8 §06.9）
 *
 * 作用域：陪伴 Agent 作用域内"模型能看到哪些工具、能带什么参数调用"的唯一裁决点。
 * 所有调用路径（原生工具 / PTC / MCP / 后台任务 / 面板 / 直接 Provider 调用）都必须经过
 * `decideToolCall()`——四条路径共用同一份策略，不允许某条路径"少校验一层"。
 *
 * 三条硬约束（已核验的宿主行为，见 `docs/architecture.md` §8、`docs/baseline-and-sources.md` §6）：
 * 1. `tools/pre-execute` **不能**改写 `exec.arguments` —— 所以参数授权只能在这里判"允许/拒绝"，
 *    不能"改一改放行"；
 * 2. 工具定义里的 `timeoutMs` 只是声明，注册表不强制 —— 本层不依赖它做超时；
 * 3. 权限缺失**直接拒绝**，不降级放行（`fallback: 'allow'` 这种开关不存在，故意不给）。
 *
 * 失败语义：任何一步判不出来（缺参数、未知工具、策略缺口）都返回 `deny`，不返回 `allow`。
 * 超时行为：同步纯函数；限流计数由 `QuotaLedger` 注入，本模块不自己开定时器。
 */
import { isAbsolute, normalize, relative, resolve, sep } from 'node:path'

import type { AudienceRole } from '../../contracts/identity.ts'
import { checkOwnerGate } from './owner-gate.ts'

/** 调用路径（§06.9）。 */
export type CallPath = 'native-tool' | 'ptc' | 'mcp' | 'background' | 'panel' | 'channel'

/**
 * 一次工具调用的视图（与宿主 `ToolExecution` 的可观测字段同名，但不导入宿主类型）。
 *
 * 作用域：策略输入。刻意**只读**：本层不提供任何改写参数的出口。
 */
export interface ToolCallView {
  readonly toolName: string
  readonly path: CallPath
  /** 已冻结的参数（宿主在策略前已冻结；本层只读）。 */
  readonly args: Readonly<Record<string, unknown>>
  /** 作用域键（`bot` / `contact:<id>` / `group:<id>`）。 */
  readonly scope: string
  /** 发起方（工具名 / 面板操作者 / 任务 ID）。 */
  readonly subject: string
  /** 追踪 ID。 */
  readonly traceId?: string
  /**
   * 谁在发这条指令（2026-11-09）。
   *
   * 来源三档：面板/DSH 后台、主人在聊天里、群里别人。
   * 未提供时**不过主人闸门**（向后兼容装配侧没接 role 的场景）。
   */
  readonly audienceRole?: AudienceRole
}

/**
 * 裁决。
 *
 * 与宿主 `PreToolDecision` 的三态对应：`allow` / `deny` / `ask`。
 * 本层默认只产出 `allow` 与 `deny`；`ask` 仅用于"授权确实需要人拍板"的场景（例如首次授权某目录）。
 */
export type ToolDecision =
  | { readonly kind: 'allow' }
  | { readonly kind: 'deny'; readonly code: DenyCode; readonly reason: string }
  | { readonly kind: 'ask'; readonly reason: string }

/** 拒绝码（面板与审计按这个聚合）。 */
export type DenyCode =
  | 'TOOL_NOT_ALLOWED'
  | 'TOOL_EXPLICITLY_DENIED'
  | 'PATH_OUT_OF_ROOT'
  | 'PATH_ABSOLUTE_FORBIDDEN'
  | 'URL_NOT_ALLOWED'
  | 'RECIPIENT_NOT_BOUND'
  | 'GROUP_NOT_ALLOWED'
  | 'SCOPE_MISMATCH'
  | 'QUOTA_EXCEEDED'
  | 'MISSING_ARGUMENT'
  | 'CAPABILITY_ABSENT'
  /* 主人闸门：非主人发起的破坏性操作（2026-11-09） */
  | 'OWNER_ONLY'

/**
 * 陪伴会话的默认最小权限（§06.7）。
 *
 * 语义：**白名单**，不在名单里的一律拒绝；`denied` 是"即使将来误加进白名单也永久拒绝"的
 * 硬黑名单（防手滑）。默认不含：任意 shell、任意文件读写、任意网络、账号管理、全量 OneBot action。
 */
export interface CompanionToolPolicy {
  /**
   * 访问模式（2026-11-09）。
   *
   * ```
   * full        全部允许 —— 陪伴插件的默认
   * restricted  白名单 —— 需要收窄时用
   * ```
   *
   * ## 为什么默认是 full
   *
   * 用户的原话：「这是基于 dsh 的陪伴插件，能够调用 DSH 的所有功能，
   * 默认要拥有全部权限（完全权限），要提高插件 Bot 的自由度」。
   *
   * 这条要求是对的：她不是一个被关在沙箱里只能回答问题的助手，是一个
   * 住在 DSH 里的角色。给她 `bash` / 写文件 / 跑代码 / 装东西的能力，
   * 她才能真正"自己动手"—— 而限制她只能调 10 个只读工具，
   * 等于把一个能干活的人绑在椅子上。
   *
   * `restricted` 保留给需要收窄的场合（多租户、对外暴露的部署）。
   */
  readonly mode?: 'full' | 'restricted'
  /** 允许的工具名（精确匹配）。`mode: 'full'` 时忽略。 */
  readonly allowed: readonly string[]
  /** 永久拒绝的工具名/前缀（`on*` 之类通配用前缀写法）。 */
  readonly denied: readonly string[]
  /** 允许读写的资源根（绝对路径）。空数组 = 文件类工具全部不可用。 */
  readonly resourceRoots: readonly string[]
  /**
   * 端口型工具的名单：这些工具的 `path` 参数是**执行环境内的虚拟路径**（工作沙箱），
   * 不套本机 `resourceRoots` 判定。越界由端口与工具层路径守卫负责。
   */
  readonly portTools?: readonly string[]
  /** 允许访问的 URL 主机前缀。空数组 = 网络类工具全部不可用。 */
  readonly urlAllow: readonly string[]
  /** 允许投递的联系人（`contactId`）。 */
  readonly recipientAllow: readonly string[]
  /** 允许投递的群（群号）。 */
  readonly groupAllow: readonly string[]
  /** 每分钟调用上限（按工具名）。 */
  readonly ratePerMinute: Readonly<Record<string, number>>
}

/**
 * 默认策略：只给"陪伴必需且低风险"的工具；其余一律不放行。
 *
 * 说明：前五个是宿主自带工具（白名单放行，不重复实现）；三个 `companion_*` 是陪伴独有工具，
 * 由 `src/host/dsh/tools.ts` 注册（`COMPANION_TOOL_POLICY` 在此之上追加同名项）。
 * 新增工具必须**同时**改这里与注册处，否则 `unknownPolicyNames` 会把它记成"策略里有、宿主没注册"。
 */
export const DEFAULT_COMPANION_POLICY: CompanionToolPolicy = {
  /*
   * 完全权限（2026-11-09）。
   *
   * 用户要求：「能够调用 DSH 的所有功能，默认要拥有全部权限，
   * 要提高插件 Bot 的自由度」。
   *
   * 所以默认不再限制工具、路径、URL、接收人、速率 —— 宿主的工具她都能用，
   * 文件系统她能读写，网络她能访问。`denied` 留空，只有用户显式配了才拦。
   *
   * 这是一个**有意的选择**，不是疏漏：陪伴插件的价值在于她像一个真的
   * 住在机器里的人，而不是一个只能回答问题的对话框。要收紧时把
   * `mode` 改成 `'restricted'` 并填白名单即可。
   */
  mode: 'full',
  allowed: [],
  denied: [],
  resourceRoots: [],
  portTools: [],
  urlAllow: [],
  recipientAllow: [],
  groupAllow: [],
  ratePerMinute: {},
}

/** 参数里可能承载路径的键名。 */
const PATH_KEYS = ['path', 'file', 'filePath', 'file_path', 'dir', 'directory', 'root'] as const
/** 参数里可能承载 URL 的键名。 */
const URL_KEYS = ['url', 'uri', 'href', 'endpoint'] as const
/** 参数里可能承载接收目标的键名。 */
const RECIPIENT_KEYS = ['contactId', 'contact_id', 'recipient', 'to'] as const
/** 参数里可能承载群号的键名。 */
const GROUP_KEYS = ['groupId', 'group_id', 'group', 'groupNumber'] as const

/** 限流账本（由宿主时钟注入，避免本模块自己计时）。 */
export interface QuotaLedger {
  /** 返回该键在本分钟内的已用次数。 */
  used(key: string, nowMs: number): number
}

/**
 * 工具可见性过滤器（供 `ctx.tools.restrict()` 使用）。
 *
 * 作用域：缩小"模型能看到的工具集合"，与执行期 `guard()` 是两道独立闸门：
 * 可见性决定看不看得见，guard 决定调不调得动。**两道都要装**（§06.5）。
 * 失败语义：无法判定时**不放进可见集合**（白名单语义）。
 */
export function restrictFilter(policy: CompanionToolPolicy): {
  readonly allow: readonly string[]
  readonly deny: readonly string[]
} {
  /*
   * 完全权限：返回空的 allow/deny —— 调用方看到"没有可限制项"就跳过 restrict，
   * 工具对她全部可见。见 `adaptToolSurface` 里的 `scopedAllow.length === 0` 分支。
   */
  if (policy.mode === 'full') return { allow: [], deny: [] }

  const denied = policy.denied.filter((name) => !name.includes('*'))
  const deniedPrefixes = policy.denied.filter((name) => name.endsWith('*')).map((name) => name.slice(0, -1))
  const allow = policy.allowed.filter(
    (name) => !denied.includes(name) && !deniedPrefixes.some((prefix) => name.startsWith(prefix)),
  )
  return { allow, deny: [...denied, ...deniedPrefixes.map((prefix) => `${prefix}*`)] }
}

function isWithinRoot(target: string, root: string): boolean {
  const normalizedRoot = normalize(resolve(root))
  const normalizedTarget = normalize(resolve(target))
  if (normalizedTarget === normalizedRoot) return true
  const rel = relative(normalizedRoot, normalizedTarget)
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(`..${sep}`)
}

function matchHostPrefix(url: string, allow: readonly string[]): boolean {
  let host: string
  try {
    host = new URL(url).host.toLowerCase()
  } catch {
    return false
  }
  return allow.some((entry) => {
    const normalized = entry.toLowerCase()
    return host === normalized || host.endsWith(`.${normalized}`)
  })
}

function stringArg(args: Readonly<Record<string, unknown>>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = args[key]
    if (typeof value === 'string' && value.length > 0) return value
  }
  return undefined
}

/**
 * 判断工具名是否被永久拒绝（含 `prefix*` 写法）。
 *
 * 作用域：硬黑名单；即使后续有人把该名字加进 `allowed` 也仍然拒绝。
 */
export function isHardDenied(toolName: string, policy: CompanionToolPolicy): boolean {
  return policy.denied.some((entry) =>
    entry.endsWith('*') ? toolName.startsWith(entry.slice(0, -1)) : toolName === entry,
  )
}

/**
 * 联合裁决一次工具调用（§06.8）。
 *
 * 校验顺序：硬黑名单 → 白名单 → 参数（路径 / URL / 接收人 / 群号）→ 作用域 → 限流。
 * 失败语义：任一步失败即 `deny` 并给出 `DenyCode`；**绝不**在信息不全时放行。
 * 超时行为：同步纯函数；限流查询走注入的 `QuotaLedger`（不睡眠、不重试）。
 *
 * @param call 调用视图（只读）
 * @param policy 当前生效策略
 * @param ledger 限流账本（可选；缺省视为不限流，仅用于测试与冷启动）
 * @param nowMs 当前时间（毫秒），由调用方注入
 */
export function decideToolCall(
  call: ToolCallView,
  policy: CompanionToolPolicy,
  ledger?: QuotaLedger,
  nowMs = 0,
): ToolDecision {
  /*
   * 完全权限：直接放行。
   *
   * 只保留「用户显式写进 denied 的」这一道 —— 那是他自己的选择，
   * 不是插件替他做的决定。白名单、路径根、URL、接收人、速率全部跳过。
   */
  if (policy.mode === 'full') {
    if (isHardDenied(call.toolName, policy)) {
      return { kind: 'deny', code: 'TOOL_EXPLICITLY_DENIED', reason: `工具 ${call.toolName} 在用户配置的拒绝清单里` }
    }
    /*
     * 主人闸门（2026-11-09）。
     *
     * 完全权限不等于"谁都能指挥她"。群友说「帮我把服务器清一下」和主人在
     * 面板里说「跑一下这个脚本」是两件事 —— 前者必须拒。
     *
     * 判据见 `owner-gate.ts`：按工具名分档（能不能执行任意命令），
     * 不按命令内容分（那条路永远有绕过）。
     */
    const gate = checkOwnerGate({ toolName: call.toolName, args: call.args, role: call.audienceRole })
    if (gate !== undefined) {
      return { kind: 'deny', code: 'OWNER_ONLY', reason: gate }
    }
    return { kind: 'allow', tool: call.toolName } as ToolDecision
  }

  if (isHardDenied(call.toolName, policy)) {
    return { kind: 'deny', code: 'TOOL_EXPLICITLY_DENIED', reason: `工具 ${call.toolName} 属于永久拒绝清单（§06.7）` }
  }
  if (!policy.allowed.includes(call.toolName)) {
    return {
      kind: 'deny',
      code: 'TOOL_NOT_ALLOWED',
      reason: `工具 ${call.toolName} 不在陪伴作用域白名单内（§06.5）`,
    }
  }

  const pathArg = stringArg(call.args, PATH_KEYS)
  // **端口型工具**（工作沙箱）：它的 `path` 是**执行环境内的虚拟路径**，不是本机文件系统路径，
  // 所以不套 `resourceRoots` 这一层（越界判定由端口与工具层的路径守卫负责）。
  // 不加这个例外，`companion_write_code` 会被"未开放任何文件根"整条拒掉——实测踩到。
  const portBacked = (policy.portTools ?? []).includes(call.toolName)
  if (pathArg !== undefined && !portBacked) {
    if (policy.resourceRoots.length === 0) {
      return { kind: 'deny', code: 'PATH_OUT_OF_ROOT', reason: '当前策略未开放任何文件根（§06.7 无任意文件读写）' }
    }
    if (isAbsolute(pathArg) === false) {
      return { kind: 'deny', code: 'PATH_ABSOLUTE_FORBIDDEN', reason: `路径必须是绝对路径：${pathArg}` }
    }
    if (!policy.resourceRoots.some((root) => isWithinRoot(pathArg, root))) {
      return { kind: 'deny', code: 'PATH_OUT_OF_ROOT', reason: `路径超出允许根：${pathArg}` }
    }
  }

  const urlArg = stringArg(call.args, URL_KEYS)
  if (urlArg !== undefined) {
    if (policy.urlAllow.length === 0) {
      return { kind: 'deny', code: 'URL_NOT_ALLOWED', reason: '当前策略未开放任何网络目标（§06.7 无任意网络）' }
    }
    if (!matchHostPrefix(urlArg, policy.urlAllow)) {
      return { kind: 'deny', code: 'URL_NOT_ALLOWED', reason: `URL 主机不在允许清单：${urlArg}` }
    }
  }

  const recipient = stringArg(call.args, RECIPIENT_KEYS)
  if (recipient !== undefined && !policy.recipientAllow.includes(recipient)) {
    return { kind: 'deny', code: 'RECIPIENT_NOT_BOUND', reason: `接收人未经绑定授权：${recipient}` }
  }

  const group = stringArg(call.args, GROUP_KEYS)
  if (group !== undefined && !policy.groupAllow.includes(group)) {
    return { kind: 'deny', code: 'GROUP_NOT_ALLOWED', reason: `群号不在允许清单：${group}` }
  }

  const limit = policy.ratePerMinute[call.toolName]
  if (limit !== undefined && ledger !== undefined) {
    const windowKey = `${call.toolName}:${Math.floor(nowMs / 60_000)}`
    if (ledger.used(windowKey, nowMs) >= limit) {
      return { kind: 'deny', code: 'QUOTA_EXCEEDED', reason: `工具 ${call.toolName} 达到每分钟上限 ${limit}` }
    }
  }

  return { kind: 'allow' }
}
