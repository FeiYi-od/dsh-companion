/**
 * 自定义模型端点（2026-11-09）。
 *
 * ## 什么时候用这个
 *
 * **默认永远不用。** 面板的主下拉列出 DSH 目录里的全部模型（deepseek-official
 * 2 个 + opencode-go 31 个 + 用户自己启用的，包括「本地 Ollama」），
 * 能填进宿主设置的一律从那里选。
 *
 * 只有当用户点下拉底部的「+ 自定义端点」时，才走这个文件 ——
 * 那是**宿主目录里没有的**东西：自建的 OpenAI 兼容服务、第三方中转、
 * 公司内网的推理网关。
 *
 * ## 为什么支持 apiKey
 *
 * 早期版本坚称「插件不持有凭据」。但自定义端点没有宿主替你管密钥 ——
 * 不填就调不通，那这个功能等于没有。所以这里接受 apiKey，
 * 存进 `model-routes.json`（该文件 0600），面板上明确告诉用户这件事。
 *
 * 宿主目录里的 provider **仍然不需要也不接受 apiKey** —— 那是宿主的事。
 *
 * ## 协议
 *
 * 只实现 OpenAI 兼容的 `/v1/chat/completions`（非流式）。
 * 这是事实标准：Ollama、vLLM、LM Studio、one-api、new-api、所有中转站都支持。
 * 不做多协议适配 —— 那是宿主 adapter 的职责，而用户明确说了
 * 「能填进 dsh 设置内的模型，能填进去的直接选就行了」。
 */

import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { videoModelOutcome } from './video-failure.ts'

export type CustomUsageObserver = (model: string, usage?: TokenUsage) => void

/** 自定义端点配置。 */
export interface CustomEndpointConfig {
  /** 端点根地址，如 `http://127.0.0.1:11434`（不含 `/v1/chat/completions`）。 */
  readonly baseUrl: string
  /** 模型名，如 `qwen2.5:7b`。 */
  readonly model: string
  /** 可选密钥。自定义端点需要时填；宿主目录里的 provider 不需要。 */
  readonly apiKey?: string
  /** 单次请求超时（毫秒）。默认 60000 —— 本地/自建服务慢是常态。 */
  readonly timeoutMs?: number
  /** 单次输出 Token 上限。0 = 不传。 */
  readonly maxTokens?: number
  readonly requireComplete?: boolean
  /** Also validate video frames and caption summaries as complete video responses. */
  readonly videoTask?: boolean
  readonly onUsage?: CustomUsageObserver
}

export const DEFAULT_CUSTOM_TIMEOUT_MS = 60_000

/** 一次调用的结果。 */
export type CustomOutcome =
  | { readonly ok: true; readonly text: string }
  | { readonly ok: false; readonly reason: string; readonly retryable: boolean }

/** 规范化 baseUrl：去尾斜杠，空值报错（自定义端点必须填）。 */
export function normalizeCustomBaseUrl(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.trim() : ''
  return text.replace(/\/+$/, '')
}

/** 判断地址是否指向本机/内网（只用于面板提示，不用于拒绝）。 */
export function looksLocal(raw: string): boolean {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (host === 'localhost' || host === '::1' || host === '0.0.0.0') return true
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (v4 === null) return false
  const parts = v4.slice(1).map((part) => Number(part))
  if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false
  const [a = 0, b = 0] = parts
  if (a === 127 || a === 10) return true
  if (a === 192 && b === 168) return true
  return a === 172 && b >= 16 && b <= 31
}

/**
 * 调一次自定义端点。
 *
 * 只支持非流式（`stream: false`）—— 记忆提取、巩固这类场景不需要流式，
 * 而且非流式的错误处理简单得多（一个 JSON 响应 vs 一串 SSE 帧）。
 */
