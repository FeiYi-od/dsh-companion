/**
 * 扩展适配 · 记忆 Provider 注册表（§09.9 §09.10 §03.5 §03.6）
 *
 * 职责：
 * 1. **单一权威写入源**（§09.10）：同一时刻只允许 1 个 `authority === 'authoritative'` 的
 *    Provider。注册第二个 → **不静默顶替**，而是记冲突并拒绝注册（§03.6）。
 * 2. `readonly` / `mirror` 可以注册多个：只参与读与聚合，**不参与默认写入**。
 * 3. 能力所有权（§03.5）：把"记忆召回""记忆写入"的负责方登记清楚，面板「扩展页」要能展示。
 *
 * 失败语义：注册冲突返回 `ALREADY_EXISTS` 并在 `conflicts()` 里留痕；不抛异常。
 * 超时行为：本文件不做 IO，无超时。
 */
import type { Result } from '../../../contracts/common.ts'
import type { MemoryProvider } from '../../../contracts/providers/memory.ts'
import { fail, ok } from '../../../core/memory/result.ts'

/** 一次注册的结果。 */
export interface RegistrationOutcome {
  readonly providerId: string
  readonly authority: 'authoritative' | 'readonly' | 'mirror'
  /** 注册后谁是权威写入源（可能不是刚注册的这个）。 */
  readonly authoritativeProviderId: string | undefined
}

/** 冲突记录（面板 `providers.conflicts()` 直接用）。 */
export interface ProviderConflict {
  readonly key: string
  readonly parties: readonly string[]
}

/** 记忆 Provider 注册表。 */
export interface MemoryProviderRegistry {
  /** 注册一个新 Provider；同一 `providerId` 重复注册视为冲突。 */
  register(provider: MemoryProvider): Result<RegistrationOutcome>
  /** 注销；返回是否存在。 */
  unregister(providerId: string): boolean
  /** 当前全部 Provider（只读快照）。 */
  list(): readonly MemoryProvider[]
  /** 当前唯一权威写入源；没有则为 `undefined`（此时写入应返回 `MEM_NO_PROVIDER` 之类的不可用态）。 */
  authoritative(): MemoryProvider | undefined
  /** 冲突列表。 */
  conflicts(): readonly ProviderConflict[]
  /** 能力所有权视图（§03.5）。 */
  ownership(): readonly { readonly capability: string; readonly providerId: string }[]
}

/**
 * 构造注册表。
 *
 * @param options.maxProviders 上限（防止误注册刷满内存），默认 16。
 */
export function createMemoryProviderRegistry(options?: { readonly maxProviders?: number }): MemoryProviderRegistry {
  const maxProviders = options?.maxProviders ?? 16
  const providers = new Map<string, MemoryProvider>()
  const conflicts: ProviderConflict[] = []
  const ownershipMap = new Map<string, string>()

  const authoritativeOf = (): MemoryProvider | undefined => {
    for (const provider of providers.values()) {
      if (provider.capabilities.authority === 'authoritative') return provider
    }
    return undefined
  }

  return {
    register(provider) {
      const descriptor = provider.describe()
      const providerId = descriptor.providerId

      if (providers.has(providerId)) {
        conflicts.push({ key: 'duplicate-provider-id', parties: [providerId] })
        return fail('ALREADY_EXISTS', `provider ${providerId} is already registered`, { resource: providerId })
      }
      if (providers.size >= maxProviders) {
        conflicts.push({ key: 'provider-limit', parties: [providerId] })
        return fail('QUOTA_EXCEEDED', `provider registry is full (${String(maxProviders)})`, { resource: providerId })
      }

      const existing = authoritativeOf()
      if (provider.capabilities.authority === 'authoritative' && existing !== undefined) {
        // 不静默顶替：记冲突、拒绝注册（§03.6）
        conflicts.push({
          key: 'authoritative-writer',
          parties: [existing.describe().providerId, providerId],
        })
        return fail(
          'ILLEGAL_STATE',
          `another authoritative memory provider (${existing.describe().providerId}) already owns writes`,
          { resource: providerId, detail: { capability: 'memory.write' } },
        )
      }

      // 能力声明自检：非权威源却声明可写 = 契约违例（"偷偷写"最常见的来源）
      const caps = provider.capabilities
      if (caps.authority !== 'authoritative' && (caps.write || caps.update || caps.delete)) {
        conflicts.push({ key: 'non-authoritative-with-write', parties: [providerId] })
        return fail(
          'INVALID_ARGUMENT',
          `provider ${providerId} declares authority=${caps.authority} but also write/update/delete`,
          { resource: providerId, detail: { authority: caps.authority } },
        )
      }

      providers.set(providerId, provider)
      if (caps.authority === 'authoritative') {
        ownershipMap.set('memory.write', providerId)
        ownershipMap.set('memory.recall', providerId)
      } else if (!ownershipMap.has('memory.recall')) {
        ownershipMap.set('memory.recall', providerId)
      }
      return ok({
        providerId,
        authority: caps.authority,
        authoritativeProviderId: authoritativeOf()?.describe().providerId,
      })
    },

    unregister(providerId) {
      const existed = providers.delete(providerId)
      for (const [capability, owner] of [...ownershipMap.entries()]) {
        if (owner === providerId) ownershipMap.delete(capability)
      }
      return existed
    },

    list() {
      return [...providers.values()]
    },

    authoritative() {
      return authoritativeOf()
    },

    conflicts() {
      return [...conflicts]
    },

    ownership() {
      return [...ownershipMap.entries()].map(([capability, providerId]) => ({ capability, providerId }))
    },
  }
}
