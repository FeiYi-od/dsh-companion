/**
 * 基础设施 · 迁移 003：持久化变更日志水位
 *
 * 背景（实测出来的真问题）：`memory_change_log` 被清理后，`min(seq)` 回到 0，
 * 于是 `minRetainedSeq()` 也回到 0、`resyncRequired = sinceSeq < minRetainedSeq - 1` 变成
 * `sinceSeq < -1` —— **永远为假**，面板拿着早被清掉的游标来拉，会以为"没有新事件"，
 * 悄悄丢掉一段时间的变更（或者拿一个荒诞游标换回空结果），属于静默数据错乱。
 *
 * 修法：把"已清理到哪个 seq"持久化下来（`memory_meta.change_log.min_retained_seq`），
 * `minRetainedSeq()` 取「现存最小 seq」与「已记录水位」的较大值。
 * 清空日志后水位仍在，过期游标能被正确判为失效。
 *
 * 为什么单独建 `memory_meta` 而不是塞进 `schema_migration`：`schema_migration` 是迁移记账表，
 * 语义是"跑过哪些迁移"；把运行期水位塞进去会让那张表同时承担两种语义，以后清理迁移历史时会踩雷。
 *
 * 回滚限制：可逆（删表即可），但删了会丢水位，故标记 `irreversible: false` 但**不推荐回滚**。
 */

/** 迁移 003 的 DDL 全文。 */
export const MIGRATION_003_SQL = `
create table memory_meta (
  key   text primary key,
  value text not null
);
`
