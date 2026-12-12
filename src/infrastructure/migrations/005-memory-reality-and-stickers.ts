/**
 * 迁移 005 · 记忆现实层级 + 提及策略 + 表情包语义卡（2026-11-10）
 *
 * ## 为什么加这两列
 *
 * 参考 `FamousBOBO/dsh-companion` 的 `companion-memory` 契约后确认：
 * 我们的记忆表在**结构上已经更全**（13 张表、冲突组、墓碑、召回日志都有），
 * 但缺两个**语义维度**，导致召回时无法区分分寸：
 *
 * ```text
 * confidence      回答「有多确定」        ← 我们已有
 * reality_level   回答「这是什么性质」    ← 本次加
 * mention_policy  回答「该怎么提」        ← 本次加
 * ```
 *
 * 举例：用户说「我是古籍修复师」（explicit_user_statement）和
 * 她在角色扮演里说「我今天吃了三碗大白饭」（roleplay_fiction），
 * 两者 confidence 可能都是 0.9，但**引用时的分寸完全不同** ——
 * 前者可以直接说，后者只能当语气，不能当事实。
 *
 * ## 为什么表情包要建表
 *
 * 原来表情包只是「静态目录 + JSON 清单」，只能按文件名猜用途。
 * 语义卡让每段动画带上「什么意思、什么时候用、什么时候别用」，
 * 她才能自己判断该发哪个。
 *
 * ## 回滚
 *
 * 加列 + 建表都是**可逆**的（drop column / drop table），
 * 但按 §13.3 forward-only 的约定，这里仍不提供 down 脚本 ——
 * 回滚手段是「从迁移前备份整库恢复」。
 */

/**
 * 记忆现实层级（`memory.reality_level`）。
 *
 * 顺序有意义：越靠前越「硬」，越靠后越「软」。
 * 注入提示词时按这个顺序决定用词强度（「你说过」/「你提过」/「我记得好像」）。
 */
export const REALITY_LEVEL_VALUES = [
  /** 用户明确陈述的事实（「我是古籍修复师」）。 */
  'explicit_user_statement',
  /** 用户随口说的，未核实（「今天好累」—— 可能只是抱怨）。 */
  'user_utterance_not_verified_fact',
  /** 从旧数据导入的（可信度取决于来源）。 */
  'imported_fact',
  /** 她自己做过的事（「我帮你改了配置」）。 */
  'bot_action',
  /** 角色扮演/虚构（「我今天吃了三碗大白饭」）。**绝不能当事实引用**。 */
  'roleplay_fiction',
  /** 推断出来的（从多条记忆归纳）。 */
  'inferred',
] as const

/**
 * 提及策略（`memory.mention_policy`）。
 *
 * 这是**每条记忆自己决定**该怎么提，不是全局规则。
 * 全局规则（`wr-memory-voice`：占比 ≤ 0.35、负面记忆需亲密度 ≥ 60）仍然生效，
 * 两者是「总闸 + 分闸」的关系。
 */
export const MENTION_POLICY_VALUES = [
  /** 可以直接说出来（「你上次说你要搬家」）。 */
  'direct',
  /** 轻轻带一句（「搬家那事儿忙完了？」）。 */
  'soft_echo',
  /** 只影响语气，不提内容（知道对方累，就说得短一点）。 */
  'tone_only',
  /** 除非对方问，否则不提（「用户讨厌香菜」）。 */
  'avoid_unless_asked',
] as const

