/**
 * 身份目录：一个人，多个平台账号（2026-11-15）。
 *
 * ## 它解决什么
 *
 * 记忆的归属原来是「平台账号」：
 * ```text
 * scope_owner_id = '100000001'   ← QQ 号
 * scope_owner_id = '100000002'    ← B 站 UID（同一个人）
 * ```
 * 同一个人的记忆被平台劈成两半：在 QQ 说过的事，到 B 站她就不记得。
 *
 * 用户的原话是：
 * > dsh 和本插件就像一个真实的人，QQ 和 B 站只是这个人在刷不同的平台，
 * > 不存在记忆隔离
 *
 * ## 结构
 *
 * ```text
 * companion_person        人（person_id / display_name / is_owner）
 * companion_person_link   账号 → 人（platform, platform_uid → person_id）
 * memory.scope_owner_id   存 person_id
 * ```
 *
 * 检索逻辑**一行都不用改** —— 它本来就只按一个 owner 过滤，
 * 只是那个 owner 的含义从「平台账号」变成了「人」。
 *
 * ## 不做的事
 *
 * · 不猜谁是同一个人。合并只发生在配置明确写了的地方
 *   （`DSH_COMPANION_OWNER_LINKS="qq:100000001,bilibili:100000002"`）。
 * · 不做人脸/昵称相似度匹配 —— 那会在"两个都叫小明"的时候把人合错，
 *   而记忆合错比记忆分开更糟（她会把 A 的私事说给 B 听）。
 */
import type { DatabaseSync } from 'node:sqlite'

/** 一个平台账号。 */
export interface PersonAccount {
  readonly platform: string
  readonly platformUid: string
}

/** 目录接口。 */
export interface PersonDirectory {
  /**
   * 查这个平台账号属于哪个人；没登记过返回 `undefined`。
   *
   * 用 `undefined` 而不是"建一个"：写入路径要能区分
   * 「这个人我认识」和「第一次见」—— 后者该走 `ensure`。
   */
  personOf(platform: string, platformUid: string): string | undefined
  /**
   * 取人的 id；没登记过就按 `p-<platform>-<uid>` 建一个。
   *
   * 这是写入路径的默认行为：**每个新账号先各自成一个人**。
   * 真正的合并只在配置里写了 `OWNER_LINKS` 时发生。
   */
  ensurePerson(platform: string, platformUid: string, nickname?: string): string
  /** 把一批账号显式绑到同一个人（配置驱动）。返回被并入的人数。 */
  mergeInto(personId: string, accounts: readonly PersonAccount[], options?: { readonly isOwner?: boolean; readonly displayName?: string }): number
  /** 一个人名下的全部账号。 */
  accountsOf(personId: string): readonly PersonAccount[]
  /** 主人的 person_id（`is_owner = 1` 且最早创建的那个）。 */
  ownerPersonId(): string | undefined
}

/**
 * 平台别名 → 规范名（2026-11-22）。
 *
 * ## 为什么需要
 *
 * QQ 有多个接入实现，`inferPlatform` 会给出不同的平台字符串：
 * ```text
 * snowluma:private:100000001  → 'qq-snowluma'
 * napcat:private:100000001    → 'qq-napcat'
 * qq:private:100000001        → 'qq'（历史会话键）
 * ```
 * 但配置里写的是 `DSH_COMPANION_OWNER_LINKS="qq:100000001,…"`。
 *
 * 于是写入路径 `ensurePerson('qq-snowluma', '100000001')` 查的是
 * `('qq-snowluma','100000001')`，而 link 表里登记的是 `('qq','100000001')`
 * —— **查不到，于是又建一个 `p-qq-snowluma-100000001`**，
 * 同一个 QQ 号就成了两个人，记忆重新分裂。
 *
 * NAS 实测出现的孤立身份：
 * ```text
 * ('p-owner', 90)
 * ('p-qq-snowluma-100000001', 1)   ← 最后一条入站又新建了一个
 * ```
 *
 * ## 边界
 *
 * **只归并"同一个平台的不同接入实现"**，不归并不同平台
 * （QQ ≠ B 站，那是两个真账号，靠 `OWNER_LINKS` 显式绑定）。
 */
const PLATFORM_ALIAS: Readonly<Record<string, string>> = {
  'qq-snowluma': 'qq',
  'qq-napcat': 'qq',
  qq: 'qq',
}

/** 把平台名归一到规范形式。认不出的原样返回（小写化的）。 */
export function canonicalPlatform(platform: string): string {
  const key = platform.trim().toLowerCase()
  return PLATFORM_ALIAS[key] ?? key
}

