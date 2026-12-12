/**
 * 网页搜索配置（2026-11-09）。
 *
 * ## 为什么插件自己实现
 *
 * 宿主有搜索工具，但用户要的是「在插件里填一个地方，兼容大部分搜索渠道」——
 * 他可能在 NAS 上跑，想用自己的 Tavily key、自己的 SearXNG、或者干脆用
 * 免费的 DuckDuckGo。这些选择该由他定，而不是由宿主的默认配置决定。
 *
 * ## 渠道选择
 *
 * ```
 * duckduckgo  免费、无 key、开箱即用     ← 默认
 * tavily      AI 搜索专用，有免费额度
 * exa         语义搜索，质量高
 * serper      Google 结果，便宜
 * searxng     自建，完全隐私
 * ```
 *
 * 前四个是有公开 API 的服务，第五个要用户自己部署。覆盖了绝大多数场景。
 *
 * ## 为什么默认 DeepSeek（2026-11-09）
 *
 * 一路改过三次，各有原因：
 * ```
 * DuckDuckGo  最早。理由是"不需要配置"，但国内连不上 —— 假的友好
 * Bing        第二次。国内直连可用，但靠抓 HTML，对方改版就失效
 * DeepSeek    现在。正式 API，国内直连，而且 key 能从宿主凭据里自动读到
 * ```
 *
 * 关键在最后一点：用户在 DSH 里已经配了 `DEEPSEEK_API_KEY`，
 * 插件直接复用（见 `host-credentials.ts`），他什么都不用填就能搜。
 * 这比"用 Bing 但要自己改解析"和"用 DDG 但连不上"都好。
 *
 * Bing 保留为**无 key 兜底** —— 万一宿主没配 DeepSeek key，Bing 还能用。
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { parsePublicProxy } from './public-web.ts'

/** 支持的渠道。 */
export const SEARCH_CHANNELS = ['bing', 'deepseek', 'duckduckgo', 'tavily', 'exa', 'serper', 'searxng'] as const
export type SearchChannel = (typeof SEARCH_CHANNELS)[number]

/** 每个渠道的说明（面板上显示）。 */
export const CHANNEL_META: Readonly<
  Record<
    SearchChannel,
    {
      readonly label: string
      /** 要不要 key。 */
      readonly needsKey: boolean
      /** 要不要自建地址。 */
      readonly needsBaseUrl: boolean
      readonly hint: string
      /** 申请地址（有的话）。 */
      readonly signup?: string
    }
  >
> = {
  bing: {
    label: 'Bing（免费，无需密钥）',
    needsKey: false,
    needsBaseUrl: false,
    hint: '国内直连可用，中文结果质量不错。默认渠道。',
  },
  deepseek: {
    label: 'DeepSeek 搜索（用你自己的 API 密钥）',
    needsKey: true,
    needsBaseUrl: false,
    hint: 'DeepSeek 官方的搜索工具，国内直连。密钥和聊天用同一个即可。',
    signup: 'https://platform.deepseek.com/api_keys',
  },
  duckduckgo: {
    label: 'DuckDuckGo（免费，无需密钥）',
    needsKey: false,
    needsBaseUrl: false,
    hint: '开箱即用，但国内多数网络连不上 —— 能用 Bing 就别选这个。',
  },
  tavily: {
    label: 'Tavily（AI 搜索专用，有免费额度）',
    needsKey: true,
    needsBaseUrl: false,
    hint: '专为 LLM 设计，返回结果是提炼过的摘要，比原始网页链接好用。',
    signup: 'https://tavily.com',
  },
  exa: {
    label: 'Exa（语义搜索）',
    needsKey: true,
    needsBaseUrl: false,
    hint: '按语义找页面而不是按关键词，适合"找一个讲某概念的好文章"。',
    signup: 'https://exa.ai',
  },
  serper: {
    label: 'Serper（Google 结果）',
    needsKey: true,
    needsBaseUrl: false,
    hint: '便宜的 Google 搜索代理，覆盖广。',
    signup: 'https://serper.dev',
  },
  searxng: {
    label: 'SearXNG（自建，完全隐私）',
    needsKey: false,
    needsBaseUrl: true,
    hint: '要自己部署一个实例。数据不出你自己的机器。',
    signup: 'https://docs.searxng.org',
  },
}

/** 搜索配置。 */
export interface SearchConfig {
  /** 是否启用。关掉她就没有搜索工具。 */
  readonly enabled: boolean
  /** 用哪个渠道。 */
  readonly channel: SearchChannel
  /** 密钥（duckduckgo / searxng 不需要）。 */
  readonly apiKey: string
  /** 自建地址（只有 searxng 用）。 */
  readonly baseUrl: string
  /** 一次返回几条。 */
  readonly maxResults: number
  /** 单次请求超时（毫秒）。 */
  readonly timeoutMs: number
  readonly webReadEnabled?: boolean
  readonly onlineStudyEnabled?: boolean
  readonly webProxy?: string
}

