/**
 * 本地联系人归属（§05.6 / §05.7 / §05.13）。
 *
 * 三条规则写死，改代码前先读：
 *
 * 1. **识别键是唯一入口**，展示名不是：`findByKey()` 只做精确匹配，绝不按昵称相似度、
 *    数字相同、模型推测做合并。名字相同的人在 B 站太多了（矩阵 §11.1）。
 * 2. **别名与绑定修订是两件事**（契约 `ContactRef` 的 JSDoc 明确）：改名只**追加**一条
 *    `AliasRecord` 并递增 `bindRevision`，不改写任何历史记录的归属（§05.6）。
 * 3. **跨平台合并必须显式确认**：`link()` 要求 `confirmedBy`，缺它无法构造一个合法合并；
 *    结构上就没有"自动合并"这条路径（§05.7）。
 *
 * 解绑（§05.13）：`revoke()` 只置 `revokedAt` 且递增修订号，不删除记录——历史记忆仍可追溯，
 * 但新事件不再归到它名下（调用方按 `revokedAt !== undefined` 拒绝归属）。
 *
 * 失败语义：所有可能失败的变更返回 `Result`；找不到联系人返回 `NOT_FOUND`，
 * 修订号冲突返回 `CONFLICT_REVISION`（不做"后写覆盖"）。
 */

import type { ContactId, IsoTime, Result, Revision } from '../../contracts/common.ts';
import type {
  AliasRecord,
  AnyPlatformIdentityKey,
  BilibiliIdentityKey,
  Contact,
  CrossPlatformLink,
  Platform,
  PlatformIdentityKey,
  QqIdentityKey,
  VerificationState,
  WechatIdentityKey,
  ZhihuIdentityKey,
} from '../../contracts/identity.ts';
import {
  TIER_BASELINE,
  applyFavorabilityChange,
  clampFavorability,
  normalizeTier,
  type FavorabilityChange,
  type RelationTier,
} from './relation.ts'

/** 识别键种类 → 端点平台（QQ 两实现统一记成 `qq-napcat`）。 */
function platformOfKeyKind(kind: PlatformIdentityKey['kind']): Platform {
  return kind === 'wechat' || kind === 'bilibili' || kind === 'zhihu' || kind === 'xiaoheihe' ? kind : 'qq-napcat';
}

/** 识别键精确相等（同平台才可能相等；不做模糊合并）。 */
export function identityKeyEquals(a: PlatformIdentityKey, b: PlatformIdentityKey): boolean {
  if (a.kind !== b.kind) return false;
  switch (a.kind) {
    case 'qq':
      return (a as QqIdentityKey).uin === (b as QqIdentityKey).uin;
    case 'zhihu':
      return typeof a.accountId === 'string' && a.accountId !== '' && a.accountId === (b as ZhihuIdentityKey).accountId;
    case 'xiaoheihe':
      return typeof a.accountId === 'string' && a.accountId !== '' && a.accountId === (b as { accountId: string }).accountId;
    case 'bilibili': {
      const left = a as BilibiliIdentityKey;
      const right = b as BilibiliIdentityKey;
      if (/^\d+$/u.test(left.mid ?? '') && /^\d+$/u.test(right.mid ?? '')) return left.mid === right.mid;
      if (left.nickname !== right.nickname) return false;
      // 两端都给 mid 时必须一致；只给昵称时按昵称精确相等（这就是"用昵称识别"的含义）
      if (left.mid !== undefined && right.mid !== undefined) return left.mid === right.mid;
      return true;
    }
    case 'wechat': {
      const left = a as WechatIdentityKey;
      const right = b as WechatIdentityKey;
      // 未绑定（wechatId === null）的会话**永远不参与匹配**，否则所有待绑定会话会互相合并
      if (left.wechatId === null || right.wechatId === null) return false;
      return left.wechatId === right.wechatId;
    }
    default:
      return false;
  }
}

export interface UpsertIdentityInput {
  readonly botIdentityId: string;
  readonly key: PlatformIdentityKey;
  readonly displayName: string;
  /** 该识别键来自哪里（例如 `adapter:bilibili-profile`），用于证据追溯。 */
  readonly source: string;
  readonly verification: VerificationState;
  /** 显式指定联系人 ID（迁移/测试用）；省略则本地生成。 */
  readonly contactId?: string;
}

export interface UpsertResult {
  readonly contact: Contact;
  readonly created: boolean;
  readonly revised: boolean;
}

export interface ContactStoreOptions {
  readonly now?: () => number;
  readonly idFactory?: (sequence: number) => string;
  readonly initial?: readonly Contact[];
}

