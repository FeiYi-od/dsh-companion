/**
 * 从宿主的凭据文件里读密钥（2026-11-09）。
 *
 * ## 为什么需要这个
 *
 * 用户的原话：「看看能不能直接使用用户设置里的key」。
 *
 * 他的 DSH 里已经配好了 `DEEPSEEK_API_KEY`（存在 `dsh-home/.credentials.yaml`
 * 的 `refs` 段里）。让他为了插件再填一遍，是没必要的重复劳动 ——
 * 而且容易填错、容易过期后忘改。
 *
 * ## 读什么
 *
 * 只读 `refs` 段下的**具名密钥**，不碰 `records` 段（那是宿主自己的授权记录）。
 *
 * ```yaml
 * refs:
 *   DEEPSEEK_API_KEY: sk-...
 *   OPENCODE_GO_API_KEY: oc_sk_...
 * ```
 *
 * ## 为什么不引 yaml 库
 *
 * 插件是零运行时依赖。为读三行 YAML 引一个解析器（几十 KB）不值当，
 * 而且完整的 YAML 规范里有一堆我们永远用不到的东西（锚点、多文档、流式集合）。
 *
 * 这里只认 `refs:` 下一层的 `KEY: value`，用朴素扫描实现 ——
 * 结构对就认，结构不对就返回空，绝不抛错。
 *
 * ## 找不到怎么办
 *
 * 返回空。上层会退回"用配置里的 key"，再退回"提示用户填"。
 * **不因为读不到凭据就让搜索功能失效** —— 降级不崩，这是全项目一贯的做法。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** 从宿主凭据里能读到的密钥名。 */
export const HOST_KEY_NAMES = {
  deepseek: 'DEEPSEEK_API_KEY',
} as const

/**
 * 猜宿主凭据文件的位置。
 *
 * 按可能性排序，返回所有存在的候选。调用方逐个试，第一个能读出 key 的就用。
 */
export function credentialCandidates(dataDir: string): readonly string[] {
  const out: string[] = []

  /* ① 便携结构：`<root>/dsh-companion/data` → `<root>/dsh-home/.credentials.yaml` */
  out.push(join(dataDir, '..', '..', 'dsh-home', '.credentials.yaml'))

  /* ② 环境变量指定的宿主 home */
  const envHome = process.env['DSH_HOME'] ?? process.env['DSH_HOME_DIR']
  if (typeof envHome === 'string' && envHome.length > 0) {
    out.push(join(envHome, '.credentials.yaml'))
  }

  /* ③ 标准位置（Linux/macOS 常见） */
  out.push(join(homedir(), '.dsh', '.credentials.yaml'))

  return out.filter((path) => {
    try {
      return existsSync(path)
    } catch {
      return false
    }
  })
}

/**
 * 从一段 YAML 文本里抠出 `refs:` 段的键值对。
 *
 * 只处理这一种形状：
 * ```yaml
 * refs:
 *   KEY: value
 *   KEY2: "value2"
 * ```
 * 缩进变深/变浅就认为 `refs` 段结束。
 */
export function parseRefsSection(text: string): Readonly<Record<string, string>> {
  const out: Record<string, string> = {}
  const lines = text.split(/\r?\n/)

  let inside = false
  let refsIndent = -1

  for (const rawLine of lines) {
    /* 空行与注释跳过 */
    const trimmed = rawLine.trim()
    if (trimmed.length === 0 || trimmed.startsWith('#')) continue

    const indent = rawLine.length - rawLine.trimStart().length

    if (!inside) {
      if (/^refs\s*:\s*$/.test(trimmed)) {
        inside = true
        refsIndent = indent
      }
      continue
    }

    /* 缩进回到 refs 同级或更浅 → 这一段结束了 */
    if (indent <= refsIndent) break

    const match = /^([A-Za-z0-9_.-]+)\s*:\s*(.+)$/.exec(trimmed)
    if (match === null) continue
    const key = match[1]
    if (key === undefined) continue
    let value = (match[2] ?? '').trim()

    /* 去掉包裹的引号 */
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    if (value.length > 0) out[key] = value
  }

  return out
}

/** 读到的宿主密钥。 */
export interface HostCredentials {
  /** 从哪个文件读到的（排障用；不含密钥内容）。 */
  readonly source: string
  readonly values: Readonly<Record<string, string>>
}

/**
 * 从宿主的凭据文件里读密钥。
 *
 * 返回 `undefined` 表示所有候选都读不出东西 —— 不是错误，只是"没有"。
 */
export function readHostCredentials(dataDir: string): HostCredentials | undefined {
  for (const path of credentialCandidates(dataDir)) {
    let text: string
    try {
      text = readFileSync(path, 'utf8')
    } catch {
      continue
    }
    const values = parseRefsSection(text)
    if (Object.keys(values).length > 0) {
      return { source: path, values }
    }
  }
  return undefined
}

/**
 * 取一个具体的宿主密钥。
 *
 * 优先用宿主凭据里的，没有就返回空串。
 */
export function hostKeyOf(dataDir: string, name: string): string {
  const creds = readHostCredentials(dataDir)
  const value = creds?.values[name]
  return typeof value === 'string' ? value : ''
}
