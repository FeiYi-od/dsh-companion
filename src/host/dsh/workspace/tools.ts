/**
 * 工作沙箱工具层（`companion_write_code` / `companion_run_code`）。
 *
 * **校验在这里，不在端口里**：Docker 端口的实现者可能换人写，白名单与配额不能依赖他们自觉。
 * 端口只负责"照着做"。
 *
 * 失败语义：一切拒绝都返回**结构化错误对象**（`{ code, message }`），不抛异常——
 * 工具抛异常会被运行时包成 isError，模型看到的只是一句话，看不到错误码。
 *
 * 超时行为：`runCode` 的超时由端口实现（Docker 端口 `execTimeoutMs`）；本层不另设定时器。
 *
 * 安全边界（与 `port.ts` 的三条一致）：
 * 1. 路径必须在项目目录内（无绝对路径、无 `..`、无反斜杠、无 NUL）；
 * 2. 命令必须在白名单内，且**禁止 shell 拼接**（参数里出现元字符直接拒）；
 * 3. 产物不可执行：`ArtifactRef.executable` 是字面量 `false`。
 */
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { Context } from '@deepseek-ai/cordis'

import { decideToolCall } from '../../../security/index.ts'
import type { CompanionToolPolicy, ToolDecision, ToolCallView } from '../../../security/index.ts'
import { MAX_OUTPUT_BYTES } from './stub.ts'
import type { WorkspacePort } from './port.ts'

/** 两个工具的名字（也是策略白名单里的名字）。 */
export const WORKSPACE_TOOL_NAMES = {
  write: 'companion_write_code',
  run: 'companion_run_code',
} as const

/** 单文件上限：64 KiB。 */
export const WORKSPACE_MAX_FILE_BYTES = 64 * 1024
/** 项目总量上限：50 MiB。 */
export const WORKSPACE_MAX_PROJECT_BYTES = 50 * 1024 * 1024
/** 命令超时：60 秒（交给端口实现）。 */
export const WORKSPACE_EXEC_TIMEOUT_MS = 60_000

/** 命令白名单：允许的可执行名 + 允许的参数形态。 */
const COMMAND_WHITELIST: Readonly<Record<string, (args: readonly string[]) => string | undefined>> = {
  node: (args) => {
    if (args.length !== 1) return 'node 只允许单文件脚本：node <file.js>'
    const file = args[0] ?? ''
    if (file.startsWith('-')) return `不允许 node 选项：${file}（禁止 -e/--eval/--experimental-*）`
    if (!/\.(c|m)?js$/u.test(file)) return `脚本必须是 .js/.mjs/.cjs：${file}`
    if (file.includes('..')) return `脚本路径不允许包含 ..：${file}`
    return undefined
  },
  npm: (args) => {
    const joined = args.join(' ')
    if (joined === 'test') return undefined
    if (joined === 'run build') return undefined
    return `npm 只允许 "test" 或 "run build"，实际：${joined}`
  },
  git: (args) => {
    const joined = args.join(' ')
    if (joined === 'status') return undefined
    if (joined === 'diff') return undefined
    return `git 只允许 "status" 或 "diff"，实际：${joined}`
  },
}