/** 默认：DuckDuckGo，开箱即用。 */
export const DEFAULT_SEARCH_CONFIG: SearchConfig = {
  enabled: true,
  channel: 'deepseek',
  apiKey: '',
  baseUrl: '',
  maxResults: 6,
  timeoutMs: 15_000,
  webReadEnabled: true,
  onlineStudyEnabled: true,
  webProxy: '',
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/** 宽松校验：坏值退化到预设，不抛错。 */
export function normalizeSearchConfig(value: unknown): SearchConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...DEFAULT_SEARCH_CONFIG }
  }
  const record = value as Record<string, unknown>

  const channel =
    typeof record['channel'] === 'string' && (SEARCH_CHANNELS as readonly string[]).includes(record['channel'])
      ? (record['channel'] as SearchChannel)
      : DEFAULT_SEARCH_CONFIG.channel

  return {
    enabled: record['enabled'] !== false,
    channel,
    apiKey: typeof record['apiKey'] === 'string' ? record['apiKey'].trim() : '',
    baseUrl:
      typeof record['baseUrl'] === 'string' ? record['baseUrl'].trim().replace(/\/+$/, '') : '',
    maxResults: clampInt(record['maxResults'], DEFAULT_SEARCH_CONFIG.maxResults, 1, 20),
    timeoutMs: clampInt(record['timeoutMs'], DEFAULT_SEARCH_CONFIG.timeoutMs, 3_000, 60_000),
    webReadEnabled: record['webReadEnabled'] !== false,
    onlineStudyEnabled: record['onlineStudyEnabled'] !== false,
    webProxy: typeof record['webProxy'] === 'string' ? record['webProxy'].trim() : '',
  }
}

/**
 * 检查配置是否真的能搜。
 *
 * 返回 `undefined` 表示可用；返回字符串是缺口说明（面板上直接显示）。
 */
export function missingFor(config: SearchConfig): string | undefined {
  const meta = CHANNEL_META[config.channel]
  if (meta.needsKey && config.apiKey.length === 0) {
    return `${meta.label}需要 API 密钥${meta.signup === undefined ? '' : `（去 ${meta.signup} 申请）`}`
  }
  if (meta.needsBaseUrl && config.baseUrl.length === 0) {
    return `${meta.label}需要填自建地址（例如 http://127.0.0.1:8080）`
  }
  return undefined
}

export interface SearchConfigStore {
  read(): SearchConfig
  write(value: unknown): SearchConfig
}

export function searchConfigForPanel(config: SearchConfig) {
  const { apiKey, webProxy, ...publicFields } = config
  return { ...publicFields, apiKeyConfigured: Boolean(apiKey), webProxyConfigured: Boolean(webProxy) }
}

export function createSearchConfigStore(dataDir: string): SearchConfigStore {
  const file = join(dataDir, 'search-config.json')

  const read = (): SearchConfig => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return { ...DEFAULT_SEARCH_CONFIG }
    }
    try {
      return normalizeSearchConfig(JSON.parse(text) as unknown)
    } catch {
      return { ...DEFAULT_SEARCH_CONFIG }
    }
  }

  return {
    read,
    write(value) {
      const previous = read()
      const input = typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown> : {}
      const merged = normalizeSearchConfig({ ...previous, ...input })
      const apiKey = input['apiKey'] === undefined && previous.channel !== merged.channel ? '' : merged.apiKey
      const config = { ...merged, apiKey }
      if ((config.webProxy ?? '').length > 2_048) throw new Error('代理地址过长')
      parsePublicProxy(config.webProxy ?? '')
      const temp = `${file}.${randomUUID()}.tmp`
      /**
       * 0600：这个文件里有 API 密钥。
       *
       * 密钥只用于搜索，泄露的后果是别人花你的额度 —— 不是灾难性的，
       * 但也没理由让它可读。
       */
      writeFileSync(temp, JSON.stringify(config, null, 2) + '\n', {
        encoding: 'utf8',
        mode: 0o600,
        flag: 'wx',
      })
      try {
        renameSync(temp, file)
      } catch (error) {
        try { unlinkSync(temp) } catch { /* 保留原始错误 */ }
        throw error
      }
      return config
    },
  }
}

/** 一条搜索结果。 */
export interface SearchHit {
  readonly title: string
  readonly url: string
  /** 摘要（可能为空 —— 有些渠道不给）。 */
  readonly snippet: string
}
