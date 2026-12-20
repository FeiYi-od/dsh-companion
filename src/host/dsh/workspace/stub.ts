/**
 * 桩端口（`StubWorkspacePort`）——**本任务唯一可在本机跑的实现**。
 *
 * 用途只有一个：证明两条工具（`companion_write_code` / `companion_run_code`）的
 * 入参校验、越界拒绝、配额、错误码都对。
 *
 * **硬约束（改动前先读）**：
 * - 不 `import 'node:fs'`、不 `import 'node:child_process'`——**一个字节都不落盘、一个进程都不起**；
 * - 文件存在内存 `Map` 里，`runCode` 返回**固定的假输出**，不执行任何东西；
 * - 配额与白名单的**判定**在上层（`tools.ts`），这里只做兜底（总量统计）。
 *
 * 谁想在这里加真实 I/O，先回答一个问题：为什么不让 `DockerWorkspacePort` 去写？
 */
import type { Result } from '../../../contracts/common.ts'
import type { CompanionErrorCode } from '../../../contracts/common.ts'
import type {
  ArtifactRef,
  ReadFileInput,
  RunCodeInput,
  RunResult,
  WorkspaceHealth,
  WorkspacePort,
  WriteFileInput,
} from './port.ts'
import { notifySandboxSaved, scopedSandboxSources, validSandboxPath, validSandboxProject, type SandboxSaved } from './source.ts'

/** 单文件上限（字节）：64 KiB。与工具层同口径。 */
export const MAX_FILE_BYTES = 64 * 1024
/** 单项目总量上限：50 MiB。 */
export const MAX_PROJECT_BYTES = 50 * 1024 * 1024
/** 输出截断上限：8 KiB。 */
export const MAX_OUTPUT_BYTES = 8 * 1024

const ok = <T>(value: T): Result<T> => ({ ok: true, value })
const fail = (code: CompanionErrorCode, message: string, detail?: Readonly<Record<string, string | number | boolean>>): Result<never> => ({
  ok: false,
  error: { code, message, retryable: false, ...(detail === undefined ? {} : { detail }) },
})

/** 纯函数伪 sha256（只为让 `ArtifactRef` 形态真实；**不是密码学哈希**，stub 不上账本）。 */
function pseudoSha256(text: string): string {
  let h1 = 0x811c9dc5
  let h2 = 0x01000193
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    h1 = (h1 ^ code) * 0x01000193
    h2 = (h2 + code * (index + 1)) >>> 0
  }
  const part = (value: number): string => (value >>> 0).toString(16).padStart(8, '0')
  return `${part(h1)}${part(h2)}${part(h1 ^ h2)}${part(h1 + h2)}`.repeat(2).slice(0, 64)
}

type StubOptions = {
  readonly now?: () => number
  readonly scope?: () => string
  readonly onSaved?: SandboxSaved
}

/**
 * 内存实现。
 *
 * 失败语义：与真实端口一致——配额超限返回 `QUOTA_EXCEEDED`，读不到返回 `NOT_FOUND`，**不抛异常**。
 * 超时行为：全部同步完成，无定时器（`durationMs` 固定 0）。
 */