/** `person_id` 的规范形状：`p-<platform>-<uid>` 或配置指定的 `p-owner` 之类。 */
export function personIdFor(platform: string, platformUid: string): string {
  const cleanPlatform = canonicalPlatform(platform).replace(/[^a-z0-9_-]/gu, '')
  const cleanUid = platformUid.trim().replace(/[^0-9A-Za-z_-]/gu, '')
  return `p-${cleanPlatform}-${cleanUid}`
}

/**
 * 解析 `DSH_COMPANION_OWNER_LINKS`。
 *
 * 格式：`qq:100000001,bilibili:100000002`（逗号或分号分隔，允许空格）。
 * 空值/格式错的条目直接跳过 —— 配置写错不该让插件起不来。
 */
export function parseOwnerLinks(raw: string | undefined): readonly PersonAccount[] {
  if (raw === undefined) return []
  const out: PersonAccount[] = []
  for (const piece of raw.split(/[,;]/u)) {
    const item = piece.trim()
    if (item.length === 0) continue
    const index = item.indexOf(':')
    if (index <= 0 || index === item.length - 1) continue
    const platform = item.slice(0, index).trim().toLowerCase()
    const platformUid = item.slice(index + 1).trim()
    if (platform.length === 0 || platformUid.length === 0) continue
    out.push({ platform, platformUid })
  }
  return out
}

