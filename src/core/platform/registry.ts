/**
 * 平台集成登记表（`GET /platforms/status` 的唯一数据源）。
 *
 * 三条硬规则（对应既有项目原则）：
 *
 * 1. **永远是 8 条**。少一条前端就得自己造，那是把"有哪些平台"这件事定义两遍。
 * 2. **没实现的平台返回 `not-implemented`，不许返回 `disconnected`**。
 *    `disconnected` 意味着"能连，只是现在没连上"，前端会画一个能点的扫码按钮；
 *    用户点了什么都不会发生 —— 那是在骗人。
 * 3. **`reason` 必须能让人知道下一步做什么**。
 *    "暂不支持"等于没说；"需要在 NAS 上部署 bilibili 登录组件（计划 P2）"才是信息。
 *
 * 失败语义：本模块是纯函数 + 常量，不读盘不联网；探测结果由装配层注入。
 */

/** 八个平台的稳定 id（前端按 id 排序/映射文案）。 */
export const PLATFORM_IDS = [
  'qq',
  'bilibili',
  'wechat',
  'xiaohongshu',
  'douyin',
  'zhihu',
  'xiaoheihe',
  'tieba',
] as const

export type PlatformId = (typeof PLATFORM_IDS)[number]

/** 平台展示名（面板用；中文名在这里定义一次）。 */
export const PLATFORM_LABELS: Readonly<Record<PlatformId, string>> = {
  qq: 'QQ',
  bilibili: 'B站',
  zhihu: '知乎',
  wechat: '微信',
  xiaohongshu: '小红书',
  douyin: '抖音',
  xiaoheihe: '小黑盒',
  tieba: '贴吧',
}

/**
 * 连接态。
 *
 * - `connected`       ：**实时探测**通过，且拿到了账号信息；
 * - `disconnected`    ：组件在、但这会儿没连上（reason 说清是哪一步）；
 * - `not-implemented` ：我们**还没做**这个平台的接入（reason 说清下一步）。
 */
export type PlatformKind = 'connected' | 'disconnected' | 'not-implemented'

export interface PlatformStatus {
  readonly id: PlatformId
  readonly label: string
  readonly kind: PlatformKind
  /** `connected` 时的账号显示名（昵称优先，否则 uin）。 */
  readonly account?: string
  /** `connected` 起的连接时间（探测到即记；不跨重启保证）。 */
  readonly since?: string
  /** `disconnected` / `not-implemented` 必须带原因，且原因要可执行。 */
  readonly reason?: string
  /** 该平台是否支持"扫码接入"（前端据此决定是否画按钮）。 */
  readonly qrcode: boolean
}

/**
 * 未实现平台的"下一步"说明。
 *
 * 每个平台写清楚**要做什么、属于哪个阶段**，而不是一句"暂不支持"。
 * 这些被用户看到，是"还差什么"的唯一出口。
 */
export const NOT_IMPLEMENTED_REASONS: Readonly<
  Record<Exclude<PlatformId, 'qq' | 'zhihu'>, string>
> = {
  bilibili: '需要一个独立的 B 站接入插件（负责登录、连接、收发），本插件只显示状态',
  wechat: '需要在 NAS 上部署微信登录组件（计划 P2；微信无公开机器人协议，需协议端）',
  xiaohongshu: '需要在 NAS 上部署小红书登录组件（计划 P2；无公开开放接口）',
  douyin: '请在下方插件商店安装抖音接入通道',
  xiaoheihe: '需要在 NAS 上部署小黑盒登录组件（计划 P3；无公开开放接口）',
  tieba: '请安装并启动 dsh-channel-tieba，在管理面板验证本人账号',
}

/** QQ 探测结果（由装配层实时给出；**不许缓存成"上次成功就连着"**）。 */
export type QqProbe =
  | { readonly kind: 'connected'; readonly account: string; readonly since?: string }
  | { readonly kind: 'disconnected'; readonly reason: string }

