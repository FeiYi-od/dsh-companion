/**
 * 用户按功能配置宿主 provider/model；只有自定义端点可以另存 API 密钥。
 *
 * ## 2026-11-09 扩展：对齐 DSH 的「快速配置」形态
 *
 * 原来只有 `{ provider, model }` 一对。现在一条路由带完整策略：
 * ```
 * provider / model        主模型
 * fallbacks[]             备用模型链（按顺序尝试）
 * maxAttempts             最大尝试次数（含首次），默认 5
 * timeoutMs               单次请求超时，默认 15 秒
 * maxTokens               单次 Token 上限，0 = 不限制
 * ```
 *
 * ## 为什么默认 5 次
 *
 * 和 DSH 自己的 `retry-policy` 默认值对齐（`maxRetries = 5`）。
 * 少于 5 次会在网络抖动时误换模型；多于 5 次让用户等太久 ——
 * 一次 15 秒超时，5 次就是 75 秒，那已经是耐心的上限。
 *
 * ## 「换模型」为什么能做
 *
 * `extractMemoryQuotes` 里的 `stream({ provider, model, ... })` 的 options
 * 是**插件自己构造的**，不是宿主 agent loop 的 deep-frozen 请求 ——
 * 所以改 provider/model 完全合法。这是唯一能改的地方：
 * loop 请求一旦构建就冻结，waterfall 里改会抛错。
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { normalizeCustomBaseUrl } from './model-custom.ts'

/**
 * 用途。
 *
 * 对齐 DSH 的三类（快速响应 / 复杂推理 / 创作），但**按插件的实际用途分**：
 * ```
 * chat       她跟你说话 —— 要快、要像人
 * memory     记忆提取与巩固 —— 要准、要稳定的 JSON
 * writing    日记等独立的长文写作
 * life       旧版日记配置，保留兼容
 * proactive  主动说话 —— 要像人、要克制
 * vision     看用户发来的图片 —— 只处理图像，不参与文字聊天
 * video      视频字幕、文案、关键帧和封面
 * ```
 * 加 `default` 是为了让用户只配一次就能覆盖没单独配的用途。
 *
 * 图片、视频和写作路由只能由各自的功能选用。
 */
export const MODEL_TASKS = ['chat', 'memory', 'life', 'proactive', 'vision', 'visionDetail', 'video', 'writing', 'review', 'repair', 'schedule'] as const
export type ModelTask = (typeof MODEL_TASKS)[number]

/** 一条 provider/model 对。 */
export interface ModelRoute {
  readonly provider: string
  readonly model: string
}

/**
 * 自定义端点的伪 provider 名。
 *
 * **默认永远不用** —— 面板主下拉列出 DSH 目录里的全部模型（包括宿主已支持的
 * 本地 Ollama），能选的一律从那里选。只有当用户点「+ 自定义端点」时，
 * `provider` 才存这个值，调用时走 `callCustomEndpoint()` 而不是 `ctx.llm.stream()`。
 */
export const CUSTOM_PROVIDER = 'custom-openai'

/** 自定义端点需要的字段名集合（校验用）。 */
export const CUSTOM_ONLY_FIELDS = ['baseUrl', 'apiKey'] as const

/**
 * 一条带完整策略的路由。
 *
 * `vision` 路由指向的模型必须能接收 `image_url` 内容段：要么是宿主目录里
 * 已支持的视觉模型，要么是用户自己填的 OpenAI 兼容端点。普通文字模型
 * 不会因为配在 `vision` 下就自动获得看图能力，也不会被拿去顶替聊天。
 */
export interface ModelRoutePolicy extends ModelRoute {
  /** 自定义端点地址（仅 `provider === CUSTOM_PROVIDER` 时有意义）。 */
  readonly baseUrl?: string
  /**
   * 自定义端点的密钥（仅 `provider === CUSTOM_PROVIDER` 时有意义）。
   *
   * 存进 `model-routes.json`（0600）。宿主目录里的 provider **不需要**这个 ——
   * 它们的密钥由宿主管理。这里存在是因为自定义端点没人替它管。
   */
  readonly apiKey?: string
  /** 备用模型链，按数组顺序尝试。空 = 不换。 */
  readonly fallbacks?: readonly ModelRoute[]
  /**
   * 最大尝试次数（含首次）。
   *
   * 用满次数仍失败才换下一个模型。默认 5，范围 1-20。
   */
  readonly maxAttempts?: number
  /** 单次请求超时（毫秒）。默认 15000，范围 1000-120000。 */
  readonly timeoutMs?: number
  /** 单次 Token 上限。0 = 不限制（默认 0）。范围 0-128000。 */
  readonly maxTokens?: number
}

