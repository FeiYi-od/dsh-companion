/**
 * 向量检索配置（2026-11-09）。
 *
 * ## 只走 Ollama
 *
 * 第一版设计了「远程 bge-m3 API 优先 + 本地兜底」两条路，但用户拍板：
 * 「bge-m3 都预设好，只走 Ollama 减少工作量」。
 *
 * 这个决定是对的 —— Ollama 一条路就能覆盖「本地、不外传、零额外体积」，
 * 而远程 API 那条要处理密钥管理、额度、限流、协议差异，收益只有"省点 CPU"。
 * NAS 上算几万段短文本的向量是分钟级的事，不值得为它加一层。
 *
 * 所以配置只有三个字段，且两个有预设值：用户什么都不用填就能跑。
 *
 * ## 为什么预设 bge-m3
 *
 * 1024 维、支持 8192 上下文、中英混排质量好，而且 Ollama 官方库里有。
 * 用户只要跑 `ollama pull bge-m3` 就能用，不需要理解 embedding 是什么。
 */

import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'

/** 预设：bge-m3。 */
export const DEFAULT_VECTOR_MODEL = 'bge-m3'
/** 预设：Ollama 标准端口。 */
export const DEFAULT_VECTOR_BASE_URL = 'http://127.0.0.1:11434'

/** 向量配置。 */
export interface VectorConfig {
  /** 是否启用向量检索。关掉就退回纯关键词。 */
  readonly enabled: boolean
  /** Ollama 服务地址。 */
  readonly baseUrl: string
  /** 模型名。 */
  readonly model: string
  /** 单次请求超时（毫秒）。 */
  readonly timeoutMs: number
}

/** 开箱即用的默认值：用户什么都不填就能跑（前提是 `ollama pull bge-m3`）。 */
export const DEFAULT_VECTOR_CONFIG: VectorConfig = {
  enabled: true,
  baseUrl: DEFAULT_VECTOR_BASE_URL,
  model: DEFAULT_VECTOR_MODEL,
  timeoutMs: 30_000,
}

const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, Math.round(value)))
}

/**
 * 宽松校验：坏值退化到预设，不抛错。
 *
 * 和 `model-routes.ts` 的严格校验不同 —— 那份配置一旦写坏会让调用路由
 * 静默失效，属于"必须报错"；这份只是检索质量，配错最多是退回关键词，
 * 没必要让整个设置页红掉。
 */
export function normalizeVectorConfig(value: unknown): VectorConfig {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ...DEFAULT_VECTOR_CONFIG }
  }
  const record = value as Record<string, unknown>

  const baseUrl =
    typeof record['baseUrl'] === 'string' && record['baseUrl'].trim().length > 0
      ? record['baseUrl'].trim().replace(/\/+$/, '')
      : DEFAULT_VECTOR_BASE_URL

  const model =
    typeof record['model'] === 'string' && record['model'].trim().length > 0
      ? record['model'].trim()
      : DEFAULT_VECTOR_MODEL

  return {
    /* 缺省当启用：用户没表态时，"能跑就跑"比"默认关着"更符合预期 */
    enabled: record['enabled'] !== false,
    baseUrl,
    model,
    timeoutMs: clampInt(record['timeoutMs'], DEFAULT_VECTOR_CONFIG.timeoutMs, 3_000, 180_000),
  }
}

export interface VectorConfigStore {
  read(): VectorConfig
  write(value: unknown): VectorConfig
}

/** 配置文件在插件数据目录，与 `model-routes.json` 并列。 */
export function createVectorConfigStore(dataDir: string): VectorConfigStore {
  const file = join(dataDir, 'vector-config.json')

  const read = (): VectorConfig => {
    let text: string
    try {
      text = readFileSync(file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ...DEFAULT_VECTOR_CONFIG }
      return { ...DEFAULT_VECTOR_CONFIG }
    }
    try {
      return normalizeVectorConfig(JSON.parse(text) as unknown)
    } catch {
      /* 文件坏了不是致命错误 —— 退回预设，用户还能在面板上重存一次 */
      return { ...DEFAULT_VECTOR_CONFIG }
    }
  }

  return {
    read,
    write(value) {
      const config = normalizeVectorConfig(value)
      const temp = `${file}.${randomUUID()}.tmp`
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
