/**
 * 便携自包含部署的**唯一路径来源**（M4-I / task-47）
 *
 * 为什么要有这个文件：用户要把插件部署到**飞牛 NAS（fnOS）**上的 DSH，要求**所有文件都在
 * DSH 根目录下的一个子文件夹里**。以前路径散在 `~/.dsh-companion`、`/data`、`persona/`、
 * `node_modules` 四处，单点改动要翻好几个文件，NAS 上极容易"改了一处、漏了另一处"。
 *
 * 解析顺序（**三级**，越靠前越优先）：
 *   1. `DSH_COMPANION_HOME` 环境变量（**必须是绝对路径**，NAS 上单点改这里就够）
 *   2. `<DSH 根>/dsh-companion`（`DSH 根` 由 `DSH_ROOT` 或调用方传入）
 *   3. 回退 `~/.dsh-companion` —— **会返回 warning**，调用方必须把它打进日志
 *
 * 硬规则（改动前先读）：
 * - **全仓禁止再手拼数据路径**（`join(dataDir, 'companion.db')` 这类），一律经本模块；
 * - 每个子路径都能被**单独**环境变量覆盖（`DSH_COMPANION_DATA_DIR` / `..._PERSONA_DIR` …），
 *   这样 NAS 上"只把 data 放到另一块盘"也能做到；
 * - 本模块**不写盘**（除了 `ensureCompanionDirs()`，且它只在显式调用时创建目录）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** home 的来源（决定要不要打警告）。 */
export type CompanionHomeSource = 'env' | 'dsh-root' | 'user-fallback'

/** 解析结果：home + 来源 + 可选警告。 */
export interface ResolvedCompanionHome {
  /** 插件自包含根目录（绝对路径）。 */
  readonly home: string
  readonly source: CompanionHomeSource
  /** 需要调用方写进日志的警告（只有回退时才有）。 */
  readonly warning?: string
}

/** 子路径集合（全部绝对路径）。 */
export interface CompanionPaths {
  readonly home: string
  readonly source: CompanionHomeSource
  /** 插件本体（tarball 解开：package.json / lib/ / cordis.patch.yml）。 */
  readonly plugin: string
  /** 运行时数据根（DB、outbox、media、logs 都在它下面）。 */
  readonly data: string
  /** 媒体资源根（`<data>/media`）。 */
  readonly media: string
  /** 日志（`<data>/logs`）。 */
  readonly logs: string
  /** 角色卡/世界书/周日程/materials（**用户资产**）。 */
  readonly persona: string
  /** 配置目录（`companion.env` 放这里）。 */
  readonly config: string
  /** SQLite 主库。 */
  readonly db: string
  /** 出站队列（JSONL）。 */
  readonly outbox: string
}

/** 解析选项。 */
export interface ResolveOptions {
  /** DSH 根目录（Absolute）。显式传入优先于 `DSH_ROOT` 环境变量。 */
  readonly dshRoot?: string
  /** 环境变量表（默认 `process.env`；测试可注入）。 */
  readonly env?: Readonly<Record<string, string | undefined>>
  /** 用户 home（默认 `os.homedir()`；测试可注入）。 */
  readonly homeDir?: string
}

const abs = (value: string, what: string): string => {
  if (!isAbsolute(value)) {
    throw new Error(`${what} 必须是绝对路径（收到的是相对路径：${value}）`)
  }
  return resolve(value)
}

const pick = (
  env: Readonly<Record<string, string | undefined>>,
  key: string,
  fallback: string,
  what: string,
): string => {
  const raw = env[key]
  if (raw === undefined || raw.trim() === '') return fallback
  return abs(raw.trim(), what)
}

/**
 * 解析插件 self-contained 根目录。
 *
 * 失败语义：**环境变量给了相对路径直接抛错**（宁可起不来，也别在 NAS 上悄悄写到别处）。
 * 回退到用户目录**不抛错**，但返回 `warning`——调用方必须打印（静默回退会让人找不到数据）。
 */
export function resolveCompanionHome(options: ResolveOptions = {}): ResolvedCompanionHome {
  const env = options.env ?? process.env
  const envHome = env['DSH_COMPANION_HOME']
  if (envHome !== undefined && envHome.trim() !== '') {
    return { home: abs(envHome.trim(), 'DSH_COMPANION_HOME'), source: 'env' }
  }

  const dshRoot = options.dshRoot ?? (env['DSH_ROOT']?.trim() || undefined)
  if (dshRoot !== undefined && dshRoot !== '') {
    const root = abs(dshRoot, options.dshRoot === undefined ? 'DSH_ROOT' : 'DSH 根目录参数')
    return { home: join(root, 'dsh-companion'), source: 'dsh-root' }
  }

  const userHome = options.homeDir ?? homedir()
  return {
    home: join(userHome, '.dsh-companion'),
    source: 'user-fallback',
    warning:
      '未提供 DSH_COMPANION_HOME 也未推得出 DSH 根目录 → 回退到用户目录 ~/.dsh-companion。' +
      '在 NAS 上这通常意味着数据会落到系统盘/家目录，建议显式设置 DSH_COMPANION_HOME。',
  }
}