export async function callCustomEndpoint(
  config: CustomEndpointConfig,
  input: { readonly system?: string; readonly user: string; readonly imageDataUrl?: string; readonly referenceImages?: readonly string[]; readonly videoDataUrl?: string },
  signal?: AbortSignal,
): Promise<CustomOutcome> {
  const baseUrl = normalizeCustomBaseUrl(config.baseUrl)
  if (baseUrl.length === 0) {
    return { ok: false, reason: '没填端点地址', retryable: false }
  }

  let parsed: URL
  try {
    parsed = new URL(baseUrl)
  } catch {
    return { ok: false, reason: '端点地址格式不对', retryable: false }
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, reason: '端点地址只支持 http/https', retryable: false }
  }

  if (typeof config.model !== 'string' || config.model.trim().length === 0) {
    return { ok: false, reason: '没填模型名', retryable: false }
  }

  const timeoutMs = config.timeoutMs ?? DEFAULT_CUSTOM_TIMEOUT_MS
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error(`请求超时（${String(timeoutMs)}ms）`))
  }, timeoutMs)
  const onOuter = (): void => controller.abort(signal?.reason)
  if (signal !== undefined) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', onOuter, { once: true })
  }
  let attempted = false
  let usage: TokenUsage | undefined

  try {
    const headers: Record<string, string> = { 'content-type': 'application/json' }
    if(input.videoDataUrl && baseUrl==='https://opencode.ai/inference/go/openai') headers['x-opencode-session']='companion-video'
    if (typeof config.apiKey === 'string' && config.apiKey.trim().length > 0) {
      headers['authorization'] = `Bearer ${config.apiKey.trim()}`
    }

    const body = {
      model: config.model.trim(),
      stream: false,
      ...(input.videoDataUrl && /^mimo-/iu.test(config.model) ? {thinking:{type:'disabled'}} : {}),
      ...(config.maxTokens !== undefined && config.maxTokens > 0 ? { max_tokens: config.maxTokens } : {}),
      messages: [
        ...(input.system === undefined || input.system.length === 0
          ? []
          : [{ role: 'system' as const, content: input.system }]),
        { role: 'user' as const, content: input.videoDataUrl ? [
          { type: 'video_url', video_url: { url: input.videoDataUrl }, fps: 2 },
          { type: 'text', text: input.user },
        ] : input.imageDataUrl === undefined ? input.user : [
          { type: 'text', text: input.user },
          { type: 'image_url', image_url: { url: input.imageDataUrl } },
          ...(input.referenceImages ?? []).map(url=>({type:'image_url',image_url:{url}})),
        ] },
      ],
    }

    attempted = true
    const response = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: 'error',
    })

    if (!response.ok) {
      /*
       * 4xx（除 429）是配置问题：模型名错、密钥错、路径不对 —— 重试没用。
       * 5xx 和 429 是暂时的，可重试。
       * 外部响应正文可能包含密钥，不回传也不写入上层错误日志。
       */
      const retryable = response.status >= 500 || response.status === 429
      return {
        ok: false,
        reason: `端点返回 ${String(response.status)}`,
        retryable,
      }
    }

    const videoTask=!!input.videoDataUrl || config.videoTask
    let payload:unknown
    try{payload=await response.json()}catch(error){
      if(videoTask && !controller.signal.aborted && error instanceof SyntaxError)
        return {ok:false,reason:'视频模型响应不是有效 JSON',retryable:true}
      throw error
    }
    usage = parseCustomUsage(payload)
    if(videoTask)return videoModelOutcome(payload)
    const text = extractContent(payload, config.requireComplete === true)
    if (text === undefined) {
      return { ok: false, reason: '响应里没有 content 字段', retryable: true }
    }
    return { ok: true, text }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    /*
     * `fetch failed` 是 WHATWG fetch 的兜底文案 —— 对用户等于没说。
     * 这条路上失败几乎只有两种原因，逐一翻译：
     */
    const reason = controller.signal.aborted || /abort|timeout/i.test(message)
      ? `连接自定义端点超时（${String(timeoutMs)}ms）`
      : /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)
        ? '连不上自定义端点，请检查服务和地址'
        : '自定义端点请求失败，请检查地址和密钥'
    return { ok: false, reason, retryable: true }
  } finally {
    if (attempted) {
      try { config.onUsage?.(config.model.trim(), usage) } catch { /* Collection does not affect generation. */ }
    }
    clearTimeout(timer)
    signal?.removeEventListener('abort', onOuter)
  }
}

function tokenCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function parseCustomUsage(payload: unknown): TokenUsage | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const usage = (payload as { usage?: unknown }).usage
  if (typeof usage !== 'object' || usage === null) return undefined
  const { prompt_tokens, completion_tokens, total_tokens, prompt_tokens_details, prompt_cache_hit_tokens } =
    usage as Record<string, unknown>
  const prompt = tokenCount(prompt_tokens)
  const outputTokens = tokenCount(completion_tokens)
  if (prompt === undefined || outputTokens === undefined) return undefined
  const cached = typeof prompt_tokens_details === 'object' && prompt_tokens_details !== null
    ? (prompt_tokens_details as { cached_tokens?: unknown }).cached_tokens : undefined
  const cacheReadTokens = tokenCount(cached) ?? tokenCount(prompt_cache_hit_tokens)
  if (cacheReadTokens !== undefined && cacheReadTokens > prompt) return undefined
  const totalTokens = tokenCount(total_tokens)
  return {
    inputTokens: prompt - (cacheReadTokens ?? 0),
    outputTokens,
    ...(cacheReadTokens === undefined ? {} : { cacheReadTokens }),
    ...(totalTokens === undefined || totalTokens < prompt + outputTokens ? {} : { totalTokens }),
  }
}

/** 从 OpenAI 兼容响应里取第一条 content。 */
function extractContent(payload: unknown, requireComplete = false): string | undefined {
  if (typeof payload !== 'object' || payload === null) return undefined
  const choices = (payload as { choices?: unknown }).choices
  if (!Array.isArray(choices) || choices.length === 0) return undefined
  const first = choices[0]
  if (typeof first !== 'object' || first === null) return undefined
  if (requireComplete && (first as { finish_reason?: unknown }).finish_reason !== 'stop') return undefined
  const message = (first as { message?: unknown }).message
  if (typeof message !== 'object' || message === null) return undefined
  if (requireComplete && (message as { tool_calls?: unknown }).tool_calls !== undefined) return undefined
  const content = (message as { content?: unknown }).content
  return typeof content === 'string' ? content : undefined
}

/**
 * 探活：看这个端点暴露了哪些模型。
 *
 * 面板上「测试」按钮用它。拉 `/v1/models` 比"发一条消息看它回不回"
 * 更快更省，而且能直接说「你没有这个模型」。
 */
export async function probeCustomEndpoint(
  baseUrl: string,
  apiKey?: string,
  timeoutMs = 8000,
): Promise<{ readonly ok: boolean; readonly models?: readonly string[]; readonly reason?: string }> {
  const base = normalizeCustomBaseUrl(baseUrl)
  if (base.length === 0) return { ok: false, reason: '没填端点地址' }
  try {
    const url = new URL(base)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return { ok: false, reason: '端点地址只支持 http/https' }
    }
    if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
      return { ok: false, reason: '端点地址不能带凭据、查询参数或片段，请在密钥栏单独填写' }
    }
  } catch {
    return { ok: false, reason: '端点地址格式不对' }
  }

  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort()
  }, timeoutMs)
  try {
    const headers: Record<string, string> = {}
    if (typeof apiKey === 'string' && apiKey.trim().length > 0) {
      headers['authorization'] = `Bearer ${apiKey.trim()}`
    }
    const response = await fetch(`${base}/v1/models`, { headers, signal: controller.signal })
    if (!response.ok) return { ok: false, reason: `端点返回 ${String(response.status)}` }
    const payload = (await response.json()) as unknown
    const raw = typeof payload === 'object' && payload !== null ? (payload as { data?: unknown }).data : undefined
    const models = Array.isArray(raw)
      ? raw.flatMap((item) => {
          if (typeof item !== 'object' || item === null) return []
          const id = (item as { id?: unknown }).id
          return typeof id === 'string' ? [id] : []
        })
      : []
    return { ok: true, models }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error)
    const reason = /abort|timeout/i.test(message)
      ? '连接自定义端点超时'
      : /fetch failed|ECONNREFUSED|ENOTFOUND/i.test(message)
        ? '连不上自定义端点，请检查服务和地址'
        : '自定义端点探测失败，请检查地址和密钥'
    return { ok: false, reason }
  } finally {
    clearTimeout(timer)
  }
}
