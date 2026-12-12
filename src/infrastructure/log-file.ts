/**
 * 文件日志（m26）
 *
 * 为什么必须自己写文件：宿主通道**两条都靠不住**。
 * - `ctx.logger` 可能存在，但输出进了 DSH 自己的日志系统（NAS 上 `dsh-home/logs/` 也是空的）；
 * - `ctx.logger` 不存在时退回 `console.log`，而 Electron 可能替换/接管 `console`，输出被吞。
 *
 * 结果就是：功能全通（她能回「我在」），但 `grep -c companion dsh-web.log` = 0 ——
 * 排障只能盲修。**日志不能依赖任何宿主通道。**
 *
 * 策略：**自己写文件**为主，同时尽力走宿主（双通道，任一生效即可）。
 * 写入失败绝不影响业务（日志是观测，不是功能）。
 */
import { createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'

/** 轮转阈值（单文件 10 MB）。 */
const MAX_BYTES = 10 * 1024 * 1024
/** 保留的历史文件个数（`companion.log.1` … `.3`）。 */
const KEEP = 3

export type LogLevel = 'info' | 'warn' | 'error'
export type LogSink = (level: LogLevel, message: string) => void

export interface FileLoggerOptions {
  /** 日志目录（`<companionHome>/data/logs`）。 */
  readonly dir: string
  /** 文件名，缺省 `companion.log`。 */
  readonly fileName?: string
  /** 第二通道（宿主 logger）；失败会被吞掉。 */
  readonly mirror?: (level: LogLevel, message: string) => void
  /** 第三通道（stdio）；缺省 `console.log`。Electron 可能吞掉它，所以只当"尽力"。 */
  readonly stdio?: (line: string) => void
  /** 注入时钟（便于测试）。 */
  readonly now?: () => number
}

/**
 * 创建文件日志器。
 *
 * 保证：
 * - 目录不存在就建（`recursive`）；
 * - 单文件超 10 MB 轮转，历史最多 3 份；
 * - **任何 IO 异常都被吞掉**：日志坏了不能让插件崩；
 * - 每行形如 `2026-11-07T02:00:00.000Z [info] [companion] ...`（ISO 便于和 `Date:` 头对照）。
 */
export function createFileLogger(options: FileLoggerOptions): LogSink {
  const dir = options.dir
  const fileName = options.fileName ?? 'companion.log'
  const path = join(dir, fileName)
  const stdio = options.stdio ?? ((line: string) => console.log(line.trimEnd()))
  const now = options.now ?? (() => Date.now())

  try {
    mkdirSync(dir, { recursive: true })
  } catch {
    /* 目录建不了也要继续：下面的 write 会失败，但仍会走镜像通道 */
  }

  let stream: ReturnType<typeof createWriteStream> | undefined
  let written = 0
  try {
    written = existsSync(path) ? statSync(path).size : 0
    stream = createWriteStream(path, { flags: 'a' })
    // 写入错误（磁盘满/权限）不许冒泡到业务
    stream.on('error', () => {
      stream = undefined
    })
  } catch {
    stream = undefined
  }

  const rotate = (): void => {
    try {
      if (stream !== undefined) {
        stream.end()
        stream = undefined
      }
      // companion.log.2 → .3 …，companion.log → .1
      for (let index = KEEP - 1; index >= 1; index -= 1) {
        const from = `${path}.${index}`
        const to = `${path}.${index + 1}`
        if (existsSync(from)) {
          if (index + 1 > KEEP) rmSync(from, { force: true })
          else renameSync(from, to)
        }
      }
      if (existsSync(path)) renameSync(path, `${path}.1`)
      stream = createWriteStream(path, { flags: 'a' })
      stream.on('error', () => {
        stream = undefined
      })
      written = 0
    } catch {
      stream = undefined
    }
  }

  return (level, message) => {
    const line = `${new Date(now()).toISOString()} [${level}] ${message}\n`
    try {
      if (stream === undefined) {
        // 流挂过一次（磁盘/权限）就重开一次，不放弃后续日志
        stream = createWriteStream(path, { flags: 'a' })
        stream.on('error', () => {
          stream = undefined
        })
        written = existsSync(path) ? statSync(path).size : 0
      }
      if (written > MAX_BYTES) rotate()
      stream?.write(line)
      written += Buffer.byteLength(line)
    } catch {
      stream = undefined
    }
    // 双通道：宿主 logger + stdio（都失败也不影响业务）
    try {
      options.mirror?.(level, message)
    } catch {
      /* 忽略 */
    }
    try {
      stdio(line)
    } catch {
      /* 忽略 */
    }
  }
}
