import type { DiaryStream } from './diary-writer.ts'
import type { CreativeWriteRequest } from './creative-runs.ts'
import type { TokenUsage } from '@deepseek-ai/dsh-llm'
import { diagnoseCreativeArtifact, validateCreativeArtifact } from '../../core/life/creative-artifacts.ts'
import { callCustomEndpoint, type CustomUsageObserver } from './model-custom.ts'
import { raceAgainstAbort, runWithFallback, withTimeout } from './model-fallback.ts'
import { CUSTOM_PROVIDER, type ModelRoutePolicy } from './model-routing.ts'

type CreativePrompt = Omit<CreativeWriteRequest, 'tools'>

type Written = { readonly ok: true; readonly body: string; readonly title?: string; readonly model: string }

function observedTokens(usage: TokenUsage | undefined): number {
  if (usage === undefined) return 0
  return Math.max(usage.totalTokens ?? 0,
    usage.inputTokens + usage.outputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0))
}

export function creativeCallCost(input: Pick<CreativePrompt, 'system' | 'user'>, outputLimit: number): number {
  // Use bytes as a pessimistic bound and reserve protocol overhead. Cache hits still consume context.
  return 2_048 + Buffer.byteLength(input.system, 'utf8') + Buffer.byteLength(input.user, 'utf8') + outputLimit
}

async function readCompleteDraft(
  stream: DiaryStream, provider: string, model: string, input: CreativePrompt, signal: AbortSignal, maxTokens: number,
  track: (usage: TokenUsage) => void,
): Promise<string> {
  let body = ''
  let bytes = 0
  let finish: string | undefined
  for await (const chunk of stream({
    provider, model, system: input.system, messages: [{ role: 'user', content: [{ type: 'text', text: input.user }] }],
    tools: [], signal, maxTokens,
  })) {
    if (chunk.type === 'text-delta') {
      bytes += Buffer.byteLength(chunk.text, 'utf8')
      if (bytes > input.maxArtifactBytes + 2048) throw new Error('模型输出超过产物字节上限')
      body += chunk.text
    }
    if (chunk.type === 'usage') track(chunk.usage)
    if (chunk.type === 'tool-call-delta') throw new Error('模型返回了工具调用')
    if (chunk.type === 'finish') finish = chunk.reason.kind
  }
  if (finish === 'max-tokens') throw new Error('模型返回截断（达到输出 Token 上限）')
  if (finish === undefined) throw new Error('模型流提前结束，缺少结束标记')
  if (finish !== 'stop') throw new Error('模型未正常结束（' + finish + '）')
  return body.trim()
}

