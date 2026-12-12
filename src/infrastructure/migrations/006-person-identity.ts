/**
 * 迁移 006 · 一个人，多个平台账号（2026-11-15）
 *
 * ## 要解决的问题
 *
 * 记忆的归属原来是「平台账号」：
 * ```text
 * scope = 'contact_private'
 * scope_owner_id = '100000001'    ← QQ 号
 * scope_owner_id = '100000002'     ← B 站 UID（同一个人）
 * ```
 * 于是同一个人的记忆被平台劈成两半：在 QQ 说过的事，到 B 站她就不记得了。
 * 用户的原话是「QQ 和 B 站只是这个人在刷不同的平台，不存在记忆隔离」。
 *
 * ## 改法
 *
 * 在「平台账号」之上加一层「人」：
 * ```text
 * person-owner            ← 一个人
 *   ├── qq      100000001
 *   └── bilibili 100000002
 * ```
 * 记忆仍然只认一个 `scope_owner_id`，但它从此存的是 **person_id**，
 * 不再是平台内 id。检索逻辑一行不用改，跨平台自然就通了。
 *
 * ## 为什么加表而不是加列
 *
 * 一个人可能有三五个账号，还可能换号 —— 一对多的关系不能塞进 `memory` 表的列里。
 * `person_link` 存「哪个平台账号属于哪个人」，`person` 存人的显示名与标记。
 *
 * ## 回滚
 *
 * 建表可逆，但**数据迁移**（把 `scope_owner_id` 从平台 id 改成 person_id）
 * 不可逆 —— 按 §13.3 forward-only 约定，回滚手段是从迁移前备份整库恢复。
 * 迁移前的备份文件名带 `bak-personlink-` 前缀。
 */

export const MIGRATION_006_SQL = `
-- ---------------------------------------------------------------------------
-- 1) 人
-- ---------------------------------------------------------------------------

-- 一个人。目前只用来做"跨平台同一个人"，不承载人格（人格在 persona 层）。
create table if not exists companion_person (
  person_id    text primary key,
  -- 显示名，仅用于日志与面板；不参与判定。
  display_name text,
  -- 是否是"主人"。多平台部署时用来快速找出所有属于主人的账号。
  is_owner     integer not null default 0,
  created_at   integer not null,
  updated_at   integer not null
);

-- ---------------------------------------------------------------------------
-- 2) 平台账号 → 人
-- ---------------------------------------------------------------------------

-- 一个平台账号只属于一个人（唯一约束保证不会一人两主）。
-- 同一个人在同一个平台有多个账号时要建两条记录，都指向同一个 person_id。
create table if not exists companion_person_link (
  platform     text not null,
  platform_uid text not null,
  person_id    text not null references companion_person(person_id) on delete cascade,
  -- 观察到的显示名（QQ 群名片 / B 站昵称），随时可被覆盖
  nickname     text,
  created_at   integer not null,
  updated_at   integer not null,
  primary key (platform, platform_uid)
);

create index if not exists idx_person_link_person
  on companion_person_link(person_id);

-- 记忆按人检索是热路径：给 scope_owner_id 补一个索引（原来只在复合索引里出现过）。
create index if not exists idx_mem_owner
  on memory(scope_owner_id, kind, status);

-- ---------------------------------------------------------------------------
-- 3) 把已有数据迁到"人"
-- ---------------------------------------------------------------------------

-- 3.1 每个已有的 scope_owner_id 先各自成为一个人（默认一对一，不猜谁和谁是同一个人）。
--     真正的合并由配置里的 OWNER_LINKS 在启动时完成 —— 迁移脚本不读环境变量。
insert into companion_person (person_id, display_name, is_owner, created_at, updated_at)
select distinct
  'p-' || scope_owner_id,
  null,
  0,
  cast(strftime('%s','now') as integer) * 1000,
  cast(strftime('%s','now') as integer) * 1000
from memory
where scope_owner_id is not null
  and scope_owner_id <> ''
  and deleted_at is null
  and not exists (select 1 from companion_person p where p.person_id = 'p-' || memory.scope_owner_id);

-- 3.2 建账号链接（平台未知时先记 'unknown'，启动时按实际平台纠正）
insert or ignore into companion_person_link (platform, platform_uid, person_id, nickname, created_at, updated_at)
select distinct
  'unknown',
  scope_owner_id,
  'p-' || scope_owner_id,
  null,
  cast(strftime('%s','now') as integer) * 1000,
  cast(strftime('%s','now') as integer) * 1000
from memory
where scope_owner_id is not null
  and scope_owner_id <> ''
  and deleted_at is null;

-- 3.3 记忆的 owner 从平台 id 改成 person_id。
--
-- 只在还没有被改过时执行（scope_owner_id 不以 p- 开头），重复跑不会叠加前缀。
update memory
set scope_owner_id = 'p-' || scope_owner_id
where scope_owner_id is not null
  and scope_owner_id <> ''
  and scope_owner_id not like 'p-%';
`
