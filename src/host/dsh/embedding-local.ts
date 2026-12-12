/**
 * 本地向量兜底（2026-11-09）。
 *
 * ## 为什么先做 Ollama 而不是直接内嵌 onnxruntime
 *
 * 用户要求「内嵌 BAAI/bge-base-zh-v1.5 到安装包里面」。这件事的代价是：
 * ```
 * onnxruntime-node    原生模块，40-90 MB，必须匹配目标机架构（x64/arm64）和 glibc
 * 模型权重             fp32 约 400 MB / int8 约 100 MB
 * ```
 * 插件现在是**零运行时依赖**、1.5 MB。真塞进去会变成 150 MB+，
 * 而且 NAS 的 Docker 如果是 arm64，x64 的 `.node` 直接加载失败 ——
 * 那不是"功能不可用"，是"插件装不上"。
 *
 * 所以本地这一层分两步走：
 * ```
 * 现在  local:ollama   部署机上已经有 Ollama 就用它算（零额外体积）
 * 之后  local:onnx     可选装配：检测到 onnxruntime + 权重才启用
 * ```
 * 两条都实现 `EmbeddingProvider` 接口，所以对上层完全一样 ——
 * 等 onnx 那条做完，接进来只是往候选列表里多塞一个。
 *
 * ## Ollama 的 embedding 接口
 *
 * 老接口 `POST /api/embeddings`：`{ model, prompt } → { embedding: [...] }`
 * 新接口 `POST /api/embed`：`{ model, input } → { embeddings: [[...]] }`
 *
 * 两个都试：先试新的（支持批量），失败退回旧的（一次一段）。
 * 这不是"猜"，是因为 Ollama 0.1.x 和 0.2+ 的接口不一样，
 * 而用户装的是哪个版本我们控制不了。
 */

import {
  DEFAULT_OLLAMA_BASE_URL,
  type EmbeddingProvider,
  type EmbeddingVector,
  type OllamaEmbeddingConfig,
  type ProviderProbe,
  normalizeVector,
} from './embedding-provider.ts'

/** Ollama 常见 embedding 模型的维度（用来在探活时校验）。 */
const KNOWN_DIMENSIONS: Readonly<Record<string, number>> = {
  'bge-m3': 1024,
  'bge-large': 1024,
  'nomic-embed-text': 768,
  'mxbai-embed-large': 1024,
  'all-minilm': 384,
}

/** 猜一个模型的维度；猜不到给 768（bge-base 的维度，最常见的默认）。 */
function guessDimensions(model: string): number {
  const base = model.split(':')[0] ?? model
  return KNOWN_DIMENSIONS[base] ?? 768
}

function normalizeBaseUrl(raw: string | undefined): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  return (text.length === 0 ? DEFAULT_OLLAMA_BASE_URL : text).replace(/\/+$/, '')
}