/** 建一个目录实例（同步、无 IO，除了 db）。 */
export function createPersonDirectory(db: DatabaseSync): PersonDirectory {
  const nowMs = (): number => Date.now()

  const upsertPerson = (personId: string, isOwner: boolean, displayName?: string): void => {
    const at = nowMs()
    db.prepare(
      `insert into companion_person (person_id, display_name, is_owner, created_at, updated_at)
       values (?, ?, ?, ?, ?)
       on conflict(person_id) do update set
         updated_at = excluded.updated_at,
         is_owner = max(companion_person.is_owner, excluded.is_owner),
         display_name = coalesce(excluded.display_name, companion_person.display_name)`,
    ).run(personId, displayName ?? null, isOwner ? 1 : 0, at, at)
  }

  const upsertLink = (account: PersonAccount, personId: string, nickname?: string): void => {
    const at = nowMs()
    db.prepare(
      `insert into companion_person_link (platform, platform_uid, person_id, nickname, created_at, updated_at)
       values (?, ?, ?, ?, ?, ?)
       on conflict(platform, platform_uid) do update set
         person_id = excluded.person_id,
         updated_at = excluded.updated_at,
         nickname = coalesce(excluded.nickname, companion_person_link.nickname)`,
    ).run(canonicalPlatform(account.platform), account.platformUid, personId, nickname ?? null, at, at)
  }

  const directory: PersonDirectory = {
    personOf(platform, platformUid) {
      /*
       * 查的时候也要归一平台（2026-11-22）。
       *
       * 只归一写入而不归一查询是不够的：库里可能已经有
       * `('qq-snowluma','100000001')` 这样的**历史行**（旧版本写的），
       * 归一后只查 `('qq',…)` 会查不到 → 又建一个新人。
       *
       * 所以把「这个规范名 + 所有同组别名」都试一遍。
       * 注意**不把 `unknown` 算进来**：那一行是迁移时"还不知道平台"的占位，
       * 语义和真平台不同，由 `mergeInto` 显式处理。
       */
      const uid = platformUid.trim()
      const canonical = canonicalPlatform(platform)
      const candidates = new Set<string>([canonical, platform.trim().toLowerCase()])
      for (const [alias, target] of Object.entries(PLATFORM_ALIAS)) {
        if (target === canonical) candidates.add(alias)
      }
      for (const candidate of candidates) {
        const row = db
          .prepare(`select person_id from companion_person_link where platform = ? and platform_uid = ?`)
          .get(candidate, uid) as { person_id?: string } | undefined
        if (typeof row?.person_id === 'string') return row.person_id
      }
      return undefined
    },

    ensurePerson(platform, platformUid, nickname) {
      const cleanPlatform = canonicalPlatform(platform)
      const cleanUid = platformUid.trim()
      const existing = directory.personOf(cleanPlatform, cleanUid)
      if (existing !== undefined) return existing
      const personId = personIdFor(cleanPlatform, cleanUid)
      upsertPerson(personId, false)
      upsertLink({ platform: cleanPlatform, platformUid: cleanUid }, personId, nickname)
      return personId
    },

    mergeInto(personId, accounts, options) {
      const target = personId.trim()
      if (target.length === 0 || accounts.length === 0) return 0
      upsertPerson(target, options?.isOwner === true, options?.displayName)

      db.exec('begin')
      try {
        let merged = 0
        for (const account of accounts) {
          const cleanPlatform = canonicalPlatform(account.platform)
          const cleanUid = account.platformUid.trim()

          /*
           * 找"这个平台账号之前属于谁"（2026-11-15 修，2026-11-22 扩充）。
           *
           * ## 只查 `(platform, uid)` 是不够的
           *
           * 迁移 006 建库时**还不知道平台**（那时只有 `memory.scope_owner_id`
           * 里的一串数字），所以它写的是 `('unknown', uid, 'p-uid')`。
           *
           * 而配置写的是 `qq:100000001` → 查 `('qq','100000001')` 查不到
           * → 认为"这个人以前不存在" → **老记忆一条都没并过来**。
           *
           * NAS 实测就是这么卡住的：
           * ```text
           * person_link  ('unknown','100000001','p-100000001')
           *              ('qq',     '100000001','p-owner')      ← 两条并存
           * memory       p-100000001: 54 条                       ← 还是分开的
           * ```
           *
           * ## 2026-11-22 补的第三种
           *
           * `inferPlatform` 给 QQ 的是 `qq-snowluma` / `qq-napcat`，
           * 写入路径据此建过 `p-qq-snowluma-100000001`。归一平台之后
           * `personOf('qq', …)` 已经能查到它，但库里可能还留着**平台字符串的旧行**
           * （`platform = 'qq-snowluma'`），所以这里也显式找一遍
           * `p-<旧平台>-<uid>` 这个 person id。
           */
          const previousIds = new Set<string>()
          for (const candidate of [
            directory.personOf(cleanPlatform, cleanUid),
            directory.personOf('unknown', cleanUid),
            directory.personOf(account.platform, cleanUid),
          ]) {
            if (candidate !== undefined && candidate !== target) previousIds.add(candidate)
          }
          /* 旧版本用非规范平台名建出来的 person 也要并掉 */
          for (const legacyPlatform of Object.keys(PLATFORM_ALIAS)) {
            if (legacyPlatform === cleanPlatform) continue
            const legacyId = `p-${legacyPlatform}-${cleanUid}`
            if (legacyId !== target) previousIds.add(legacyId)
          }

          /*
           * 历史遗留：`scope_owner_id` 直接存平台 id（没有 `p-` 前缀）。
           *
           * 迁移 006 之前写入路径就是用裸 QQ 号当 owner 的：
           * ```sql
           * scope_owner_id = '100000001'
           * ```
           * 迁移把它改成了 `p-100000001`，但如果之后**又有新记忆用裸 id 写进来**
           * （例如 `ensurePerson` 那一刻失败、走了 fallback），它就会以裸形式留在库里，
           * 永远不参与合并 —— NAS 上 2026-11-21 就出现过一条。
           *
           * person id 一定带 `p-` 前缀，所以裸 uid 不会和任何人撞。
           */
          if (cleanUid !== target) previousIds.add(cleanUid)

          for (const previous of previousIds) {
            /*
             * 把旧 owner 名下的记忆并到目标人名下。
             *
             * 只动 `scope_owner_id`，不碰内容 —— 记忆本身的真实性不受影响。
             */
            db.prepare(
              `update memory set scope_owner_id = ?, updated_at = ? where scope_owner_id = ? and deleted_at is null`,
            ).run(target, nowMs(), previous)
            db.prepare(`delete from companion_person where person_id = ?`).run(previous)
            merged += 1
          }

          /* 迁移留下的 `unknown` 链接清掉，避免下次又查到旧身份 */
          db.prepare(`delete from companion_person_link where platform = 'unknown' and platform_uid = ?`).run(cleanUid)

          upsertLink({ platform: cleanPlatform, platformUid: cleanUid }, target)
        }
        db.exec('commit')
        return merged
      } catch (error) {
        try {
          db.exec('rollback')
        } catch {
          /* 二次回滚失败无所谓 */
        }
        throw error
      }
    },

    accountsOf(personId) {
      const rows = db
        .prepare(`select platform, platform_uid from companion_person_link where person_id = ? order by created_at`)
        .all(personId.trim()) as unknown as { platform: string; platform_uid: string }[]
      return rows.map((row) => ({ platform: row.platform, platformUid: row.platform_uid }))
    },

    ownerPersonId() {
      const row = db
        .prepare(`select person_id from companion_person where is_owner = 1 order by created_at limit 1`)
        .get() as { person_id?: string } | undefined
      return typeof row?.person_id === 'string' ? row.person_id : undefined
    },
  }

  return directory
}