export function createStubWorkspacePort(options: StubOptions = {}): WorkspacePort {
  const files = new Map<string, Map<string, Map<string, string>>>()
  const scope = options.scope ?? (() => '')
  const now = options.now ?? (() => Date.now())
  let spawnCount = 0

  const projectOf = (identity: string, slug: string): Map<string, string> => {
    let projects = files.get(identity)
    if (!projects) {
      projects = new Map()
      files.set(identity, projects)
    }
    let project = projects.get(slug)
    if (!project) {
      project = new Map()
      projects.set(slug, project)
    }
    return project
  }
  const bytesOf = (project: Map<string, string>): number => {
    let total = 0
    for (const content of project.values()) total += Buffer.byteLength(content, 'utf8')
    return total
  }
  const refOf = (slug: string, path: string, content: string): ArtifactRef => ({
    artifactId: `artifact-${slug}-${path.replace(/[^a-zA-Z0-9]+/gu, '-')}`,
    projectSlug: slug,
    path,
    sha256: pseudoSha256(content),
    bytes: Buffer.byteLength(content, 'utf8'),
    createdAt: new Date(now()).toISOString(),
    // 字面量 false：类型层面就不允许"可执行"。
    executable: false,
  })

  return {
    kind: 'stub',

    async writeFile(input: WriteFileInput) {
      if (!validSandboxProject(input.projectSlug) || !validSandboxPath(input.path) || typeof input.content !== 'string') {
        return fail('INVALID_ARGUMENT', '项目或文件名无效')
      }
      const identity = scope()
      if (!identity && (options.scope || options.onSaved)) return fail('FORBIDDEN_SCOPE', '缺少沙箱身份')
      const bytes = Buffer.byteLength(input.content, 'utf8')
      if (bytes > MAX_FILE_BYTES) {
        return fail('QUOTA_EXCEEDED', `单文件超限：${bytes} > ${MAX_FILE_BYTES} 字节`, { bytes, limit: MAX_FILE_BYTES })
      }
      const project = projectOf(identity, input.projectSlug)
      const previous = project.get(input.path)
      const nextTotal = bytesOf(project) - (previous === undefined ? 0 : Buffer.byteLength(previous, 'utf8')) + bytes
      if (nextTotal > MAX_PROJECT_BYTES) {
        return fail('QUOTA_EXCEEDED', `项目总量超限：${nextTotal} > ${MAX_PROJECT_BYTES} 字节`, {
          bytes: nextTotal,
          limit: MAX_PROJECT_BYTES,
        })
      }
      project.set(input.path, input.content)
      notifySandboxSaved(options.onSaved, identity, input.projectSlug, input.path, input.content)
      return ok(refOf(input.projectSlug, input.path, input.content))
    },

    async readFile(input: ReadFileInput) {
      const content = files.get(scope())?.get(input.projectSlug)?.get(input.path)
      if (content === undefined) return fail('NOT_FOUND', `文件不存在：${input.projectSlug}/${input.path}`)
      if (input.lineRange === undefined) return ok(content)
      const lines = content.split(/\r?\n/u)
      const start = Math.max(1, Math.min(input.lineRange.start, lines.length))
      const end = Math.max(start, Math.min(input.lineRange.end, lines.length))
      return ok(lines.slice(start - 1, end).join('\n'))
    },

    async runCode(input: RunCodeInput) {
      // **不 spawn**：固定假输出。真实执行属于 Docker 端口。
      spawnCount += 1
      const fake = `[stub] 未真实执行：${input.command} ${input.args.join(' ')}`
      return ok<RunResult>({
        exitCode: 0,
        stdout: fake.slice(0, MAX_OUTPUT_BYTES),
        stderr: '',
        truncated: fake.length > MAX_OUTPUT_BYTES,
        durationMs: 0,
      })
    },

    async listArtifacts(input: { readonly projectSlug: string }) {
      const project = files.get(scope())?.get(input.projectSlug)
      if (project === undefined) return ok<readonly ArtifactRef[]>([])
      return ok<readonly ArtifactRef[]>([...project.entries()].map(([path, content]) => refOf(input.projectSlug, path, content)))
    },

    archiveSources: scopedSandboxSources(scope, function* (identity) {
      const projects = files.get(identity)
      if (!projects) return
      for (const [slug, project] of projects) {
        for (const [path, content] of project) {
          yield { identity, relativePath: slug + '/' + path, content }
        }
      }
    }),

    async health() {
      return ok<WorkspaceHealth>({
        reachable: true,
        kind: 'stub',
        detail: `内存桩：未在本机落盘、未 spawn 进程（runCode 调用 ${spawnCount} 次全部是假输出）`,
      })
    },
  }
}