/** 一次 HTTP 请求的公共封装。 */
async function postJson(
  url: string,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（${String(timeoutMs)}ms）`))
  }, timeoutMs)
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    if (!response.ok) {
      throw new Error(`Ollama 返回 ${String(response.status)}`)
    }
    return (await response.json()) as unknown
  } finally {
    clearTimeout(timer)
  }
}

/** 从 `/api/embed` 的响应里取向量数组。 */
function readEmbeddings(payload: unknown): readonly number[][] | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const raw = (payload as Record<string, unknown>)['embeddings']
  if (!Array.isArray(raw)) return undefined
  const out: number[][] = []
  for (const item of raw) {
    if (!Array.isArray(item)) return undefined
    const numbers = item.filter((n): n is number => typeof n === 'number')
    if (numbers.length !== item.length) return undefined
    out.push(numbers)
  }
  return out
}

/** 从 `/api/embeddings`（老接口）的响应里取单条向量。 */
function readSingleEmbedding(payload: unknown): readonly number[] | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const raw = (payload as Record<string, unknown>)['embedding']
  if (!Array.isArray(raw)) return undefined
  const numbers = raw.filter((n): n is number => typeof n === 'number')
  return numbers.length === raw.length ? numbers : undefined
}

/**
 * 建一个 Ollama 本地向量提供方。
 *
 * 维度先按模型名猜，真正使用时以**第一次成功返回的维度**为准
 * （用 `dimensions` 的 getter 做不到 —— 接口是只读属性，
 * 所以这里用闭包变量在后面校正）。
 */
export function createOllamaEmbedding(config: OllamaEmbeddingConfig): EmbeddingProvider {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  const model = config.model.trim()
  const timeoutMs = config.timeoutMs ?? 30_000

  /* 猜的维度，第一次成功之后会被真实值覆盖 */
  let dimensions = guessDimensions(model)

  const embedViaNewApi = async (texts: readonly string[]): Promise<readonly Float32Array[] | undefined> => {
    try {
      const payload = await postJson(`${baseUrl}/api/embed`, { model, input: texts }, timeoutMs)
      const list = readEmbeddings(payload)
      if (list === undefined || list.length !== texts.length) return undefined
      return list.map((values) => normalizeVector(values))
    } catch {
      return undefined
    }
  }

  const embedViaOldApi = async (texts: readonly string[]): Promise<readonly Float32Array[]> => {
    const out: Float32Array[] = []
    for (const text of texts) {
      const payload = await postJson(`${baseUrl}/api/embeddings`, { model, prompt: text }, timeoutMs)
      const values = readSingleEmbedding(payload)
      if (values === undefined) throw new Error('Ollama 旧接口没返回 embeddings')
      out.push(normalizeVector(values))
    }
    return out
  }

  return {
    id: 'local:ollama',
    get label() {
      return `本地 Ollama（${model}）`
    },
    kind: 'local',
    /* getter 让它在探活之后能反映真实维度 */
    get dimensions() {
      return dimensions
    },
    async embed(texts: readonly string[]): Promise<readonly EmbeddingVector[]> {
      if (texts.length === 0) return []
      const vectors = (await embedViaNewApi(texts)) ?? (await embedViaOldApi(texts))
      const first = vectors[0]
      if (first !== undefined) dimensions = first.length
      return vectors.map((values) => ({ values, providerId: 'local:ollama' }))
    },
  }
}

/** 探活：问 Ollama 有没有这个模型，以及它到底几维。 */
export async function probeOllamaEmbedding(config: OllamaEmbeddingConfig): Promise<ProviderProbe> {
  const baseUrl = normalizeBaseUrl(config.baseUrl)
  if (config.model.trim().length === 0) return { ok: false, reason: '没填模型名' }

  /* 先看 `/api/tags` 里有没有这个模型 —— 比直接算一次快，报错也更准 */
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
    }, 8000)
    try {
      const response = await fetch(`${baseUrl}/api/tags`, { signal: controller.signal })
      if (!response.ok) return { ok: false, reason: `Ollama 返回 ${String(response.status)}` }
      const payload = (await response.json()) as unknown
      const models =
        typeof payload === 'object' && payload !== null && Array.isArray((payload as { models?: unknown }).models)
          ? ((payload as { models: unknown[] }).models)
          : []
      const names = models.flatMap((item) => {
        if (typeof item !== 'object' || item === null) return []
        const name = (item as { name?: unknown }).name
        return typeof name === 'string' ? [name] : []
      })
      const wanted = config.model.trim()
      const found = names.some((n) => n === wanted || n.startsWith(`${wanted}:`))
      if (!found) {
        return {
          ok: false,
          reason: `Ollama 里没有 ${wanted}。先跑 \`ollama pull ${wanted}\`。现有：${names.slice(0, 6).join('、') || '（空）'}`,
        }
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    return {
      ok: false,
      reason: /abort/i.test(message)
        ? `连不上 ${baseUrl}（超时）—— Ollama 在跑吗？`
        : /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)
          ? `连不上 ${baseUrl} —— \`ollama serve\` 在跑吗？`
          : message.slice(0, 160),
    }
  }

  /* 模型在，真算一次确认维度 */
  try {
    const provider = createOllamaEmbedding({ ...config, baseUrl })
    const result = await provider.embed(['测试'])
    const first = result[0]
    if (first === undefined) return { ok: false, reason: '没有返回向量' }
    return { ok: true, dimensions: first.values.length }
  } catch (error: unknown) {
    return { ok: false, reason: error instanceof Error ? error.message.slice(0, 160) : '算向量失败' }
  }
}
