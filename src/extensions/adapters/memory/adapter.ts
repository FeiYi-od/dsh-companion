/**
 * 扩展适配 · 外部记忆 Provider 适配壳（§09.9 §09.10 §03.7）
 *
 * 把任意第三方记忆后端包成统一 `MemoryProvider`，由本壳统一承担四件**外部实现往往做不对**的事：
 *
 * 1. **超时由本层承诺**（§03.7）：不依赖被包实现自己计时；超时即返回契约错误码，**不允许"不超时"**。
 * 2. **读失败 → 无记忆态**（§09.11）：`recall()` 失败返回 `hits: []` + `degraded: true`，
 *    **绝不抛错中断回合**。
 * 3. **写超时 → `UNCERTAIN_RESULT`，不切后端**（§09.11）：写路径超时/异常一律映射成不确定态，
 *    并带 `idempotencyKey`，提示"用同一幂等键重试同一后端"。
 * 4. **权威性三态强制**（§09.9 §09.10）：
 *    - `authoritative`：唯一权威写源，可写可改可删（**全库只允许一个**，由注册表强制）；
 *    - `readonly`：只读后端，写类方法一律 `FORBIDDEN_SCOPE`；
 *    - `mirror`：**只读、不参与召回权威、不得成为第二写入源** —— 只用于跨 Provider 聚合读，
 *      结果自动打上 `providerId` 保留来源。
 *
 * 失败语义：业务失败一律包成 `Result`；只有编程错误（契约违例）才抛。
 * 超时行为：见 `DEFAULT_ADAPTER_TIMEOUTS`，可按 Provider 覆盖。
 */
import type {
  CallOptions,
  ChangeFeed,
  IsoTime,
  MemoryId,
  Page,
  PageRequest,
  Result,
  Revision,
} from '../../../contracts/common.ts'
import type { MemoryScope } from '../../../contracts/identity.ts'
import type {
  DeleteCascadeReport,
  GraphQuery,
  GraphResult,
  MemoryCandidate,
  MemoryChange,
  MemoryChangesResult,
  MemoryCorrection,
  MemoryExport,
  MemoryListFilter,
  MemoryProvider,
  MemoryProviderCapabilities,
  MemoryRecord,
  MemoryStatsResult,
  RecallRequest,
  RecallResult,
  WriteGuard,
  WriteResult,
} from '../../../contracts/providers/memory.ts'
import type { ProviderAvailability, ProviderDescriptor } from '../../../contracts/providers/base.ts'
import { fail } from '../../../core/memory/result.ts'

/**
 * 默认超时（毫秒）。
 *
 * `recall` 取 50ms 而不是契约上限 200ms：本地 SQLite 路径实测 1.4–10ms，
 * 200ms 会让装配层误以为"慢是常态"。外部 Provider 可按需上调，但**必须自己声明**。
 */
export const DEFAULT_ADAPTER_TIMEOUTS = {
  recall: 50,
  write: 5_000,
  remove: 10_000,
  read: 1_000,
} as const

/** 超时档位键。 */
export type AdapterTimeoutKey = keyof typeof DEFAULT_ADAPTER_TIMEOUTS

/** 适配壳参数。 */
export interface ExternalMemoryProviderOptions {
  /** 被包的真实 Provider。 */
  readonly inner: MemoryProvider
  /**
   * 本壳对外声明的权威性覆盖。
   *
   * 默认 Provider 已占据 `authoritative` 时，外部后端必须以 `readonly`/`mirror` 接入；
   * 由壳统一改写能力位，避免"注册时说是镜像、运行时偷偷写"。
   */
  readonly authorityOverride?: 'authoritative' | 'readonly' | 'mirror'
  /** 超时覆盖（毫秒）。 */
  readonly timeouts?: Partial<Record<AdapterTimeoutKey, number>>
}

type Settled<T> =
  | { readonly kind: 'ok'; readonly value: T }
  | { readonly kind: 'timeout' }
  | { readonly kind: 'error'; readonly error: unknown }

