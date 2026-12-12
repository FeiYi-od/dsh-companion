/**
 * bge-m3 的远程实现（2026-11-09）。
 *
 * 用户要求「增加一个提示提示用户去获取一个免费的 BAAI/bge-m3 模型的 API
 * 供调用（这个如果设置了就把这个当主力）」。
 *
 * ## 为什么优先远程
 *
 * bge-m3 是 1024 维、支持 8192 上下文的多语言模型，检索质量明显好于
 * bge-base-zh-v1.5（768 维）。而且它不占部署机的内存和 CPU ——
 * 在 NAS 上跑本地模型是要吃资源的，能省则省。
 *
 * ## 协议
 *
 * 只实现 OpenAI 兼容的 `/v1/embeddings`。这是事实标准：
 * 硅基流动、阿里云百炼、DeepSeek、vLLM、xinference、one-api 全都支持。
 *
 * 不做多协议适配 —— 那是宿主 adapter 的事，而插件的定位是
 * 「宿主填得进去的就不自己实现」。
 *
 * ## 批处理
 *
 * 一次请求带多段文本，但**不能无脑全塞**：有些服务限制单次 batch size，
 * 也有 token 总量上限。所以按 `batchSize`（默认 16）分批，
 * 且每批总字符数超过 30000 就提前截断（bge-m3 虽然支持 8192 token，
 * 但我们的段本身很短，不需要那么多）。
 */

import {
  DEFAULT_REMOTE_BATCH,
  DEFAULT_REMOTE_TIMEOUT_MS,
  type EmbeddingProvider,
  type EmbeddingVector,
  type ProviderProbe,
  type RemoteEmbeddingConfig,
  normalizeVector,
} from './embedding-provider.ts'

/** bge-m3 的维度。 */
export const BGE_M3_DIMENSIONS = 1024

/** 单批最多字符数 —— 超过就提前切断，避免被服务端拒。 */
const MAX_BATCH_CHARS = 30_000

/** 规范化 baseUrl：去尾斜杠。 */
function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, '')
}

/**
 * 建一个远程 bge-m3 提供方。
 *
 * 不在这里探活 —— `pickProvider` 会自己做。这里只负责"给我文本、我算向量"。
 */
export function createRemoteBgeM3(config: RemoteEmbeddingConfig): EmbeddingProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const timeoutMs = config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const batchSize = Math.max(1, config.batchSize ?? DEFAULT_REMOTE_BATCH)

  const requestBatch = async (texts: readonly string[]): Promise<readonly Float32Array[]> => {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort(new Error(`向量请求超时（${String(timeoutMs)}ms）`))
    }, timeoutMs)

    try {
      const headers: Record<string, string> = { 'content-type': 'application/json' }
      if (typeof config.apiKey === 'string' && config.apiKey.trim().length > 0) {
        headers['authorization'] = `Bearer ${config.apiKey.trim()}`
      }

      const response = await fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ model: config.model, input: texts }),
        signal: controller.signal,
      })

      if (!response.ok) {
        const detail = await response.text().catch(() => '')
        throw new Error(
          `向量端点返回 ${String(response.status)}${detail.length > 0 ? `：${detail.slice(0, 160)}` : ''}`,
        )
      }

      const payload = (await response.json()) as unknown
      return parseEmbeddingResponse(payload, texts.length)
    } finally {
      clearTimeout(timer)
    }
  }

  return {
    id: 'remote:bge-m3',
    label: `远程 bge-m3（${config.model}）`,
    kind: 'remote',
    dimensions: BGE_M3_DIMENSIONS,
    async embed(texts: readonly string[]): Promise<readonly EmbeddingVector[]> {
      if (texts.length === 0) return []

      /*
       * 分批：既受 batchSize 限制，也受单批字符数限制。
       * 两批之间不并发 —— 免费额度通常有 QPS 限制，串行更稳。
       */
      const batches: string[][] = []
      let current: string[] = []
      let currentChars = 0
      for (const text of texts) {
        const size = text.length
        if (current.length >= batchSize || (current.length > 0 && currentChars + size > MAX_BATCH_CHARS)) {
          batches.push(current)
          current = []
          currentChars = 0
        }
        current.push(text)
        currentChars += size
      }
      if (current.length > 0) batches.push(current)

      const vectors: Float32Array[] = []
      for (const batch of batches) {
        const got = await requestBatch(batch)
        vectors.push(...got)
      }

      return vectors.map((values) => ({ values, providerId: 'remote:bge-m3' }))
    },
  }
}