export const MIGRATION_005_SQL = `
-- ---------------------------------------------------------------------------
-- 1) 记忆：现实层级 + 提及策略
-- ---------------------------------------------------------------------------

-- 默认 'inferred' 而不是 'explicit_user_statement'：
-- 老数据没有这个信息，宁可当「推断的」（说得软一点），也不要冒充用户原话。
alter table memory add column reality_level text not null default 'inferred';

-- 默认 'soft_echo'：老数据保守处理，轻轻带一句而不是直接说。
alter table memory add column mention_policy text not null default 'soft_echo';

-- SQLite 的 add column 不能带 check 约束（会重建表），所以用触发器兜住非法值。
-- 为什么不用「应用层校验」：库是唯一真相，绕过应用的写入（脚本、迁移、手工修）也该被拦。
create trigger trg_mem_reality_level_ins
before insert on memory
when new.reality_level not in (
  'explicit_user_statement','user_utterance_not_verified_fact',
  'imported_fact','bot_action','roleplay_fiction','inferred'
)
begin
  select raise(abort, 'memory.reality_level 非法');
end;

create trigger trg_mem_reality_level_upd
before update of reality_level on memory
when new.reality_level not in (
  'explicit_user_statement','user_utterance_not_verified_fact',
  'imported_fact','bot_action','roleplay_fiction','inferred'
)
begin
  select raise(abort, 'memory.reality_level 非法');
end;

create trigger trg_mem_mention_policy_ins
before insert on memory
when new.mention_policy not in ('direct','soft_echo','tone_only','avoid_unless_asked')
begin
  select raise(abort, 'memory.mention_policy 非法');
end;

create trigger trg_mem_mention_policy_upd
before update of mention_policy on memory
when new.mention_policy not in ('direct','soft_echo','tone_only','avoid_unless_asked')
begin
  select raise(abort, 'memory.mention_policy 非法');
end;

-- 召回时先按「能不能说」筛，再打分。这个索引让筛选不扫全表。
create index if not exists idx_mem_mention
  on memory(mention_policy, status, archived);

-- 角色扮演虚构的记忆不该进事实召回，单独索引便于排除。
create index if not exists idx_mem_reality
  on memory(reality_level, status);

-- ---------------------------------------------------------------------------
-- 2) 表情包语义卡
-- ---------------------------------------------------------------------------

-- 语义卡：每段动画「什么意思、什么时候用、什么时候别用」。
-- 和素材文件分开存：素材在 persona/packs/<id>/stickers/，卡片在库里。
-- 这样换人设时卡片跟着库走，素材可以单独同步（50 MB 不进 tarball）。
create table if not exists sticker_card (
  sticker_id   text primary key,
  category     text not null,
  -- 字面意思：「在吃东西」「被摸头」
  literal      text,
  -- JSON 数组：想达成什么（["撒娇","求投喂"]）
  intents      text,
  -- JSON 数组：什么情绪（["开心","满足"]）
  emotions     text,
  -- JSON 数组：什么场合用（["对方说饿了","饭点"]）
  scenes       text,
  -- JSON 数组：什么场合别用（["报错排查","生产事故"]）
  avoid_when   text,
  -- 0..1：攻击性/冒犯度。高的只在熟人场合用。
  aggression   real not null default 0,
  -- 0..1：这张卡有多可信（人工标 = 1.0，自动推断 = 0.5）
  confidence   real not null default 0.5,
  -- 'manual' | 'auto' | 'imported'
  source       text not null default 'auto',
  created_at   integer not null,
  updated_at   integer not null,
  check (aggression between 0.0 and 1.0),
  check (confidence between 0.0 and 1.0)
);

create index if not exists idx_sticker_cat on sticker_card(category);
create index if not exists idx_sticker_src on sticker_card(source);

-- FTS5：让她能按「对方说饿了」这种自然语言查到「eat-noodles」。
-- tokenize='unicode61' 让中文按字切；查询侧在应用层做二元组展开。
create virtual table if not exists sticker_fts using fts5(
  sticker_id unindexed,
  literal,
  intents,
  scenes,
  tokenize='unicode61'
);

-- 投递记录：发过什么、什么时候、对方有没有反应。
-- 为什么要记：避免同一段动画一天发三次（那是刷屏，不是陪伴）。
create table if not exists sticker_delivery (
  id            integer primary key autoincrement,
  sticker_id    text not null,
  scope         text not null,
  conversation_id text,
  -- 'sent' | 'failed' | 'uncertain'
  status        text not null,
  -- 幂等键：同一条投递重试不会发两次
  idem_key      text not null unique,
  reason_code   text,
  at            integer not null,
  check (status in ('sent','failed','uncertain'))
);

create index if not exists idx_sd_sticker on sticker_delivery(sticker_id, at desc);
create index if not exists idx_sd_scope on sticker_delivery(scope, at desc);
`
