import { randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { AnyPlatformIdentityKey, PlatformIdentityKey } from '../../contracts/identity.ts'
import { identityKeyEquals, type ContactStore } from '../../core/identity/contacts.ts'
import { assertWritableWechatId } from '../../core/identity/platforms.ts'
import { canonicalPlatform, type PersonAccount, type PersonDirectory } from '../../core/memory/person-directory.ts'
import { isPlatformId, type PlatformId } from '../../core/platform/registry.ts'

export interface OwnerBinding {
  readonly platform: PlatformId
  readonly accountId: string
  readonly nickname?: string
  readonly peerId?: string
  readonly state: 'verified' | 'pending-review'
  readonly peerState?: 'pending-review'
}

export class OwnerBindingError extends Error {}

const ownerPersonId = 'p-owner'
const validQq = /^[1-9]\d{4,15}$/u
const validMid = /^[1-9]\d{0,18}$/u
const legacyAlias = /^[a-zA-Z0-9_-]{4,64}$/u
const validPeer = /^wxid_[a-zA-Z0-9_-]{1,59}$/u
const accountToken = /^[^\s\p{C}]{1,80}$/u

function object(input: unknown): Record<string, unknown> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new OwnerBindingError('绑定参数无效')
  return input as Record<string, unknown>
}

export function parseOwnerBinding(input: unknown): OwnerBinding {
  return readBinding(input, false)
}

function readBinding(input: unknown, fromStorage: boolean): OwnerBinding {
  const { platform, accountId, nickname, peerId } = object(input)
  if (!isPlatformId(platform) || typeof accountId !== 'string') throw new OwnerBindingError('请提供有效的平台和账号')
  if (peerId !== undefined && (platform !== 'wechat' || typeof peerId !== 'string' || !validPeer.test(peerId))) {
    throw new OwnerBindingError('微信协议 peerId 必须是有效的 wxid_ 标识')
  }
  if (nickname !== undefined && (platform !== 'bilibili' || typeof nickname !== 'string' ||
    nickname.length > 80 || /\p{C}/u.test(nickname))) {
    throw new OwnerBindingError('B 站昵称无效')
  }
  const id = platform === 'wechat' && accountId === '' && typeof peerId === 'string' ? peerId
    : platform === 'qq' || platform === 'bilibili' || platform === 'wechat' ? accountId : accountId.normalize('NFC')
  const peerOnly = platform === 'wechat' && validPeer.test(id)
  const validAlias = platform === 'wechat' && id.trim() === id && assertWritableWechatId(id, 'admin-panel').ok
  // Older builds accepted phone numbers and other non-aliases. Keep them visible for correction only.
  const oldCandidate = fromStorage && legacyAlias.test(id) && !/^wxid_/iu.test(id)
  const valid = platform === 'qq' ? validQq.test(id)
    : platform === 'bilibili' ? validMid.test(id)
    : platform === 'wechat' ? (peerOnly ? peerId === undefined || peerId === id : validAlias || oldCandidate)
    : accountToken.test(id)
  if (!valid) throw new OwnerBindingError('账号格式无效')
  return {
    platform, accountId: id, state: platform === 'wechat' && !validAlias ? 'pending-review' : 'verified',
    ...(typeof nickname === 'string' && nickname.trim() !== '' ? { nickname: nickname.trim() } : {}),
    ...(peerOnly || typeof peerId === 'string' ? { peerId: peerOnly ? id : peerId as string, peerState: 'pending-review' } : {}),
  }
}

function identityKey(binding: OwnerBinding): AnyPlatformIdentityKey {
  const { platform, accountId, nickname, peerId } = binding
  switch (platform) {
    case 'qq': return { kind: 'qq', uin: accountId }
    case 'bilibili': return { kind: 'bilibili', mid: accountId, nickname: nickname ?? '', nicknameHistory: [], ambiguous: false }
    case 'wechat': return {
      kind: 'wechat', wechatId: binding.state === 'verified' ? accountId : null,
      pendingBindId: `owner-wechat:${accountId}`, protocol: peerId === undefined ? {} : { peerId },
    }
    case 'zhihu':
    case 'xiaoheihe': return { kind: platform, accountId }
    default: return { kind: 'pending-platform', platform, accountId }
  }
}

