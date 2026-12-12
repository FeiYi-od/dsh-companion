import { createHash } from 'node:crypto'
import { chmodSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  canonicalizeNewItem, createDeferredInboxStore, ensureStorageDirectory, MAX_FILE_BYTES, MAX_ITEM_BYTES, MAX_ITEMS,
  type DeferredInboxItem, type DeferredInboxStore,
} from './deferred-inbox.ts'

export interface DurableItem<T> extends DeferredInboxItem<T> {
  readonly state?: 'queued' | 'sending' | 'review'
  readonly retryAt?: number
  readonly attempts?: number
}

export interface DurableInbox<T extends object> extends DeferredInboxStore<T> {
  list(): readonly DurableItem<T>[]
  has?(id: string): boolean
  transition?(ids: readonly string[], action: 'sending' | 'waiting' | 'retry' | 'review'): void
  close?(): void
}

const fingerprint = (id: string) => createHash('sha256').update(id).digest('hex')

/** Single host writer. A restart during external I/O cannot establish whether the recipient got the reply. */
export function createSqliteInbox<T extends object>(
  file: string, legacyFile: string, keyOf: (payload: T) => string, now: () => number = Date.now,
): DurableInbox<T> {
  ensureStorageDirectory(dirname(file))
  const db = new DatabaseSync(file)
  function transaction<R>(work: () => R): R {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = work()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  try {
    chmodSync(file, 0o600)
    db.exec(`PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS inbox(
        id TEXT PRIMARY KEY, item TEXT NOT NULL, bytes INTEGER NOT NULL,
        state TEXT NOT NULL DEFAULT 'queued' CHECK(state IN ('queued','sending','review')),
        attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS receipts(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS receipt_expiry ON receipts(expires);`)

    const exists = db.prepare('SELECT 1 FROM inbox WHERE id = ?')
    const receipt = db.prepare('SELECT 1 FROM receipts WHERE hash = ? AND expires > ?')
    const count = db.prepare('SELECT count(*) AS n, coalesce(sum(bytes), 0) AS total FROM inbox')
    const insert = db.prepare('INSERT INTO inbox(id,item,bytes) VALUES(?,?,?)')
    const remove = db.prepare('DELETE FROM inbox WHERE id = ?')
    const mark = db.prepare('INSERT OR REPLACE INTO receipts(hash,expires) VALUES(?,?)')
    const purge = db.prepare('DELETE FROM receipts WHERE expires <= ?')
    const change = db.prepare(`UPDATE inbox SET state=?, attempts=attempts+?,
      retry_at=CASE WHEN ? THEN ? + min(300000, 10000 << min(attempts,5)) ELSE 0 END WHERE id=?`)
    const rows = db.prepare('SELECT id,state,attempts,retry_at FROM inbox ORDER BY rowid')
    const read = db.prepare('SELECT item FROM inbox WHERE id=?')
    // Reuse parsed envelopes across background polls. Never expose them through panel diagnostics.
    const cache = new Map<string, DeferredInboxItem<T>>()
    const has = (id: string) => Boolean(exists.get(id) || receipt.get(fingerprint(id), now()))
    function put(item: DeferredInboxItem<T>) {
      const canonical = canonicalizeNewItem(item)
      if (has(item.id)) return 'duplicate' as const
      const text = JSON.stringify(canonical)
      const bytes = Buffer.byteLength(text)
      const size = count.get()!
      if (Number(size.n) >= MAX_ITEMS || bytes > MAX_ITEM_BYTES ||
          Number(size.total) + bytes > MAX_FILE_BYTES) return 'full' as const
      insert.run(item.id, text, bytes)
      return 'inserted' as const
    }
    // Commit all legacy items before clearing the old file. Re-import after an interrupted
    // migration is idempotent. A full/corrupt database must never cause a silent empty fallback.
    const legacy = createDeferredInboxStore<T>(legacyFile)
    const items = legacy.list()
    transaction(() => {
      db.exec("UPDATE inbox SET state='review' WHERE state='sending'")
      purge.run(now())
      for (const item of items) {
        if (put({ ...item, id: keyOf(item.payload) }) === 'full') throw new Error('待收队列迁移超过容量限制')
      }
    })
    legacy.remove(items.map(item => item.id))
    return {
      has,
      list() {
        return rows.all().map(row => {
          const id = String(row.id)
          let item = cache.get(id)
          if (!item) {
            item = JSON.parse(String(read.get(id)!.item)) as DeferredInboxItem<T>
            cache.set(id, item)
          }
          return { ...item, state: row.state as NonNullable<DurableItem<T>['state']>,
            retryAt: Number(row.retry_at), attempts: Number(row.attempts) }
        }).sort((a, b) => a.receivedAtMs - b.receivedAtMs)
      },
      put: (item) => transaction(() => put(item)),
      transition(ids, action) {
        const state = action === 'sending' || action === 'review' ? action : 'queued'
        const retry = Number(action === 'retry')
        transaction(() => {
          for (const id of ids) {
            const result = change.run(state, retry, retry, now(), id)
            if (action === 'sending' && !result.changes) throw new Error('待收消息已失效')
          }
        })
      },
      remove(ids) {
        if (!ids.length) return
        const at = now()
        transaction(() => {
          purge.run(at)
          for (const id of ids) {
            remove.run(id)
            // Discard the payload and keep only a short-lived digest for a repeated upstream page.
            mark.run(fingerprint(id), at + 30 * 60_000)
          }
        })
        for (const id of ids) cache.delete(id)
      },
      close() { cache.clear(); db.close() },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
