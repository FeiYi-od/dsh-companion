import type { DatabaseSync } from 'node:sqlite'

export type KnowledgeScopeMode = 'all' | 'selected' | 'off'

export interface KnowledgeScopeRule {
  readonly scopeKey: string
  readonly mode: KnowledgeScopeMode
  readonly docIds: readonly string[]
}

export const isKnowledgeScopeKey = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 512 && /^(?:platform|session):[^\s\x00-\x1f\x7f]+$/u.test(value)

export function parseKnowledgeScopeRule(value: unknown): KnowledgeScopeRule | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { scopeKey, mode, docIds } = value as Record<string, unknown>
  if (!isKnowledgeScopeKey(scopeKey) || (mode !== 'all' && mode !== 'selected' && mode !== 'off')) return undefined
  if (mode !== 'selected') {
    return docIds === undefined || (Array.isArray(docIds) && docIds.length === 0)
      ? { scopeKey, mode, docIds: [] }
      : undefined
  }
  if (!Array.isArray(docIds) || docIds.length === 0 || docIds.length > 256 ||
    !docIds.every((id) => typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/u.test(id))) return undefined
  return { scopeKey, mode, docIds: [...new Set<string>(docIds)].sort() }
}

/** Persist overrides independently of the document catalog and session runtime. */
export function createKnowledgeScopeStore(db: DatabaseSync) {
  db.exec(`create table if not exists companion_knowledge_scopes (
    scope_key text primary key,
    mode text not null check (mode in ('selected', 'off')),
    docs text not null
  )`)
  const read = db.prepare('select scope_key, mode, docs from companion_knowledge_scopes where scope_key = ?')
  const list = db.prepare('select scope_key, mode, docs from companion_knowledge_scopes order by scope_key')
  const remove = db.prepare('delete from companion_knowledge_scopes where scope_key = ?')
  const save = db.prepare(`insert into companion_knowledge_scopes (scope_key, mode, docs) values (?, ?, ?)
    on conflict(scope_key) do update set mode=excluded.mode, docs=excluded.docs`)
  const decode = (row: ReturnType<typeof read.get>): KnowledgeScopeRule | undefined => {
    if (!isKnowledgeScopeKey(row?.scope_key)) return undefined
    const scopeKey = row.scope_key
    try {
      if (typeof row.docs === 'string') {
        const rule = parseKnowledgeScopeRule({ scopeKey, mode: row.mode, docIds: JSON.parse(row.docs) })
        if (rule !== undefined && rule.mode !== 'all') return rule
      }
    } catch { /* A damaged override must never widen the allowed documents. */ }
    return { scopeKey, mode: 'off', docIds: [] }
  }
  return {
    list: () => list.all().flatMap((row) => {
      const rule = decode(row)
      return rule === undefined ? [] : [rule]
    }),
    get(scopeKey: string): KnowledgeScopeRule {
      return decode(read.get(scopeKey)) ?? { scopeKey, mode: 'all', docIds: [] }
    },
    save(rule: KnowledgeScopeRule): KnowledgeScopeRule {
      if (rule.mode === 'all') remove.run(rule.scopeKey)
      else save.run(rule.scopeKey, rule.mode, JSON.stringify(rule.docIds))
      return rule
    },
  }
}
