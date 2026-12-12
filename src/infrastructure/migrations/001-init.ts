/**
 * 基础设施 · 记忆库 DDL（迁移 001）
 *
 * 依据：`docs/memory-provider-and-ui.md` §3（该版本已实测一次执行通过：
 * 12 张表 + 6 个触发器 + 26 个索引，见 `tests/memory/probe-ddl.mjs`）。
 *
 * **为什么 DDL 是内联 TS 字符串而不是 `.sql` 文件**：
 * `package.json` 的 `files` 只包含 `lib/*.js`、`lib/types/**`、`cordis.patch.yml`、`locale/*`，
 * 独立 `.sql` 文件不会被打进产物。运行时读 `.sql` 会在发布包里直接 404。
 *
 * 作用域：只在迁移 runner 的显式事务里执行；任何业务代码不得直接 exec 本常量。
 * 失败语义：由 runner 负责「备份 → 事务 → 失败回滚 → 从备份恢复」，本文件只提供文本。
 * 不可逆：本迁移是**建库**迁移，`irreversible = true` —— 回滚只能整库从备份恢复。
 */

/** 记忆四分区（契约 `MemoryScope` 五值，见 `src/contracts/identity.ts`）。 */
export const MEMORY_SCOPE_VALUES = [
  'bot-autobiography',
  'world-public',
  'contact_private',
  'group_public',
  'platform_interaction',
] as const

/** 九类记忆（§09.1）。 */
export const MEMORY_KIND_VALUES = [
  'user_fact',
  'preference',
  'relationship',
  'promise',
  'shared_experience',
  'persona_autobiography',
  'life_event',
  'world_fact',
  'ephemeral_context',
] as const

/** 生命周期七态（§09.8）。 */
export const MEMORY_STATUS_VALUES = [
  'candidate',
  'active',
  'disputed',
  'archived',
  'forgotten',
  'merged',
  'deleted',
] as const

/**
 * 迁移 001 的 DDL 全文。
 *
 * 逐段对应设计文档：
 * - `memory` / `memory_fts` / 三个同步触发器 → §3.1 §3.2 §3.3
 * - `memory_evidence` / `memory_revision` / `memory_link` → §3.4 §3.5 §3.6
 * - `memory_embedding` / `memory_recall_log` → §3.7 §3.8
 * - `memory_tombstone` / `memory_candidate` / `memory_write_intent` → §3.9 §3.10 §3.11
 * - `schema_migration` / `memory_change_log` → §3.13 §3.14
 */