export interface ContactStore {
  findByKey(key: PlatformIdentityKey): Contact | undefined;
  get(contactId: string): Contact | undefined;
  list(): readonly Contact[];
  upsert(input: UpsertIdentityInput): UpsertResult;
  /** 追加别名并递增绑定修订号（改名/群名片/备注）。 */
  appendAlias(contactId: string, alias: Omit<AliasRecord, 'firstSeenAt' | 'lastSeenAt'> & { readonly at?: IsoTime }): Result<Contact>;
  setVerification(contactId: string, verification: VerificationState, expectedRevision?: Revision): Result<Contact>;
  /** 解绑/回收（§05.13）：置 `revokedAt`，不删除历史。 */
  revoke(contactId: string): Result<Contact>;
  /**
   * 设置关系等级（2026-11-09）。
   *
   * **只能有一个主人**：已经有别人是 owner 时，再设 owner 会失败。
   * 改等级后好感度会被夹进新等级的上限 —— 从 friend 降到 stranger
   * 会真的掉到 30，因为关系降级就该降好感。
   */
  setRelation(contactId: string, tier: RelationTier): Result<Contact>;
  /**
   * 调整好感度（2026-11-09）。
   *
   * 永远被 `relationTier` 的上限夹住：非主人最高 80。
   * 负向调整不受上限影响，最低 0。
   */
  adjustFavorability(
    contactId: string,
    delta: number,
    options?: { readonly reason?: string; readonly by?: 'user' | 'bot' },
  ): Result<{ readonly contact: Contact; readonly clamped: boolean; readonly actualDelta: number }>;
  /** 当前主人（最多一个）。 */
  owner(): Contact | undefined;
  /** 切换身份时恢复主人好感的绝对值，不产生虚假的调分记录。 */
  restoreOwnerFavorability?(score:number):void;
  /** 显式跨平台合并（§05.7）：必须给确认人。 */
  link(contactId: string, keys: readonly PlatformIdentityKey[], confirmedBy: string): Result<CrossPlatformLink>;
  /** 拆分合并关系（§05.13）：本次 link 作废，双方修订号递增。 */
  split(contactId: string): Result<Contact>;
  links(contactId?: string): readonly CrossPlatformLink[];
  /**
   * 给已存在的联系人挂一条新识别键（微信待绑定完成后用）。
   *
   * 失败语义：键已属于别的联系人 → `ALREADY_EXISTS`（防止把两个人串成一条）；
   * 本联系人已有等价键 → `ALREADY_EXISTS`（幂等提示，不改修订号）。
   */
  attachIdentity(contactId: string, key: AnyPlatformIdentityKey): Result<Contact>;
  /** 摘掉一条识别键（解绑/回收，§05.13）；不存在该键 → `NOT_FOUND`。 */
  detachIdentity(contactId: string, key: AnyPlatformIdentityKey): Result<Contact>;
  /** Display-only registrations for platforms without an identity adapter. */
  registeredIdentities(contactId: string): readonly AnyPlatformIdentityKey[];
}

function toIso(ms: number): IsoTime {
  return new Date(ms).toISOString();
}