export type ModelRoutes = Partial<Record<ModelTask | 'default', ModelRoutePolicy>>

const ROUTE_KEYS = [...MODEL_TASKS, 'default'] as const
type ModelRouteKey = (typeof ROUTE_KEYS)[number]

/**
 * `selectDefault()` 的隐式回退链。
 *
 * 这些用途沿用历史回退顺序。写作和识图使用独立路由。
 */
const DEFAULT_FALLBACK_TASKS: readonly ModelTask[] = ['chat', 'memory', 'life', 'proactive']
type PanelModelRoute = Omit<ModelRoutePolicy, 'apiKey'> & { readonly apiKeyConfigured?: boolean }

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/** 浏览器能编辑路由，但读取与保存响应均不回传已存储的密钥。 */
export function modelRoutesForPanel(value: unknown): Partial<Record<ModelRouteKey, PanelModelRoute>> {
  const routes = recordOf(value)
  const result: Partial<Record<ModelRouteKey, PanelModelRoute>> = {}
  for (const key of ROUTE_KEYS) {
    const route = recordOf(routes?.[key])
    if (route === undefined || typeof route.provider !== 'string' || typeof route.model !== 'string') continue
    result[key] = {
      provider: route.provider,
      model: route.model,
      ...(typeof route.maxAttempts === 'number' ? { maxAttempts: route.maxAttempts } : {}),
      ...(typeof route.timeoutMs === 'number' ? { timeoutMs: route.timeoutMs } : {}),
      ...(typeof route.maxTokens === 'number' ? { maxTokens: route.maxTokens } : {}),
      ...(route.provider === CUSTOM_PROVIDER && typeof route.baseUrl === 'string' ? { baseUrl: route.baseUrl } : {}),
      ...(route.provider === CUSTOM_PROVIDER && typeof route.apiKey === 'string' && route.apiKey.trim() !== ''
        ? { apiKeyConfigured: true } : {}),
      ...(Array.isArray(route.fallbacks) ? {
        fallbacks: route.fallbacks.flatMap((value) => {
          const fallback = recordOf(value)
          return typeof fallback?.provider === 'string' && typeof fallback.model === 'string'
            ? [{ provider: fallback.provider, model: fallback.model }]
            : []
        }),
      } : {}),
    }
  }
  return result
}

/** 密钥只能用于原任务的原地址，不能随换址传给新的端点。 */
export function savedCustomModelKey(stored: unknown, key: unknown, baseUrl: unknown): string | undefined {
  if (!ROUTE_KEYS.some((candidate) => candidate === key)) return undefined
  const saved = recordOf(recordOf(stored)?.[key as ModelRouteKey])
  const normalized = normalizeCustomBaseUrl(baseUrl)
  if (saved?.provider !== CUSTOM_PROVIDER || normalized === '' || normalizeCustomBaseUrl(saved.baseUrl) !== normalized) return undefined
  return typeof saved.apiKey === 'string' && saved.apiKey.trim() !== '' ? saved.apiKey.trim() : undefined
}

/** 省略 apiKey 保留同一端点的密钥，提交空字符串清除密钥。 */
export function preparePanelModelRoutes(value: unknown, stored: unknown): unknown {
  const routes = recordOf(value)
  if (routes === undefined) return value
  const next = { ...routes }
  for (const key of ROUTE_KEYS) {
    const route = recordOf(routes[key])
    if (route?.provider !== CUSTOM_PROVIDER || Object.hasOwn(route, 'apiKey')) continue
    const apiKey = savedCustomModelKey(stored, key, route.baseUrl)
    if (apiKey !== undefined) next[key] = { ...route, apiKey }
  }
  return next
}

/* ── 默认值（和 DSH 对齐） ──────────────────────────────────────────────── */

export const DEFAULT_MAX_ATTEMPTS = 5
export const DEFAULT_CALL_TIMEOUT_MS = 15_000
export const DEFAULT_MAX_TOKENS = 0
export const MAX_FALLBACKS = 8

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 校验一条 provider/model 对。 */
function validatePair(value: unknown, label: string): ModelRoute {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(`${label} 必须是对象`)
  const fields = value as Record<string, unknown>
  if (typeof fields.provider !== 'string' || typeof fields.model !== 'string') {
    throw new Error(`${label} 需要服务商和模型`)
  }
  const provider = fields.provider.trim()
  const model = fields.model.trim()
  if (!provider || !model) throw new Error(`${label} 的服务商和模型须同时填写`)
  if (provider.length > 120 || model.length > 200 || /[\x00-\x1f\x7f]/u.test(provider + model)) {
    throw new Error(`${label} 的服务商或模型过长/含控制字符`)
  }
  return { provider, model }
}

