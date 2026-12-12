/**
 * 基础设施 · 迁移 002：收窄变更日志触发器的列范围
 *
 * 背景（实测出来的真问题）：001 里的 `trg_mem_cl_au` 是 `after update on memory`（**无列范围**），
 * 于是"复习回血"（更新 `last_recalled_at` / `recall_count`）也会往 `memory_change_log`
 * 写一条 `updated` 事件 —— 召回记账污染了增量通道，面板会收到一堆无意义的 upsert。
 *
 * 修法：把触发器改成 `after update of <有意义的列>`。SQLite 的 `UPDATE OF` 语义是
 * "SET 子句里出现了列表中的列才触发"，因此纯粹记账型的更新不再产生事件。
 *
 * 列清单的选择依据：**面板需要感知的变化**才进清单 ——
 *   状态迁移（status）、正文修订（content / search_seg）、修订号（revision）、
 *   事实键与有效期（fact_key / valid_from / valid_to / superseded_by）、归档位（archived）、
 *   置顶与重要度（pinned / importance / salience_user）、可见范围（scope / scope_owner_id / privacy_level）。
 * 刻意**不含**的：`last_recalled_at`、`recall_count`（纯记账）、`evidence_count`、
 *   `updated_at`（会随上面任一变化一起变，单独出现没有语义）。
 *
 * ⚠️ **给后来人**：001 + 002 两个迁移不是"改过主意"。
 *   001 建库时触发器必须是宽口径的（那时还没有任何"纯记账更新"的写入路径，先保证不漏事件）；
 *   等 step 2 落地了"复习回血"这种只改 `last_recalled_at` 的写入，宽口径才变成噪音源。
 *   所以 002 是对"新出现的写入路径"的响应，不是对 001 的否定。**不要再把 001 改成宽→窄**，
 *   已发布的迁移文本一律不许改（runner 会核对 checksum）。
 *
 * 回滚限制：本迁移可逆（把触发器改回无列范围即可），但没必要 —— 旧行为是 bug。
 * 故标记 `irreversible: false`，实际操作上按"不推荐回滚"处理。
 */

/** 迁移 002 的 DDL 全文。 */
export const MIGRATION_002_SQL = `
drop trigger if exists trg_mem_cl_au;

create trigger trg_mem_cl_au
after update of
  status, content, search_seg, revision,
  fact_key, valid_from, valid_to, superseded_by,
  archived, pinned, importance, salience_user,
  scope, scope_owner_id, privacy_level
on memory
begin
  insert into memory_change_log(kind, mem_uid, scope, scope_owner_id, revision, op, at)
  values(
    case when old.status <> new.status then 'state-changed' else 'updated' end,
    new.mem_uid, new.scope, new.scope_owner_id, new.revision,
    case when old.status <> new.status then 'state' else 'update' end,
    new.updated_at);
end;
`
