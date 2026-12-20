/**
 * 工作沙箱端口（M4-E / task-42，**执行环境在外部**）
 *
 * 为什么是"端口"而不是"本机执行"：
 * 1. **用户指令**：先不要在本机运行，后续迁到 Linux 的 Docker 环境；
 * 2. **边界更清晰**：本插件只定义"我要能写文件 / 跑命令"这组能力，**不实现执行**。
 *    真正的文件系统与进程都属于容器/远端主机，插件进程永远不碰 `fs.writeFileSync`、不 `spawn`。
 *
 * 三种实现（见各文件的文档头）：
 * - `StubWorkspacePort`（**唯一可在本机跑的**）：内存 Map，只用来验工具层校验与错误码；
 * - `DockerWorkspacePort`（骨架）：容器内执行，需要 Docker socket / SSH / HTTP agent 之一；
 * - `SshWorkspacePort`（远期）：独立主机。
 *
 * 三条安全边界是**类型级**的，不是注释承诺：
 * 1. `ArtifactRef.executable` 是**字面量 `false`**——"给人看不给人用"由类型保证；
 * 2. `readFile` 只返回 `string`，不返回任何可执行句柄/对象引用；
 * 3. **命令白名单与配额校验在上层**（`tools.ts`），不依赖端口实现自觉——
 *    因为 Docker 端口可能是别人写的。
 */
import type { Result } from '../../../contracts/common.ts'
import type { SandboxSource } from './source.ts'

/** 产物引用：**账本只存引用不存正文**（和"引文 ≤30 字"同一条理由）。 */
export interface ArtifactRef {
  readonly artifactId: string
  readonly projectSlug: string
  /** 项目内相对路径（POSIX 风格，已规范化）。 */
  readonly path: string
  readonly sha256: string
  /** 行范围（读取片段时记录；整文件时省略）。 */
  readonly lineRange?: { readonly start: number; readonly end: number }
  readonly bytes: number
  readonly createdAt: string
  /** **恒为 `false`**：产物给人看不给人用。字面量类型，不是 boolean。 */
  readonly executable: false
}

/** 一次命令执行的结果（只回文本，不回句柄）。 */
export interface RunResult {
  readonly repaired?: boolean
  readonly exitCode: number
  /** stdout，**截断到 8KB**（由端口实现负责截断，工具层再兜一次）。 */
  readonly stdout: string
  readonly stderr: string
  readonly truncated: boolean
  readonly durationMs: number
}

/** 端口自述：面板与 doctor 用它回答"执行环境到底在哪"。 */
export interface WorkspaceHealth {
  readonly reachable: boolean
  readonly kind: 'stub' | 'docker' | 'ssh'
  /** 人话说明（降级原因、容器 id、镜像标签等）。 */
  readonly detail?: string
}

/** 写文件入参。 */
export interface WriteFileInput {
  readonly projectSlug: string
  readonly path: string
  readonly content: string
}

/** 读文件入参（只读文本）。 */
export interface ReadFileInput {
  readonly projectSlug: string
  readonly path: string
  /** 1-based，闭区间；越界自动夹到文件范围。 */
  readonly lineRange?: { readonly start: number; readonly end: number }
}

/** 跑命令入参（**已通过上层白名单校验**；端口不负责判权限）。 */
export interface RunCodeInput {
  readonly projectSlug: string
  readonly command: string
  readonly args: readonly string[]
}

/**
 * 工作沙箱端口。
 *
 * 失败语义：一切失败走 `Result`，**不抛裸异常**——
 * 上层要能把 `FORBIDDEN_SCOPE` / `QUOTA_EXCEEDED` / `UNSUPPORTED_CAPABILITY` 映射成结构化工具错误。
 * 超时行为：由实现方保证（Docker 端口用 `execTimeoutMs`）；stub 立即返回。
 */
export interface WorkspacePort {
  /** 自述实现种类（面板与能力表据此诚实标注）。 */
  readonly kind: WorkspaceHealth['kind']
  writeFile(input: WriteFileInput): Promise<Result<ArtifactRef>>
  /** 只返回文本：**没有**任何句柄/可执行引用可以漏出去。 */
  readFile(input: ReadFileInput): Promise<Result<string>>
  runCode(input: RunCodeInput): Promise<Result<RunResult>>
  listArtifacts(input: { readonly projectSlug: string }): Promise<Result<readonly ArtifactRef[]>>
  /** 仅供宿主补档当前身份的源码，不注册为 Agent 工具。 */
  archiveSources?(): Iterable<SandboxSource>
  health(): Promise<Result<WorkspaceHealth>>
}
