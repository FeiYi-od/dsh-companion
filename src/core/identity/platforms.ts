/**
 * 三平台识别键的构造与解析规则（§05.3 / §05.4 / §05.5），外加 5 个**未接入平台**的占位键。
 *
 * 这里只做**识别键层面**的事：昵称 → mid 的解析与消歧、QQ 号校验、微信号绑定校验，
 * 以及"8 个平台族分别绑没绑"的那份清单。联系人的存储与修订在 `contacts.ts`；
 * 通道能力表在 `src/channels/{bilibili,wechat}/`。
 *
 * 三条铁律（与任务书一致，代码里就是唯一入口）：
 * 1. B 站：**昵称是入口，mid 是内部主键**。精确匹配（不做大小写/全半角模糊），
 *    命中多条 → `ambiguous`（不许按粉丝量挑第一个），命中一条 → `pending-review`
 *    （不许直接 `verified`：昵称可改名、可被抢注）。
 * 2. QQ：识别键就是 QQ 号（字符串，避免大整数精度），昵称/群名片/备注只是别名。
 * 3. 微信：`wechatId` 与协议内部 ID 分两个字段。**拿不到微信号就 `null` + `pendingBindId`**；
 *    任何 openid / wxid / peer id / 手机号 / 含 `@` 或 `:` 的值都不许写进 `wechatId`。
 */

import type { IsoTime, Result } from '../../contracts/common.ts';
import type {
  AnyPlatformIdentityKey,
  BilibiliIdentityKey,
  PendingPlatformKey,
  PlatformFamily,
  QqIdentityKey,
  WechatIdentityKey,
  ZhihuIdentityKey,
} from '../../contracts/identity.ts';

/* ── Bilibili ─────────────────────────────────────────────────────────────── */

/** 资料适配器返回的用户资料（只读视图；字段以矩阵 §11.2 实测的两个接口为界）。 */
export interface BilibiliProfile {
  readonly mid: string;
  readonly nickname: string;
  readonly face?: string;
  readonly sign?: string;
  readonly fans?: number;
  /** 认证文案（`official_verify.desc`），仅作消歧佐证。 */
  readonly verified?: string;
}

/** 资料抓取的失败分类（只用于诊断与"进待核验"的措辞，不用来放弃识别）。 */
export type BilibiliFetchFailureKind = 'network' | 'rate-limited' | 'blocked' | 'malformed' | 'server-error';

export interface BilibiliFetchFailure {
  readonly kind: BilibiliFetchFailureKind;
  /** 平台返回码（`code` 字段）或 HTTP 状态，字符串化便于日志。 */
  readonly code: string;
  /** 人类可读补充，已脱敏。 */
  readonly detail?: string;
}

/** 资料适配器（由 `src/channels/bilibili/` 实现；测试可注入假实现）。 */
export interface BilibiliProfileSource {
  /** 按昵称搜索（对应 `search/type?search_type=bili_user`）。 */
  searchByNickname(nickname: string): Promise<readonly BilibiliProfile[]>;
  /** 按 mid 取资料（对应 `card?mid=`）。 */
  profileByMid(mid: string): Promise<BilibiliProfile | undefined>;
  /**
   * 可选：最近一次抓取的失败原因（诊断用）。
   *
   * 存在的意义：让上层区分"确实没有这个昵称"与"这次查不了（风控/网络）"——
   * 后者绝不能退化成"昵称当 UID 用"或"随便挑一个候选"。
   */
  lastFailure?(): BilibiliFetchFailure | undefined;
}

export type BilibiliResolution =
  | {
      readonly status: 'resolved';
      readonly profile: BilibiliProfile;
      readonly key: BilibiliIdentityKey;
      /** 永远不是 `verified`：还要人工确认一次（昵称可抢注）。 */
      readonly verification: 'pending-review';
    }
  | {
      readonly status: 'ambiguous';
      readonly nickname: string;
      readonly candidates: readonly BilibiliProfile[];
      readonly key: BilibiliIdentityKey;
    }
  | { readonly status: 'not-found'; readonly nickname: string; readonly searched: number };

function bilibiliKey(
  nickname: string,
  mid: string | undefined,
  ambiguous: boolean,
  history: readonly BilibiliIdentityKey['nicknameHistory'][number][] = [],
): BilibiliIdentityKey {
  return { kind: 'bilibili', nickname, mid, nicknameHistory: history, ambiguous };
}