/**
 * 把探测结果拼成 8 条状态。
 *
 * `qqProbe === undefined` 表示装配层**没提供探测能力**（例如单测 / 未配端点）——
 * 这时 QQ 也要如实说 `not-implemented` 之外的东西：我们说 `disconnected` + "未装配探测通道"，
 * 因为它确实是我们这边没接上，而不是平台没做。
 */
/**
 * B 站通道的探测结果（2026-11-10）。
 *
 * 来自**独立插件** `dsh-channel-bilibili`，不是猜：
 *
 * ```
 * undefined         通道没起来（没装 / 没启动 / 端口占用）
 * {loggedIn:false}  通道活着但没登录 —— 这是"可以去登录"，不是故障
 * {loggedIn:true}   已接入，能显示账号
 * ```
 *
 * 三种情况必须分开：混成一句"未接入"会让用户去查网络，
 * 而实际上他只是没登录。
 */
export interface BilibiliProbe {
  /** 通道在线。 */
  readonly reachable: boolean
  readonly loggedIn: boolean
  readonly uid?: string
  readonly uname?: string
  /** 轮询是否在跑。 */
  readonly polling?: boolean
  /** 未就绪的原因（通道不在线 / 未登录时的说明）。 */
  readonly reason?: string
}

/**
 * 知乎通道的探测结果（2026-11-11）。
 *
 * 来自独立插件 `dsh-channel-zhihu`，不是猜：
 *
 * ```
 * undefined         通道没起来（没装 / 没启动 / 端口占用）
 * web=missing       通道活着但没登录网页 —— 可以去登录
 * web=ok            能收发
 * web=paused        被风控了 —— reason 说清等多久
 * ```
 *
 * 知乎比 B 站多一层：**两条通道分级**。官方通道（只读）挂了
 * 不代表网页通道（读写）挂了，反之亦然。所以这里不能像 B 站那样
 * 一个 `loggedIn: boolean` 了事。
 */
export interface ZhihuProbe {
  readonly reachable: boolean
  /** 网页通道（私信 / 通知 / 评论回复）。 */
  readonly web: { readonly kind: 'ok' | 'paused' | 'missing'; readonly reason?: string }
  /** 官方通道（搜索 / 热榜 / 创作评论，只读）。 */
  readonly official: { readonly kind: 'ok' | 'paused' | 'missing'; readonly reason?: string }
  readonly uid?: string
  readonly uname?: string
  readonly polling?: boolean
  /** 未就绪的原因（通道不在线时的说明）。 */
  readonly reason?: string
}

/** 微信真实个人号通道探测结果（来自 `dsh-channel-wechat`）。 */
export interface WechatProbe {
  readonly reachable: boolean
  readonly loggedIn: boolean
  readonly backend?: string
  readonly uid?: string
  readonly uname?: string
  readonly alias?: string
  readonly reason?: string
}

/** 小黑盒真实个人号通道探测结果（来自 `dsh-channel-xiaoheihe`）。 */
export interface XiaoheiheProbe {
  readonly reachable: boolean
  readonly loggedIn: boolean
  readonly uid?: string
  readonly uname?: string
  readonly writeCircuitOpen?: boolean
  readonly reason?: string
}

