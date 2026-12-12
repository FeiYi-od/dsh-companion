/**
 * 联系人 → 面板行（M42）：**8 平台视图的唯一构造点**。
 *
 * 为什么要单独一个模块：这段逻辑回答的是"面板上到底显示几个平台、哪个已绑定"，
 * 是验收条款 ② 的核心。它原先是 `src/index.ts` 里一个内联闭包，既没法单测，
 * 又和 `identity/contacts`（旧的 3 平台端点）各写一遍 —— 两份映射迟早漂移。
 * 现在只有这一份，`src/index.ts` 只是把 `contactStore.list()` 喂进来。
 *
 * 两条口径（写死，改前先读）：
 *
 * 1. **`unbound` = 8 个平台族减已绑定**，缺哪个平台少哪个，不清空、不去重失败。
 *    已绑定的平台**不再出现**在未绑定清单里（否则面板会同时显示"绑了"和"没绑"）。
 * 2. **旧形状的字段名一个都不许动**（`keys` / `unboundPlatforms` / `platformCount`）：
 *    `scripts/panel-contract-check.mjs` 逐字段断言它们。新端点只是在同一行上**多带**
 *    `avatar` / `bindings` / `platforms` 三个字段。
 *
 * 失败语义：这里不联网、不读盘、不抛错。联系人数据脏（`kind` 缺失、`unbound` 对不上）
 * 时按"宁可多显示一个未绑定"处理 —— 少显示一个平台会让用户以为"这个平台不存在"。
 */

import type { AnyPlatformIdentityKey, Contact } from '../../contracts/identity.ts'
import type { PlatformFamily } from '../../contracts/identity.ts'
import {
  PLATFORM_FAMILIES,
  identityAccountId,
  pickAvatarTarget,
  platformFamilyOf,
  unboundPlatformFamilies,
} from '../../core/identity/platforms.ts'

/** 单个识别键的展示视图（`kind` 是**平台族**，不是内部 `kind`）。 */
export interface IdentityKeyView {
  readonly kind: PlatformFamily
  readonly externalId: string | null
  readonly boundAt: string | null
}

/** 逐平台绑定明细。 */
export interface IdentityBindingView {
  readonly platform: PlatformFamily
  readonly accountId: string | null
  /** 核验态（当前粒度是联系人级：识别键还没有独立的核验状态）。 */
  readonly state: string
}

/** 首屏头像目标（默认 QQ）。 */
export interface IdentityAvatarView {
  readonly platform: PlatformFamily
  readonly accountId: string
}

/** 面板行。`avatar` / `bindings` / `platforms` 只在 `full === true` 时存在。 */
export interface IdentityContactRow {
  readonly contactId: string
  readonly displayName: string | null
  readonly platformCount: number
  readonly keys: readonly IdentityKeyView[]
  readonly unboundPlatforms: readonly PlatformFamily[]
  readonly verification: string
  readonly revision: number
  readonly revoked: boolean
  /** 主头像目标；`null` = 没有任何可寻址的账号（面板画中性占位）。 */
  readonly avatar?: IdentityAvatarView | null
  readonly bindings?: readonly IdentityBindingView[]
  /** 与 `unboundPlatforms` 同值（M42 新端点字段名）。 */
  readonly unbound?: readonly PlatformFamily[]
  /** 8 个平台族的完整清单：面板"一个不少"地画出来靠它。 */
  readonly platforms?: readonly PlatformFamily[]
}

/** 历史数据里偶尔出现 `boundAt`（旧写入方），有就带上，没有就是 `null`。 */
const boundAtOf = (key: AnyPlatformIdentityKey): string | null => {
  const value = (key as { readonly boundAt?: unknown }).boundAt
  return typeof value === 'string' ? value : null
}

/** 把一个联系人的识别键列表转成面板用的键视图。 */
export function identityKeyViews(keys: readonly AnyPlatformIdentityKey[]): readonly IdentityKeyView[] {
  return keys.map((key) => ({
    kind: platformFamilyOf(key),
    externalId: identityAccountId(key),
    boundAt: boundAtOf(key),
  }))
}

/**
 * 联系人列表 → 面板行。
 *
 * @param contacts 联系人（`revokedAt !== undefined` 的照样列出，只是标 `revoked`：
 *                 解绑是历史，不是删除，面板要能看见"曾经是谁"）
 * @param full `true` = 新端点（带头像与 8 平台清单）；`false` = 旧端点形状（字段不变）
 */
export function buildIdentityRows(
  contacts: readonly Contact[],
  full: boolean,
): readonly IdentityContactRow[] {
  return contacts.map((contact) => {
    const identities = contact.identities ?? []
    const keys = identityKeyViews(identities)
    const verification = String(contact.verification ?? 'unknown')
    const base: IdentityContactRow = {
      contactId: contact.contactId,
      displayName: contact.displayName ?? null,
      platformCount: keys.length,
      keys,
      unboundPlatforms: unboundPlatformFamilies(identities),
      verification,
      revision: contact.revision,
      revoked: contact.revokedAt !== undefined,
    }
    if (!full) return base
    const unbound = base.unboundPlatforms
    return {
      ...base,
      avatar: pickAvatarTarget(identities),
      bindings: identities.map((key) => ({
        platform: platformFamilyOf(key),
        accountId: identityAccountId(key),
        state: verification,
      })),
      unbound,
      platforms: PLATFORM_FAMILIES,
    }
  })
}