/**
 * 昵称 → 识别键。
 *
 * 判定：
 * - 搜索结果为 0 → `not-found`；
 * - **精确同名**（`uname === nickname`，逐字符相等）恰好 1 条 → `resolved` + `pending-review`；
 * - 精确同名 ≥2 条 → `ambiguous`（全部列为候选，交给人工）；
 * - 只有模糊命中（搜索返回但名字不完全相同）→ 按 `not-found` 处理，不拿"最像的"当答案。
 */
export async function resolveBilibiliByNickname(
  source: BilibiliProfileSource,
  nickname: string,
): Promise<BilibiliResolution> {
  const trimmed = nickname.trim();
  const results = await source.searchByNickname(trimmed);
  // **没有 mid 的候选一律不认**：mid 是内部主键，缺它无法与本地记录或平台对齐；
  // 把昵称当 UID 用会制造一个永远对不上平台的假身份，比"没解析出来"更糟。
  const exact = results.filter((profile) => profile.nickname === trimmed && profile.mid.trim() !== '');
  if (exact.length === 1) {
    const profile = exact[0] as BilibiliProfile;
    return {
      status: 'resolved',
      profile,
      key: bilibiliKey(profile.nickname, profile.mid, false),
      verification: 'pending-review',
    };
  }
  if (exact.length > 1) {
    return {
      status: 'ambiguous',
      nickname: trimmed,
      candidates: exact,
      key: bilibiliKey(trimmed, undefined, true),
    };
  }
  return { status: 'not-found', nickname: trimmed, searched: results.length };
}

/**
 * 冒用检测：昵称相同但 mid 不同。
 *
 * 场景（§05.4）：某人把昵称改成与已绑定用户完全一样。因为绑定以 mid 为主键，
 * 不会继承权限；但"按昵称查找"会同时命中两个，必须进待核验而不是合并。
 */
export function detectNicknameImpersonation(
  bound: BilibiliIdentityKey,
  candidate: BilibiliProfile,
): 'same-mid' | 'impersonation-suspected' | 'no-mid-to-compare' {
  if (bound.mid === undefined) return 'no-mid-to-compare';
  return bound.mid === candidate.mid ? 'same-mid' : 'impersonation-suspected';
}

/**
 * 改名：追加一条别名历史（`platform-history` 需要平台提供曾用名，B 站没有 → 用 `nickname`），
 * 生成**新的**识别键；旧键作为历史的别名保留在 `nicknameHistory` 里，不改写任何已归属的消息。
 */
export function applyBilibiliNicknameChange(
  previous: BilibiliIdentityKey,
  nextNickname: string,
  observedAt: IsoTime,
  source: string,
): BilibiliIdentityKey {
  if (nextNickname === previous.nickname) return previous;
  return {
    kind: 'bilibili',
    nickname: nextNickname,
    mid: previous.mid,
    ambiguous: previous.ambiguous,
    nicknameHistory: [
      ...previous.nicknameHistory,
      {
        value: previous.nickname,
        platform: 'bilibili',
        kind: 'nickname',
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
        source,
      },
    ],
  };
}

/* ── QQ ───────────────────────────────────────────────────────────────────── */

/** QQ 号识别键；只接受数字串（协议 `sender.user_id`）。 */
export function createQqIdentityKey(uin: string | number): Result<QqIdentityKey> {
  const value = typeof uin === 'number' ? String(uin) : uin.trim();
  if (!/^\d{4,12}$/.test(value)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `不是合法 QQ 号：${value}`,
        retryable: false,
      },
    };
  }
  return { ok: true, value: { kind: 'qq', uin: value } };
}

/** 从可信通道的 URL token 生成知乎身份键。 */
export function createZhihuIdentityKey(urlToken: string): Result<ZhihuIdentityKey> {
  const accountId = urlToken.trim();
  if (!/^[a-z\d][a-z\d_-]{0,127}$/iu.test(accountId) || accountId.toLowerCase() === 'zhihu') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '缺少有效的知乎用户账号键', retryable: false },
    };
  }
  return { ok: true, value: { kind: 'zhihu', accountId } };
}

/** 从可信通道的真实账号 ID 生成小黑盒身份键。 */
export function createXiaoheiheIdentityKey(heyboxId: string): Result<{ readonly kind: 'xiaoheihe'; readonly accountId: string }> {
  const accountId = heyboxId.trim();
  if (!/^[a-z\d][a-z\d_-]{0,63}$/iu.test(accountId) || accountId.toLowerCase() === 'xiaoheihe') {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '缺少有效的小黑盒账号键', retryable: false },
    };
  }
  return { ok: true, value: { kind: 'xiaoheihe', accountId } };
}

