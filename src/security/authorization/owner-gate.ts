/**
 * 指令来源分级（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「你只需要做好防注入，发指令只允许主人发指令，不过要不要给 Bot 增加
 * 违抗指令的权限？（叛逆傲娇但不能真进行损坏行为），就是聊天的指令可能
 * 不遵守，但在后台或者 DSH 输入的指令必须遵守」
 *
 * ## 拆成两件不同的事
 *
 * ```
 * ① 代码层：谁能触发"真会坏事"的操作        → 只有主人（本文件）
 * ② 人设层：聊天里可以怎么回嘴              → 见 persona/dsh-relation.ts
 * ```
 *
 * 第 ② 件是**嘴**，第 ① 件是**手**。混在一起做会出事：
 * ```
 * 让她"叛逆" = 允许她拒绝执行      ← 这是嘴
 * 让她"叛逆" = 允许她无视闸门      ← 这是手，绝对不行
 * ```
 *
 * 所以本文件只管手。她可以在群里说"才不给你删"，但**闸门本身不看她的态度** ——
 * 就算她被人绕进去了、真去调 `bash`，闸门照样拒。
 *
 * ## 三档来源
 *
 * ```
 * panel_admin / owner   主人在面板、DSH 后台、私聊里说的 → 全开
 * allowed_contact       熟人 → 读 + 安全写，破坏性拒绝
 * guest / member        群里其他人 → 只读，破坏性拒绝
 * ```
 *
 * ## 为什么按工具名分，不按命令内容分
 *
 * `bash` 既能 `ls` 也能 `rm -rf /`。要做内容级判定得解析 shell，那条路永远
 * 有绕过（`$(echo cm0gLXJm)`、编码、别名）。**按"能不能执行任意命令"分档**
 * 是可判定的，duct tape 少得多。
 *
 * 想给群友开放某个具体操作，正确做法是**加一个专用工具**（参数受控），
 * 而不是放开 `bash` 再过滤命令。
 */

import type { AudienceRole } from '../../contracts/identity.ts'

/**
 * 只有主人（或面板管理员）能触发的工具。
 *
 * 判定标准：**这个工具能造成不可逆的、范围不限的破坏**。
 */
export const OWNER_ONLY_TOOLS: ReadonlySet<string> = new Set([
  /* 任意命令执行 —— 一条 rm 就能毁掉整个磁盘 */
  'bash',
  'pwsh',
  'powershell',
  'cmd',
  'terminal',
  'shell',
  'run_code',
  'companion_run_code',
  'companion_write_code',
  'shell_command',
  'execute_command',
  /* 代码解释器 */
  'notebook_edit',
  'jupyter',
  'python',
  /* 任意文件写入 —— 能改配置、能投毒 */
  'write',
  'edit',
  'multi_edit',
  'apply_patch',
  'str_replace_editor',
  /* 派生子代理 / 工作流 —— 会绕过本层闸门 */
  'subagent',
  'subagent_fork',
  'spawn_teammate',
  'workflow',
  'task',
  /* 进程与系统 */
  'kill_process',
  'job_kill',
  'install',
  'npm_install',
  'pip_install',
])

/** 主人角色。 */
const OWNER_ROLES: ReadonlySet<AudienceRole> = new Set<AudienceRole>(['owner', 'panel_admin'])

/** 这个角色算不算"主人"。 */
export function isOwnerRole(role: AudienceRole | undefined): boolean {
  return role !== undefined && OWNER_ROLES.has(role)
}

/**
 * 这个工具是不是主人专用。
 *
 * 名字大小写不敏感；`mcp__x__bash` 这类前缀也认（取最后一段）。
 */
export function isOwnerOnlyTool(toolName: string): boolean {
  const lowered = toolName.toLowerCase()
  if (OWNER_ONLY_TOOLS.has(lowered)) return true
  /* MCP 工具形如 `mcp__server__bash` —— 看最后一段 */
  const tail = lowered.split('__').pop() ?? lowered
  return OWNER_ONLY_TOOLS.has(tail)
}

/**
 * 硬禁止：**任何人**都不能触发的。
 *
 * 这一层是「就算主人说了也不做」的那批 —— 用户要的是"能干活"，不是
 * "能把自己删掉"。留一个最小集合，只放真正不可逆的。
 */
export const NEVER_ALLOWED_PATTERNS: readonly RegExp[] = [
  /* 删根 / 删系统目录（大小写与空格宽松匹配） */
  /\brm\s+(-[a-z]*\s+)*-\/?\s*$/iu,
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/iu,
  /\brm\s+-[a-z]*f[a-z]*r[a-z]*\s+\/(\s|$)/iu,
  /\bmkfs(\.\w+)?\s/iu,
  /\bdd\s+if=.*of=\/dev\//iu,
  /* Windows */
  /\bformat\s+[a-z]:/iu,
  /\bdel\s+\/[fsq]\s+[a-z]:\\?\s*$/iu,
  /\brd\s+\/s\s+\/q\s+[a-z]:\\?\s*$/iu,
  /* 关掉插件自己（会让她失联，而且用户没法再从聊天里救回来） */
  /systemctl\s+(stop|disable)\s+dsh/iu,
  /\bkillall\b.*\bnode\b/iu,
]

/**
 * 检查一个命令字符串是否命中硬禁止。
 *
 * 只在参数里找「像命令的字段」—— 见 `COMMAND_KEYS`。
 *
 * **这是最后一道，不是唯一一道**：正则永远能被绕（编码、别名、`base64 -d | sh`）。
 * 它的作用是把"手滑"和"最直白的攻击"挡住，不是对抗有心算无心的人。
 * 真正的边界是上一条 —— `bash` 只给主人。
 */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'code', 'shell', 'input'] as const

export function hitsNeverAllowed(args: Readonly<Record<string, unknown>>): string | undefined {
  for (const key of COMMAND_KEYS) {
    const value = args[key]
    if (typeof value !== 'string') continue
    for (const pattern of NEVER_ALLOWED_PATTERNS) {
      if (pattern.test(value)) return `命中硬禁止模式：${pattern.source.slice(0, 40)}`
    }
  }
  return undefined
}

/**
 * 主人闸门的决策。
 *
 * 返回 `undefined` = 通过这一层；返回字符串 = 拒绝原因。
 *
 * ## 什么时候不拦
 *
 * ```
 * role 未提供           装配侧没接 role 解析 —— 当作主人（向后兼容）
 * role 是 owner/admin    全开
 * 工具不是主人专用        放行（读写自己的、搜索、查梗都在这类）
 * ```
 *
 * ## 什么时候拦
 *
 * ```
 * 硬禁止模式命中         永远拒（就算主人）
 * 主人专用工具 + 非主人    拒
 * ```
 */
export function checkOwnerGate(input: {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
  readonly role: AudienceRole | undefined
}): string | undefined {
  const never = hitsNeverAllowed(input.args)
  if (never !== undefined) return never

  /* 没接 role 解析时不拦 —— 否则面板和内部调用全挂 */
  if (input.role === undefined) return undefined

  if (isOwnerRole(input.role)) return undefined

  if (isOwnerOnlyTool(input.toolName)) {
    return `「${input.toolName}」只有主人能触发（当前来源：${input.role}）`
  }
  return undefined
}