/** 空值表示继承宿主选择；只接受完整 provider/model 对，避免半配置误路由。 */
export function validateModelRoutes(value: unknown): ModelRoutes {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error('模型配置必须是对象')
  const record = value as Record<string, unknown>

  /*
   * `configured` 是宿主 `modelsGet` 塞进来的元数据（它和路由混在同一层，
   * 为了区分「没配置过」和「配置成空对象」）。
   *
   * 面板已经在加载时剔掉它了，这里再放行一次是因为：
   * 万一将来宿主契约又加一个元数据键，整个保存流程不该因此崩掉。
   * 未知的**功能名**仍然报错 —— 那是真填错了。
   */
  const METADATA_KEYS = new Set<string>(['configured', 'reason'])
  const allowedKeys = new Set<string>([...MODEL_TASKS, 'default'])
  for (const key of Object.keys(record)) {
    if (allowedKeys.has(key) || METADATA_KEYS.has(key)) continue
    throw new Error('未知功能：' + key)
  }

  const routes: ModelRoutes = {}
  const ALLOWED_FIELDS = new Set([
    'provider',
    'model',
    'fallbacks',
    'maxAttempts',
    'timeoutMs',
    'maxTokens',
    'baseUrl',
    'apiKey',
  ])

  /*
   * 只遍历**功能键**，不遍历 record 的所有键 ——
   * 否则 `configured: true` 这种元数据会走进下面的「必须是对象」校验，
   * 报成 `configured 配置无效`（同一条路上踩过两次）。
   */
  for (const key of [...MODEL_TASKS, 'default'] as (ModelTask | 'default')[]) {
    const entry = record[key]
    if (entry === undefined || entry === null) continue
    if (typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`${key} 配置无效`)

    const fields = entry as Record<string, unknown>
    for (const field of Object.keys(fields)) {
      if (!ALLOWED_FIELDS.has(field)) throw new Error(`${key} 包含未知字段：${field}`)
    }

    /* 全空的条目视作「不配置」，不报错 */
    const providerEmpty = typeof fields.provider !== 'string' || fields.provider.trim() === ''
    const modelEmpty = typeof fields.model !== 'string' || fields.model.trim() === ''
    if (providerEmpty && modelEmpty) continue

    const primary = validatePair({ provider: fields.provider, model: fields.model }, key)

    /*
     * `baseUrl` / `apiKey` **只对自定义端点有意义**（2026-11-09 修）。
     *
     * 原来这两个字段只在 `ALLOWED_FIELDS` 里放行、从不校验用途 ——
     * 于是 `{ provider: 'deepseek-official', apiKey: 'sk-...' }` 也能存进
     * `model-routes.json`。后果有两层：
     *
     *   ① 用户以为密钥交给了某个官方 provider，实际上插件自己存了一份明文
     *      （文件是 0600，但它**本来不该存在**）；
     *   ② 面板回显配置时会把密钥带出来，等于把"宿主管的密钥"复制成
     *      "插件管的密钥"，两处不同步时排查极难。
     *
     * 规则：非 `custom-openai` 的 provider 带这两个字段直接报错，
     * 让人当场知道"这两个字段只给自定义端点用"，而不是静静存下去。
     */
    const hasCustomField = CUSTOM_ONLY_FIELDS.some((field) => {
      const value = fields[field]
      return typeof value === 'string' && value.trim().length > 0
    })
    if (hasCustomField && primary.provider !== CUSTOM_PROVIDER) {
      throw new Error(
        `${key}：${CUSTOM_ONLY_FIELDS.join(' / ')} 只对自定义端点（${CUSTOM_PROVIDER}）有效；` +
          `宿主目录里的 provider 由宿主管理密钥，不要在插件里再存一份`,
      )
    }

    /* 备用链：逐条校验，任一条坏了整条链作废（不带着半截链上线） */
    const rawFallbacks = fields.fallbacks
    let fallbacks: ModelRoute[] = []
    if (rawFallbacks !== undefined && rawFallbacks !== null) {
      if (!Array.isArray(rawFallbacks)) throw new Error(`${key}.fallbacks 必须是数组`)
      if (rawFallbacks.length > MAX_FALLBACKS) throw new Error(`${key}.fallbacks 最多 ${String(MAX_FALLBACKS)} 条`)
      fallbacks = rawFallbacks.map((item, index) => validatePair(item, `${key}.fallbacks[${String(index)}]`))
    }

    /* 去重：和主路由相同、或链内重复的备用没有意义 */
    fallbacks = fallbacks.filter(
      (route, index, all) =>
        !(route.provider === primary.provider && route.model === primary.model) &&
        all.findIndex((other) => other.provider === route.provider && other.model === route.model) === index,
    )

    routes[key] = {
      ...primary,
      ...(fallbacks.length === 0 ? {} : { fallbacks }),
      ...(typeof fields.baseUrl === 'string' && fields.baseUrl.trim().length > 0
        ? { baseUrl: fields.baseUrl.trim() }
        : {}),
      ...(typeof fields.apiKey === 'string' && fields.apiKey.trim().length > 0
        ? { apiKey: fields.apiKey.trim() }
        : {}),
      maxAttempts: clampInt(fields.maxAttempts, DEFAULT_MAX_ATTEMPTS, 1, 20),
      timeoutMs: clampInt(fields.timeoutMs, DEFAULT_CALL_TIMEOUT_MS, 1000, 120_000),
      maxTokens: clampInt(fields.maxTokens, DEFAULT_MAX_TOKENS, 0, 128_000),
    }
  }

  return routes
}