export const INIT_MIGRATION_001_SQL = `
-- ═══════════════ 1. 记忆主表（§3.1） ═══════════════
create table memory (
  id              integer primary key autoincrement,
  mem_uid         text    not null unique,
  scope           text    not null,
  scope_owner_id  text,
  persona_id      text    not null default 'default',
  world_id        text    not null default 'default',
  subject_id      text,
  subject_kind    text    not null default 'person',
  kind            text    not null,
  content         text    not null,
  search_seg      text    not null,
  occurred_at     integer,
  recorded_at     integer not null,
  source_kind     text    not null,
  source_ref      text,
  confidence      real    not null default 0.8,
  importance      integer not null default 3,
  salience_user   integer not null default 0,
  status          text    not null default 'candidate',
  revision        integer not null default 1,
  fact_key        text,
  valid_from      integer,
  valid_to        integer,
  superseded_by   integer references memory(id),
  conflict_group  text,
  last_recalled_at integer,
  recall_count    integer not null default 0,
  pinned          integer not null default 0,
  archived        integer not null default 0,
  privacy_level   integer not null default 1,
  evidence_count  integer not null default 0,
  session_id      text,
  idem_key        text    not null,
  deleted_at      integer,
  delete_reason   text,
  created_at      integer not null,
  updated_at      integer not null,
  check (scope in ('bot-autobiography','world-public','contact_private','group_public','platform_interaction')),
  check (kind in ('user_fact','preference','relationship','promise','shared_experience',
                  'persona_autobiography','life_event','world_fact','ephemeral_context')),
  check (status in ('candidate','active','disputed','archived','forgotten','merged','deleted')),
  check (importance between 1 and 5),
  check (confidence between 0.0 and 1.0),
  check (privacy_level between 1 and 3),
  check (scope in ('bot-autobiography','world-public') or scope_owner_id is not null)
);

-- ═══════════════ 2. 索引（§3.2） ═══════════════
create index idx_mem_scope_time   on memory(scope, scope_owner_id, status, occurred_at desc, id desc);
create index idx_mem_subject      on memory(subject_id, kind, status);
create index idx_mem_factkey      on memory(fact_key, status) where fact_key is not null;
create index idx_mem_conflict     on memory(conflict_group) where conflict_group is not null;
create index idx_mem_timeline     on memory(status, occurred_at desc, id desc);
create index idx_mem_portrait     on memory(status, archived, kind, importance desc, updated_at desc);
create index idx_mem_recall       on memory(status, archived, last_recalled_at);
create index idx_mem_session      on memory(session_id, recorded_at desc);
create unique index uq_mem_idem   on memory(idem_key);

-- ═══════════════ 3. FTS5（external content）+ 同步触发器（§3.3） ═══════════════
-- contentless 两种形态都【不能 rebuild】，而备份恢复后必须 rebuild，故必须用 external content。
create virtual table memory_fts using fts5(
  search_seg,
  content='memory',
  content_rowid='id',
  tokenize='unicode61 remove_diacritics 2',
  columnsize=1,
  detail=full
);

create trigger trg_mem_fts_ai after insert on memory begin
  insert into memory_fts(rowid, search_seg) values (new.id, new.search_seg);
end;

create trigger trg_mem_fts_ad after delete on memory begin
  insert into memory_fts(memory_fts, rowid, search_seg) values('delete', old.id, old.search_seg);
end;

create trigger trg_mem_fts_au after update of search_seg on memory begin
  insert into memory_fts(memory_fts, rowid, search_seg) values('delete', old.id, old.search_seg);
  insert into memory_fts(rowid, search_seg) values (new.id, new.search_seg);
end;

-- ═══════════════ 4. 增量变更日志（§3.14） ═══════════════
-- 必须无外键、不级联：memory_revision 会随记忆级联删除，用它当游标会丢删除事件。
create table memory_change_log (
  seq            integer primary key autoincrement,
  kind           text    not null,
  mem_uid        text    not null,
  scope          text    not null,
  scope_owner_id text,
  revision       integer not null,
  op             text    not null,
  at             integer not null
);
create index idx_cl_seq   on memory_change_log(seq);
create index idx_cl_uid   on memory_change_log(mem_uid, seq desc);
create index idx_cl_scope on memory_change_log(scope, seq);

create trigger trg_mem_cl_ai after insert on memory begin
  insert into memory_change_log(kind, mem_uid, scope, scope_owner_id, revision, op, at)
  values('created', new.mem_uid, new.scope, new.scope_owner_id, new.revision, 'insert', new.updated_at);
end;

create trigger trg_mem_cl_au after update on memory begin
  insert into memory_change_log(kind, mem_uid, scope, scope_owner_id, revision, op, at)
  values(
    case when old.status <> new.status then 'state-changed' else 'updated' end,
    new.mem_uid, new.scope, new.scope_owner_id, new.revision,
    case when old.status <> new.status then 'state' else 'update' end,
    new.updated_at);
end;

create trigger trg_mem_cl_ad after delete on memory begin
  insert into memory_change_log(kind, mem_uid, scope, scope_owner_id, revision, op, at)
  values('deleted', old.mem_uid, old.scope, old.scope_owner_id, old.revision, 'delete', old.updated_at);
end;

-- ═══════════════ 5. 证据链（§3.4） ═══════════════
create table memory_evidence (
  id           integer primary key autoincrement,
  memory_id    integer not null references memory(id) on delete cascade,
  ev_kind      text    not null,
  ref_table    text,
  ref_id       text,
  quote        text,
  locator      text,
  trust_level  text    not null,
  captured_at  integer not null,
  session_id   text,
  message_id   text
);
create index idx_ev_memory  on memory_evidence(memory_id, captured_at);
create index idx_ev_message on memory_evidence(message_id) where message_id is not null;

-- ═══════════════ 6. 修订记录（§3.5，只增不改） ═══════════════
create table memory_revision (
  id          integer primary key autoincrement,
  memory_id   integer not null references memory(id) on delete cascade,
  revision    integer not null,
  change      text    not null,
  before_json text,
  after_json  text,
  actor       text    not null,
  reason      text,
  created_at  integer not null
);
create unique index uq_rev    on memory_revision(memory_id, revision);
create index idx_rev_time     on memory_revision(created_at desc);

-- ═══════════════ 7. 关系图（§3.6） ═══════════════
-- 多态表（src_type/dst_type）：无法用外键 on delete cascade，删除记忆时必须显式 DELETE。
create table memory_link (
  id          integer primary key autoincrement,
  src_type    text not null,
  src_id      text not null,
  dst_type    text not null,
  dst_id      text not null,
  relation    text not null,
  scope       text not null,
  valid_from  integer,
  valid_to    integer,
  source      text not null,
  confidence  real not null default 1.0,
  created_at  integer not null
);
create unique index uq_link   on memory_link(src_type, src_id, dst_type, dst_id, relation);
create index idx_link_src     on memory_link(src_type, src_id, relation);
create index idx_link_dst     on memory_link(dst_type, dst_id, relation);
create index idx_link_scope   on memory_link(scope);

-- ═══════════════ 8. 可选向量（§3.7） ═══════════════
create table memory_embedding (
  memory_id  integer not null references memory(id) on delete cascade,
  model      text    not null,
  dims       integer not null,
  vector     blob    not null,
  created_at integer not null,
  primary key (memory_id, model)
);

-- ═══════════════ 9. 召回日志（§3.8） ═══════════════
create table memory_recall_log (
  id           integer primary key autoincrement,
  memory_id    integer not null references memory(id) on delete cascade,
  session_id   text,
  turn_id      text,
  query        text,
  score        real, rel real, imp real, decay real, boost real,
  coverage     real, rank_norm real, bm25 real, age_days real, half_life_days real,
  path         text,
  matched_seg  text,
  rank         integer,
  injected     integer not null default 0,
  notes        text,
  reason       text,
  created_at   integer not null
);
create index idx_rlog_memory  on memory_recall_log(memory_id, created_at desc);
create index idx_rlog_session on memory_recall_log(session_id, created_at desc);

-- ═══════════════ 10. 删除墓碑（§3.9） ═══════════════
-- 备份恢复按 content_hash 拦截"无提示复活"；墓碑只存指纹与元数据，不存正文。
create table memory_tombstone (
  mem_uid       text primary key,
  content_hash  text not null,
  scope         text not null,
  subject_id    text,
  fact_key      text,
  deleted_at    integer not null,
  delete_reason text,
  actor         text not null,
  purge_after   integer
);
create index idx_tomb_scope on memory_tombstone(scope, subject_id);
create index idx_tomb_hash  on memory_tombstone(content_hash);

-- ═══════════════ 11. 抽取候选（§3.10，与正式表物理分离，§06.11） ═══════════════
create table memory_candidate (
  id           integer primary key autoincrement,
  idem_key     text    not null unique,
  payload_json text    not null,
  status       text    not null,
  reject_code  text,
  reason       text,
  source_kind  text    not null,
  source_ref   text,
  session_id   text,
  trust_level  text    not null,
  turn_id      text,
  created_at   integer not null,
  decided_at   integer,
  decided_by   text
);
create index idx_cand_pending on memory_candidate(status, created_at);

-- ═══════════════ 12. 写入意图（§3.11，写超时不产生双份） ═══════════════
create table memory_write_intent (
  idem_key     text primary key,
  payload_json text    not null,
  target       text    not null,
  state        text    not null,
  attempts     integer not null default 0,
  last_error   text,
  created_at   integer not null,
  updated_at   integer not null
);
create index idx_intent_state on memory_write_intent(state, updated_at);

-- ═══════════════ 13. 迁移记账（§3.13） ═══════════════
create table schema_migration (
  version      integer primary key,
  name         text    not null,
  applied_at   integer not null,
  duration_ms  integer not null,
  checksum     text    not null,
  backup_path  text,
  status       text    not null
);
`
