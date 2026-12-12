/**
 * 迁移 007 · 原生表情包双端索引、下载素材清单与工作区审计（2026-12-04）
 *
 * 设计目标：
 * 1. `logical_sticker` + `logical_sticker_fts`：一份语义卡跨 QQ / 微信共用，**不存原图字节**；
 * 2. `platform_sticker_binding`：记录每张逻辑表情在 QQ (`emoji_id`) 与微信 (`md5` + `length`) 的远端映射及 `pending_sync` 队列；
 * 3. `download_asset_manifest`：区分 `sticker_import`（入库即删）与 `share_asset`（分享保留）的生命周期；
 * 4. `workspace_audit_log`：记录 Agent 自主上网采买、工作区/下载区删改文件与空间清理的可审计台账。
 *
 * 回滚：forward-only；新增表不修改既有表结构（`irreversible: false`）。
 */

export const MIGRATION_007_SQL = `
-- ---------------------------------------------------------------------------
-- 1) 逻辑表情包语义卡（跨平台共享，不存图片二进制）
-- ---------------------------------------------------------------------------
create table if not exists logical_sticker (
  logical_id   text primary key,
  content_md5  text not null unique,
  literal      text not null,
  short_desc   text not null default '',
  emotions     text not null default '[]',
  intents      text not null default '[]',
  scenes       text not null default '[]',
  avoid_when   text not null default '[]',
  aggression   real not null default 0.1,
  persona_fit  real not null default 0.8,
  source       text not null default 'web_acquire',
  source_url   text,
  created_at   integer not null,
  updated_at   integer not null,
  check (aggression between 0.0 and 1.0),
  check (persona_fit between 0.0 and 1.0),
  check (source in ('user_sync','chat_collect','web_acquire','legacy_migrated'))
);

create index if not exists idx_logical_sticker_updated
  on logical_sticker(updated_at desc);

create virtual table if not exists logical_sticker_fts using fts5(
  logical_id unindexed,
  literal,
  short_desc,
  emotions,
  intents,
  scenes,
  tokenize='unicode61'
);

-- ---------------------------------------------------------------------------
-- 2) 平台原生表情映射（QQ 收藏表情 / 微信自定义表情双端联动）
-- ---------------------------------------------------------------------------
create table if not exists platform_sticker_binding (
  logical_id      text not null references logical_sticker(logical_id) on delete cascade,
  platform        text not null,
  account_id      text not null,
  remote_emoji_id text not null default '',
  remote_length   integer,
  remote_url      text,
  sync_state      text not null default 'pending_sync',
  last_error      text,
  synced_at       integer not null,
  primary key (logical_id, platform, account_id),
  check (platform in ('qq','wechat')),
  check (sync_state in ('synced','pending_sync','deleted_remote','failed'))
);

create index if not exists idx_platform_sticker_sync
  on platform_sticker_binding(platform, account_id, sync_state);

create index if not exists idx_platform_sticker_remote
  on platform_sticker_binding(platform, remote_emoji_id);

-- ---------------------------------------------------------------------------
-- 3) 下载素材用途清单（区分入库即删 vs 分享留存）
-- ---------------------------------------------------------------------------
create table if not exists download_asset_manifest (
  asset_id           text primary key,
  root               text not null,
  relative_path      text not null,
  purpose            text not null,
  source_url         text,
  bytes              integer not null default 0,
  md5                text,
  logical_sticker_id text,
  note               text,
  status             text not null default 'active',
  created_at         integer not null,
  last_used_at       integer not null,
  check (root in ('download','work')),
  check (purpose in ('sticker_import','share_asset','workspace_temp')),
  check (status in ('active','cleaned','deleted'))
);

create index if not exists idx_download_asset_status
  on download_asset_manifest(root, status, purpose);

create index if not exists idx_download_asset_path
  on download_asset_manifest(root, relative_path);

-- ---------------------------------------------------------------------------
-- 4) 工作区与表情包自主操作审计台账
-- ---------------------------------------------------------------------------
create table if not exists workspace_audit_log (
  id          integer primary key autoincrement,
  action      text not null,
  root        text,
  target      text not null,
  outcome     text not null,
  bytes_delta integer,
  detail      text,
  at          integer not null,
  check (outcome in ('ok','denied','failed'))
);

create index if not exists idx_workspace_audit_at
  on workspace_audit_log(at desc);
`