export async function writeCreativeDraft(
  stream: DiaryStream | undefined, route: ModelRoutePolicy | undefined, input: CreativePrompt, onUsage?: CustomUsageObserver,
): Promise<Written | { readonly ok: false; readonly reason: string }> {
  if (route === undefined) return { ok: false, reason: '尚未配置写作模型路由' }
  if (input.signal.aborted) return { ok: false, reason: '写作已中断' }
  const policy = {
    ...route,
    fallbacks: route.fallbacks?.slice(0, 2) ?? [],
    maxAttempts: 1,
    timeoutMs: Math.max(route.timeoutMs ?? 60_000, 60_000),
  }
  // The run already caps each format. Do not truncate a 12K code draft at a second, hidden 8K limit.
  const outputLimit = Math.min(input.maxTokens, route.maxTokens && route.maxTokens > 0 ? route.maxTokens : Infinity)
  if (!Number.isSafeInteger(input.attemptTokenBudget) || input.attemptTokenBudget < 1 ||
    !Number.isSafeInteger(outputLimit) || outputLimit < 1) return { ok: false, reason: '单次创作 Token 预算无效' }
  let tokensLeft = Math.min(input.attemptTokenBudget, 500_000)
  let totalObserved = 0
  let lastFailure: string | undefined
  let budgetFailure: string | undefined
  const outcome = await runWithFallback<Written>(policy, async (target, attempt) => {
    const fixedCost = creativeCallCost(input, 0)
    const tokens = Math.min(outputLimit, tokensLeft - fixedCost)
    if (tokens < 256) {
      budgetFailure = lastFailure === undefined ? '单次创作 Token 预算不足以容纳提示词与输出'
        : lastFailure + '；剩余 Token 预算不足以尝试备用模型'
      throw Object.assign(new Error(budgetFailure), { code: 'INVALID_ARGUMENT' })
    }
    const reserved = creativeCallCost(input, tokens)
    const remainingBeforeCall = tokensLeft
    tokensLeft -= reserved
    let observed = 0
    let observedOutput = 0
    const model = target.provider + '/' + target.model
    input.onProgress?.({ stage: 'calling-model', model })
    const overBudget = new AbortController()
    const timeout = withTimeout(attempt.timeoutMs, input.signal)
    const signal = AbortSignal.any([timeout.signal, overBudget.signal])
    const track = (usage: TokenUsage | undefined) => {
      if (usage === undefined || signal.aborted) return
      observed = Math.max(observed, observedTokens(usage))
      observedOutput = Math.max(observedOutput, usage.outputTokens)
      input.onProgress?.({ stage: 'calling-model', model, tokensUsed: totalObserved + observed })
      if (observed > remainingBeforeCall || observedOutput > tokens) {
        budgetFailure = '供方回报用量超过单次创作 Token 预算或输出上限'
        overBudget.abort(budgetFailure)
      }
    }
    try {
      let text: string
      if (target.provider === CUSTOM_PROVIDER) {
        const result = await raceAgainstAbort(callCustomEndpoint({
          baseUrl: route.baseUrl ?? '', model: target.model, apiKey: route.apiKey,
          maxTokens: tokens, timeoutMs: attempt.timeoutMs, requireComplete: true,
          onUsage: (name, usage) => { track(usage); onUsage?.(name, usage) },
        }, { system: input.system, user: input.user }, signal), signal)
        if (!result.ok) {
          const reason = result.reason === '响应里没有 content 字段'
            ? '自定义模型未返回完整正文（可能达到输出上限或异常结束）' : result.reason
          throw Object.assign(new Error(reason), { code: result.retryable ? '' : 'INVALID_ARGUMENT' })
        }
        text = result.text.trim()
      } else {
        if (stream === undefined) throw new Error('写作模型流服务不可用')
        text = await raceAgainstAbort(readCompleteDraft(stream, target.provider, target.model, input, signal, tokens, track), signal)
      }
      input.onProgress?.({ stage: 'validating', model })
      if (Buffer.byteLength(text, 'utf8') > input.maxArtifactBytes + 2048) throw new Error('模型输出超过产物字节上限')
      const titleMatch = /^标题[：:]\s*([^\r\n]{2,90})\r?\n+/u.exec(text)
      const body = (titleMatch === null ? text : text.slice(titleMatch[0].length)).trim()
      const artifact = validateCreativeArtifact(input.artifactKind, body, input.maxArtifactBytes)
      if (artifact === undefined) {
        throw new Error('产物校验未通过（' + (diagnoseCreativeArtifact(input.artifactKind, body, input.maxArtifactBytes) ?? '未知原因') + '）')
      }
      return { ok: true, body: artifact.body, ...(titleMatch?.[1] ? { title: titleMatch[1] } : {}), model }
    } catch (error) {
      lastFailure = error instanceof Error ? error.message : String(error)
      throw error
    } finally {
      timeout.clear()
      totalObserved += observed
      tokensLeft -= Math.max(0, observed - reserved)
      if (overBudget.signal.aborted) {
        throw Object.assign(new Error(budgetFailure), { code: 'INVALID_ARGUMENT' })
      }
    }
  }, { signal: input.signal })
  if (outcome.value !== undefined) return outcome.value
  const reason = budgetFailure ?? outcome.reason ?? lastFailure ?? '写作模型未返回有效稿件'
  return { ok: false, reason: route.apiKey ? reason.replaceAll(route.apiKey, '[已隐藏]') : reason }
}
