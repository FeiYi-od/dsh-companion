/** 持久化唯一活动角色的生活状态；沿用数据库事务和备份。 */
export const MIGRATION_004_SQL = `
create table companion_life_snapshot (
  id integer primary key check (id = 1),
  persona_hash text not null,
  payload text not null,
  updated_at text not null
);
`