/** 参数里出现这些字符就说明有人在拼 shell——一律拒，不做"清洗后放行"。 */
const SHELL_METACHARS = /[;&|><`$(){}[\]\n\r\t\\]/u

const ok = <T>(value: T) => ({ ok: true as const, value })
const deny = (code: string, message: string) => ({ ok: false as const, code, message })

/** 项目 slug：小写字母数字与连字符，1–40 字。 */
const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/u

/**
 * 路径守卫：只接受项目内相对 POSIX 路径。
 *
 * @returns 规范化后的路径，或拒绝理由
 */
export function guardWorkspacePath(raw: unknown): { readonly ok: true; readonly path: string } | { readonly ok: false; readonly message: string } {
  if (typeof raw !== 'string' || raw.length === 0) return { ok: false, message: 'path 必须是非空字符串' }
  if (raw.length > 200) return { ok: false, message: 'path 过长（>200）' }
  if (raw.includes('\u0000')) return { ok: false, message: 'path 含 NUL 字节' }
  if (raw.includes('\\')) return { ok: false, message: 'path 不允许反斜杠（用 POSIX 分隔符）' }
  if (raw.startsWith('/')) return { ok: false, message: 'path 不允许绝对路径' }
  if (/^[A-Za-z]:/u.test(raw)) return { ok: false, message: 'path 不允许盘符绝对路径' }
  const segments = raw.split('/')
  if (segments.some((segment) => segment === '..')) return { ok: false, message: 'path 不允许 ..（越界）' }
  if (segments.some((segment) => segment === '.' || segment === '')) {
    return { ok: false, message: 'path 不允许空段或 . 段' }
  }
  return { ok: true, path: segments.join('/') }
}

/** 命令守卫：白名单 + 禁 shell 拼接。 */
export function guardWorkspaceCommand(
  command: unknown,
  args: unknown,
): { readonly ok: true; readonly command: string; readonly args: readonly string[] } | { readonly ok: false; readonly message: string } {
  if (typeof command !== 'string' || command.length === 0) return { ok: false, message: 'command 必须是非空字符串' }
  if (command.includes('/') || command.includes('\\')) return { ok: false, message: `command 只接受可执行名，不接受路径：${command}` }
  const rule = Object.hasOwn(COMMAND_WHITELIST,command) ? COMMAND_WHITELIST[command] : undefined
  if (rule === undefined) {
    return { ok: false, message: `命令不在白名单内：${command}（允许：${Object.keys(COMMAND_WHITELIST).join(' / ')}）` }
  }
  const list = Array.isArray(args) ? args.map((item) => String(item)) : []
  for (const arg of list) {
    if (SHELL_METACHARS.test(arg)) return { ok: false, message: `参数含 shell 元字符，拒绝拼接：${arg}` }
  }
  const problem = rule(list)
  if (problem !== undefined) return { ok: false, message: problem }
  return { ok: true, command, args: list }
}

/** 安装选项。 */
export interface WorkspaceToolsOptions {
  readonly port: WorkspacePort
  readonly policy: CompanionToolPolicy
  /** 每次调用的授权决策出口（审计用）。 */
  readonly onDecision?: (view: ToolCallView, decision: ToolDecision) => void
}

/** 安装句柄。 */
export interface WorkspaceToolsHandle {
  readonly names: readonly string[]
  deniedByToolBody(): number
  dispose(): void
}

/**
 * 注册两条工作沙箱工具。
 *
 * 失败语义：授权/校验失败返回结构化错误；端口返回的 `Result` 原样映射成错误码。
 * 超时行为：见 `port.ts`（Docker 端口负责）。
 */
export function installWorkspaceTools(ctx: Context, options: WorkspaceToolsOptions): WorkspaceToolsHandle {
  const disposers: (() => void)[] = []
  let denied = 0

  const selfCheck = (toolName: string, args: Readonly<Record<string, unknown>>): ToolDecision => {
    const view: ToolCallView = { toolName, path: 'native-tool', args, scope: 'companion', subject: 'companion-tool' }
    const decision = decideToolCall(view, options.policy)
    options.onDecision?.(view, decision)
    if (decision.kind !== 'allow') denied += 1
    return decision
  }

  disposers.push(
    ctx.tools.register(
      defineTool({
        name: WORKSPACE_TOOL_NAMES.write,
        description:
          '在独立项目工作区内保存一个文件，不立即执行。路径必须是项目内相对路径，单文件 ≤64KB。' +
          '产物只给人看：返回的引用里 `executable` 恒为 false。',
        parameters: {
          projectSlug: { type: 'string', required: true, description: '项目短名（小写字母数字与连字符）' },
          path: { type: 'string', required: true, description: '项目内相对路径（POSIX，不含 ..）' },
          content: { type: 'string', required: true, description: '文件内容（≤64KB）' },
        },
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: { projectSlug: string; path: string; content: string }): Promise<any> {
          const decision = selfCheck(WORKSPACE_TOOL_NAMES.write, args as unknown as Record<string, unknown>)
          if (decision.kind === 'deny') return deny('FORBIDDEN_SCOPE', decision.reason)
          if (!SLUG_RE.test(args.projectSlug)) return deny('INVALID_ARGUMENT', `projectSlug 不合法：${args.projectSlug}`)
          const guarded = guardWorkspacePath(args.path)
          if (!guarded.ok) return deny('FORBIDDEN_SCOPE', guarded.message)
          const bytes = Buffer.byteLength(args.content ?? '', 'utf8')
          if (bytes > WORKSPACE_MAX_FILE_BYTES) {
            return deny('QUOTA_EXCEEDED', `单文件超限：${bytes} > ${WORKSPACE_MAX_FILE_BYTES} 字节`)
          }
          const existing = await options.port.listArtifacts({ projectSlug: args.projectSlug })
          if (existing.ok) {
            const total = existing.value.reduce((sum, artifact) => sum + artifact.bytes, 0)
            if (total - (existing.value.find(f=>f.path===guarded.path)?.bytes??0) + bytes > WORKSPACE_MAX_PROJECT_BYTES) {
              return deny('QUOTA_EXCEEDED', `项目总量超限：${total + bytes} > ${WORKSPACE_MAX_PROJECT_BYTES} 字节`)
            }
          }
          const written = await options.port.writeFile({ projectSlug: args.projectSlug, path: guarded.path, content: args.content ?? '' })
          if (!written.ok) return deny(written.error.code, written.error.message)
          return ok(written.value)
        },
      }),
    ),
  )

  disposers.push(
    ctx.tools.register(
      defineTool({
        name: WORKSPACE_TOOL_NAMES.run,
        description: options.port.kind==='docker'
          ? '在无网络的临时容器中运行项目内 Node.js 脚本。用 node 和一个相对文件名。失败时尝试一次修复和隔离复验，仅复验通过才保存。每次限时 18 秒，输出上限 8 KiB。'
          : '当前未连接隔离执行服务，不能执行代码。',
        parameters: {
          projectSlug: { type: 'string', required: true, description: '项目短名' },
          command: { type: 'string', required: true, description: '可执行名，使用 node' },
          args: { type: 'array', items: { type: 'string' }, description: '参数数组（逐段传参，不拼字符串）' },
        },
        output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
        async execute(args: { projectSlug: string; command: string; args?: string[] }): Promise<any> {
          const decision = selfCheck(WORKSPACE_TOOL_NAMES.run, args as unknown as Record<string, unknown>)
          if (decision.kind === 'deny') return deny('FORBIDDEN_SCOPE', decision.reason)
          if (!SLUG_RE.test(args.projectSlug)) return deny('INVALID_ARGUMENT', `projectSlug 不合法：${args.projectSlug}`)
          const guarded = guardWorkspaceCommand(args.command, args.args ?? [])
          if (!guarded.ok) return deny('FORBIDDEN_SCOPE', guarded.message)
          const result = await options.port.runCode({ projectSlug: args.projectSlug, command: guarded.command, args: guarded.args })
          if (!result.ok) return deny(result.error.code, result.error.message)
          const clipped = result.value.stdout.slice(0, MAX_OUTPUT_BYTES)
          return ok({
            ...result.value,
            stdout: clipped,
            truncated: result.value.truncated || clipped.length < result.value.stdout.length,
            timeoutMs: options.port.kind==='docker'?18_000:WORKSPACE_EXEC_TIMEOUT_MS,
          })
        },
      }),
    ),
  )

  return {
    names: Object.values(WORKSPACE_TOOL_NAMES),
    deniedByToolBody: () => denied,
    dispose() {
      for (const dispose of [...disposers].reverse()) dispose()
    },
  }
}
