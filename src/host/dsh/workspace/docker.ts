/**
 * Docker 端口（**骨架，不实现**）——执行环境在 Linux 容器里，本插件只定义端口。
 *
 * 为什么现在只留骨架：
 * 1. 用户明确要求**先不要在本机运行**，后续迁到 Linux Docker；
 * 2. 真正实现需要三选一的通道（都还没定）：
 *    - **Docker socket**（`/var/run/docker.sock`）：需要容器内挂载 + 用户组权限，Windows 上要 WSL2/Docker Desktop；
 *    - **SSH**（`ssh user@host docker exec …`）：需要密钥与 known_hosts 管理；
 *    - **HTTP agent**（容器内跑一个小 agent 暴露 `write/read/run`）：需要额外进程与鉴权。
 * 3. 在此之前任何"假装能跑"的实现都会让能力表撒谎。
 *
 * 因此在实现完成前：**所有方法一律返回 `UNSUPPORTED_CAPABILITY`**，`detail.reason='docker-port-not-implemented'`；
 * 装配侧据此把 `workspace-exec` 标成 `unavailable`。
 *
 * 实现者须知（三条硬要求，别绕过）：
 * - 路径必须在容器 `workdir` 内做 **realpath 后**比对（防 `..` 与符号链接逃逸）；
 * - 命令必须**逐段传参**（不要拼 shell 字符串），并复用上层的白名单校验；
 * - 输出截断 8KB、超时 `execTimeoutMs`（缺省 60s），超时即失败、不重试。
 */
import type { Result } from '../../../contracts/common.ts'
import type { WorkspaceHealth, WorkspacePort } from './port.ts'

/** 构造参数（实现时才用得上；签名先定下来，免得实现者另立一套）。 */
export interface DockerWorkspacePortOptions {
  /** 容器 id 或名字。 */
  readonly containerId: string
  /** 镜像标签（只进日志与面板，不参与逻辑）。 */
  readonly imageLabel: string
  /** 容器内工作目录（所有写操作必须落在它下面）。 */
  readonly workdir: string
  /** 单次命令超时（毫秒），缺省 60000。 */
  readonly execTimeoutMs?: number
}

/** 端口未实现时统一的失败原因（能力表会原样展示它）。 */
export const DOCKER_PORT_NOT_IMPLEMENTED = 'docker-port-not-implemented'

function unsupported<T>(what: string): Result<T> {
  return {
    ok: false,
    error: {
      code: 'UNSUPPORTED_CAPABILITY',
      message: `Docker 端口尚未实现（${what}）：执行环境将迁到 Linux 容器，本机不执行`,
      retryable: false,
      detail: { reason: DOCKER_PORT_NOT_IMPLEMENTED, method: what },
    },
  }
}

/**
 * Docker 端口骨架。
 *
 * 失败语义：**全部方法**返回 `UNSUPPORTED_CAPABILITY`；不抛异常、不落盘、不 spawn。
 * 超时行为：不适用（没有真实调用）。
 */
export function createDockerWorkspacePort(options: DockerWorkspacePortOptions): WorkspacePort {
  const label = `${options.containerId}@${options.imageLabel}:${options.workdir}`
  return {
    kind: 'docker',
    writeFile: async () => unsupported('writeFile'),
    readFile: async () => unsupported('readFile'),
    runCode: async () => unsupported('runCode'),
    listArtifacts: async () => unsupported('listArtifacts'),
    async health() {
      return {
        ok: true,
        value: {
          reachable: false,
          kind: 'docker',
          detail: `${DOCKER_PORT_NOT_IMPLEMENTED}（${label}）`,
        } satisfies WorkspaceHealth,
      }
    },
  }
}