/**
 * 解析全部子路径。
 *
 * 每个子路径的覆盖优先级：`<具体环境变量>` → `<home>/<默认子目录>`。
 */
export function resolveCompanionPaths(options: ResolveOptions = {}): CompanionPaths {
  const env = options.env ?? process.env
  const resolved = resolveCompanionHome(options)
  const home = resolved.home
  const data = pick(env, 'DSH_COMPANION_DATA_DIR', join(home, 'data'), 'DSH_COMPANION_DATA_DIR')
  return {
    home,
    source: resolved.source,
    plugin: pick(env, 'DSH_COMPANION_PLUGIN_DIR', join(home, 'plugin'), 'DSH_COMPANION_PLUGIN_DIR'),
    data,
    media: pick(env, 'DSH_COMPANION_MEDIA_DIR', join(data, 'media'), 'DSH_COMPANION_MEDIA_DIR'),
    logs: pick(env, 'DSH_COMPANION_LOGS_DIR', join(data, 'logs'), 'DSH_COMPANION_LOGS_DIR'),
    persona: resolveActivePersonaDir(pick(env, 'DSH_COMPANION_PERSONA_DIR', join(home, 'persona'), 'DSH_COMPANION_PERSONA_DIR')),
    config: pick(env, 'DSH_COMPANION_CONFIG_DIR', join(home, 'config'), 'DSH_COMPANION_CONFIG_DIR'),
    db: pick(env, 'DSH_COMPANION_DB_FILE', join(data, 'companion.db'), 'DSH_COMPANION_DB_FILE'),
    outbox: pick(env, 'DSH_COMPANION_OUTBOX_FILE', join(data, 'outbox.jsonl'), 'DSH_COMPANION_OUTBOX_FILE'),
  }
}

/**
 * 从 persona 根解析出**当前生效**的那套人设目录（2026-11-10）。
 *
 * ## 为什么要有这一层
 *
 * 原来 `persona/` 就是一个目录，切人设靠"把文件挪来挪去"—— 挪错了就丢数据，
 * 而且没法同时保留多套。
 *
 * 现在支持两种布局，**旧布局优先**（向后兼容）：
 *
 * ```
 * 旧：persona/character.json                     ← 直接就是一套人设
 * 新：persona/packs/<id>/character.json          ← 多套并存
 *     persona/active.json  {"active":"example-character"}  ← 指向当前生效的那套
 * ```
 *
 * 判定顺序：
 *   1. `persona/character.json` 存在 → 就是它（旧布局，不做任何解析）
 *   2. `persona/active.json` 存在 → 读 `active` 字段 → `persona/packs/<active>`
 *   3. 都没有 → 返回原路径（让上层报"缺文件"，不在这里编默认值）
 *
 * 失败语义：`active.json` 坏了 / 指向的目录不存在 → **回退到 persona 根**，
 * 不抛错。理由：人设读不出来时，宁可让上层按"缺文件"处理并给出明确日志，
 * 也不要在路径解析阶段就崩掉整个装配。
 */
export function resolveActivePersonaDir(personaRoot: string): string {
  // 旧布局：根目录直接有角色卡
  if (existsSync(join(personaRoot, 'character.json'))) return personaRoot

  const activeFile = join(personaRoot, 'active.json')
  if (!existsSync(activeFile)) return personaRoot

  try {
    const parsed = JSON.parse(readFileSync(activeFile, 'utf8').replace(/^\uFEFF/, '')) as { active?: unknown }
    const active = typeof parsed.active === 'string' ? parsed.active.trim() : ''
    if (active === '' || !/^[A-Za-z0-9_-]{1,64}$/.test(active)) return personaRoot
    const dir = join(personaRoot, 'packs', active)
    return existsSync(join(dir, 'character.json')) ? dir : personaRoot
  } catch {
    return personaRoot
  }
}

/** 便携结构里**必须存在**的目录（doctor 与 setup 共用同一份清单）。 */
export const COMPANION_SUBDIRS = ['plugin', 'data', 'persona', 'config'] as const

/** `persona/` 必须有的四件套（少一件就不是完整角色）。 */
export const PERSONA_REQUIRED_FILES = [
  'character.json',
  'worldbook.json',
  'week-schedule.json',
  'materials/',
] as const

/**
 * 启动日志用的一行摘要（**把实际生效值打出来**，不要只说"用了默认值"）。
 *
 * 为什么值得单独一个函数：NAS 上排查"数据到底写哪了"全靠这一行。
 */
export function describeCompanionPaths(paths: CompanionPaths): string {
  const parts = [
    `home=${paths.home}（来源 ${paths.source}）`,
    `data=${paths.data}`,
    `persona=${paths.persona}`,
    `config=${paths.config}`,
    `db=${paths.db}`,
  ]
  return `[companion:paths] ${parts.join(' · ')}`
}