export function createContactStore(options: ContactStoreOptions = {}): ContactStore {
  const now = options.now ?? Date.now;
  let sequence = 0;
  const idFactory = options.idFactory ?? ((seq: number) => `contact-${seq}`);
  const contacts = new Map<string, Contact>();
  const displayKeys = new Map<string, readonly Extract<AnyPlatformIdentityKey, { kind: 'pending-platform' }>[]>();
  const linkRecords: CrossPlatformLink[] = [];
  const sameRegistration = (left: AnyPlatformIdentityKey, right: AnyPlatformIdentityKey): boolean => {
    if (left.kind === 'pending-platform' || right.kind === 'pending-platform') {
      return left.kind === 'pending-platform' && right.kind === 'pending-platform' &&
        left.platform === right.platform && left.accountId === right.accountId;
    }
    if (left.kind === 'wechat' && right.kind === 'wechat' && left.wechatId === null && right.wechatId === null) {
      return left.pendingBindId === right.pendingBindId;
    }
    return identityKeyEquals(left, right);
  };

  for (const contact of options.initial ?? []) {
    contacts.set(contact.contactId, contact);
    sequence += 1;
  }

  const notFound = (contactId: string): Result<never> => ({
    ok: false,
    error: { code: 'NOT_FOUND', message: `联系人不存在：${contactId}`, retryable: false, resource: contactId },
  });

  const api: ContactStore = {
    findByKey(key) {
      for (const contact of contacts.values()) {
        if (contact.revokedAt !== undefined) continue;
        if (contact.identities.some((existing) => identityKeyEquals(existing, key))) return contact;
      }
      return undefined;
    },

    get(contactId) {
      return contacts.get(contactId);
    },

    list() {
      return [...contacts.values()];
    },

    upsert(input) {
      const existing = api.findByKey(input.key);
      const at = toIso(now());
      if (existing !== undefined) {
        // 只更新展示名/核验状态并递增修订；识别键集合不变
        const aliasesChanged =
          existing.displayName !== input.displayName && input.displayName.trim() !== ''
            ? [
                ...existing.aliases,
                {
                  value: input.displayName,
                  platform: platformOfKeyKind(input.key.kind),
                  kind: 'nickname' as const,
                  firstSeenAt: at,
                  lastSeenAt: at,
                  source: input.source,
                },
              ]
            : existing.aliases;
        const updated: Contact = {
          ...existing,
          displayName: input.displayName.trim() === '' ? existing.displayName : input.displayName,
          aliases: aliasesChanged,
          verification: input.verification,
          revision: existing.revision + 1,
        };
        contacts.set(updated.contactId, updated);
        return { contact: updated, created: false, revised: true };
      }

      sequence += 1;
      const contactId = (input.contactId ?? idFactory(sequence)) as ContactId;
      const contact: Contact = {
        contactId,
        botIdentityId: input.botIdentityId as Contact['botIdentityId'],
        identities: [input.key],
        displayName: input.displayName,
        aliases:
          input.displayName.trim() === ''
            ? []
            : [
                {
                  value: input.displayName,
                  platform: platformOfKeyKind(input.key.kind),
                  kind: 'nickname',
                  firstSeenAt: at,
                  lastSeenAt: at,
                  source: input.source,
                },
              ],
        verification: input.verification,
        revision: 1,
        createdAt: at,
      };
      contacts.set(contactId, contact);
      return { contact, created: true, revised: false };
    },

    appendAlias(contactId, alias) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      const at = alias.at ?? toIso(now());
      const next: Contact = {
        ...contact,
        aliases: [
          ...contact.aliases,
          { value: alias.value, platform: alias.platform, kind: alias.kind, firstSeenAt: at, lastSeenAt: at, source: alias.source },
        ],
        revision: contact.revision + 1,
      };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    setVerification(contactId, verification, expectedRevision) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      if (expectedRevision !== undefined && contact.revision !== expectedRevision) {
        return {
          ok: false,
          error: {
            code: 'CONFLICT_REVISION',
            message: `联系人修订号已变化：期望 ${expectedRevision}，实际 ${contact.revision}`,
            retryable: false,
            resource: contactId,
          },
        };
      }
      const next: Contact = { ...contact, verification, revision: contact.revision + 1 };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    revoke(contactId) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      const next: Contact = { ...contact, revokedAt: toIso(now()), revision: contact.revision + 1 };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    setRelation(contactId, tier) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);

      /*
       * 单主人约束（2026-11-09）。
       *
       * 用户要求「只能设置一个主人」。已经有别人是 owner 时直接拒，
       * 并把"现在是谁"写进原因 —— 用户看到详情才知道该改哪个人。
       */
      if (tier === 'owner') {
        const existing = [...contacts.values()].find(
          (c) => c.contactId !== contactId && (c.relationTier ?? 'stranger') === 'owner' && c.revokedAt === undefined,
        );
        if (existing !== undefined) {
          return {
            ok: false,
            error: {
              code: 'ILLEGAL_STATE',
              message: `已经有一个主人了（${existing.displayName} / ${existing.contactId}）。要换主人，先把原来那个改掉`,
              retryable: false,
              resource: contactId,
            },
          };
        }
      }

      /*
       * 改等级时重新夹好感度。
       *
       * 从 friend(80) 降到 stranger(30) 会真的掉到 30 —— 关系降级本来就该降好感，
       * 保留 80 分再显示成"陌生人"只会让人困惑。
       */
      const nextFavorability = clampFavorability(contact.favorability, tier);
      const next: Contact = {
        ...contact,
        relationTier: tier,
        favorability: nextFavorability,
        revision: contact.revision + 1,
      };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    adjustFavorability(contactId, delta, options) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);

      const tier = normalizeTier(contact.relationTier);
      const change = applyFavorabilityChange({ current: contact.favorability ?? TIER_BASELINE[tier], tier, delta });

      const log: FavorabilityChange[] = [
        ...(contact.favorabilityLog ?? []),
        {
          at: toIso(now()),
          delta: change.actualDelta,
          from: clampFavorability(contact.favorability, tier),
          to: change.next,
          ...(options?.reason === undefined ? {} : { reason: options.reason }),
          by: options?.by ?? 'bot',
        },
      ].slice(-20);

      const next: Contact = {
        ...contact,
        favorability: change.next,
        favorabilityLog: log,
        revision: contact.revision + 1,
      };
      contacts.set(contactId, next);
      return { ok: true, value: { contact: next, clamped: change.clamped, actualDelta: change.actualDelta } };
    },

    restoreOwnerFavorability(score) {
      const owner=api.owner()
      if(!owner)return
      contacts.set(owner.contactId,{...owner,favorability:clampFavorability(score,'owner'),favorabilityLog:[]})
    },

    owner() {
      return [...contacts.values()].find(
        (c) => (c.relationTier ?? 'stranger') === 'owner' && c.revokedAt === undefined,
      );
    },

    link(contactId, keys, confirmedBy) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      if (confirmedBy.trim() === '') {
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENT',
            message: '跨平台合并必须由显式确认产生（confirmedBy 不能为空）',
            retryable: false,
            resource: contactId,
          },
        };
      }
      const kinds = new Set([...contact.identities, ...keys].map((key) => key.kind));
      if (kinds.size < 2) {
        return {
          ok: false,
          error: {
            code: 'INVALID_ARGUMENT',
            message: '跨平台合并至少需要两个不同平台的识别键',
            retryable: false,
            resource: contactId,
          },
        };
      }
      const mergedKeys = [...contact.identities];
      for (const key of keys) {
        if (!mergedKeys.some((existing) => identityKeyEquals(existing, key))) mergedKeys.push(key);
      }
      const at = toIso(now());
      const link: CrossPlatformLink = {
        contactId: contact.contactId,
        identities: mergedKeys,
        confirmedBy,
        confirmedAt: at,
        revision: contact.revision + 1,
      };
      linkRecords.push(link);
      contacts.set(contactId, { ...contact, identities: mergedKeys, revision: contact.revision + 1 });
      return { ok: true, value: link };
    },

    split(contactId) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      const active = linkRecords.filter((item) => item.contactId === contactId && item.splitAt === undefined);
      if (active.length === 0) {
        return {
          ok: false,
          error: {
            code: 'ILLEGAL_STATE',
            message: '没有可拆分的合并关系',
            retryable: false,
            resource: contactId,
          },
        };
      }
      const at = toIso(now());
      for (let i = 0; i < linkRecords.length; i += 1) {
        const item = linkRecords[i];
        if (item !== undefined && item.contactId === contactId && item.splitAt === undefined) {
          linkRecords[i] = { ...item, splitAt: at, revision: item.revision + 1 };
        }
      }
      const next: Contact = { ...contact, revision: contact.revision + 1 };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    links(contactId) {
      return contactId === undefined ? [...linkRecords] : linkRecords.filter((item) => item.contactId === contactId);
    },

    attachIdentity(contactId, key) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      if (api.registeredIdentities(contactId).some((existing) => sameRegistration(existing, key))) {
        return {
          ok: false,
          error: {
            code: 'ALREADY_EXISTS',
            message: '该识别键已在当前联系人下',
            retryable: false,
            resource: contactId,
          },
        };
      }
      const owner = key.kind === 'pending-platform' ? undefined : api.findByKey(key);
      if (owner !== undefined && owner.contactId !== contact.contactId) {
        return {
          ok: false,
          error: {
            code: 'ALREADY_EXISTS',
            message: `该识别键已归属联系人 ${owner.contactId}：不允许把两个人串成一条`,
            retryable: false,
            resource: owner.contactId,
          },
        };
      }
      if (key.kind === 'pending-platform') displayKeys.set(contactId, [...displayKeys.get(contactId) ?? [], key]);
      const identities = key.kind === 'pending-platform' ? contact.identities : [...contact.identities, key];
      const next: Contact = { ...contact, identities, revision: contact.revision + 1 };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    detachIdentity(contactId, key) {
      const contact = contacts.get(contactId);
      if (contact === undefined) return notFound(contactId);
      if (!api.registeredIdentities(contactId).some((existing) => sameRegistration(existing, key))) {
        return {
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: '该联系人下没有这条识别键',
            retryable: false,
            resource: contactId,
          },
        };
      }
      if (key.kind === 'pending-platform') {
        const remaining = (displayKeys.get(contactId) ?? []).filter((existing) => !sameRegistration(existing, key));
        if (remaining.length === 0) displayKeys.delete(contactId);
        else displayKeys.set(contactId, remaining);
      }
      const identities = contact.identities.filter((existing) => !sameRegistration(existing, key));
      const next: Contact = { ...contact, identities, revision: contact.revision + 1 };
      contacts.set(contactId, next);
      return { ok: true, value: next };
    },

    registeredIdentities(contactId) {
      return [...contacts.get(contactId)?.identities ?? [], ...displayKeys.get(contactId) ?? []];
    },
  };

  return api;
}