/** 带超时的 Promise 竞争；超时/异常都作为哨兵返回，不抛。 */
async function withTimeout<T>(run: () => Promise<T>, timeoutMs: number): Promise<Settled<T>> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const timeout = new Promise<{ kind: 'timeout' }>((resolve) => {
      timer = setTimeout(() => {
        resolve({ kind: 'timeout' })
      }, timeoutMs)
    })
    const task = run().then(
      (value): Settled<T> => ({ kind: 'ok', value }),
      (error: unknown): Settled<T> => ({ kind: 'error', error }),
    )
    return await Promise.race([task, timeout])
  } catch (error) {
    return { kind: 'error', error }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * 按权威性改写能力位。
 *
 * 注意：v1.2 契约里**没有** `readOnly` 字段 —— 权威性由 `authority` 三态单独表达，
 * 不要再引入第二个布尔（两处口径迟早打架）。
 */
function normalizeCapabilities(
  inner: MemoryProviderCapabilities,
  authority: 'authoritative' | 'readonly' | 'mirror',
): MemoryProviderCapabilities {
  const writable = authority === 'authoritative'
  return {
    ...inner,
    authority,
    // 非权威源一律不得声明可写：既避免"偷偷写"，也让注册表的能力自检能过
    write: writable && inner.write,
    update: writable && inner.update,
    delete: writable && inner.delete,
  }
}

/**
 * 构造适配壳 Provider。
 *
 * `describe().providerId` 会加后缀 `+adapter`，避免与内层在注册表里撞 id
 * （也便于面板区分"哪个是真后端"）。
 */
export function createExternalMemoryProvider(options: ExternalMemoryProviderOptions): MemoryProvider {
  const inner = options.inner
  const innerDescriptor = inner.describe()
  const authority = options.authorityOverride ?? inner.capabilities.authority
  const capabilities = normalizeCapabilities(inner.capabilities, authority)
  const timeouts: Record<AdapterTimeoutKey, number> = { ...DEFAULT_ADAPTER_TIMEOUTS, ...options.timeouts }
  const providerId = `${innerDescriptor.providerId}+adapter`

  const describe = (): ProviderDescriptor => ({
    ...innerDescriptor,
    providerId,
    label: `${innerDescriptor.label} (adapter)`,
  })

  const call = <T>(key: AdapterTimeoutKey, run: () => Promise<Result<T>>): Promise<Settled<Result<T>>> =>
    withTimeout(run, timeouts[key])

  /** 写路径统一收口：非权威 → FORBIDDEN_SCOPE；超时/异常 → UNCERTAIN_RESULT（绝不切后端）。 */
  const guardedWrite = async <T>(
    key: AdapterTimeoutKey,
    capabilityOk: boolean,
    run: () => Promise<Result<T>>,
    idemKey?: string,
  ): Promise<Result<T>> => {
    if (!capabilityOk) {
      return fail('FORBIDDEN_SCOPE', `${providerId} is not an authoritative write source`, {
        resource: providerId,
        detail: { authority },
      })
    }
    const settled = await call(key, run)
    if (settled.kind !== 'ok') {
      return fail('UNCERTAIN_RESULT', 'write outcome is uncertain; retry the same backend', {
        retryable: false,
        resource: providerId,
        ...(idemKey === undefined ? {} : { detail: { idempotencyKey: idemKey } }),
      })
    }
    return settled.value
  }

  return {
    describe,

    get capabilities() {
      return capabilities
    },

    async availability(callOptions?: CallOptions): Promise<Result<ProviderAvailability>> {
      const settled = await call('read', async () => inner.availability(callOptions))
      if (settled.kind === 'timeout') {
        return fail('TIMEOUT', `availability probe for ${providerId} timed out`, {
          retryable: true,
          resource: providerId,
        })
      }
      if (settled.kind === 'error') {
        return fail('UNAVAILABLE', 'availability probe failed', { retryable: true, resource: providerId })
      }
      return settled.value
    },

    async recall(request: RecallRequest, callOptions?: CallOptions): Promise<Result<RecallResult>> {
      const settled = await call('recall', async () => inner.recall(request, callOptions))
      // §09.11：读失败可退化为"无记忆态"，禁止抛错中断回合
      if (settled.kind !== 'ok' || !settled.value.ok) {
        return { ok: true, value: { hits: [], truncated: false, degraded: true } }
      }
      // 聚合场景必须保留来源（§09.10）：统一打上 providerId
      return {
        ok: true,
        value: {
          ...settled.value.value,
          hits: settled.value.value.hits.map((hit) => ({ ...hit, providerId })),
        },
      }
    },

    write(candidate: MemoryCandidate, callOptions?: CallOptions): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.write, async () => inner.write(candidate, callOptions), candidate.idempotencyKey)
    },

    correct(correction: MemoryCorrection, callOptions?: CallOptions): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.update, async () => inner.correct(correction, callOptions))
    },

    delete(
      memoryId: MemoryId,
      expectedRevision: Revision,
      callOptions?: CallOptions,
    ): Promise<Result<{ readonly deleted: boolean; readonly cascade: DeleteCascadeReport }>> {
      return guardedWrite('remove', capabilities.delete, async () =>
        inner.delete(memoryId, expectedRevision, callOptions),
      )
    },

    async list(
      filter: MemoryListFilter,
      page: PageRequest,
      callOptions?: CallOptions,
    ): Promise<Result<Page<MemoryRecord>>> {
      const settled = await call('read', async () => inner.list(filter, page, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `list from ${providerId} is unavailable`, { retryable: true, resource: providerId })
      }
      return settled.value
    },

    async get(memoryId: MemoryId, callOptions?: CallOptions): Promise<Result<MemoryRecord>> {
      const settled = await call('read', async () => inner.get(memoryId, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `get from ${providerId} is unavailable`, { retryable: true, resource: providerId })
      }
      return settled.value
    },

    async graphQuery(query: GraphQuery, callOptions?: CallOptions): Promise<Result<GraphResult>> {
      if (!capabilities.graph) {
        return fail('UNSUPPORTED_CAPABILITY', `${providerId} does not support graph queries`, { resource: providerId })
      }
      const settled = await call('read', async () => inner.graphQuery(query, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `graph query from ${providerId} is unavailable`, {
          retryable: true,
          resource: providerId,
        })
      }
      return settled.value
    },

    async stats(
      range?: { readonly from?: IsoTime; readonly to?: IsoTime },
      callOptions?: CallOptions,
    ): Promise<Result<MemoryStatsResult>> {
      const settled = await call('read', async () => inner.stats(range, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `stats from ${providerId} is unavailable`, { retryable: true, resource: providerId })
      }
      return settled.value
    },

    approve(candidateKey: string, guard: WriteGuard, callOptions?: CallOptions): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.update, async () => inner.approve(candidateKey, guard, callOptions))
    },

    merge(memoryIds: readonly MemoryId[], guard: WriteGuard, callOptions?: CallOptions): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.update, async () => inner.merge(memoryIds, guard, callOptions))
    },

    pin(
      memoryId: MemoryId,
      pinned: boolean,
      guard: WriteGuard,
      callOptions?: CallOptions,
    ): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.update, async () => inner.pin(memoryId, pinned, guard, callOptions))
    },

    forget(memoryId: MemoryId, guard: WriteGuard, callOptions?: CallOptions): Promise<Result<WriteResult>> {
      return guardedWrite('write', capabilities.update, async () => inner.forget(memoryId, guard, callOptions))
    },

    async exportMemories(
      filter: MemoryListFilter,
      page: PageRequest,
      callOptions?: CallOptions,
    ): Promise<Result<MemoryExport>> {
      const settled = await call('remove', async () => inner.exportMemories(filter, page, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `export from ${providerId} is unavailable`, {
          retryable: true,
          resource: providerId,
        })
      }
      return settled.value
    },

    async changes(cursor: string, callOptions?: CallOptions): Promise<Result<MemoryChangesResult>> {
      if (!capabilities.changes) {
        return fail('UNSUPPORTED_CAPABILITY', `${providerId} does not support change cursors`, { resource: providerId })
      }
      const settled = await call('read', async () => inner.changes(cursor, callOptions))
      if (settled.kind !== 'ok') {
        return fail('UNAVAILABLE', `changes from ${providerId} is unavailable`, {
          retryable: true,
          resource: providerId,
        })
      }
      return settled.value
    },

    get changeFeed(): ChangeFeed<MemoryChange> {
      if (!capabilities.changes) {
        // 契约要求：不支持时订阅必须抛 `UNSUPPORTED_CAPABILITY`
        throw new Error('UNSUPPORTED_CAPABILITY: change notifications are not supported')
      }
      return inner.changeFeed
    },
  }
}

/** 权威性是否允许写（`readonly` / `mirror` 恒为 `false`）。 */
export function isWritableAuthority(authority: 'authoritative' | 'readonly' | 'mirror'): boolean {
  return authority === 'authoritative'
}

/**
 * 是否参与"召回权威"。
 *
 * **`mirror` 恒为 `false`** —— 它只用于聚合读，绝不能被当成第二写入源或权威召回源。
 */
export function participatesInRecallAuthority(authority: 'authoritative' | 'readonly' | 'mirror'): boolean {
  return authority === 'authoritative'
}

/** 取交集：外部 Provider 常常只支持部分分区，调用方按返回值构造请求。 */
export function pickSupportedScopes(
  requested: readonly MemoryScope[],
  supported: readonly MemoryScope[],
): readonly MemoryScope[] {
  return requested.filter((scope) => supported.includes(scope))
}
