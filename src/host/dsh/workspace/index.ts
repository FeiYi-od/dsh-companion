/**
 * 工作沙箱（M4-E / task-42）——**执行环境在外部，本插件只定义端口**。
 *
 * 用户指令：先不要在本机运行，后续迁到 Linux 的 Docker 环境。
 * 因此这里**没有**任何 `fs.writeFileSync`、**没有** `execFile`/`spawn`、不创建 workspace 目录。
 *
 * 三种实现：
 * - `createStubWorkspacePort`：内存桩，唯一可在本机跑的（验工具层校验与错误码）；
 * - `createDockerWorkspacePort`：容器执行，**骨架**（现在一律 `UNSUPPORTED_CAPABILITY`）；
 * - SSH：远期，与 Docker 同形（同一份 `WorkspacePort`）。
 *
 * 迁移到 Docker 时，上层（工具层、装配、面板）**一行不改**，只换 `port` 实例。
 */
export type {
  ArtifactRef,
  ReadFileInput,
  RunCodeInput,
  RunResult,
  WorkspaceHealth,
  WorkspacePort,
  WriteFileInput,
} from './port.ts'
export { MAX_FILE_BYTES, MAX_OUTPUT_BYTES, MAX_PROJECT_BYTES, createStubWorkspacePort } from './stub.ts'
export { DOCKER_PORT_NOT_IMPLEMENTED, createDockerWorkspacePort } from './docker.ts'
export type { DockerWorkspacePortOptions } from './docker.ts'
export {
  WORKSPACE_EXEC_TIMEOUT_MS,
  WORKSPACE_MAX_FILE_BYTES,
  WORKSPACE_MAX_PROJECT_BYTES,
  WORKSPACE_TOOL_NAMES,
  guardWorkspaceCommand,
  guardWorkspacePath,
  installWorkspaceTools,
} from './tools.ts'
export type { WorkspaceToolsHandle, WorkspaceToolsOptions } from './tools.ts'
