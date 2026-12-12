/**
 * 向量检索的提供方抽象（2026-11-09）。
 *
 * ## 为什么需要抽象
 *
 * 用户要求「两条都做：本地兜底 + API 优先」。这意味着检索层不能绑死
 * 某一个实现 —— 它只该问"给我这几段文本的向量"，至于是远程 API 算的、
 * 还是本地模型算的，与调用方无关。
 *
 * ## 优先级（高到低）
 *
 * ```
 * 1. remote:bge-m3     用户配了免费的 BAAI/bge-m3 API → 主力
 * 2. local:ollama      部署机上跑着 Ollama → 用它的 /api/embeddings
 * 3. local:onnx        装了 onnxruntime + bge-base-zh-v1.5 权重 → 完全离线
 * 4. none              都没有 → 退回纯关键词检索（功能降级但不崩）
 * ```
 *
 * **第 4 档是刻意保留的**。这个插件在 NAS 上跑，用户可能既没配 API
 * 也没装 Ollama —— 那时候检索质量会掉，但「查得到东西」这件事不能没了。
 * 这是全项目一贯的「降级不吞功能」。
 *
 * ## 为什么维度要对齐
 *
 * bge-m3 是 1024 维，bge-base-zh-v1.5 是 768 维。两者**不能混用** ——
 * 一旦切换提供方，之前算好的向量必须全部作废重算。
 * 所以每条向量都带 `providerId`，比对时不一致就视为"没有向量"。
 */

/** 一次向量化的结果。 */
export interface EmbeddingVector {
  /** 向量本身。 */
  readonly values: Float32Array
  /** 算它的提供方（`remote:bge-m3` / `local:ollama:bge-m3` / …）。 */
  readonly providerId: string
}

/** 向量提供方。 */
export interface EmbeddingProvider {
  /** 唯一标识，同时也是 `EmbeddingVector.providerId` 的取值。 */
  readonly id: string
  /** 给人看的名字。 */
  readonly label: string
  /** 是远程还是本地。 */
  readonly kind: 'remote' | 'local'
  /** 向量维度。 */
  readonly dimensions: number
  /** 把若干段文本变成向量。实现方必须保证返回顺序与入参一致。 */
  embed(texts: readonly string[]): Promise<readonly EmbeddingVector[]>
}

/** 探活结果。 */
export interface ProviderProbe {
  readonly ok: boolean
  /** 维度（探活成功时给出，用来校验和配置是否一致）。 */
  readonly dimensions?: number
  readonly reason?: string
}

/** 远程 API 的配置（bge-m3）。 */
export interface RemoteEmbeddingConfig {
  /** OpenAI 兼容的根地址，如 `https://api.siliconflow.cn/v1`。 */
  readonly baseUrl: string
  /** 模型名，如 `BAAI/bge-m3`。 */
  readonly model: string
  /** 密钥。 */
  readonly apiKey?: string
  /** 单次请求超时（毫秒），默认 20000。 */
  readonly timeoutMs?: number
  /** 一批最多几段（有些服务限制 batch size）。默认 16。 */
  readonly batchSize?: number
}

/** 本地 Ollama 的配置。 */
export interface OllamaEmbeddingConfig {
  /** 默认为 `http://127.0.0.1:11434`。 */
  readonly baseUrl?: string
  /** 模型名，如 `bge-m3` 或 `nomic-embed-text`。 */
  readonly model: string
  readonly timeoutMs?: number
}

/** 默认值。 */
export const DEFAULT_REMOTE_TIMEOUT_MS = 20_000
export const DEFAULT_REMOTE_BATCH = 16
export const DEFAULT_OLLAMA_BASE_URL = 'http://127.0.0.1:11434'

/** 余弦相似度。两个向量维度必须一致，否则返回 0（视为无关）。 */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length === 0 || a.length !== b.length) return 0
  let dot = 0
  let na = 0
  let nb = 0
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i] ?? 0
    const y = b[i] ?? 0
    dot += x * y
    na += x * x
    nb += y * y
  }
  if (na === 0 || nb === 0) return 0
  return dot / (Math.sqrt(na) * Math.sqrt(nb))
}

/**
 * 把 float 数组归一化成 `Float32Array`。
 *
 * 有些服务返回的向量已经归一化，有些没有 —— 归一化之后余弦相似度
 * 可以直接用点积算，也避免了长文本向量模长差异导致的分数漂移。
 */
export function normalizeVector(values: readonly number[]): Float32Array {
  const out = new Float32Array(values.length)
  let sum = 0
  for (const value of values) sum += value * value
  if (sum === 0) return out
  const norm = Math.sqrt(sum)
  for (const [i, value] of values.entries()) out[i] = value / norm
  return out
}

/**
 * 解析配置，按优先级挑一个能用的提供方。
 *
 * 这个函数**不自己构造实现** —— 由调用方把候选传进来，它只按优先级
 * 逐个探活，返回第一个可用的。这样测试时可以塞假的提供方进来。
 */
export async function pickProvider(
  candidates: readonly { readonly provider: EmbeddingProvider; readonly priority: number }[],
  log?: (message: string) => void,
): Promise<{ readonly provider?: EmbeddingProvider; readonly tried: readonly string[] }> {
  const sorted = [...candidates].sort((a, b) => a.priority - b.priority)
  const tried: string[] = []
  for (const { provider } of sorted) {
    tried.push(provider.id)
    try {
      /* 只探一次很短的文本，确认它真的能算 */
      const result = await provider.embed(['探活'])
      const first = result[0]
      if (first !== undefined && first.values.length === provider.dimensions) {
        log?.(`向量提供方已选定：${provider.label}`)
        return { provider, tried }
      }
      log?.(`向量提供方 ${provider.label} 返回的维度不对，跳过`)
    } catch (error: unknown) {
      log?.(`向量提供方 ${provider.label} 不可用：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { tried }
}
