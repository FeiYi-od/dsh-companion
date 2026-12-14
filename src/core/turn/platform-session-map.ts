/**
 * 平台会话 ↔ DSH 会话的持久映射（P0-C / 目录 04.1）。
 *
 * 依据：目录 §04.1「一个人一个会话」——**不是**一个全局会话。
 * 私聊与群聊必须各自独立：同一个群里的人不该共享"她的私人对话状态"，
 * 同一个人换私聊也不该复用群里的会话。
 *
 * 失败语义：
 * - 表不存在/写不进去 → 返回 `Result` 失败（`STORAGE_UNAVAILABLE`），**不抛异常**；
 * - `ensure` 必须**幂等**：同一 `conversation` 反复调用只建一行（`created:false`）。
 *
 * 超时行为：本模块全部同步（`node:sqlite` 同步驱动），不涉及超时。
 *
 * 为什么单独一张表而不是塞进 `memory`：
 * `memory.scope_owner_id` 是"记忆属于谁"，会话映射是"对话从哪里恢复"，
 * 两者混用会让归属语义再次分裂（P0-A 刚修过 `ownerId` 传会话键的 bug）。
 */
import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

import type { Result } from '../../contracts/common.ts'
import { fail, ok } from '../memory/result.ts'

/** 平台会话绑定的入参。 */
export interface PlatformSessionEnsureInput {
  /** Only from the authenticated Bilibili ingress, never inferred from a conversation string. */
  readonly verifiedBilibiliSender?: string
  readonly platform: string
  readonly endpointId: string
  /** 会话键，例如 `snowluma:private:100000001`。 */
  readonly conversation: string
  readonly kind: 'private' | 'group'
}

/** 平台会话映射端口。 */
export interface PlatformSessionMap {
  /** 找到或创建一个绑定（幂等）。 */
  ensure(input: PlatformSessionEnsureInput): Result<{ readonly dshSessionId: string; readonly created: boolean }>
  /** 冷恢复：按会话键查回 sessionId。 */
  lookup(conversation: string): string | undefined
  /** 反向查找：收到 `assistant/message` 时要知道回发到哪个会话。 */
  lookupBySession(dshSessionId: string): {
    readonly conversation: string
    readonly kind: 'private' | 'group'
    readonly platform: string
    readonly endpointId: string
  } | undefined
  /** 解绑（会话被删/账号变更时）。 */
  /**
   * 用**指定的** sessionId 建映射（2026-11-09）。
   *
   * `ensure()` 会自己造 id，而"旧会话日志损坏、必须换新 id"时我们已经
   * 先 create 了新会话 —— 那时必须让映射存**那个** id，否则映射指的
   * 和实际活着的是两个不同会话（`mappedButNotLive` 永远 true）。
   */
  bind(conversation: string, sessionId: string): void
  unbind(conversation: string): void
  /** 绑定条数（能力表/面板用）。 */
  count(): number
  /** 最近一次 `ensure` 的时间（毫秒），便于能力表说明"最近入队"。 */
  lastSeenAt(): number | undefined

  // ── 会话 ↔ 联系人绑定（2026-11-07 新增）────────────────────────────────────
  /**
   * 把某个平台会话绑定到联系人（幂等；同一会话换人会覆盖并返回旧值）。
   *
   * 为什么放在这张表：`platform_session` 已是"平台会话 → DSH 会话"的唯一映射，
   * 联系人归属是同一件事的另一半。**必须持久化** —— 内存 Map 重启即空，
   * 那是 `identity-binding` 长期 degraded 的根因。
   */
  bindContact(conversation: string, contactId: string): Result<{ readonly previous?: string }>
  /** 按会话键查联系人（冷恢复入口）。 */
  lookupContact(conversation: string): string | undefined
  /** 按 DSH 会话 id 查联系人（`resolveContactId(sessionId)` 的持久化兜底）。 */
  lookupContactBySession(dshSessionId: string): string | undefined
  /** 已绑定的会话数（能力表用；0 说明还没收到过真实消息）。 */
  boundContactCount(): number
}

export interface PlatformSessionMapOptions {
  readonly now?: () => number
  /** 生成新的 DSH 会话 id；注入点便于测试固定值。 */
  readonly newSessionId?: () => string
}

const CREATE_TABLE_SQL = `
create table if not exists platform_session (
  conversation   text primary key,
  platform       text not null,
  endpoint_id    text not null,
  kind           text not null,
  dsh_session_id text not null,
  created_at     integer not null,
  last_seen_at   integer not null
)
`