export function buildPlatformStatuses(
  qqProbe: QqProbe | undefined,
  bilibiliProbe?: BilibiliProbe,
  zhihuProbe?: ZhihuProbe,
  wechatProbe?: WechatProbe,
  xiaoheiheProbe?: XiaoheiheProbe,
  tieba?: { channelOnline: boolean; loggedIn: boolean; uname?: string; uid?: string },
  douyin?: { channelOnline: boolean; loggedIn: boolean; uname?: string },
): readonly PlatformStatus[] {
  const qqLabel = PLATFORM_LABELS.qq
  const qq: PlatformStatus =
    qqProbe === undefined
      ? {
          id: 'qq',
          label: qqLabel,
          kind: 'disconnected',
          reason: '未装配 OneBot 端点（`config/companion.env` 缺 ws/http/token）',
          qrcode: false,
        }
      : qqProbe.kind === 'connected'
        ? {
            id: 'qq',
            label: qqLabel,
            kind: 'connected',
            account: qqProbe.account,
            ...(qqProbe.since === undefined ? {} : { since: qqProbe.since }),
            qrcode: true,
          }
        : { id: 'qq', label: qqLabel, kind: 'disconnected', reason: qqProbe.reason, qrcode: true }

  /*
   * B 站（2026-11-10）。
   *
   * 有探测结果就按真实的来；没有就是"通道没起来"，而不是笼统的 not-implemented。
   * 这两者差别很大：前者指向"去装插件"，后者指向"这功能不存在"。
   */
  const bili: PlatformStatus =
    bilibiliProbe === undefined
      ? {
          id: 'bilibili',
          label: PLATFORM_LABELS.bilibili,
          kind: 'not-implemented',
          reason: '需要独立插件 dsh-channel-bilibili（负责登录、轮询、收发），本插件只显示状态',
          qrcode: false,
        }
      : bilibiliProbe.loggedIn
        ? {
            id: 'bilibili',
            label: PLATFORM_LABELS.bilibili,
            kind: 'connected',
            account: bilibiliProbe.uname ?? bilibiliProbe.uid ?? 'B 站账号',
            qrcode: false,
          }
        : {
            id: 'bilibili',
            label: PLATFORM_LABELS.bilibili,
            kind: 'disconnected',
            reason: bilibiliProbe.reason ?? '通道在线，但还没登录 B 站（在通道插件里登录）',
            qrcode: false,
          }

  /*
   * 知乎（2026-11-11）。
   *
   * 判据看 `web` 而不是某个总的 `loggedIn` —— 因为知乎有两条独立通道，
   * 官方通道（只读搜索/热榜）和网页通道（读写私信/评论）互不影响。
   * 混成一个字段会导致「官方通道好了就说她在线，其实私信发不出去」。
   */
  const zhihu: PlatformStatus =
    zhihuProbe === undefined
      ? {
          id: 'zhihu',
          label: PLATFORM_LABELS.zhihu,
          kind: 'not-implemented',
          reason: '需要独立插件 dsh-channel-zhihu（负责登录、轮询、收发），本插件只显示状态',
          qrcode: false,
        }
      : zhihuProbe.web.kind === 'ok'
        ? {
            id: 'zhihu',
            label: PLATFORM_LABELS.zhihu,
            kind: 'connected',
            account: zhihuProbe.uname ?? zhihuProbe.uid ?? '知乎账号',
            qrcode: false,
          }
        : {
            id: 'zhihu',
            label: PLATFORM_LABELS.zhihu,
            kind: 'disconnected',
            /*
             * 被风控和没登录是**完全不同的下一步**：
             * 前者要等，后者要登录。混在一起会让人做错事。
             */
            reason:
              zhihuProbe.web.kind === 'paused'
                ? (zhihuProbe.web.reason ?? '知乎网页通道暂时暂停，请在管理页查看原因')
                : (zhihuProbe.web.reason ?? '通道在线，但还没登录知乎（在通道插件里登录）'),
            qrcode: true,
          }

  const wechat: PlatformStatus =
    wechatProbe === undefined
      ? {
          id: 'wechat',
          label: PLATFORM_LABELS.wechat,
          kind: 'not-implemented',
          reason: NOT_IMPLEMENTED_REASONS.wechat,
          qrcode: false,
        }
      : wechatProbe.loggedIn
        ? {
            id: 'wechat',
            label: PLATFORM_LABELS.wechat,
            kind: 'connected',
            account: wechatProbe.uname ?? wechatProbe.alias ?? wechatProbe.uid ?? '微信账号',
            qrcode: true,
          }
        : {
            id: 'wechat',
            label: PLATFORM_LABELS.wechat,
            kind: 'disconnected',
            reason:
              wechatProbe.reason ??
              (wechatProbe.reachable
                ? '微信通道在线，但尚未登录真实微信账号（在微信面板配置协议端并扫码）'
                : '微信通道未启动（目标 127.0.0.1:6722，请装好并启动 dsh-channel-wechat）'),
            qrcode: wechatProbe.reachable,
          }

  const xiaoheihe: PlatformStatus =
    xiaoheiheProbe === undefined
      ? {
          id: 'xiaoheihe',
          label: PLATFORM_LABELS.xiaoheihe,
          kind: 'not-implemented',
          reason: NOT_IMPLEMENTED_REASONS.xiaoheihe,
          qrcode: false,
        }
      : xiaoheiheProbe.loggedIn
        ? {
            id: 'xiaoheihe',
            label: PLATFORM_LABELS.xiaoheihe,
            kind: 'connected',
            account: xiaoheiheProbe.uname ?? xiaoheiheProbe.uid ?? '小黑盒账号',
            ...(xiaoheiheProbe.writeCircuitOpen === true ? { reason: '写签名熔断中（只读可用）' } : {}),
            qrcode: true,
          }
        : {
            id: 'xiaoheihe',
            label: PLATFORM_LABELS.xiaoheihe,
            kind: 'disconnected',
            reason:
              xiaoheiheProbe.reason ??
              (xiaoheiheProbe.reachable
                ? '小黑盒通道在线，但尚未登录真实账号（在面板贴 Cookie 或扫码）'
                : '小黑盒通道未启动（目标 127.0.0.1:6741，请装好并启动 dsh-channel-xiaoheihe）'),
            qrcode: xiaoheiheProbe.reachable,
          }

  const rest = PLATFORM_IDS.filter(
    (id): id is Exclude<PlatformId, 'qq' | 'bilibili' | 'zhihu' | 'wechat' | 'xiaoheihe'> =>
      id !== 'qq' && id !== 'bilibili' && id !== 'zhihu' && id !== 'wechat' && id !== 'xiaoheihe',
  ).map<PlatformStatus>((id) => ({
    id,
    label: PLATFORM_LABELS[id],
    kind: 'not-implemented',
    reason: NOT_IMPLEMENTED_REASONS[id],
    // 没实现 = 没有扫码能力（前端不该画按钮）
    qrcode: false,
  }))

  const statuses = [qq, bili, wechat, zhihu, xiaoheihe, ...rest]
  return statuses.map<PlatformStatus>(item => {
    if (item.id === 'douyin' && douyin?.channelOnline) {
      return douyin.loggedIn
        ? { id: 'douyin', label: '抖音', kind: 'connected', account: douyin.uname?.trim() || '抖音账号', qrcode: false }
        : { id: 'douyin', label: '抖音', kind: 'disconnected', reason: '抖音通道已启用，等待登录', qrcode: true }
    }
    if (item.id !== 'tieba' || !tieba) return item
    if (tieba.channelOnline && tieba.loggedIn) return {
      id: 'tieba', label: '贴吧', kind: 'connected', account: tieba.uname || tieba.uid || '贴吧账号', qrcode: false,
    }
    return { id: 'tieba', label: '贴吧', kind: 'disconnected', qrcode: false, reason: tieba.channelOnline ?
      '可读取公开帖子，登录后可查看回复和提及' : NOT_IMPLEMENTED_REASONS.tieba }
  })
}

/** 二维码 ticket（**只存在内存里**：落盘就不再是"只读 POST"，见 client-routes 的 POST_READ_PATHS 前提）。 */
export interface QrcodeTicket {
  readonly ticket: string
  readonly platform: PlatformId
  readonly image: string
  readonly expiresAt: string
}

export type QrState = 'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed'

/** 是否为合法平台 id（用于校验请求体，避免把未知字符串当平台）。 */
export function isPlatformId(value: unknown): value is PlatformId {
  return typeof value === 'string' && (PLATFORM_IDS as readonly string[]).includes(value)
}