export interface ModelRouteStore {
  read(): ModelRoutes
  write(value: unknown): ModelRoutes
  /**
   * 取指定用途的路由。
   *
   * **每次调用都重新读文件**，不做缓存：视觉要在每张图片到达时读当前配置，
   * 用户改完保存后下一张图就生效。
   */
  select(task: ModelTask): ModelRoutePolicy | undefined
  /** 独立写作优先，已有日记继续使用旧版生活路由。 */
  selectWriting(): ModelRoutePolicy | undefined
  /**
   * 取默认路由。
   *
   * 优先返回显式配置的 `default`；否则退第一条已配置的**文字用途** ——
   * 用户只配了 `memory` 时，`chat` 也该有东西可用，不该整条链空着。
   *
   * 只配置视觉或写作时返回 `undefined`，让聊天继续使用宿主默认。
   */
  selectDefault(): ModelRoutePolicy | undefined
}

/** A configured video model and its own backups handle subtitles and captions.
 * Web pages and installations without a video route keep the existing text chain. */
export function watchSummaryRoutes(store: Pick<ModelRouteStore, 'select' | 'selectDefault'>, kind: 'video' | 'web') {
  const video = kind === 'video' ? store.select('video') : undefined
  if (video) return [video, ...(video.fallbacks ?? []).map(fallback => ({
    ...fallback, timeoutMs: video.timeoutMs ?? 20_000, maxTokens: video.maxTokens ?? 0,
  }))] as readonly ModelRoutePolicy[]
  const life = store.select('life')
  const routes: ModelRoutePolicy[] = []
  for (const policy of [life, store.select('chat'), life ? undefined : store.selectDefault()]) {
    if (!policy) continue
    for (const candidate of [policy, ...(policy.fallbacks ?? [])]) {
      if (!routes.some(r => r.provider === candidate.provider && r.model === candidate.model)) routes.push(candidate)
    }
  }
  return routes
}

/** 本地文件位于插件数据目录；配置损坏时抛错，避免用户选的模型静默失效。 */
export function createModelRouteStore(dataDir: string): ModelRouteStore {
  const file = join(dataDir, 'model-routes.json')

  const read = (): ModelRoutes => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
      throw error
    }
    return validateModelRoutes(JSON.parse(text) as unknown)
  }

  return {
    read,
    write(value) {
      const routes = validateModelRoutes(value)
      const temp = `${file}.${randomUUID()}.tmp`
      writeFileSync(temp, JSON.stringify(routes, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      try {
        renameSync(temp, file)
      } catch (error) {
        // rename 失败绝不能报成功；调用方可以查完磁盘再重试
        try { unlinkSync(temp) } catch { /* 保留原始错误 */ }
        throw error
      }
      return routes
    },
    select: (task) => read()[task],
    selectWriting: () => {
      const routes = read()
      const primary = routes.writing ?? routes.life
      if (primary === undefined) return undefined
      if (primary.fallbacks !== undefined && primary.fallbacks.length > 0) return primary
      const donor = routes.life?.fallbacks ?? routes.chat?.fallbacks ?? routes.proactive?.fallbacks
      if (donor === undefined || donor.length === 0) return primary
      const inherited = donor.filter(
        (fb) => fb.provider !== primary.provider || fb.model !== primary.model,
      )
      return inherited.length === 0 ? primary : { ...primary, fallbacks: inherited }
    },
    selectDefault: () => {
      const routes = read()
      const explicit = routes['default']
      if (explicit !== undefined) return explicit
      for (const task of DEFAULT_FALLBACK_TASKS) {
        const route = routes[task]
        if (route !== undefined) return route
      }
      return undefined
    },
  }
}