/**
 * 会话 ↔ 联系人绑定列（2026-11-07 新增）。
 *
 * 为什么加在这里而不是另建一张表：
 * `platform_session` 已经是"平台会话 → DSH 会话"的**唯一**映射表，
 * 联系人归属是同一件事的另一半（这个会话在跟谁说话）。
 * 拆两张表会带来"两边不一致"的新故障模式，而它们本来就该同生同灭。
 *
 * 为什么必须持久化：`sessionContacts` 是内存 Map，重启即空 ——
 * 这正是 `identity-binding` 长期 `degraded` 的根因（`resolveContactId()` 恒返回 `''`）。
 */
const CONTACT_COLUMN_SQL = `alter table platform_session add column contact_id text`

/**
 * 建映射端口。
 *
 * 表在这里**幂等创建**（`create table if not exists`），没有走迁移：
 * 迁移版本号是 dev-life 的资产（P0 期间正在改动），
 * 而这张表只有本模块读写、且 `if not exists` 语义天然安全。
 * 等 P0 收口后可以把它挪进迁移，届时这段 DDL 删掉即可。
 */
export function createPlatformSessionMap(
  db: DatabaseSync,
  options: PlatformSessionMapOptions = {},
): PlatformSessionMap {
  const now = options.now ?? (() => Date.now())
  const newSessionId = options.newSessionId ?? (() => `companion-${randomUUID()}`)
  let lastSeen: number | undefined
  let schemaReady = false

  const ensureTable = (): Result<true> => {
    if (schemaReady) return ok(true)
    try {
      db.exec(CREATE_TABLE_SQL)
      /**
       * 旧库升级：`contact_id` 是后加的列，`create table if not exists` 不会补。
       *
       * 用 `pragma table_info` 先查再加，而不是"try alter / catch 忽略"：
       * 后者会把**真实的写失败**（磁盘满、库只读）也吞掉，
       * 然后我们以为列已存在，实际没有 —— 又是一次"看起来做了"。
       */
      const columns = db.prepare('pragma table_info(platform_session)').all() as { name?: string }[]
      const hasContact = columns.some((column) => column.name === 'contact_id')
      if (!hasContact) db.exec(CONTACT_COLUMN_SQL)
      schemaReady = true
      return ok(true)
    } catch (error) {
      return fail('UNAVAILABLE', 'platform_session 表建不了', {
        retryable: false,
        detail: { reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown' },
      })
    }
  }

  return {
    ensure(input) {
      const ready = ensureTable()
      if (!ready.ok) return ready as Result<{ readonly dshSessionId: string; readonly created: boolean }>
      const at = now()
      lastSeen = at
      try {
        // 先查后插（单进程同步驱动，不存在并发窗口）。
        const existing = db
          .prepare('select dsh_session_id from platform_session where conversation = ?')
          .get(input.conversation) as { dsh_session_id: string } | undefined
        if (existing !== undefined) {
          const sender = input.verifiedBilibiliSender
          const verifiedDm = input.platform === 'bilibili' && input.kind === 'private' &&
            sender !== undefined && /^[1-9]\d{0,19}$/u.test(sender) && input.conversation === 'bilibili:dm:' + sender &&
            /^bilibili-[1-9]\d{0,19}$/u.test(input.endpointId)
          if (verifiedDm) {
            // Old releases hard-coded "qq" for Bilibili. Keep the same session and contact.
            db.prepare("update platform_session set platform = 'bilibili', endpoint_id = ? " +
              "where conversation = ? and kind = 'private' and platform = 'qq'").run(input.endpointId, input.conversation)
          }
          db.prepare('update platform_session set last_seen_at = ? where conversation = ?').run(at, input.conversation)
          return ok({ dshSessionId: existing.dsh_session_id, created: false })
        }
        const dshSessionId = newSessionId()
        db.prepare(
          `insert into platform_session (conversation, platform, endpoint_id, kind, dsh_session_id, created_at, last_seen_at)
           values (?, ?, ?, ?, ?, ?, ?)`,
        ).run(input.conversation, input.platform, input.endpointId, input.kind, dshSessionId, at, at)
        return ok({ dshSessionId, created: true })
      } catch (error) {
        return fail('UNAVAILABLE', '平台会话映射写入失败', {
          retryable: true,
          detail: { reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown' },
        })
      }
    },

    lookup(conversation) {
      const ready = ensureTable()
      if (!ready.ok) return undefined
      const row = db
        .prepare('select dsh_session_id from platform_session where conversation = ?')
        .get(conversation) as { dsh_session_id: string } | undefined
      return row?.dsh_session_id
    },

    lookupBySession(dshSessionId) {
      const ready = ensureTable()
      if (!ready.ok) return undefined
      const row = db
        .prepare('select conversation, kind, platform, endpoint_id from platform_session where dsh_session_id = ?')
        .get(dshSessionId) as { conversation: string; kind: string; platform: string; endpoint_id: string } | undefined
      if (row === undefined || (row.kind !== 'private' && row.kind !== 'group')) return undefined
      return { conversation: row.conversation, kind: row.kind, platform: row.platform, endpointId: row.endpoint_id }
    },

    bind(conversation, sessionId) {
      const ready = ensureTable()
      if (!ready.ok) return
      /*
       * upsert：同一个会话可能已经有一行（指向坏掉的旧 id）。
       * 直接 replace 比 "先删再插" 少一次写，也避免中途失败留空表。
       */
      db.prepare(
        'insert into platform_session (platform, endpoint_id, kind, conversation, dsh_session_id, contact_id, created_at, last_seen_at) ' +
          'values (?, ?, ?, ?, ?, null, ?, ?) ' +
          'on conflict(conversation) do update set dsh_session_id = excluded.dsh_session_id, last_seen_at = excluded.last_seen_at',
      ).run(
        conversation.includes(':group:') ? 'qq-group' : 'qq',
        '',
        conversation.includes(':group:') ? 'group' : 'private',
        conversation,
        sessionId,
        now(),
        now(),
      )
    },

    unbind(conversation) {
      const ready = ensureTable()
      if (!ready.ok) return
      db.prepare('delete from platform_session where conversation = ?').run(conversation)
    },

    count() {
      const ready = ensureTable()
      if (!ready.ok) return 0
      const row = db.prepare('select count(*) as c from platform_session').get() as { c: number } | undefined
      return row?.c ?? 0
    },

    lastSeenAt() {
      return lastSeen
    },

    // ── 会话 ↔ 联系人绑定（2026-11-07）──────────────────────────────────────

    bindContact(conversation, contactId) {
      const ready = ensureTable()
      if (!ready.ok) return ready as Result<{ readonly previous?: string }>
      const trimmed = contactId.trim()
      if (trimmed === '') {
        return fail('INVALID_ARGUMENT', 'contactId 不能为空', { retryable: false })
      }
      try {
        const existing = db
          .prepare('select contact_id from platform_session where conversation = ?')
          .get(conversation) as { contact_id: string | null } | undefined
        if (existing === undefined) {
          // 会话还没建映射就要求绑定：这是调用顺序错误，不能静默造一行（会得到没有 dsh_session_id 的孤儿行）
          return fail('NOT_FOUND', '该会话还没有映射，先 ensure() 再 bindContact()', { retryable: false })
        }
        const previous = existing.contact_id ?? undefined
        if (previous === trimmed) return ok({})
        db.prepare('update platform_session set contact_id = ? where conversation = ?').run(trimmed, conversation)
        return ok(previous === undefined ? {} : { previous })
      } catch (error) {
        return fail('UNAVAILABLE', '会话联系人绑定写入失败', {
          retryable: true,
          detail: { reason: error instanceof Error ? error.message.slice(0, 80) : 'unknown' },
        })
      }
    },

    lookupContact(conversation) {
      const ready = ensureTable()
      if (!ready.ok) return undefined
      const row = db
        .prepare('select contact_id from platform_session where conversation = ?')
        .get(conversation) as { contact_id: string | null } | undefined
      const value = row?.contact_id
      return value === null || value === undefined || value === '' ? undefined : value
    },

    lookupContactBySession(dshSessionId) {
      const ready = ensureTable()
      if (!ready.ok) return undefined
      const row = db
        .prepare('select contact_id from platform_session where dsh_session_id = ?')
        .get(dshSessionId) as { contact_id: string | null } | undefined
      const value = row?.contact_id
      return value === null || value === undefined || value === '' ? undefined : value
    },

    boundContactCount() {
      const ready = ensureTable()
      if (!ready.ok) return 0
      const row = db
        .prepare("select count(*) as c from platform_session where contact_id is not null and contact_id <> ''")
        .get() as { c: number } | undefined
      return row?.c ?? 0
    },
  }
}