/**
 * 解析 OpenAI 兼容的 embeddings 响应。
 *
 * 容忍两种形状：
 * ```
 * { data: [{ embedding: [...] }, ...] }        OpenAI 标准
 * { embeddings: [[...], ...] }                 少数自建服务的简化版
 * ```
 * 数量对不上就报错 —— 静默对齐错位比直接失败更糟（会把 A 的向量贴到 B 上）。
 */
function parseEmbeddingResponse(payload: unknown, expected: number): readonly Float32Array[] {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('向量响应不是对象')
  }
  const record = payload as Record<string, unknown>

  const fromData = (): readonly Float32Array[] | undefined => {
    const data = record['data']
    if (!Array.isArray(data)) return undefined
    const out: Float32Array[] = []
    for (const item of data) {
      if (typeof item !== 'object' || item === null) return undefined
      const embedding = (item as Record<string, unknown>)['embedding']
      if (!Array.isArray(embedding)) return undefined
      const numbers = embedding.filter((n): n is number => typeof n === 'number')
      if (numbers.length !== embedding.length) return undefined
      out.push(normalizeVector(numbers))
    }
    return out
  }

  const fromFlat = (): readonly Float32Array[] | undefined => {
    const raw = record['embeddings']
    if (!Array.isArray(raw)) return undefined
    const out: Float32Array[] = []
    for (const item of raw) {
      if (!Array.isArray(item)) return undefined
      const numbers = item.filter((n): n is number => typeof n === 'number')
      if (numbers.length !== item.length) return undefined
      out.push(normalizeVector(numbers))
    }
    return out
  }

  const vectors = fromData() ?? fromFlat()
  if (vectors === undefined) throw new Error('向量响应里找不到 embedding 字段')
  if (vectors.length !== expected) {
    throw new Error(`向量数量对不上：期望 ${String(expected)}，实际 ${String(vectors.length)}`)
  }
  return vectors
}

/**
 * 探活：只发一段很短的文本，看它回不回、维度对不对。
 *
 * 面板上的「测试」按钮用它。
 */
export async function probeRemoteEmbedding(
  config: RemoteEmbeddingConfig,
): Promise<ProviderProbe> {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (baseUrl.length === 0) return { ok: false, reason: '没填端点地址' }
  if (typeof config.model !== 'string' || config.model.trim().length === 0) {
    return { ok: false, reason: '没填模型名' }
  }

  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    return { ok: false, reason: `地址格式不对：${baseUrl}` }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: `只支持 http/https：${baseUrl}` }
  }

  const timeoutMs = config.timeoutMs ?? DEFAULT_REMOTE_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, timeoutMs)
  try {
    const provider = createRemoteBgeM3({ ...config, baseUrl, timeoutMs })
    const result = await provider.embed(['测试'])
    const first = result[0]
    if (first === undefined) return { ok: false, reason: '没有返回向量' }
    return { ok: true, dimensions: first.values.length }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const reason = /abort|timeout/i.test(message)
      ? `连不上 ${baseUrl}（超时）`
      : /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)
        ? `连不上 ${baseUrl} —— 地址填对了吗？`
        : message.slice(0, 160)
    return { ok: false, reason }
  } finally {
    clearTimeout(timer)
  }
}