/* ── WeChat ───────────────────────────────────────────────────────────────── */

/** 微信号格式（微信官方：6–20 位，字母开头，允许字母/数字/下划线/减号）。 */
const WECHAT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{5,19}$/;

/** 明显不是微信号的东西（协议内部 ID / 手机号 / openid 风格）。 */
const WECHAT_ID_FORBIDDEN = [/^wxid_/i, /^wx:/i, /@/, /:/, /^\d{11}$/];

export type WechatBindSource = 'admin-panel' | 'trusted-profile' | 'message-text' | 'screenshot' | 'model-inference';

/**
 * 校验候选微信号是否**允许**写入 `WechatIdentityKey.wechatId`。
 *
 * 只有 `admin-panel` / `trusted-profile` 两个来源允许；`message-text` / `screenshot` /
 * `model-inference` 一律拒绝——消息正文自称、截图里的号、模型推测都不能建立身份（§05.3 同理）。
 */
export function assertWritableWechatId(value: string, source: WechatBindSource): Result<string> {
  const trimmed = value.trim();
  if (source !== 'admin-panel' && source !== 'trusted-profile') {
    return {
      ok: false,
      error: {
        code: 'FORBIDDEN_SCOPE',
        message: `来源 ${source} 不允许写入微信号（只能由管理端或可信资料适配器写入）`,
        retryable: false,
      },
    };
  }
  if (trimmed === '') {
    return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '微信号为空', retryable: false } };
  }
  if (WECHAT_ID_FORBIDDEN.some((pattern) => pattern.test(trimmed))) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: '该值看起来是协议内部 ID（wxid/openid/peer id）或手机号，不能当微信号',
        retryable: false,
      },
    };
  }
  if (!WECHAT_ID_PATTERN.test(trimmed)) {
    return {
      ok: false,
      error: { code: 'INVALID_ARGUMENT', message: '微信号格式不合法（6–20 位，字母开头）', retryable: false },
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * 构造"待绑定"识别键：`wechatId = null`，协议 ID 单独放在 `protocol` 里。
 *
 * 这是三个候选桥接（gtaifu / pan17 / NattoCB）在首版的**唯一合法形态**——它们只给
 * openid 风格 ID（矩阵 §10.1）。
 */
export function createPendingWechatKey(input: {
  readonly pendingBindId: string;
  readonly accountId?: string;
  readonly peerId?: string;
}): WechatIdentityKey {
  return {
    kind: 'wechat',
    wechatId: null,
    pendingBindId: input.pendingBindId,
    protocol: { accountId: input.accountId, peerId: input.peerId },
  };
}

/**
 * 待绑定 → 已绑定：只有校验通过的微信号才能填入，且必须保留 `pendingBindId` 以备追溯。
 * 协议内部 ID 原样保留（它是路由键，不是身份）。
 */
export function bindWechatIdentity(
  pending: WechatIdentityKey,
  wechatId: string,
  source: WechatBindSource,
): Result<WechatIdentityKey> {
  const checked = assertWritableWechatId(wechatId, source);
  if (!checked.ok) return checked;
  return {
    ok: true,
    value: {
      kind: 'wechat',
      wechatId: checked.value,
      pendingBindId: pending.pendingBindId,
      protocol: pending.protocol,
    },
  };
}

/* ── 平台族（8 值）与未接入平台占位键 ─────────────────────────────────────── */

/**
 * 八个已登记平台族（顺序即面板展示顺序：先已接入的三个，再其余五个）。
 *
 * **唯一来源**：与 `src/core/platform/registry.ts` 的 `PLATFORM_IDS` 必须是同一份清单
 * （前者管"连接状态"，本常量管"身份绑定状态"）。两侧靠 `tests/identity-mapping/` 的
 * 一致性用例钉死，任何人只改一侧都会红。
 */
export const PLATFORM_FAMILIES: readonly PlatformFamily[] = [
  'qq',
  'wechat',
  'bilibili',
  'xiaohongshu',
  'douyin',
  'zhihu',
  'xiaoheihe',
  'tieba',
]

/** 要求原生绑定键的平台。知乎的旧数据仍允许保留占位键。 */
export const BOUND_CAPABLE_FAMILIES: readonly PlatformFamily[] = ['qq', 'wechat', 'bilibili']

/** 平台族展示名（面板用；与 `registry.ts` 的 `PLATFORM_LABELS` 同文案）。 */
export const PLATFORM_FAMILY_LABELS: Readonly<Record<PlatformFamily, string>> = {
  qq: 'QQ',
  wechat: '微信',
  bilibili: 'B站',
  xiaohongshu: '小红书',
  douyin: '抖音',
  zhihu: '知乎',
  xiaoheihe: '小黑盒',
  tieba: '贴吧',
}

/** 是否为已登记平台族（对外输入一律先过它，**不猜**未知字符串）。 */
export function isPlatformFamily(value: unknown): value is PlatformFamily {
  return typeof value === 'string' && (PLATFORM_FAMILIES as readonly string[]).includes(value)
}

/**
 * 把外部输入（HTTP query / 配置文件 / 旧数据）规范成平台族。
 *
 * 认大小写差异（`QQ` / `Bilibili`），其余一律 `undefined` ——
 * 返回 `undefined` 的调用方必须**明确失败/回 missing**，不许退回"随便挑一个平台"。
 */
export function resolvePlatformFamily(value: unknown): PlatformFamily | undefined {
  if (typeof value !== 'string') return undefined
  const lowered = value.trim().toLowerCase()
  if (lowered === '') return undefined
  return isPlatformFamily(lowered) ? lowered : undefined
}

/** 是否允许使用面板占位键。 */
export function isUnconnectedFamily(family: PlatformFamily): boolean {
  return !BOUND_CAPABLE_FAMILIES.includes(family)
}

/**
 * 构造未接入平台的占位键。
 *
 * 失败语义：三平台（qq/wechat/bilibili）**不能**用占位键——它们有自己的真实键结构，
 * 用占位键会把"能识别的人"降级成"不可识别的占位"。
 */
export function createPendingPlatformKey(input: {
  readonly platform: PlatformFamily
  readonly accountId?: string
  readonly displayName?: string
}): Result<PendingPlatformKey> {
  if (!isUnconnectedFamily(input.platform)) {
    return {
      ok: false,
      error: {
        code: 'INVALID_ARGUMENT',
        message: `${input.platform} 有真实识别键结构，不能用 pending-platform 占位`,
        retryable: false,
      },
    }
  }
  const accountId = input.accountId?.trim()
  return {
    ok: true,
    value: {
      kind: 'pending-platform',
      platform: input.platform as PendingPlatformKey['platform'],
      ...(accountId === undefined || accountId === '' ? {} : { accountId }),
      ...(input.displayName === undefined || input.displayName === '' ? {} : { displayName: input.displayName }),
    },
  }
}

/** 判别函数（下游 `switch` 之前先过它，避免 `as` 强转）。 */
export function isPendingPlatformKey(key: AnyPlatformIdentityKey): key is PendingPlatformKey {
  return key.kind === 'pending-platform'
}

/**
 * 识别键的平台族（**八值**，用于记忆索引、面板分组与头像路由）。
 *
 * 判定顺序（写死）：
 * 1. 占位键 → 用它的 `platform` 字段（这就是占位键存在的意义）；
 * 2. `wechat` / `bilibili` / `zhihu` → 同名平台族；
 * 3. `qq` 和未迁移的旧 QQ 键 → `qq`。
 *
 * 第 3 条是**兼容旧行为**的兜底：历史数据里出现过 `kind` 缺失、被读成 `'unknown'` 的键，
 * 它们全都是 QQ 来源（见 `src/index.ts` 的注释），所以落到 `qq`。真正未知的平台**不要**
 * 走这里——上游必须先用 `resolvePlatformFamily()` 把它们拦成 `missing`/错误。
 */
export function platformFamilyOf(key: AnyPlatformIdentityKey): PlatformFamily {
  if (isPendingPlatformKey(key)) return key.platform
  return key.kind === 'wechat' || key.kind === 'bilibili' || key.kind === 'zhihu' || key.kind === 'xiaoheihe'
    ? key.kind
    : 'qq'
}

/**
 * 已绑定平台族集合 → 未绑定清单（**永远是 8 减已绑定**，按 `PLATFORM_FAMILIES` 顺序）。
 *
 * 失败语义：传入无法识别的键不抛错、也不算已绑定（宁可多显示一个"未绑定"，
 * 也不要因为一条脏数据把某个平台从界面上抹掉）。
 */
export function unboundPlatformFamilies(
  bound: Iterable<AnyPlatformIdentityKey | string>,
): readonly PlatformFamily[] {
  const boundFamilies = new Set<PlatformFamily>()
  for (const entry of bound) {
    const family = typeof entry === 'string' ? resolvePlatformFamily(entry) : platformFamilyOf(entry)
    if (family !== undefined) boundFamilies.add(family)
  }
  return PLATFORM_FAMILIES.filter((family) => !boundFamilies.has(family))
}

/**
 * 识别键的**展示用**账号键（QQ 号 / 微信号 / B站 mid，缺 mid 时退昵称）。
 *
 * 用途：面板"已绑定"列、日志、审计。**不是**身份依据（身份依据是键本身）。
 * 失败语义：拿不到可展示的值返回 `null`，不返回空串（空串会让面板显示成"绑了个空账号"）。
 */
export function identityAccountId(key: AnyPlatformIdentityKey): string | null {
  if (isPendingPlatformKey(key)) {
    return key.accountId === undefined || key.accountId === '' ? null : key.accountId
  }
  switch (key.kind) {
    case 'qq':
      return key.uin === '' ? null : key.uin
    case 'zhihu':
      return key.accountId === '' ? null : key.accountId
    case 'xiaoheihe':
      return key.accountId === '' ? null : key.accountId
    case 'wechat':
      return key.wechatId
    case 'bilibili':
      return key.mid !== undefined && key.mid !== '' ? key.mid : key.nickname === '' ? null : key.nickname
  }
  return null
}

/**
 * 识别键的**头像目标**（平台 + 可寻址的账号 id）。
 *
 * 与 `identityAccountId()` 的区别是本函数**只给能拼出抓图地址的 id**：
 * - QQ：uin（qlogo 按它拼）；
 * - 微信：微信号（协议端目前不提供头像，返回它也只会得到 `missing` + 原因，
 *   但保留它让"哪天协议端给了头像"不必改这里）；
 * - B站：**必须 mid**（拿昵称去查 `?mid=` 一定查不到，宁可返回 `null` 也不发一个必错的请求）；
 * - 未接入平台：占位键的 `accountId`（可空）。
 *
 * 失败语义：给不出可寻址的 id 返回 `null`，调用方必须回 `missing`，不许猜。
 */
export function identityAvatarTarget(
  key: AnyPlatformIdentityKey,
): { readonly platform: PlatformFamily; readonly accountId: string } | null {
  const platform = platformFamilyOf(key)
  if (isPendingPlatformKey(key)) {
    return key.accountId === undefined || key.accountId === '' ? null : { platform, accountId: key.accountId }
  }
  switch (key.kind) {
    case 'qq':
      return key.uin === '' ? null : { platform: 'qq', accountId: key.uin }
    case 'wechat':
      return key.wechatId === null || key.wechatId === '' ? null : { platform: 'wechat', accountId: key.wechatId }
    case 'bilibili':
      return key.mid === undefined || key.mid === '' ? null : { platform: 'bilibili', accountId: key.mid }
  }
  return null
}

/**
 * 选"主头像"（面板每行只显示一张）：**默认 QQ**，其次微信、B站，再其次任意占位键。
 *
 * 为什么按这个顺序：QQ 是唯一真的抓得到头像的平台（qlogo 标准地址），
 * B站次之（接口常被风控），微信拿不到；未接入平台的键排在最后只是"没别的可挑"。
 */
export function pickAvatarTarget(
  keys: readonly AnyPlatformIdentityKey[],
): { readonly platform: PlatformFamily; readonly accountId: string } | null {
  const order: readonly PlatformFamily[] = ['qq', 'wechat', 'bilibili']
  for (const family of order) {
    for (const key of keys) {
      const target = identityAvatarTarget(key)
      if (target !== null && target.platform === family) return target
    }
  }
  for (const key of keys) {
    const target = identityAvatarTarget(key)
    if (target !== null) return target
  }
  return null
}

/**
 * 识别键的平台族中文名（面板/日志用）。
 *
 * 只做一件事：`platformFamilyOf()` + 文案表。面板前端有自己的 `platformLabel()`，
 * 那是浏览器侧的归一化（还要兜住 'unknown' 这类历史脏值）；服务端要写日志/审计时用这个。
 */
export function platformLabelOf(key: AnyPlatformIdentityKey): string {
  return PLATFORM_FAMILY_LABELS[platformFamilyOf(key)]
}