function accountLinks(bindings: readonly OwnerBinding[]): readonly PersonAccount[] {
  return bindings.filter((binding) => binding.state === 'verified').flatMap(({ platform, accountId, peerId }) => [
    { platform, platformUid: accountId },
    ...(peerId !== undefined && peerId !== accountId ? [{ platform, platformUid: peerId }] : []),
  ])
}

export function isActiveOwnerLink(link: PersonAccount): boolean {
  return canonicalPlatform(link.platform) !== 'wechat' || assertWritableWechatId(link.platformUid, 'admin-panel').ok
}

const linkKey = (account: PersonAccount) => JSON.stringify([canonicalPlatform(account.platform), account.platformUid])

interface StoredBindings {
  readonly bindings: readonly OwnerBinding[]
  readonly removed: readonly PersonAccount[]
}

export function createOwnerBindings(options: {
  readonly dataDir: string
  readonly db: DatabaseSync
  readonly directory: PersonDirectory
  readonly contacts?: ContactStore
  readonly fallbackContactId?: string
  readonly legacyLinks?: readonly PersonAccount[]
  readonly onRemoved?: (links: readonly PersonAccount[]) => void
}) {
  const { db, directory, contacts } = options
  const file = join(options.dataDir, 'owner-bindings.json')
  const supplied = [...new Map((options.legacyLinks ?? []).map((link) => [
    linkKey(link), { platform: canonicalPlatform(link.platform), platformUid: link.platformUid },
  ])).values()]
  const legacy = supplied.filter(isActiveOwnerLink)
  const legacyKeys = new Set(legacy.map(linkKey))
  const configured = supplied.flatMap((link) => {
    try { return [readBinding({ platform: link.platform, accountId: link.platformUid }, true)] }
    catch (error) { if (error instanceof OwnerBindingError) return []; throw error }
  })
  let stored: StoredBindings = { bindings: [], removed: [] }
  try {
    const value = object(JSON.parse(readFileSync(file, 'utf8')))
    if (!Array.isArray(value['bindings']) || !Array.isArray(value['removed'])) throw new OwnerBindingError('绑定存档格式无效')
    const bindings = value['bindings'].map((entry) => readBinding(entry, true))
    if (new Set(bindings.map((binding) => binding.platform)).size !== bindings.length) {
      throw new OwnerBindingError('绑定存档包含重复平台')
    }
    const removed = value['removed'].map((entry) => {
      const { platform, platformUid } = object(entry)
      const binding = readBinding({ platform, accountId: platformUid }, true)
      return { platform: binding.platform, platformUid: binding.accountId }
    })
    stored = { bindings, removed }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  function save(state: StoredBindings): void {
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(temp, JSON.stringify(state), { flag: 'wx', mode: 0o600, flush: true })
      renameSync(temp, file)
    } finally {
      rmSync(temp, { force: true })
    }
  }

  function effective(bindings: readonly OwnerBinding[]): readonly OwnerBinding[] {
    const keys = new Set(bindings.map((binding) => linkKey({ platform: binding.platform, platformUid: binding.accountId })))
    return [...bindings, ...configured.filter((binding) => !keys.has(linkKey({ platform: binding.platform, platformUid: binding.accountId })))]
  }

  // The directory also considers old naked IDs. Reject a merge if one of
  // those legacy candidates belongs to a different account or person.
  function validateMerge(account: PersonAccount): void {
    const { platform, platformUid } = account
    const linked = directory.personOf(platform, platformUid)
    const unknown = directory.personOf('unknown', platformUid)
    const legacyQq = ['qq', 'qq-napcat', 'qq-snowluma'].filter((alias) => alias !== platform)
      .map((alias) => `p-${alias}-${platformUid}`)
    const candidates = new Set([linked, unknown, platformUid, ...legacyQq])
    for (const person of candidates) {
      if (person === undefined || person === ownerPersonId) continue
      const links = directory.accountsOf(person)
      if (links.some((other) => other.platformUid !== platformUid ||
        (other.platform !== 'unknown' && canonicalPlatform(other.platform) !== platform))) {
        throw new OwnerBindingError('账号的旧记忆归属与其他账号冲突')
      }
      if (person === platformUid && person.startsWith('p-') && person !== linked && person !== unknown &&
        db.prepare('select 1 from memory where scope_owner_id = ? limit 1').get(person) !== undefined) {
        throw new OwnerBindingError('账号与现有记忆标识冲突')
      }
    }
    if (unknown !== undefined && unknown !== linked && db.prepare(
      "select 1 from companion_person_link where platform not in ('unknown', ?) and platform_uid = ? and person_id <> ? limit 1",
    ).get(platform, platformUid, ownerPersonId) !== undefined && platform !== 'qq') {
      throw new OwnerBindingError('旧记忆的来源平台存在歧义')
    }
  }

  function validateContacts(bindings: readonly OwnerBinding[]): void {
    const ownerId = contacts?.owner()?.contactId ?? options.fallbackContactId
    for (const binding of bindings) {
      const key = identityKey(binding)
      if (key.kind === 'pending-platform') continue
      const conflict = contacts?.list().some((contact) =>
        contact.contactId !== ownerId && contact.revokedAt === undefined && contact.identities.some((existing) =>
          identityKeyEquals(existing, key) || (existing.kind === 'wechat' && key.kind === 'wechat' &&
            key.protocol.peerId !== undefined && existing.protocol.peerId === key.protocol.peerId),
        ),
      )
      if (conflict) throw new OwnerBindingError('该账号已归属其他联系人')
    }
  }

  function synchronizeContacts(before: readonly OwnerBinding[], next: readonly OwnerBinding[]): void {
    if (contacts === undefined) return
    const contact = contacts.owner() ?? (options.fallbackContactId === undefined ? undefined : contacts.get(options.fallbackContactId))
    if (contact === undefined || (before.length === 0 && next.length === 0)) return
    if (next.length > 0 && contacts.owner() === undefined) contacts.setRelation(contact.contactId, 'owner')
    for (const binding of before) {
      if (!next.some((entry) => JSON.stringify(entry) === JSON.stringify(binding))) {
        contacts.detachIdentity(contact.contactId, identityKey(binding))
      }
    }
    const desired = next.map(identityKey)
    for (const key of contacts.registeredIdentities(contact.contactId)) {
      if (key.kind === 'qq' && !validQq.test(key.uin)) contacts.detachIdentity(contact.contactId, key)
      if (key.kind === 'bilibili' && key.mid !== undefined) {
        const replacement = desired.find((candidate) => candidate.kind === 'bilibili' && candidate.mid === key.mid)
        if (replacement?.kind === 'bilibili' && (replacement.nickname !== key.nickname || key.ambiguous)) {
          contacts.detachIdentity(contact.contactId, key)
        }
      }
    }
    for (const key of desired) {
      if (key.kind === 'bilibili' && key.mid !== undefined) {
        for (const original of contacts.get(contact.contactId)?.identities ?? []) {
          if (original.kind === 'bilibili' && original.mid === undefined && identityKeyEquals(original, key)) {
            contacts.detachIdentity(contact.contactId, original)
          }
        }
      }
      contacts.attachIdentity(contact.contactId, key)
    }
    const verification = next.some((binding) => binding.state === 'verified') ? 'verified' : 'pending-review'
    if (contacts.get(contact.contactId)?.verification !== verification) contacts.setVerification(contact.contactId, verification)
  }

  const deleteLink = db.prepare('delete from companion_person_link where platform = ? and platform_uid = ? and person_id = ?')
  function reconcile(state: StoredBindings, before: readonly OwnerBinding[], includeLegacy = false): number {
    const desired = effective(state.bindings)
    const managed = accountLinks(state.bindings)
      .filter((link) => !legacyKeys.has(linkKey(link)) && directory.personOf(link.platform, link.platformUid) !== ownerPersonId)
    validateContacts(desired)
    for (const link of managed) validateMerge(link)
    const links = includeLegacy ? [...legacy, ...managed] : managed
    const count = directory.mergeInto(ownerPersonId, links, { isOwner: true, displayName: '主人' })
    const active = new Set([...legacy, ...accountLinks(state.bindings)].map(linkKey))
    const removed = state.removed.filter((link) => !active.has(linkKey(link)))
    if (removed.length > 0) {
      db.exec('begin')
      try {
        for (const link of removed) {
          const platforms = link.platform === 'qq' ? ['qq', 'qq-napcat', 'qq-snowluma'] : [link.platform]
          for (const platform of platforms) deleteLink.run(platform, link.platformUid, ownerPersonId)
        }
        options.onRemoved?.(removed)
        db.exec('commit')
      } catch (error) {
        db.exec('rollback')
        throw error
      }
    }
    synchronizeContacts(before, desired)
    return count
  }

  // Keep revoked links in the write-ahead file until reconciliation succeeds.
  // A restart can safely replay both a merge and a revocation.
  // Revoke links created for pending candidates by older versions. Leave historical memory intact.
  const stale = effective(stored.bindings).filter((entry) => entry.state === 'pending-review')
    .flatMap(({ platform, accountId, peerId }) => [...new Set([accountId, peerId ?? accountId])]
      .filter((uid) => directory.personOf(platform, uid) === ownerPersonId)
      .map((platformUid) => ({ platform, platformUid })))
  reconcile({ ...stored, removed: [...stored.removed, ...stale] }, [], true)
  if (stored.removed.length > 0) {
    stored = { ...stored, removed: [] }
    save(stored)
  }

  let pending: { readonly state: StoredBindings; readonly before: readonly OwnerBinding[] } | undefined
  function finishPending(): number {
    if (pending === undefined) return 0
    const { state, before } = pending
    const count = reconcile(state, before)
    stored = state
    pending = undefined
    // A failure compacting the file leaves a valid, replayable journal.
    if (state.removed.length > 0) {
      try {
        save({ ...state, removed: [] })
        stored = { ...state, removed: [] }
      } catch { /* Reconcile the durable removals again on the next startup. */ }
    }
    return count
  }

  function update(bindings: readonly OwnerBinding[]) {
    const active = new Set(accountLinks(bindings).map(linkKey))
    const removed = [...stored.removed, ...accountLinks(stored.bindings).filter((link) =>
      !active.has(linkKey(link)) && !legacyKeys.has(linkKey(link)))]
    const next = { bindings, removed }
    validateContacts(effective(bindings))
    for (const link of accountLinks(bindings)) {
      if (!legacyKeys.has(linkKey(link)) && directory.personOf(link.platform, link.platformUid) !== ownerPersonId) validateMerge(link)
    }
    const before = effective(stored.bindings)
    save(next)
    pending = { state: next, before }
    return { owner: effective(bindings), mergedCount: finishPending() }
  }

  return {
    list: () => effective(stored.bindings),
    identities: (): readonly PlatformIdentityKey[] => effective(stored.bindings)
      .filter((entry) => entry.state === 'verified').map(identityKey)
      .filter((key): key is PlatformIdentityKey => key.kind !== 'pending-platform'),
    bind(input: unknown) {
      const binding = parseOwnerBinding(input)
      finishPending()
      return update([...stored.bindings.filter((entry) => entry.platform !== binding.platform), binding])
    },
    unbind(input: unknown) {
      const { platform, accountId } = object(input)
      if (!isPlatformId(platform) || (accountId !== undefined &&
        (typeof accountId !== 'string' || !accountToken.test(accountId)))) throw new OwnerBindingError('解绑参数无效')
      finishPending()
      const id = typeof accountId === 'string' ? accountId.normalize('NFC') : undefined
      const matches = (binding: OwnerBinding) =>
        binding.platform === platform && (id === undefined || binding.accountId === id || binding.peerId === id)
      const bindings = stored.bindings.filter((binding) => !matches(binding))
      if (bindings.length === stored.bindings.length) return { owner: effective(bindings), mergedCount: 0 }
      return update(bindings)
    },
  }
}
