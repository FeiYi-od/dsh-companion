import { randomUUID } from 'node:crypto'
/**
 * 宿主适配 · 面板同源接口层（M1-J / task-28，§10.12 §06.14）
 *
 * 作用域：浏览器与 Electron 渲染进程访问面板数据**只有这一条路**。本层只做三件事：
 * 鉴权 → 转发到服务层 → 把结果/错误码映射成 HTTP 形状与 IPC 形状。**没有业务逻辑**。
 *
 * 两条通道，一个裁决点（冻结）：
 * - HTTP：同源校验 + HttpOnly 会话 cookie + 双提交 CSRF（写操作强制 `POST` + JSON + 自定义头，
 *   **禁止 GET 写**）；
 * - IPC：（Electron `file://` + IPC 桥）`senderFrame` 白名单 + 每窗口一次性 nonce；
 * - 两条通道**必须**调用同一个 `authorizePanelRequest()`，结论一致由 `client-routes.e2e.ts` 逐例证明。
 *
 * 三条硬约束：
 * 1. **不把内部错误原文回给浏览器**：错误体只含 `code` + 已脱敏 `message`，不含栈、路径、
 *    表名、SQL、凭据（`redactText()` 兜底）。
 * 2. **不做业务**：`PanelApi` 是注入的服务层视图；本层不读数据库、不判断可见范围
 *    （可见性由服务层用 `AudienceContext` 求交，§10.12）。
 * 3. **命名空间隔离**：只注册一个 `/dsh-companion` 前缀路由，内部路由表自管，
 *    不占别人的路径（宿主同表重复路径会抛错）。
 *
 * 失败语义：handler 抛错 → 400/500 且进程不退出（宿主已核：抛错返回 400 并记 warning）；
 * 未鉴权 → 401、越权 → 403、payload 过大 → 413、不支持的能力 → 501、修订冲突 → 409。
 * 超时行为：所有转发调用都带 `timeoutMs`（默认 5s），超时映射 504；
 * 超时**不重试**（重试属于前端策略）。
 */
import type { WorkspaceOpenFileResult, WorkspaceOverview, WorkspaceOverviewOptions, WorkspaceReadTextResult } from './workspace-fs-guard.ts'
import { BINARY_MIME, WORKSPACE_FILE_CATEGORIES, workspaceFileType } from './workspace-file-types.ts'
import { extname } from 'node:path'
import type { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'

import type { AudienceRole } from '../../contracts/identity.ts'
import { redactText } from '../../security/index.ts'
import { proxyToChannel } from './bilibili-proxy.ts'
import { proxyToZhihuChannel } from './zhihu-proxy.ts'
import { proxyToWechatChannel } from './wechat-proxy.ts'
import { proxyToDouyin } from './douyin-proxy.ts'
import { proxyToTieba } from './tieba-proxy.ts'
import { proxyToXiaoheiheChannel } from './xiaoheihe-proxy.ts'
import type { MemoryQueryService } from '../../contracts/providers/memory-panel.ts'
import { panelMemoryViewer, parseMemoryViewer } from './panel-memory-viewer.ts'
import { worldviewVersion } from '../../infrastructure/worldview-save.ts'
import type { MemoryQuery } from '../../contracts/providers/memory-panel.ts'
import type { PageRequest, Result } from '../../contracts/common.ts'
import { isKnowledgeScopeKey, parseKnowledgeScopeRule, type KnowledgeScopeRule } from './knowledge-scopes.ts'
import { parseLifeScheduleSettings, type LifeSchedulePreview, type LifeScheduleSettings } from '../../core/life/generation-settings.ts'
import { readLanguageChange, type LanguageChange, type LanguageMonitor } from '../../contracts/providers/language-learning.ts'
import { readCapabilityToggle, type CapabilityToggle, type QuickCapabilities, type RuntimeCheckReport } from '../../contracts/providers/panel-capabilities.ts'
import type { AppearanceState } from './appearance-store.ts'
import type { AvatarResult } from './avatar-store.ts'
import { isPerRunTokenLimit, type CreativeMode } from './creative-runs.ts'
import { modelRoutesForPanel, preparePanelModelRoutes, savedCustomModelKey } from './model-routing.ts'
import { RUNTIME_LOG_CATEGORIES, RUNTIME_LOG_LEVELS, type RuntimeLogQuery, type RuntimeLogStore } from './runtime-logs.ts'
import { OwnerBindingError, type createOwnerBindings } from './owner-bindings.ts'
import type { createVersionUpdate } from './version-update.ts'
import { PluginCatalogError, type createPluginCatalog } from './plugin-catalog.ts'
import type { createResourceMonitor } from './resource-monitor.ts'

/**
 * 模型目录（给面板下拉用，**不含凭据**）。
 *
 * `providers[].models` 为空数组是**正常状态**，不是错误：宿主 adapter 的
 * `listModels()` 基类实现就返回空表（README.zh.md 第 28 行明确写了
 * "基类实现返回空列表，因此不向 GUI 提供模型"）。面板必须能区分
 * 「目录里没有」和「这一项没查」，所以每项带 `modelsKnown`。
 */
export interface ModelCatalogEntry {
  /** 路由键，写进 `model-routes.json` 的 `provider` 字段。 */
  readonly provider: string
  /** 给人看的名字（`LlmProviderInfo.name` / `displayName`）。 */
  readonly name: string
  /** 该 provider 当前是否已注册 adapter（false = 声明过但未激活）。 */
  readonly registered: boolean
  /** 是否来自 `listConfigurableProviders()`（用户可在宿主设置里配置）。 */
  readonly configurable: boolean
  /** 该 provider 的模型 id 列表。 */
  readonly models: readonly { readonly id: string; readonly name: string }[]
  /** `models === []` 时说明原因，避免面板把"查不到"画成"没有模型"。 */
  readonly modelsReason?: string
}

export interface ModelCatalog {
  readonly providers: readonly ModelCatalogEntry[]
  /** 目录来源说明（面板直接显示，便于排障）。 */
  readonly source: string
  /** 整体不可用的原因（宿主没有 llm 服务等）。 */
  readonly reason?: string
}

/** 通道。 */
export type PanelChannel = 'http' | 'ipc'

/** 归一化后的面板请求（两条通道都先归一成它）。 */
export interface PanelRequest {
  readonly channel: PanelChannel
  readonly method: string
  /** 路径（不含 query），例如 `/dsh-companion/memory/list`。 */
  readonly path: string
  readonly query?: Readonly<Record<string, string | undefined>>
  readonly headers: Readonly<Record<string, string | undefined>>
  /** HTTP：`Origin` 头原文（同源校验用）。 */
  readonly origin?: string
  /** HTTP：会话 cookie 值（已验签，由宿主会话服务给出）。 */
  readonly sessionId?: string
  readonly sessionSource?: PanelSessionSource
  /** HTTP：双提交 CSRF —— cookie 与自定义头两份值。 */
  readonly csrfCookie?: string
  readonly csrfHeader?: string
  /** IPC：`senderFrame` 是否在白名单内（由宿主 IPC 侧判定）。 */
  readonly senderVerified?: boolean
  /** IPC：每窗口一次性 nonce 是否命中（由宿主 IPC 侧判定）。 */
  readonly nonceValid?: boolean
  /** 请求体（已解析的 JSON 或原始字符串）。 */
  readonly body?: unknown
}

/** 鉴权结果。 */
export type PanelAuthz =
  | { readonly ok: true; readonly role: AudienceRole; readonly actor: string }
  | {
      readonly ok: false
      readonly status: 401 | 403 | 405
      readonly code: string
      readonly message: string
    }

/** 鉴权选项。 */
export interface PanelAuthOptions {
  /**
   * **额外的**允许 Origin（反向代理域名等，例如 `https://example.com`）。
   *
   * 注意：**同源请求不需要列在这里**——`Origin` 与请求 `Host` 一致时自动放行（见 `isSameOrigin`）。
   * 空数组是合法默认值：此时仍然允许"无 Origin"与"同源"的请求。
   */
  readonly allowedOrigins: readonly string[]
  /** 写操作是否强制 CSRF（默认 true，不要关）。 */
  readonly requireCsrfForWrites?: boolean
  /** 面板角色来源（由宿主会话服务解析后传入），缺省按 `guest`。 */
  readonly roleOfSession?: (sessionId: string) => AudienceRole | undefined
  readonly isExplicitOwnerSession?: (sessionId: string) => boolean
}

/** 写操作的方法集合：只有 POST/PUT/PATCH/DELETE 可以改数据。 */
const WRITE_METHODS: ReadonlySet<string> = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])

/**
 * `POST` 但**不改状态**的路径（2026-11-07）。
 *
 * 存在理由：这类端点需要请求体（例如"给我一份带补丁的日程预览"），
 * 但语义上是读 —— 不写库、不推时钟、不改快照。
 * 按原来的二分法它们会被当成读端点，于是 `POST` 直接 405；
 * 若塞进 `isWritePath` 又会被要求 CSRF 双提交 + owner 角色 —— 那是给"真写操作"用的门。
 * 所以单列一档：**允许 POST，不要求 CSRF，不要求写角色**。
 *
 * 加入此集合的前提：**实现确实不写任何持久状态**。谁往这里塞写端点，等于开了一个无 CSRF 的写口子。
 */
const POST_READ_PATHS: ReadonlySet<string> = new Set([
  '/dsh-companion/zhihu/proxy',
  '/dsh-companion/life/preview-schedule',
  '/dsh-companion/life/schedule-settings/preview',
  // 平台扫码（P1-D）：申请一张二维码不改任何持久状态 ——
  // **前提**：ticket 只存在装配层的内存 Map 里（`platforms` 端口的实现），不落盘、不进 DB。
  // 谁把它改成"落盘缓存"，就必须同时把这条从这里删掉，否则就是开了一个无 CSRF 的写口子。
  '/dsh-companion/platforms/qrcode',
  /*
   * 搜索探活（2026-11-09）。
   *
   * 它是 POST，因为它要拿**面板上刚改还没保存的配置**去试（切了渠道、填了 key，
   * 用户想在保存前先验一下）。但它**不写任何持久状态** —— 只发一次搜索请求就返回。
   *
   * 不加这条的后果是：探活返回 405「读端点只接受 GET」，面板上的「测试搜索」
   * 按钮永远失败。（这个 bug 在 2026-11-09 的全板块核查里被抓到。）
   */
])

/**
 * 路径 → 是否写操作（GET 一律只读，路径本身也不该是写端点）。 */
function isOwnerSettingsWrite(path: string): boolean {
  if(path===PANEL_ROUTES.social||path===PANEL_ROUTES.extensions||path===PANEL_ROUTES.companionGrowth)return true
  return path === PANEL_ROUTES.douyinProxy || path === PANEL_ROUTES.tiebaProxy || path === PANEL_ROUTES.versionApply || path === PANEL_ROUTES.languageChange || path === PANEL_ROUTES.identityOwnerBind || path === PANEL_ROUTES.identityOwnerUnbind ||
    path === PANEL_ROUTES.platformsPluginsInstall || path === PANEL_ROUTES.platformsPluginsSource ||
    path === PANEL_ROUTES.platformsAlertsSave || path === PANEL_ROUTES.platformsAlertsTest
}

function isWritePath(path: string): boolean {
  if (isOwnerSettingsWrite(path)) return true
  // `/tick` 是**写语义**：它会推进世界时钟、写入活动与事实（m22）。
  // 所以必须走 POST + CSRF，不允许 GET 触发（否则一个图片标签就能让她过日子）。
  if (path.endsWith('/memory/mutate') || path.endsWith('/models/save') || path.endsWith('/tick')) return true
  // 自定义探测会携带密钥并连接指定地址，必须通过浏览器写请求的角色与 CSRF 校验。
  if (path.endsWith('/models/custom/probe')) return true
  /* 向量与搜索的保存也是写操作（落 vector-config.json / search-config.json） */
  if (path.endsWith('/vector/save') || path.endsWith('/search/save') || path.endsWith('/search/probe')) return true
  /* 写日记与主动创作都会落盘 / 写库，是写操作 */
  if (path.endsWith('/diary/generate') || path.endsWith('/life/schedule-settings/save') || path.endsWith('/life/creative/run') ||
    path.endsWith('/life/creative/settings')) return true
  if (path.endsWith('/capabilities/save') || path.endsWith('/diag/runtime/repair')) return true
  /* 人设切换的导出与初始化都会落盘 / 删数据 */
  if (path.endsWith('/persona/switch/export') || path.endsWith('/persona/switch/reset')) return true
  if (path.endsWith('/persona/profile/automation')) return true
  if (path.endsWith('/persona/avatar/save') || path.endsWith('/persona/avatar/remove')) return true
  /* 删表情包是写操作 */
  if (
    path.endsWith('/stickers/remove') ||
    path.endsWith('/stickers/upload') ||
    path.endsWith('/stickers/send') ||
    path.endsWith('/stickers/native/sync') ||
    path.endsWith('/stickers/native/upload') ||
    path.endsWith('/stickers/native/acquire') ||
    path.endsWith('/stickers/native/remove') ||
    path.endsWith('/storage/policy/save') ||
    path.endsWith('/workspace/remove')
  ) {
    return true
  }
  if (path.endsWith('/bilibili/proxy') || path.endsWith('/wechat/proxy') || path.endsWith('/xiaoheihe/proxy')) return true
  /* 关系与好感度是写操作 */
  if (path.endsWith('/relation/set-tier') || path.endsWith('/relation/adjust')) return true
  /*
   * B 站接入（2026-11-09）：save 改配置落盘、reconnect 改连接状态。
   * 两个都是写 —— 不能让 GET 触发（否则一个图片标签就能让她连别人的直播间）。
   */
  if (path.endsWith('/bilibili/save') || path.endsWith('/bilibili/reconnect')) return true
  /* 自检会真的推一轮模型（有副作用），必须当写操作 */
  if (path.endsWith('/diag/turn-selftest')) return true
  // 外观保存/上传/清除都是写操作（会改 data/appearance.json 与 data/backgrounds/）。
  // 路径名必须与 `PANEL_ROUTES` 完全一致：`upload` / `clear-background`（不是 background/clear）。
  // 并行编辑时这里曾经对不上——路由表叫 upload，判定写成 background，结果上传端点被当只读放行。
  if (
    path.endsWith('/appearance/save') ||
    path.endsWith('/appearance/upload') ||
    path.endsWith('/appearance/clear-background')
  ) {
    return true
  }
  // 人设编辑是**真写操作**（P1-C）：会改磁盘上的 character.json 并归档历史。
  // 注意这里是"加入写路径"，不是"豁免"——CSRF 与角色检查照旧，一个都不少。
  if (path.endsWith('/persona/save') || path.endsWith('/persona/rollback')) return true
  /*
   * 知识库（2026-11-09）：六个端点里五个是写语义。
   *
   * ```
   * mount    真的落盘（切段 + 写 chunks/<docId>.json）
   * toggle   真的改 docs.json
   * remove   真的删文件
   * probe    会追加一条回执（写 receipts.jsonl）—— 这一条最容易漏，
   *          它看着像"查询"，其实有副作用，不给写路径就会 405
   * clear    删整个 knowledge/ 目录
   * ```
   *
   * A6（2026-11-19）：`resummarize` 会真的重跑一遍视频理解（可能上报观看历史）
   * 并覆盖 docs.json 里的总结质量与 `retryAfterMs` —— 是写语义，不是查询。
   *
   * `list` / `receipts` / `search` 是纯读，走 GET。
   * 注意 `search` **不在这里**：它刻意不加回执（只读），放进来就要求 CSRF，
   * 而面板的「检索预览」用的是不带副作用的一次性查询。
   */
  if (
    path.endsWith('/knowledge/mount') ||
    path.endsWith('/knowledge/toggle') ||
    path.endsWith('/knowledge/remove') ||
    path.endsWith('/knowledge/probe') ||
    path.endsWith('/knowledge/scope/save') ||
    path.endsWith('/knowledge/clear') ||
    path.endsWith('/knowledge/resummarize')
  ) {
    return true
  }
  // `/inbound-test` 始终是写语义（它会真的发消息），但**关闭时不算**：
  // 关闭时走到路由分发返回 404，不给"端点存在"这个信号（P0-A 02.7）。
  // 所以这里必须返回 true，才能避免被当成只读端点而回 405；
  // 关闭态的 404 由角色检查处的豁免 + 路由分发共同保证。
  if (path.endsWith('/inbound-test')) return true
  // 待看清单的「收进来 / 移除」都会落库，属写语义：必须 owner/panel_admin + CSRF。
  if (path.endsWith('/sharing/watch-queue/add') || path.endsWith('/sharing/watch-queue/remove')) return true
  return false
}

/**
 * `POST /tick { dryRun: true }` 是否可以免 CSRF 双提交（m25）。
 *
 * 依据（缺一不可）：
 * 1. **它不写任何持久状态**：装配侧实现是 `snapshot()` → 跑一遍 → `restoreSnapshot()`，
 *    连 `dayRuns` / `faults` / `tickCount` 都回滚，DB 不动；
 * 2. **它的用途就是演练**：排障时要能随时跑一次看结果；
 * 3. **CSRF 防的是"跨站伪造写操作"**：一个保证不写的操作，防它没有意义；
 * 4. 不豁免的话，这个能力在 **curl / 脚本 / CI** 里等于不存在（拿不到面板自己设的 CSRF cookie）。
 *
 * **仍然保留**：同源校验（Origin）、会话校验（401）、角色校验（owner/panel_admin）。
 * 跨源请求照样 403，无会话照样 401 —— 少掉的只有"浏览器外无法双提交"这一条。
 */
/** 入站注入端点（m28）：**免 CSRF**，但同源 + 会话 + 角色照旧。
 *
 * 理由：SnowLuma 只在真收到 QQ 消息时推事件，而 bot 不能给自己发消息 ——
 * 没有这个注入点，"收到消息 → 落库 → 生成回复 → 发送"这条链路**永远无法自动化验证**。
 * 注意它**会真的发一条消息出去**（与 `dryRun` 不同），所以只免 CSRF，其余校验全部保留。
 *
 * ── P0-A 02.7（2026-11-07 收紧）────────────────────────────────────────────
 * 原实现无条件豁免，等于：**任何能拿到会话 cookie 的请求，都能给真实联系人发消息**。
 * 它本来是测试设施，不该在默认配置下具备生产副作用。现在：
 *   · 只有 `DSH_COMPANION_ENABLE_INBOUND_TEST=1` 时才豁免 CSRF，否则按普通写操作处理；
 *   · 端点本身在路由层另有开关判定（关闭时 404，而不是 403——不给探测信号）；
 *   · 关掉之后 `dryRun` 那条豁免不受影响（它**不写任何状态**，见上面的依据）。
 * 这样"自动化验证能力"仍在，但需要显式打开，不是默认敞开的。
 */
function isCsrfExemptRequest(request: PanelRequest): boolean {
  if (POST_READ_PATHS.has(request.path)) return true
  if (isDryRunTick(request)) return true
  if (request.path.endsWith('/inbound-test')) {
    // 开关打开时：它是测试设施，豁免 CSRF（否则 curl / CI 拿不到面板自己设的 CSRF cookie）。
    // 开关关闭时：它也豁免 —— 但它随后会在路由分发处直接 404，
    // 所以"豁免"不会让任何真实操作发生，只是避免在 CSRF 层就回 403 泄漏端点存在。
    return true
  }
  return false
}

/** 测试设施开关：未设或非 `1` 时，`/inbound-test` 与 `/memory/mutate` 等写路径一律按普通写操作处理。 */
export function isTestEndpointEnabled(): boolean {
  return (process.env.DSH_COMPANION_ENABLE_INBOUND_TEST ?? '').trim() === '1'
}

function isDryRunTick(request: PanelRequest): boolean {
  if (!request.path.endsWith('/tick')) return false
  const body = request.body as { readonly dryRun?: unknown } | undefined
  return body?.dryRun === true
}

/**
 * **唯一鉴权裁决点**（两条通道共用）。
 *
 * 规则（冻结）：
 * 1. 方法/路径必须自洽：写端点只接受写方法，读端点只接受 GET（否则 405，防"GET 写"）；
 * 2. HTTP：`Origin` 必须在白名单；会话有效；写操作 CSRF 双提交一致（cookie === header）；
 * 3. IPC：`senderVerified` 且 `nonceValid`；
 * 4. 通过后给出角色（`owner` / `panel_admin` 才能写）。
 *
 * 失败语义：任何一步失败返回 401/403/405 与稳定 `code`；**不泄漏**内部细节。
 */
/**
 * 解析额外的 Origin 白名单：`init.allowedOrigins` + 环境变量 `DSH_COMPANION_ALLOWED_ORIGINS`（逗号分隔）。
 *
 * 去重、去空、保持顺序；**同源不需要出现在这里**（`isSameOrigin` 自动放行）。
 */
export function resolveAllowedOrigins(
  initOrigins: readonly string[] | undefined,
  envValue: string | undefined,
): readonly string[] {
  const fromEnv = (envValue ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  return [...new Set([...(initOrigins ?? []), ...fromEnv])]
}

/**
 * 同源判定：`Origin` 的 host:port 与请求 `Host` 一致即视为同源。
 *
 * 为什么必须有这条：CSRF 防的是**跨源**，不是同源。浏览器对同源 POST 也带 `Origin`，
 * 只靠白名单（默认空数组）会让所有写操作 403——NAS 上就是这样（`ORIGIN_NOT_ALLOWED`）。
 */
/**
 * 同源判定：`Origin` 的 host:port 与请求 `Host` 一致即视为同源。
 *
 * **已知限制（必须说清，别假装能判）**：`Host` 头里没有协议信息，
 * 所以 `https://h:8080` 与 `Host: h:8080` 会被判为同源——协议降级只能靠
 * `x-forwarded-proto`（反代场景）补上，没有它就**判不出来**。
 *
 * @param forwardedProto 反代透传的协议（`x-forwarded-proto`），给了就更严：
 *        与 `Origin` 的协议不一致时**不算同源**。
 */
export function isSameOrigin(origin: string, hostHeader: string | undefined, forwardedProto?: string): boolean {
  if (hostHeader === undefined || hostHeader === '') return false
  let parsed: URL
  try {
    parsed = new URL(origin)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  const forwarded = forwardedProto?.trim().toLowerCase()
  if (forwarded === 'http' || forwarded === 'https') {
    if (`${forwarded}:` !== parsed.protocol) return false
  }
  const normalize = (value: string, protocolHint?: string): string => {
    const match = /^(?<host>.+?)(?::(?<port>\d+))?$/u.exec(value.trim().toLowerCase())
    const host = match?.groups?.['host'] ?? value
    const port = match?.groups?.['port']
    if (port !== undefined) return `${host}:${port}`
    // 缺端口时按**协议**补默认端口：`http` → :80、`https` → :443
    if (protocolHint === 'http:') return `${host}:80`
    if (protocolHint === 'https:') return `${host}:443`
    return host
  }
  // 两侧都按 `Origin` 的协议补默认端口（Host 头自己不带协议）
  return normalize(parsed.host, parsed.protocol) === normalize(hostHeader, parsed.protocol)
}

/**
 * 面板请求鉴权（HTTP 与 IPC 两条通道共用）。
 *
 * Origin 规则（2026-11-06 NAS 修复）：
 * - **无 `Origin`** → 放行（curl/服务端调用；仍受会话与 CSRF 约束）；
 * - `Origin` 与请求 `Host` **同源** → 放行（浏览器同源 POST 必带 Origin，这是标准做法）；
 * - `Origin` 在 `allowedOrigins` 白名单（反代域名等，来自 `DSH_COMPANION_ALLOWED_ORIGINS`）→ 放行；
 * - 其余 → `ORIGIN_NOT_ALLOWED`。
 *
 * 失败语义：返回结构化 `PanelAuthz`，不抛异常。
 */

/**
 * 下发双提交用的 CSRF cookie（2026-11-07 修复）。
 *
 * **问题**：`AUTH.csrfCookie = 'dsh_panel_csrf'` 只在"读"的时候被引用，**从来没有被设置过**。
 * 前端 `readCookie('dsh_panel_csrf')` 永远 `undefined` → `x-dsh-csrf` 头永远缺失
 * → 所有写操作 403 `CSRF_FAILED`（NAS 上外观保存、人设保存全中）。
 *
 * **修法**：任何通过鉴权的响应，如果请求没带这个 cookie，就发一个随机的。
 * 双提交的安全性不变：攻击者跨站**发不出**带自定义头 `x-dsh-csrf` 的请求，
 * 而 cookie 本身是 `SameSite=Strict`，跨站 GET 也带不上。
 */
const CSRF_COOKIE_NAME = 'dsh_panel_csrf'
type HeaderBag = Readonly<Record<string, string | string[] | undefined>>
function ensureCsrfCookie(response: PanelResponse, request: { readonly headers: HeaderBag }): PanelResponse {
  const cookieName = CSRF_COOKIE_NAME
  const rawCookie = request.headers['cookie']
  const cookieText = Array.isArray(rawCookie) ? rawCookie.join('; ') : String(rawCookie ?? '')
  if (cookieText.includes(`${cookieName}=`)) return response
  const token = randomUUID().replace(/-/g, '')
  const cookie = `${cookieName}=${token}; Path=/; SameSite=Strict; Max-Age=31536000`
  return { ...response, headers: { ...(response.headers ?? {}), 'set-cookie': cookie } }
}

export function authorizePanelRequest(request: PanelRequest, options: PanelAuthOptions): PanelAuthz {
  const method = request.method.toUpperCase()
  const write = isWritePath(request.path)
  const ownerSettingsWrite = isOwnerSettingsWrite(request.path)

  if (ownerSettingsWrite && (method !== 'POST' || request.channel !== 'http')) {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '主人设置只接受 HTTP POST' }
  }

  if (request.path === PANEL_ROUTES.previewLifeScheduleSettings && method !== 'POST') {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '日程生成设置预览只接受 POST' }
  }
  if (request.path === PANEL_ROUTES.modelsCustomProbe && method !== 'POST') {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '自定义模型探测只接受 POST' }
  }
  if ((request.path === PANEL_ROUTES.lifeCreativeRun || request.path === PANEL_ROUTES.lifeCreativeSettings) && method !== 'POST') {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '创作写端点只接受 POST' }
  }
  if (write && !WRITE_METHODS.has(method)) {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '写端点只接受 POST（禁止 GET 写）' }
  }
  /*
   * `resummarize` / `clear` 收紧成**只认 POST**。
   *
   * 上面那条只拦 GET，`PUT/PATCH/DELETE` 照样能打进来：这几个动词语义上是"改/删资源"，
   * 而这两个端点根本不按动词区分行为 —— 拿到请求就无条件重跑视频理解 / 清空知识库。
   * 于是 `DELETE /knowledge/clear` 这种"看起来只是删一条"的请求会清掉整库，
   * 中间任何一层代理/客户端重试都可能造出这种请求。只留 POST，其余一律 405。
   */
  if (
    (request.path === PANEL_ROUTES.knowledgeResummarize || request.path === PANEL_ROUTES.knowledgeClear) &&
    method !== 'POST'
  ) {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '知识库重建/清空只接受 POST' }
  }
  if (!write && method !== 'GET' && !POST_READ_PATHS.has(request.path)) {
    return { ok: false, status: 405, code: 'METHOD_NOT_ALLOWED', message: '读端点只接受 GET' }
  }

  if (request.channel === 'ipc') {
    if (request.senderVerified !== true) {
      return { ok: false, status: 403, code: 'IPC_SENDER_REJECTED', message: 'IPC senderFrame 不在白名单' }
    }
    if (request.nonceValid !== true) {
      return { ok: false, status: 401, code: 'IPC_NONCE_INVALID', message: 'IPC nonce 缺失或已被使用' }
    }
  } else {
    const origin = request.origin
    const hostHeader = request.headers['host'] ?? request.headers[':authority'] ?? request.headers['x-forwarded-host']
    const forwardedProto = request.headers['x-forwarded-proto']
    const sameOrigin = origin !== undefined && isSameOrigin(origin, hostHeader, forwardedProto)
    const listed = origin !== undefined && options.allowedOrigins.includes(origin)
    if (origin !== undefined && !sameOrigin && !listed) {
      return {
        ok: false,
        status: 403,
        code: 'ORIGIN_NOT_ALLOWED',
        message: `Origin 未通过同源校验（Origin=${origin}，Host=${hostHeader ?? '(缺)'}；同源自动放行，反代域名请加 DSH_COMPANION_ALLOWED_ORIGINS）`,
      }
    }
    if (request.sessionId === undefined || request.sessionId.length === 0) {
      return { ok: false, status: 401, code: 'UNAUTHENTICATED', message: '缺少有效面板会话' }
    }
    if (ownerSettingsWrite || ((options.requireCsrfForWrites ?? true) && write && !isCsrfExemptRequest(request))) {
      if (
        request.csrfCookie === undefined ||
        request.csrfHeader === undefined ||
        request.csrfCookie.length === 0 ||
        request.csrfCookie !== request.csrfHeader
      ) {
        return { ok: false, status: 403, code: 'CSRF_FAILED', message: 'CSRF 双提交校验失败' }
      }
    }
  }

  const role = (request.sessionId !== undefined ? options.roleOfSession?.(request.sessionId) : undefined) ?? 'guest'
  // 两处豁免（都只针对"不写持久状态"或"关闭后等价于不存在"的路径）：
  //   ① `dryRun` 演练：装配侧 snapshot → 跑 → restore，连 dayRuns/faults/tickCount 都回滚；
  //   ② `inbound-test` 关闭态：等价于端点不存在，交给路由分发返回 404。
  //      —— 403 会告诉探测者"存在但无权限"，404 不给这个信号（P0-A 02.7）。
  const inboundTestClosed = request.path.endsWith('/inbound-test') && !isTestEndpointEnabled()
  if (write && !isDryRunTick(request) && !inboundTestClosed && role !== 'owner' && role !== 'panel_admin') {
    return { ok: false, status: 403, code: 'ROLE_TOO_LOW', message: '当前角色无权修改数据' }
  }
  return { ok: true, role, actor: request.channel === 'ipc' ? 'ipc-panel' : `session:${request.sessionId ?? '-'}` }
}

/** 面板响应（两条通道共用形状）。 */
export interface PanelResponse {
  readonly status: number
  readonly body: unknown
  readonly headers?: Readonly<Record<string, string>>
  /**
   * 二进制响应体（M42，头像用）。
   *
   * 为什么不在路由层读文件：服务层已经拿到过字节（它做过魔数校验），
   * 再让路由按路径读一次等于把"文件是不是图片"验第二遍、且第二次没校验。
   * 有 `raw` 时 `body` 只作调试信息（不发给浏览器）。
   */
  readonly raw?: { readonly bytes: Uint8Array; readonly mime: string }
  /** HTTP-only body streamed from an already opened sandbox file. */
  readonly stream?: Readable
}

/**
 * 头像解析结果（M42）：`result` 是契约三态，`bytes` 只在 `kind === 'local'` 时存在。
 *
 * 为什么要 `bytes`：面板出图还要一次文件读，而"读出失败"（文件被清理、
 * 权限变化）必须如实变成 `missing`，不能让路由拿到一个 200 + 空 body。
 */
export interface AvatarResolution {
  readonly result: AvatarResult
  readonly bytes?: Uint8Array
  readonly mime?: string
}

/** 待看清单的分状态计数（面板首页角标用）。 */
export interface WatchQueueStatsView {
  readonly queued: number
  readonly scheduled: number
  readonly watching: number
  readonly watched: number
  readonly failed: number
}

/** 待看清单视图：条目本身由业务层决定形状，路由层只透传。 */
export interface WatchQueueView {
  readonly items: readonly unknown[]
  readonly stats: WatchQueueStatsView
  /** 未装配 / 降级时的原因说明（面板照常渲染空列表）。 */
  readonly reason?: string
}

/** `POST /sharing/watch-queue/add` 的入参。 */
export interface WatchQueueAddInput {
  readonly retryId?: string
  readonly nextId?: string
  readonly text?: string
  readonly url?: string
  readonly note?: string
}

/**
 * 服务层视图（**注入**，本层不实现业务）。
 *
 * 语义：与 `MemoryQueryService` 的八方法一致；`egress` / `providers` 是 §10.11 诊断页要的两块。
 */
export interface PanelApi {
  readonly systemResources?: ReturnType<typeof createResourceMonitor>['snapshot']
  readonly versionUpdate?: ReturnType<typeof createVersionUpdate>
  readonly pluginCatalog?: ReturnType<typeof createPluginCatalog>
  readonly runtimeLogs?: Pick<RuntimeLogStore, 'recent'>
  readonly language?: { monitor(): LanguageMonitor | undefined; change(input: LanguageChange): LanguageMonitor | undefined }
  readonly platformActivity?: (site: 'zhihu' | 'douyin', change?: unknown) => unknown
  readonly douyinWeb?: (action?: unknown) => Promise<unknown>
  readonly douyinWebLogout?: () => Promise<void>
  readonly quickCapabilities?: {
    read(): QuickCapabilities
    save(toggle: CapabilityToggle): QuickCapabilities | undefined
    diagnose(action: RuntimeCheckReport['action']): RuntimeCheckReport | undefined
  }
  readonly tokenUsage?: (days: number) => unknown
  readonly liveCompute?: () => unknown
  /**
   * 日程预览端口（P1-C）：给一个（可选）人设补丁，返回按它推导的一周日程。
   * **纯读** —— 不写库、不推时钟、不改快照；面板用它做「改人设 → 立刻看见日程变化」。
   */
  readonly lifePreview?: {
    preview(input: {
      readonly patch?: Record<string, unknown>
      readonly weekStart?: string
      readonly seed?: number
    }): Promise<unknown>
  }

  readonly memory: Pick<
    MemoryQueryService,
    'list' | 'get' | 'timeline' | 'graph' | 'graphOverview' | 'stats' | 'mutate' | 'diagnostics' | 'changes' | 'viewers'
  >
  readonly egress?: {
    receipts(
      filter: { readonly states?: readonly string[]; readonly uncertainOnly?: boolean },
      page: PageRequest,
    ): Promise<Result<{ readonly items: readonly unknown[]; readonly nextCursor?: string }>>
  }
  readonly providers?: {
    health(): Promise<Result<readonly { readonly providerId: string; readonly state: string }[]>>
    conflicts(): readonly { readonly key: string; readonly parties: readonly string[] }[]
  }
  readonly models?: {
    read(): unknown
    write(value: unknown): unknown
    /**
     * 宿主真实可选的 provider / model 目录（2026-11-07 新增）。
     *
     * 为什么需要它：模型页原来只有两个**手填文本框**，用户问「不应该在这里填 api 吗」——
     * 密钥确实不该填（插件不持有凭据），但「服务商 ID / 模型 ID」也不该让人背。
     * 宿主 `ctx.llm` 已经有 `listProviders()` / `listConfigurableProviders()`，
     * 模型目录则在各 adapter 的 `listModels(provider)` 上。这里把它们汇成一份只读目录，
     * **不含任何凭据**（`LlmProviderInfo` 只有 id/name）。
     *
     * 可选：宿主没有 `llm` 服务时返回 `undefined`，面板据此退回手填并说明原因。
     */
    catalog?(): Promise<ModelCatalog>
    /** 探测自定义 OpenAI 兼容端点的模型目录。 */
    probeCustom?(input: { readonly baseUrl?: string; readonly apiKey?: string }): Promise<{
      readonly ok: boolean
      readonly models?: readonly string[]
      readonly reason?: string
    }>
  }
  /**
   * 向量检索配置（2026-11-09）。
   *
   * 只走 Ollama —— 用户拍板「bge-m3 都预设好，只走 Ollama 减少工作量」。
   * 预设值让用户什么都不填就能跑：地址 `127.0.0.1:11434`、模型 `bge-m3`。
   *
   * 关掉 `enabled` 就退回纯关键词检索 —— 降级不崩，这是全项目一贯的做法。
   */
  readonly vector?: {
    read(): unknown
    write(value: unknown): unknown
    /** 探活：问 Ollama 有没有这个模型、它到底几维。 */
    probe?(input?: { readonly baseUrl?: string; readonly model?: string }): Promise<{
      readonly ok: boolean
      readonly dimensions?: number
      readonly reason?: string
    }>
  }
  /**
   * 网页搜索配置（2026-11-09）。
   *
   * 五渠道：DuckDuckGo / Tavily / Exa / Serper / SearXNG。
   * 默认 DuckDuckGo —— 不需要任何配置，装完就能搜。
   *
   * 这是插件**自己实现**的搜索，不走宿主内置的那套。理由：用户要在
   * NAS 上用自己的 key、自己的 SearXNG，那个选择该由他定。
   */
  readonly search?: {
    read(): unknown
    write(value: unknown): unknown
    /** 探活：用配置的渠道搜一次短词。 */
    probe?(input?: unknown): Promise<{ readonly ok: boolean; readonly hits?: number; readonly reason?: string }>
  }
  /**
   * 日记（2026-11-09）。
   *
   * 正文是 `data/diary/YYYY-MM-DD.txt`，用户能直接打开改、备份。
   * 面板只读 txt，不读索引 —— **txt 才是唯一事实来源**，
   * 索引（天数/天气）丢了可以从抬头行重建，反过来不行。
   */
  /**
   * 人设/世界观切换与数据导出（2026-11-09）。
   *
   * 用户要求：「更换人设和世界观时，对记忆和日程等进行初始化，初始化前
   * 要弹出询问要不要保存数据，支持记忆导出」。
   *
   * 三个端点配合：
   * ```
   * inventory  先看有什么（决定要不要弹确认）
   * export     导出到 data/exports/<时间戳>-<personaId>/
   * reset      真正初始化（只清记忆与生活快照，不碰日记与知识库）
   * ```
   */
  readonly personaSwitch?: {
    inventory(): Promise<{
      readonly personaId: string
      readonly worldId: string
      readonly memoryCount: number
      readonly diaryCount: number
      readonly hasLifeSnapshot: boolean
      readonly worthAsking: boolean
    }>
    exportData(): Promise<{ readonly dir: string; readonly files: readonly string[]; readonly bytes: number }>
    resetData(): Promise<{ readonly clearedMemories: number; readonly resetLife: boolean }>
  }
  /**
   * 人物关系与好感度（2026-11-09）。
   *
   * 用户要求：「后台标记人物关系，只能设置一个主人，其他好感度最高也只能是
   * 朋友，最低是拉黑」。
   *
   * 三个动作：列出、设等级、调好感。**单主人约束在 store 层**（`setRelation`），
   * 这里只做参数校验与形状转换。
   */
  readonly relation?: {
    list(): Promise<{
      readonly owner: string | undefined
      readonly items: readonly {
        readonly contactId: string
        readonly displayName: string
        readonly tier: string
        readonly tierLabel: string
        readonly favorability: number
        readonly ceiling: number
        readonly platforms: readonly string[]
        readonly revoked: boolean
      }[]
    }>
    setTier(input: { readonly contactId: string; readonly tier: string }): Promise<{
      readonly ok: boolean
      readonly reason?: string
    }>
    adjustFavor(input: {
      readonly contactId: string
      readonly delta: number
      readonly reason?: string
    }): Promise<{ readonly ok: boolean; readonly favorability?: number; readonly reason?: string }>
  }
  /**
   * 梗百科查词（2026-11-09）。
   *
   * agent 侧走 `companion_meme` 工具；这个是**给面板和排障用的只读入口** ——
   * 不写知识库，只验证"这个词查不查得到"。
   */
  readonly memeLookup?: (term: string) => Promise<{
    readonly found: boolean
    readonly title?: string
    readonly summary?: string
    readonly origin?: string
    readonly usage?: string
    readonly reason?: string
    readonly candidates?: readonly string[]
  }>
  /**
   * 表情包（2026-11-09）。
   *
   * 用户要求：「自己看到就收录，然后打上标注，需要发的时候读文字标注来选」。
   */
  readonly stickers?: {
    list(): Promise<{
      readonly total: number
      readonly byEmotion: Readonly<Record<string, number>>
      readonly byAddedBy: Readonly<Record<string, number>>
      readonly items: readonly unknown[]
      readonly bundled?: readonly unknown[]
    }>
    remove(input: { readonly stickerId: string }): Promise<{ readonly removed: boolean }>

    /** 手动上传一张（2026-11-09）。`dataBase64` 不带 `data:` 前缀。 */
    upload(input: {
      readonly emotion: string
      readonly dataBase64: string
      readonly ext?: string
      readonly tags?: readonly string[]
      readonly note?: string
    }):
      | { readonly ok: true; readonly sticker: unknown }
      | { readonly ok: false; readonly reason: string }

    /** 按情绪随机挑一张（面板预览与工具共用）。 */
    pick(emotion?: string):
      | { readonly ok: true; readonly sticker: unknown }
      | { readonly ok: false; readonly reason: string }

    /** 直接发一张（面板「试发」+ 排障用，2026-11-09）。 */
    send(input: { readonly emotion: string }): Promise<
      | { readonly ok: true; readonly stickerId: string; readonly emotion: string; readonly conversation: string }
      | { readonly ok: false; readonly reason: string }
    >

    /** 读图片字节（面板缩略图用）。 */
    read(input: { readonly stickerId: string }):
      | { readonly ok: true; readonly dataBase64: string }
      | { readonly ok: false; readonly reason: string }
  }
  /** 存储目录、GB 配额与受控工作区文件管理。 */
  readonly storagePolicy?: {
    read(): { readonly policy: unknown; readonly usage: unknown }
    save(patch: Record<string, unknown>):
      | { readonly ok: true; readonly policy: unknown; readonly usage: unknown }
      | { readonly ok: false; readonly reason: string }
  }
  readonly workspaceFs?: {
    list(input: { readonly root: 'download' | 'work'; readonly dir?: string; readonly limit?: number }):
      | { readonly ok: true; readonly entries: readonly unknown[] }
      | { readonly ok: false; readonly reason: string }
    read(input: { readonly root: 'download' | 'work'; readonly relativePath: string }): Promise<WorkspaceReadTextResult>
    overview(input: WorkspaceOverviewOptions): WorkspaceOverview
    openFile(input: { readonly root: 'download' | 'work'; readonly relativePath: string }): Promise<WorkspaceOpenFileResult>
    remove(input: { readonly root: 'download' | 'work'; readonly relativePath: string; readonly reason?: string }):
      | { readonly ok: true; readonly relativePath: string; readonly freedBytes: number; readonly usage: unknown }
      | { readonly ok: false; readonly reason: string }
    audit(limit?: number): readonly unknown[]
  }
  /** QQ / 微信原生表情收藏双端索引与同步面板服务。 */
  readonly nativeStickers?: {
    list(input?: { readonly platform?: 'qq' | 'wechat'; readonly limit?: number }): Promise<{
      readonly stats: unknown
      readonly items: readonly unknown[]
    }>
    sync(input?: { readonly platform?: 'qq' | 'wechat' | 'all' }): Promise<{
      readonly ok: boolean
      readonly results: readonly unknown[]
      readonly stats: unknown
    }>
    upload(input: {
      readonly dataBase64: string
      readonly fileName?: string
      readonly hintText?: string
      readonly purpose?: 'sticker_import' | 'share_asset'
    }): Promise<
      | { readonly ok: true; readonly logicalId: string; readonly deduped: boolean; readonly shortDesc: string; readonly platformResults: unknown }
      | { readonly ok: false; readonly reason: string }
    >
    acquire(input: {
      readonly url: string
      readonly purpose?: 'sticker_import' | 'share_asset'
      readonly hintText?: string
    }): Promise<
      | { readonly ok: true; readonly logicalId: string; readonly deduped: boolean; readonly cleanedTempFile: boolean; readonly shortDesc: string; readonly platformResults: unknown }
      | { readonly ok: false; readonly reason: string }
    >
    remove(input: { readonly logicalId: string; readonly removeRemote?: boolean }): Promise<{
      readonly ok: boolean
      readonly removed: boolean
      readonly reason?: string
    }>
  }
  readonly diary?: {
    /**
     * 自动写日记（2026-11-09）。
     *
     * 由 tick 定期调；判定在 `diary-schedule.ts`（21:00–23:30、今天没写过、
     * 有素材）。**错过不补** —— 补写的日记是编的，没有意义。
     */
    autoWrite(): Promise<
      | { readonly written: true; readonly date: string; readonly reason: string }
      | { readonly written: false; readonly reason: string }
    >
    /** 目录 + 起始日 + 日期清单 + 索引。 */
    list(): Promise<{
      readonly root: string
      readonly startedAt: string
      readonly dates: readonly string[]
      readonly entries: Readonly<
        Record<string, { readonly dayNumber: number; readonly weather: string; readonly writtenAt?: string }>
      >
    }>
    /**
     * 读某天（返回 txt 原文 + 抬头解析结果）。
     *
     * `head` 是**当场从 txt 解析**的：用户手改了抬头，面板立刻跟着变，
     * 不需要等重建索引。
     */
    read(input: { readonly date: string }): Promise<
      | {
          readonly date: string
          readonly text: string
          readonly head: { readonly weather?: string; readonly dayNumber?: number; readonly writtenAt?: string }
        }
      | undefined
    >
    /** 手动写某天。 */
    generate(input?: { readonly date?: string }): Promise<{
      readonly ok: boolean
      readonly date?: string
      readonly reason?: string
    }>
  }
  /**
   * Prompt 预览（2026-11-09）。
   *
   * 返回**最近一次真正组装出来的五槽位内容** —— 也就是模型实际收到的那段角色文本。
   *
   * 为什么需要它：这套系统的行为完全取决于最终拼进 prompt 的文本，而那段文本由
   * 五层逻辑叠加产生（人设 → 工具协议 → 生活状态 → 近期经历 → 记忆）。
   * 没有预览时，用户只能靠「她说话怪怪的」去猜哪一层出了问题 —— 而那段文本里
   * 任何一个词都可能来自任何一层，猜不出来。
   *
   * **纯读**：不触发生成、不改状态，只把上一次的结果拿出来。
   */
  readonly prompt?: {
    preview(options?: { readonly live?: boolean }): {
      readonly atIso: string
      readonly slots: readonly {
        readonly slot: string
        readonly sectionId: string
        readonly title: string
        readonly body: string
        readonly usedChars: number
        readonly budgetChars: number
        readonly truncated: boolean
      }[]
      /** 内容源给的失败/空状态说明（比路由层的通用文案准）。 */
      readonly reason?: string
    }
  }
  /**
   * 外观设置（2026-11-07）：预设 / 明暗 / 玻璃档 + 自定义背景。
   *
   * 为什么走面板而不是 localStorage：外观要**跨设备一致**（NAS 上设好，手机打开也是同一套），
   * 而且自定义背景是文件，浏览器存不住。存在 `data/appearance.json`，不进 SQLite ——
   * 它是界面偏好，不是记忆数据，不该参与记忆的导入导出与迁移。
   *
   * 可选：没装配时 `read()` 返回默认值 + `reason`，面板照常渲染，只是改不了。
   */
  readonly appearance?: {
    read(): Promise<{ readonly state: AppearanceState; readonly fellBack: boolean; readonly reason?: string }>
    save(raw: unknown): Promise<AppearanceState>
    /** 上传自定义背景（已验魔数、限 4 MB、拒 SVG）。 */
    saveBackground(bytes: Uint8Array): Promise<{ readonly state: AppearanceState; readonly file: string; readonly mime: string }>
    clearBackground(): Promise<AppearanceState>
    /** 自定义背景的绝对路径（文件缺失时 undefined）。 */
    backgroundPath(state: AppearanceState): Promise<string | undefined>
  }
  /**
   * 平台集成端口（8 个平台的状态 + 扫码接入）。
   *
   * 三条约定（写在这里，因为路由只是转发，语义必须在这里定死）：
   * 1. `status()` **永远返回 8 条**，缺一条前端就要自己造；
   * 2. 没实现的平台是 `not-implemented` + 可执行 `reason`，**不是** `disconnected`（那会骗人点按钮）；
   * 3. `requestQrcode()` 拿不到真二维码时必须**明确失败**（`UNSUPPORTED_CAPABILITY` + 下一步），
   *    绝不自己画一个"看起来能扫"的图。
   */
  readonly platforms?: {
    status(): Promise<{ readonly items: readonly unknown[] }>
    requestQrcode(input: { readonly platform: unknown }): Promise<unknown>
    qrcodeStatus(input: { readonly ticket: unknown }): Promise<unknown>
    loggedOut?(platform:string):void
    alerts?(): unknown
    saveAlerts?(patch: unknown): unknown
    testAlerts?(input: unknown): Promise<unknown>
  }
  /**
   * 五组只读端口（m15）。**全部可选**：没装配时返回 200 + 空结构 + `reason`，
   * 绝不 404/501 —— 面板要能区分"没实现"和"没数据"，501 让它做不到。
   */
  readonly persona?: {
    summary(): unknown
    /**
     * 编辑用快照（P1-C）：稳定层 / 成长层 / 世界书**分开返回**。
     *
     * 为什么要分层：面板必须让用户看清"改她是谁"和"改她的兴趣"不是一件事（目录 06.1）。
     * 分层定义在 core（`STABLE_FIELDS` / `GROWTH_FIELDS`）与装配层各出现一次，
     * 前端**不自己判断**字段属于哪层。
     */
    detail?(): unknown
    /** 保存补丁：校验 → 归档旧版 → 原子写 → 读回复验。 */
    save?(patch: Record<string, unknown>): unknown
    /** 回滚到某个归档版本（回滚本身产生新版本号）。 */
    rollback?(revision: number): unknown
    /** 版本历史（面板「版本历史」卡片数据源）。 */
    revisions?(): unknown
  }
  /**
   * 知识库（2026-11-09）。
   *
   * 与 `persona` 分开是刻意的：知识库是「她读过什么」，人设是「她是谁」。
   * 两者的生命周期、检索时机、失效语义完全不同（知识库按需查、人设常驻），
   * 混在一个命名空间里迟早会把「查到的资料」当成「她的设定」注入。
   */
  readonly knowledge?: {
    scopes?(): Result<unknown>
    setScope?(rule: KnowledgeScopeRule): Promise<Result<unknown>>
    /** 文档清单。 */
    list?(): unknown
    /** 分页预览单份资料的原始切片。 */
    fullText?(input: { readonly docId: string; readonly offset?: number; readonly limit?: number; readonly query?: string }): Promise<Result<unknown>>
    chunks?(input: { readonly docId: string; readonly offset: number; readonly limit: number }): Promise<Result<unknown>>
    /** 挂载一份文本（切段 + 落盘）。 */
    mount?(input: {
      readonly source: string
      readonly title?: string
      readonly kind?: string
      readonly text: string
      readonly note?: string
      /** 知识等级（2026-11-09）：用户上传时自己选，缺省按 `guessTier` 猜。 */
      readonly tier?: 'world' | 'skill' | 'misc'
    }): unknown
    /** 启用/停用。 */
    toggle?(input: { readonly docId: string; readonly enabled: boolean }): unknown
    /** 删除（连带段）。 */
    remove?(input: { readonly docId: string }): unknown
    /**
     * 检索测试（面板上的输入框）。
     *
     * **这是这个功能最重要的一个端点**：用户能自己验证「说这句话她会不会去翻书」。
     * 返回里必须包含触发判定、命中段、注入文本、跳过原因 —— 少了任何一项，
     * 整套调用逻辑对用户就是黑盒。
     */
    probe?(input: { readonly message: string; readonly budgetChars?: number; readonly topK?: number; readonly mode?: 'auto' | 'direct'; readonly scopeKey?: string }): unknown
    /** 最近检索回执。 */
    receipts?(input?: { readonly limit?: number }): unknown
    /**
     * 诊断（2026-11-09）：缓存状态 + 各会话快照。
     *
     * 回答「接线通没通」这个只有运行时才能回答的问题 ——
     * 启动日志只能证明缓存加载了，证明不了这一轮会不会注入。
     */
    diagnose?(input?: { readonly limit?: number }): unknown
    /** 清空整个知识库。 */
    clear?(): unknown
    /**
     * 重录一份 B 站视频资料的总结（A6，2026-11-19）。
     *
     * 存在的理由：同步链路在「只有链接、没有字幕」时只能落一条 `fallback` 质量的
     * 记录，等 B 站通道恢复或字幕补上之后，用户需要一个**不删库**的重试入口 ——
     * 删了重挂会换 docId，`recallCount`／回执历史全断。
     */
    resummarize?(input: { readonly docId: string }): Promise<Result<unknown>>
    /**
     * 只读检索（B8，2026-11-19）。
     *
     * 与 `probe` 的区别：`probe` 会判定触发、拼注入文本、**并写一条回执**；
     * `search` 只是「这几句话能查到哪些资料」，不写回执、不影响统计。
     * 面板拿它做输入时的实时预览，所以必须便宜、可重复、无副作用。
     */
    search?(input: {
      readonly q: string
      readonly topK?: number
      readonly budgetChars?: number
    }): Promise<Result<unknown>>
  }
  readonly identity?: {
    contacts(): readonly unknown[]
    /**
     * 8 平台联系人视图（M42）：每个联系人带 `avatar`、`bindings`、`unbound`。
     *
     * 与 `contacts()` 分开而不是改它：`contacts()` 是 13 条面板契约里的一条
     * （`scripts/panel-contract-check.mjs` 逐字段断言 `keys` / `unboundPlatforms`），
     * 改形状会让已经能跑的面板与契约脚本一起红。新视图另开一个端点，旧端点保持兼容。
     *
     * 未装配时路由退回 `contacts()` 并附 `reason` —— 面板要能区分"没这个能力"与"没数据"。
     */
    contactList?(): Promise<readonly unknown[]> | readonly unknown[]
    ownerBindings?: Pick<ReturnType<typeof createOwnerBindings>, 'bind' | 'unbind'>
    /**
     * 头像解析（M42）：抓一次 → 落本地 → 返回本地字节。
     *
     * 三种结果对应三种 HTTP：`local` → 200 + 图片字节；`remote` → 302 + Location；
     * `missing` → 404 + `AVATAR_MISSING` + 可读原因（**绝不**回一张占位图冒充成功）。
     */
    avatar?(input: { readonly platform: string; readonly accountId: string }): Promise<AvatarResolution>
  }
  readonly life?: {
    scheduleSettings?: () => LifeScheduleSettings
    previewScheduleSettings?: (settings: LifeScheduleSettings) => LifeSchedulePreview | undefined
    saveScheduleSettings?: (settings: LifeScheduleSettings) => LifeScheduleSettings
    /**
     * 日程视图。`range='day'` 取 `dateKey`（空则今天）当天的**排定块**；
     * `range='week'` 取整周。**排定块与已发生活动必须分开返回**（m17）。
     */
    calendar(input: { readonly range: 'day' | 'week'; readonly dateKey: string }): unknown
    projects(): unknown
    creativeWorks?: (limit: number) => unknown
    creativeJobs?: () => unknown
    creativeRun?: (input: {
      readonly projectId?: string
      readonly mode?: CreativeMode
      readonly perRunTokenLimit?: number
      readonly async?: boolean
    }) => Promise<unknown>
    creativeSettings?: (perRunTokenLimit: number) => unknown
  }
  readonly profileAutomation?: (body:unknown)=>Promise<unknown>
  readonly social?: (body:unknown)=>Promise<unknown>
  readonly extensions?: (body:unknown)=>Promise<unknown>
  readonly companionGrowth?: (body:unknown)=>unknown
  readonly growthPortrait?: (id:string)=>{mime:string,bytes:Uint8Array}|undefined
  readonly mapArt?: (key:string)=>Promise<{readonly bytes:Uint8Array;readonly mime:string}|undefined>
  readonly creativeEnabled?: ()=>boolean
  readonly personaAvatar?: {
    read(): Promise<unknown>
    image(): Promise<{ readonly bytes: Uint8Array; readonly mime: string } | undefined>
    save(value: unknown): Promise<{ readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string }>
    remove(): Promise<unknown>
  }
  /**
   * 分享与待看清单（外链接收）。
   *
   * `history` / `watchQueue` 是只读 GET；`watchQueueAdd` / `watchQueueRemove`
   * **写语义**（落 SQLite 队列表）——两者已加入 `isWritePath()`，因此必须
   * owner / panel_admin + CSRF 双提交才能通过。
   */
  readonly sharing?: {
    history(page: PageRequest): Promise<Result<{ readonly items: readonly unknown[]; readonly nextCursor?: string }>>
    /** 列出待看清单（自带 `stats`）。未装配时路由回一份空列表 + `reason`。 */
    watchQueue?(): Promise<WatchQueueView>
    /** 收一条外链进待看清单（`text` 可以是一整段分享文案/抖音口令）。 */
    watchQueueAdd?(input: WatchQueueAddInput): Promise<Result<WatchQueueView>>
    /** 主人从待看清单里移除一条。 */
    watchQueueRemove?(input: { readonly queueId: string }): Promise<Result<WatchQueueView>>
  }
  /**
   * 运行态排障端口（m22）。`GET /runtime` 读它，`POST /tick` 用它手动触发一次。
   *
   * 为什么必须有：她"不动"时，界面上看不到任何原因 —— `proactiveFaults` 只挂在 runtime 对象上，
   * 而 runtime 对象在 HTTP 里够不着。**没有这两个端点，排障只能靠猜。**
   */
  readonly observability?: {
    snapshot(): unknown
    /**
     * 手动触发一次主动 tick。
     *
     * @param options.nowMs 指定"假装现在几点"（人工时间旅行 / 离线补算验证）
     * @param options.dryRun `true` = **跑一遍就回滚**：引擎状态恢复到调用前，不落库。
     *   这是"关机一晚再开"这类场景的安全验证手段（否则 `clock-clamp` 会把人工推进的时间钳回来）。
     */
    tick(options?: { readonly nowMs?: number; readonly dryRun?: boolean }): Promise<unknown>
    /**
     * 会话诊断（2026-11-09）。
     *
     * 把「映射里是什么 id / 内存注册表里有哪些 / 两者对不上」摊开 ——
     * 这三样对不上时她只会回硬编码的「我在」，外部完全看不出原因。
     */
    /**
     * 一轮真实对话的自检（2026-11-09）。
     *
     * 走真实的 `enterTurn`（含三级兜底），然后等 `assistant/message`。
     * **不发 QQ 消息** —— 只验证到"模型真的产出了"。
     */
    turnSelfTest?(input: {
      readonly conversation: string
      readonly text?: string
      readonly waitMs?: number
    }): Promise<
      | { readonly ok: true; readonly stage: 'assistant'; readonly sessionId: string; readonly waitedMs: number }
      | { readonly ok: false; readonly stage: string; readonly reason: string; readonly sessionId?: string }
    >
    /** 工具可见性诊断（2026-11-09）。 */
    diagTools?(): {
      readonly all: readonly string[]
      readonly companion: readonly string[]
      readonly companionVisibleGlobally: boolean
    }

    diagSession?(conversation?: string, tryResume?: boolean, forceNew?: boolean): Promise<{
      readonly conversation: string | null
      readonly mappedSessionId: string | null
      readonly liveSessionIds: readonly string[]
      readonly mappedButNotLive: boolean
      readonly resumeResult?: string
      readonly forcedNew?: string
      readonly forceError?: string
    }>
  }
  /** API 调试出口（`DSH_COMPANION_DEBUG_API=1` 时装配侧传入）。 */
  readonly debugApi?: (info: { readonly path: string; readonly status: number; readonly ms: number }) => void
  /**
   * 入站注入（m28）：把一条"假消息"喂进**真实入站链路**，返回三步结果。
   *
   * 为什么需要：SnowLuma 只在真收到 QQ 消息时推事件，bot 又不能给自己发消息 ——
   * 没有它，"收到消息 → 落库 → 生成回复 → 发送"这条链路**永远无法自动化验证**。
   */
  readonly inboundTest?: (input: {
    readonly text: string
    readonly senderId?: string
    readonly conversation?: string
    readonly atMe?: boolean
    /** 指定事件 id（m29）：给了就能验幂等（同一 eventId 重放 → `created:false`）。 */
    readonly eventId?: string
    /** 只影响传给 `composeReply` 的 body/localHour，**不改引擎真实状态**。 */
    readonly simulate?: {
      readonly placeName?: string
      readonly activityTitle?: string
      readonly activityState?: string
      readonly energy?: number
      readonly localHour?: number
    }
  }) => Promise<unknown>
}

/** 默认请求体上限：256 KiB。 */
const DEFAULT_MAX_BODY_BYTES = 256 * 1024

/**
 * 单路径的请求体上限覆盖（2026-11-09）。
 *
 * 只有知识库上传需要 —— 500 万字中文按 UTF-8 约 15 MB，留一倍余量到 32 MB。
 * 其余端点仍然走 256 KiB，避免「一个被诱导的请求让进程峰值翻几十倍」。
 *
 * 为什么不做分块上传：分块要三态（begin/chunk/commit）+ 临时文件 + 清理，
 * 而单次 32 MB 的解析在 NAS 上是毫秒级的事。等真的撞到 32 MB 再说。
 */
const PATH_BODY_LIMITS: Readonly<Record<string, number>> = {
  // 仅主人可访问。8 MiB 语音经 base64 编码并带上少量 JSON 元数据。
  '/dsh-companion/extensions': 11 * 1024 * 1024,
  '/dsh-companion/companion/growth': 768 * 1024,
  '/dsh-companion/knowledge/mount': 32 * 1024 * 1024,
  '/dsh-companion/persona/avatar/save': 3 * 1024 * 1024,
  '/dsh-companion/stickers/upload': 6 * 1024 * 1024,
  '/dsh-companion/stickers/native/upload': 6 * 1024 * 1024,
}

/**
 * 单路径的转发超时覆盖（毫秒）。
 *
 * 32 MB 的切段 + 落盘不是 5 秒能干完的 —— 500 万字要切出几万段。
 */
/**
 * 从查询串里读一个整数并夹到区间内（B8）。
 *
 * 三件事：
 * 1. **缺省/非法返回 `undefined`**——由装配侧决定默认值，路由层不替它拍板；
 * 2. 合法值夹到 `[min, max]`：`?topK=999` 不是错误，只是"要得太多"，夹住即可；
 * 3. 小数向下取整，负号/科学计数法交给 `Number` 判断。
 */
function readClampedQueryNumber(raw: unknown, min: number, max: number): number | undefined {
  if (typeof raw !== 'string' || raw.trim().length === 0) return undefined
  const parsed = Number(raw)
  if (!Number.isFinite(parsed)) return undefined
  return Math.min(max, Math.max(min, Math.floor(parsed)))
}

const PATH_TIMEOUT_OVERRIDES: Readonly<Record<string, number>> = {
  '/dsh-companion/sharing/watch-queue/add':30_000,
  '/dsh-companion/knowledge/mount': 180_000,
  // A6：重录一次视频总结的时间量级与挂载相当（字幕抓取 + 关键帧视觉模型），
  // 用默认 5 秒会稳定超时，把"慢"伪装成"坏"。
  '/dsh-companion/knowledge/resummarize': 180_000,
}

/** 路由依赖。 */
export interface PanelRouteDeps {
  readonly api: PanelApi
  readonly auth: PanelAuthOptions
  /** 默认转发超时（毫秒），缺省 5000。 */
  readonly timeoutMs?: number
  /** 请求体上限（字节），缺省 256 KiB。 */
  readonly maxBodyBytes?: number
  /** 错误出口（审计/日志；**不要**把这里的内容回给浏览器）。 */
  readonly onError?: (error: unknown, request: PanelRequest) => void
  /**
   * 宿主验签回调（**首选**的会话识别方式）。
   *
   * 装配侧应实现为：`ctx.get('connection')?.requestRejection(req) === undefined`——
   * 那是宿主自己的 Host/Origin fence + 签名 cookie 校验（`BrowserAuth`），我们复用即可，
   * 不自己重算 HMAC（secret 在宿主里）。
   */
  readonly hostAuth?: { verify(request: IncomingMessage): boolean }
  /** 走了"降级会话识别"时的回调（装配侧用它打 warn + 能力表标注）。 */
  readonly onSessionDegraded?: (info: { readonly source: PanelSessionSource; readonly detail: string }) => void
  /**
   * 外观存储（§08.3）：**可选端口**。
   * 未注入时 appearance 端点返回 501（不是 404）——面板据此退回本机保存并如实提示，
   * 而不是假装保存成功。装配侧在 `src\index.ts` 里注入 `createAppearanceStore({ dataDir })` 即可。
   */
  readonly appearance?: {
    read(): Promise<{ readonly state: unknown; readonly fellBack: boolean; readonly reason?: string }>
    save(raw: unknown): Promise<unknown>
    saveBackground(bytes: Uint8Array): Promise<{ readonly state: unknown; readonly file: string; readonly mime: string }>
    clearBackground(): Promise<unknown>
    /**
     * 自定义背景的绝对路径（文件缺失时 undefined）。
     *
     * 为什么面板需要它：`appearance.json` 里存的是**文件名**，文件可能被删/被清盘。
     * 只信 JSON 就会渲染出一张 404 的背景图，界面看起来像"碎了"。
     * 有了这个方法，`read()` 能在文件丢失时如实报 `fellBack` 并退回预设。
     */
    backgroundPath(state: unknown): Promise<string | undefined>
  }
}

/** 契约错误码 → HTTP 状态。 */
const CODE_TO_STATUS: Readonly<Record<string, number>> = {
  INVALID_ARGUMENT: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN_SCOPE: 403,
  NOT_FOUND: 404,
  ALREADY_EXISTS: 409,
  CONFLICT_REVISION: 409,
  ILLEGAL_STATE: 409,
  UNSUPPORTED_CAPABILITY: 501,
  UNAVAILABLE: 503,
  DEGRADED: 503,
  TIMEOUT: 504,
  CANCELLED: 499,
  RATE_LIMITED: 429,
  QUOTA_EXCEEDED: 429,
  BACKEND_ERROR: 502,
  UNCERTAIN_RESULT: 202,
}

/** 路由表（路径 → 处理函数）。**这是给 dev-ui 的定稿路径表**。 */
export const PANEL_ROUTES = {
  versionStatus: '/dsh-companion/version/status',
  versionApply: '/dsh-companion/version/apply',
  languageMonitor: '/dsh-companion/language/get',
  languageChange: '/dsh-companion/language/change',
  quickCapabilities: '/dsh-companion/capabilities/get',
  saveQuickCapability: '/dsh-companion/capabilities/save',
  inspectRuntime: '/dsh-companion/diag/runtime/check',
  repairRuntime: '/dsh-companion/diag/runtime/repair',
  // 日程预览（P1-C）：**不落盘**，只按当前或提交的人设算一次。
  lifePreviewSchedule: '/dsh-companion/life/preview-schedule',
  memoryList: '/dsh-companion/memory/list',
  memoryGet: '/dsh-companion/memory/get',
  memoryTimeline: '/dsh-companion/memory/timeline',
  memoryGraph: '/dsh-companion/memory/graph',
  memoryStats: '/dsh-companion/memory/stats',
  memoryMutate: '/dsh-companion/memory/mutate',
  memoryDiagnostics: '/dsh-companion/memory/diagnostics',
  memoryChanges: '/dsh-companion/memory/changes',
  memoryViewers: '/dsh-companion/memory/viewers',
  egressReceipts: '/dsh-companion/egress/receipts',
  providersHealth: '/dsh-companion/providers/health',
  logsRecent: '/dsh-companion/logs/recent',
  tokenUsage: '/dsh-companion/models/usage',
  providersConflicts: '/dsh-companion/providers/conflicts',
  // 外观（风格跟随人走）：get 只读；save / upload 是写操作，走 CSRF + 角色检查
  appearanceGet: '/dsh-companion/appearance/get',
  appearanceSave: '/dsh-companion/appearance/save',
  appearanceUpload: '/dsh-companion/appearance/upload',
  appearanceClearBackground: '/dsh-companion/appearance/clear-background',
  modelsGet: '/dsh-companion/models/get',
  modelsSave: '/dsh-companion/models/save',
  /** 只读：宿主真实可选的 provider / model 目录（2026-11-07 新增，供下拉用）。 */
  modelsCatalog: '/dsh-companion/models/catalog',
  /** 本地 Ollama 探活（2026-11-09）：返回它能提供的模型列表。 */
  modelsCustomProbe: '/dsh-companion/models/custom/probe',
  /** 向量检索配置（2026-11-09）：只走 Ollama。 */
  vectorGet: '/dsh-companion/vector/get',
  vectorSave: '/dsh-companion/vector/save',
  vectorProbe: '/dsh-companion/vector/probe',
  /** 网页搜索配置（2026-11-09）：五渠道。 */
  searchGet: '/dsh-companion/search/get',
  searchSave: '/dsh-companion/search/save',
  searchProbe: '/dsh-companion/search/probe',
  /** 日记（2026-11-09）：txt 存盘，按年月日收录。 */
  diaryList: '/dsh-companion/diary/list',
  diaryRead: '/dsh-companion/diary/read',
  diaryGenerate: '/dsh-companion/diary/generate',
  /** 人设切换（2026-11-09）：盘点 / 导出 / 初始化。 */
  switchInventory: '/dsh-companion/persona/switch/inventory',
  switchExport: '/dsh-companion/persona/switch/export',
  switchReset: '/dsh-companion/persona/switch/reset',
  /** 表情包（2026-11-09）：库列表 / 删除。 */
  /** 梗百科（2026-11-09）：只读查词。 */
  memeLookup: '/dsh-companion/meme/lookup',
  /** 人物关系（2026-11-09）：列表 / 设等级 / 调好感。 */
  relationList: '/dsh-companion/relation/list',
  relationSetTier: '/dsh-companion/relation/set-tier',
  relationAdjust: '/dsh-companion/relation/adjust',
  stickersList: '/dsh-companion/stickers/list',
  stickersRemove: '/dsh-companion/stickers/remove',
  stickersUpload: '/dsh-companion/stickers/upload',
  stickersPick: '/dsh-companion/stickers/pick',
  stickersRead: '/dsh-companion/stickers/read',
  stickersSend: '/dsh-companion/stickers/send',
  storagePolicyGet: '/dsh-companion/storage/policy/get',
  storagePolicySave: '/dsh-companion/storage/policy/save',
  workspaceFiles: '/dsh-companion/workspace/files',
  workspaceRead: '/dsh-companion/workspace/read',
  workspaceOverview: '/dsh-companion/workspace/overview',
  workspaceRaw: '/dsh-companion/workspace/raw',
  workspaceRemove: '/dsh-companion/workspace/remove',
  workspaceAudit: '/dsh-companion/workspace/audit',
  stickersNativeList: '/dsh-companion/stickers/native/list',
  stickersNativeSync: '/dsh-companion/stickers/native/sync',
  stickersNativeUpload: '/dsh-companion/stickers/native/upload',
  stickersNativeAcquire: '/dsh-companion/stickers/native/acquire',
  stickersNativeRemove: '/dsh-companion/stickers/native/remove',
  /** 外观设置（2026-11-07）：背景读/传/清。 */
  // `appearanceGet` / `appearanceSave` 上面（537-541 行）已声明过；
  // 这里若再写一遍会得到 TS1117（对象字面量重复键）—— 并行编辑同一文件时踩到过。
  appearanceBackground: '/dsh-companion/appearance/background',
  appearanceBackgroundClear: '/dsh-companion/appearance/background/clear',
  // 平台集成（P1-D）：8 个平台的连接状态 + 扫码接入。
  // `status` / `qrcode/status` 是 GET 只读；`qrcode` 是 POST 但**只读语义**
  // （只申请一张二维码，ticket 只存在内存里，不落盘）→ 见 `POST_READ_PATHS`。
  platformsStatus: '/dsh-companion/platforms/status',
  platformsAlerts: '/dsh-companion/platforms/alerts',
  platformsAlertsSave: '/dsh-companion/platforms/alerts/save',
  platformsAlertsTest: '/dsh-companion/platforms/alerts/test',
  systemResources: '/dsh-companion/system/resources',
  platformsPluginsCatalog: '/dsh-companion/platforms/plugins/catalog',
  platformsPluginsSource: '/dsh-companion/platforms/plugins/source',
  platformsPluginsInstall: '/dsh-companion/platforms/plugins/install',
  platformsPluginsInstallation: '/dsh-companion/platforms/plugins/installation',
  platformsPluginsDownload: '/dsh-companion/platforms/plugins/download',
  identityOwnerBind: '/dsh-companion/identity/owner/bind',
  identityOwnerUnbind: '/dsh-companion/identity/owner/unbind',
  /* B 站通道代理（2026-11-10）—— 面板不能直连 6721，见 bilibili-proxy.ts */
  bilibiliProxy: '/dsh-companion/bilibili/proxy',
  /* 知乎通道代理（2026-11-11）—— 面板不能直连 6731，见 zhihu-proxy.ts */
  zhihuProxy: '/dsh-companion/zhihu/proxy',
  /* 微信通道代理 —— 面板不能直连 6722，见 wechat-proxy.ts */
  wechatProxy: '/dsh-companion/wechat/proxy',
  /* 小黑盒通道代理 —— 面板不能直连 6741，见 xiaoheihe-proxy.ts */
  xiaoheiheProxy: '/dsh-companion/xiaoheihe/proxy',
  douyinProxy: '/dsh-companion/douyin/proxy',
  tiebaProxy: '/dsh-companion/tieba/proxy',
  diagSession: '/dsh-companion/diag/session',
  diagTools: '/dsh-companion/diag/tools',
  turnSelfTest: '/dsh-companion/diag/turn-selftest',
  platformsQrcode: '/dsh-companion/platforms/qrcode',
  platformsQrcodeStatus: '/dsh-companion/platforms/qrcode/status',
  // 五组只读接口（m15）：以前这 5 页"打开就是空壳"，因为没有数据端点。
  personaSummary: '/dsh-companion/persona/summary',
  // 人设编辑（P1-C / 目录 07.2）：编辑不是"整份 JSON 随便写"，而是分层补丁 + 版本归档。
  // 这四个都是**真读写**：`save` / `rollback` 是写操作，走 isWritePath + CSRF + 角色检查，
  // **没有任何豁免**（不是 dryRun，不许在 `isCsrfExemptRequest` 里开口子）。
  personaDetail: '/dsh-companion/persona/detail',
  personaSave: '/dsh-companion/persona/save',
  personaRollback: '/dsh-companion/persona/rollback',
  personaRevisions: '/dsh-companion/persona/revisions',
  /*
   * ── 知识库（2026-11-09）───────────────────────────────────────────────
   * 文档清单、切片预览、维护、检索测试与调用诊断。
   */
  knowledgeList: '/dsh-companion/knowledge/list',
  knowledgeScopes: '/dsh-companion/knowledge/scopes',
  knowledgeSetScope: '/dsh-companion/knowledge/scope/save',
  knowledgeChunks: '/dsh-companion/knowledge/chunks',
  knowledgeFullText: '/dsh-companion/knowledge/fulltext',
  knowledgeMount: '/dsh-companion/knowledge/mount',
  knowledgeToggle: '/dsh-companion/knowledge/toggle',
  knowledgeRemove: '/dsh-companion/knowledge/remove',
  knowledgeProbe: '/dsh-companion/knowledge/probe',
  knowledgeReceipts: '/dsh-companion/knowledge/receipts',
  knowledgeDiagnose: '/dsh-companion/knowledge/diagnose',
  /**
   * 清空知识库（G10，2026-11-19）。
   *
   * 装配侧一直有 `knowledge.clear()`，`isWritePath()` 也一直认得 `/knowledge/clear`，
   * 唯独**路由表漏了一条** —— 面板点「清空」永远 404。
   * 补这一行就算修好；判定与角色校验本来就已经在位。
   */
  knowledgeClear: '/dsh-companion/knowledge/clear',
  /**
   * 重录视频总结（A6，2026-11-19）。
   *
   * 写语义（会重跑理解、改 docs.json、可能上报观看历史），只接受 POST。
   * 超时对齐 `/knowledge/mount`：一次视频理解含字幕抓取 + 必要时看关键帧，5 秒不够。
   */
  knowledgeResummarize: '/dsh-companion/knowledge/resummarize',
  /**
   * 只读检索（B8，2026-11-19）。
   *
   * 与 `probe` 的差别只有一条但是关键的一条：**不写回执**。
   * 面板在输入框里边打边预览，如果每次都追加一条回执，
   * `receipts.jsonl` 会被用户的犹豫挤满，真正的检索记录反而查不到了。
   */
  knowledgeSearch: '/dsh-companion/knowledge/search',
  identityContacts: '/dsh-companion/identity/contacts',
  /** 8 平台联系人视图（M42）：头像 + bindings + unbound（缺省 7 项）。 */
  identityContactList: '/dsh-companion/identity/contact-list',
  /**
   * 头像出图（M42）：200 图片字节 / 302 远端地址 / 404 `AVATAR_MISSING`。
   *
   * 只读（GET）：不写库、不推时钟；缓存的**写**发生在服务层里（`data/avatars/`），
   * 那是"取一次图并缓存"，不是用户数据变更，所以不需要 CSRF/owner 角色。
   */
  identityAvatar: '/dsh-companion/identity/avatar',
  lifeCalendar: '/dsh-companion/life/calendar',
  lifeScheduleSettings: '/dsh-companion/life/schedule-settings/get',
  previewLifeScheduleSettings: '/dsh-companion/life/schedule-settings/preview',
  saveLifeScheduleSettings: '/dsh-companion/life/schedule-settings/save',
  /*
   * Prompt 预览（2026-11-09）：把最近一次组装出来的五槽位原文吐出来。
   *
   * 纯读（GET）。排障时最常问的两件事是「她为什么这么说」和
   * 「我填的东西到底进没进 prompt」—— 这个端点一次答完。
   */
  promptPreview: '/dsh-companion/prompt/preview',
  // 排障端点（m22）：她不动的时候，必须能看见"为什么不动"。
  runtimeState: '/dsh-companion/runtime',
  tick: '/dsh-companion/tick',
  // 入站注入（m28）：没人发 QQ 消息时，也要能验证"收到消息 → 落库 → 生成回复 → 发送"整条链路
  inboundTest: '/dsh-companion/inbound-test',
  lifeProjects: '/dsh-companion/life/projects',
  lifeCreativeWorks: '/dsh-companion/life/creative-works',
  lifeCreativeWorksV2: '/dsh-companion/life/creative/works',
  lifeCreativeSettings: '/dsh-companion/life/creative/settings',
  lifeCreativeRun: '/dsh-companion/life/creative/run',
  profileAutomation: '/dsh-companion/persona/profile/automation',
  social: '/dsh-companion/platforms/social',
  extensions: '/dsh-companion/extensions',
  companionGrowth: '/dsh-companion/companion/growth',
  growthPortrait: '/dsh-companion/companion/portrait',
  mapArt: '/dsh-companion/extensions/art',
  personaAvatar: '/dsh-companion/persona/avatar',
  personaAvatarImage: '/dsh-companion/persona/avatar/image',
  personaAvatarSave: '/dsh-companion/persona/avatar/save',
  personaAvatarRemove: '/dsh-companion/persona/avatar/remove',
  sharingHistory: '/dsh-companion/sharing/history',
  /** 待看清单（外链接收）：GET 列表 + 两个写端点（收进来 / 移除）。 */
  sharingWatchQueue: '/dsh-companion/sharing/watch-queue',
  sharingWatchQueueAdd: '/dsh-companion/sharing/watch-queue/add',
  sharingWatchQueueRemove: '/dsh-companion/sharing/watch-queue/remove',
} as const

/** 命名空间前缀（唯一注册到宿主的路径）。 */
export const PANEL_PREFIX = '/dsh-companion'

/** 脱敏后的错误体（**唯一**允许回给浏览器的错误形状）。 */
function errorBody(status: number, code: string, message: string): PanelResponse {
  return { status, body: { error: { code, message: redactText(message) } } }
}

/** 从 `Result` 映射成响应。 */
function fromResult<T>(result: Result<T>): PanelResponse {
  if (result.ok) return { status: 200, body: { data: result.value } }
  const status = CODE_TO_STATUS[result.error.code] ?? 502
  return errorBody(status, result.error.code, result.error.message)
}

/** 带超时的转发（超时**不重试**）。 */
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('PANEL_TIMEOUT')), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

/** 数组型查询键（面板传逗号分隔字符串，服务层要数组）。 */
const ARRAY_QUERY_KEYS = ['status', 'scopes', 'ownerIds', 'subjectIds', 'kinds', 'sourceKinds', 'trustLevels'] as const
/** 布尔型查询键（面板传 `'true'`/`'false'` 字符串）。 */
const BOOLEAN_QUERY_KEYS = ['includeArchived', 'includeDeleted', 'includeSuperseded', 'pinnedOnly'] as const

/**
 * 把面板 query / body **规范化**成 `MemoryQuery`。
 *
 * 为什么必须规范化（2026-11-06 NAS 的"库里 3 条但面板全空"）：
 * 1. HTTP query 值是**字符串**，而服务层把 `status` 当**数组**用：
 *    `[...'candidate']` → `['c','a',…]`，于是 SQL 变成 `status in ('c','a',…)` → **0 行**；
 * 2. `includeArchived` 是**字符串** `'true'`，`!== true` 恒成立 → 永远套 `archived = 0`；
 * 3. 重复键（`?status=a&status=b`）在原实现里被后者覆盖。
 *
 * 所以这里**显式按类型转换**，而不是 `as MemoryQuery` 强转（强转是这次事故的直接原因）。
 * 非法值**不猜**：该键原样丢弃并记进 `dropped`（装配侧可打日志），避免"参数被悄悄改写"。
 */
export function normalizeMemoryQuery(
  value: unknown,
): { readonly query: MemoryQuery; readonly dropped: readonly string[] } {
  const dropped: string[] = []
  if (value === null || typeof value !== 'object') return { query: {}, dropped }
  const raw = value as Record<string, unknown>
  const out: Record<string, unknown> = {}

  for (const key of ARRAY_QUERY_KEYS) {
    const item = raw[key]
    if (item === undefined) continue
    const list = (Array.isArray(item) ? item : String(item).split(','))
      .map((entry) => String(entry).trim())
      .filter((entry) => entry !== '')
    if (list.length === 0) {
      dropped.push(key)
      continue
    }
    out[key] = list
  }

  for (const key of BOOLEAN_QUERY_KEYS) {
    const item = raw[key]
    if (item === undefined) continue
    if (typeof item === 'boolean') {
      out[key] = item
      continue
    }
    const text = String(item).trim().toLowerCase()
    if (text === 'true' || text === '1') out[key] = true
    else if (text === 'false' || text === '0') out[key] = false
    else dropped.push(key)
  }

  // 剩余标量键（personaId / worldId / dateFrom / dateTo / dateField / q / …）原样带过去
  for (const [key, item] of Object.entries(raw)) {
    if (key in out) continue
    if ((ARRAY_QUERY_KEYS as readonly string[]).includes(key)) continue
    if ((BOOLEAN_QUERY_KEYS as readonly string[]).includes(key)) continue
    if (key === 'limit' || key === 'cursor') continue // 分页由 asPage 处理
    if (item === undefined || item === null || typeof item === 'object') continue
    out[key] = item
  }

  return { query: out as MemoryQuery, dropped }
}

/** 兼容旧调用点（内部只用规范化后的结果）。 */
function asQuery(value: unknown): MemoryQuery {
  return normalizeMemoryQuery(value).query
}

function asPage(query: Readonly<Record<string, string | undefined>> | undefined): PageRequest {
  const limit = Number(query?.limit ?? 50)
  const cursor = query?.cursor
  return { limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 200) : 50, ...(cursor === undefined ? {} : { cursor }) }
}

function asRuntimeLogQuery(query: Readonly<Record<string, string | undefined>>): RuntimeLogQuery | undefined {
  if ((query.flow !== undefined && query.flow !== '1') ||
      (query.details !== undefined && (query.details !== '1' || query.flow !== '1'))) return undefined
  const level = RUNTIME_LOG_LEVELS.find((value) => value === query.level)
  const category = RUNTIME_LOG_CATEGORIES.find((value) => value === query.category)
  const before = query.before === undefined ? undefined : Number(query.before)
  const limit = query.limit === undefined ? undefined : Number(query.limit)
  const q = query.q?.trim()
  if ((query.level !== undefined && level === undefined) || (query.category !== undefined && category === undefined) ||
    (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) ||
    (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1)) || (q !== undefined && q.length > 120)) return undefined
  return {
    ...(level === undefined ? {} : { level }),
    ...(category === undefined ? {} : { category }),
    ...(before === undefined ? {} : { before }),
    ...(limit === undefined ? {} : { limit: Math.min(limit, 100) }),
    ...(query.flow === '1' ? { flow: true, details: query.details === '1' } : {}),
    ...(q === undefined || q === '' ? {} : { q }),
  }
}

/**
 * **共享分发器**：两条通道都走它（HTTP 适配器与 IPC 适配器只负责"翻译形状"）。
 *
 * 失败语义：鉴权失败 → 401/403/405；转发异常 → 500（脱敏）；超时 → 504。
 * 超时行为：由 `deps.timeoutMs` 控制，超时即失败、不重试。
 */
export async function handlePanelRequest(request: PanelRequest, deps: PanelRouteDeps): Promise<PanelResponse> {
  const startedAt = Date.now()
  const finish = (response: PanelResponse): PanelResponse => {
    // `DSH_COMPANION_DEBUG_API=1` 时打一行：`[companion:api] <path> → <status> <ms>ms`
    deps.api.debugApi?.({ path: request.path, status: response.status, ms: Date.now() - startedAt })
    if (request.path !== PANEL_ROUTES.workspaceRaw) return response
    return { ...response, headers: {
      'cache-control': 'private, max-age=60',
      'x-content-type-options': 'nosniff',
      'vary': 'Cookie, Authorization',
      ...response.headers,
    } }
  }

  const authz = authorizePanelRequest(request, deps.auth)
  if (!authz.ok) return finish(errorBody(authz.status, authz.code, authz.message))

  const query = request.query ?? {}
  const page = asPage(query)
  /*
   * 超时也要按路径放宽（2026-11-09）。
   *
   * 默认 5 秒够普通查询用，但切一本 500 万字的书要几十秒 ——
   * 不放宽的话请求会在切段做到一半时被 abort，用户看到的是「超时」
   * 而实际上再等两秒就成功了。
   */
  const timeoutMs =
    PATH_TIMEOUT_OVERRIDES[request.path] ?? deps.timeoutMs ?? 5000

  const memoryRequest = request.path.startsWith('/dsh-companion/memory/')
  const requestedViewer = memoryRequest ? request.headers['x-dshc-viewer'] : undefined
  const graphOverview = request.path === PANEL_ROUTES.memoryGraph && (query.all === '1' || query.all === 'visible')
  const knowledgeContent = request.path === PANEL_ROUTES.knowledgeChunks || request.path === PANEL_ROUTES.knowledgeFullText ||
    request.path === PANEL_ROUTES.knowledgeReceipts || request.path === PANEL_ROUTES.knowledgeDiagnose ||
    request.path === PANEL_ROUTES.knowledgeScopes || request.path === PANEL_ROUTES.knowledgeSetScope ||
    /*
     * `list` 也是"知识库内容"：它回的是每份资料的**标题、原始文件名、段数、字数、备注**，
     * 等于把用户往库里塞过什么（连私人日记/小说的文件名）摊开。
     * 之前只有 `chunks` 被挡住 —— 但拿到标题列表已经足够推断"她知道些什么"，
     * 所以这里补上，和 `chunks` 同一条隐私口径。
     */
    request.path === PANEL_ROUTES.knowledgeList ||
    // A6 / B8（2026-11-19）：重录会回整份总结正文，检索会回资料标题与命中片段 ——
    // 两者都是「知识库内容」，与 `list`/`probe` 同一条隐私口径，必须走已验证的宿主会话。
    request.path === PANEL_ROUTES.knowledgeResummarize || request.path === PANEL_ROUTES.knowledgeSearch ||
    (request.path === PANEL_ROUTES.knowledgeProbe &&
      (request.body as Record<string, unknown> | undefined)?.['scopeKey'] !== undefined)
  const logsContent = request.path === PANEL_ROUTES.logsRecent
  const usageContent = request.path === PANEL_ROUTES.tokenUsage
  const scheduleSettings = request.path === PANEL_ROUTES.lifeScheduleSettings ||
    request.path === PANEL_ROUTES.previewLifeScheduleSettings || request.path === PANEL_ROUTES.saveLifeScheduleSettings
  const privateDiary = request.path === PANEL_ROUTES.diaryList || request.path === PANEL_ROUTES.diaryRead || request.path === PANEL_ROUTES.diaryGenerate
  const privateCreativeWorks = request.path === PANEL_ROUTES.lifeCreativeWorks || request.path === PANEL_ROUTES.lifeCreativeWorksV2 ||
    request.path === PANEL_ROUTES.lifeCreativeRun || request.path === PANEL_ROUTES.lifeCreativeSettings
  const personaAvatar = request.path === PANEL_ROUTES.profileAutomation || request.path === PANEL_ROUTES.personaAvatar || request.path === PANEL_ROUTES.personaAvatarImage ||
    request.path === PANEL_ROUTES.personaAvatarSave || request.path === PANEL_ROUTES.personaAvatarRemove
  const capabilityControl = request.path === PANEL_ROUTES.quickCapabilities || request.path === PANEL_ROUTES.saveQuickCapability ||
    request.path === PANEL_ROUTES.inspectRuntime || request.path === PANEL_ROUTES.repairRuntime
  const ownerManagement = request.path === PANEL_ROUTES.relationSetTier
  const wechatSync = request.path === PANEL_ROUTES.wechatProxy &&
    (request.body as { path?: unknown } | undefined)?.path === '/account/sync'
  const worldviewWrite = request.path === PANEL_ROUTES.personaSave && request.channel === 'http' &&
    Object.hasOwn(request.body ?? {}, 'worldview')
  const privateChannelLogin = (request.path === PANEL_ROUTES.zhihuProxy || request.path === PANEL_ROUTES.wechatProxy ||
    request.path === PANEL_ROUTES.xiaoheiheProxy || request.path === PANEL_ROUTES.bilibiliProxy) &&
    String((request.body as { path?: unknown } | undefined)?.path ?? '').startsWith('/login/')
  const activitySite = request.path === PANEL_ROUTES.zhihuProxy ? 'zhihu' : request.path === PANEL_ROUTES.douyinProxy ? 'douyin' : undefined
  const ownerOnly = wechatSync || request.path === PANEL_ROUTES.growthPortrait || request.path === PANEL_ROUTES.mapArt || (logsContent && query.flow === '1') || !!activitySite || privateChannelLogin || request.path === PANEL_ROUTES.versionStatus || request.path === PANEL_ROUTES.languageMonitor ||
    (request.path === PANEL_ROUTES.sharingWatchQueueAdd && ((request.body as { retryId?: unknown } | undefined)?.retryId !== undefined ||
      (request.body as {nextId?:unknown}|undefined)?.nextId!==undefined)) ||
    (request.path === PANEL_ROUTES.saveQuickCapability && readCapabilityToggle(request.body)?.key === 'languageLearning') ||
    isOwnerSettingsWrite(request.path) || request.path === PANEL_ROUTES.platformsPluginsInstallation || request.path === PANEL_ROUTES.platformsPluginsDownload
  if (ownerOnly && !(authz.role === 'owner' && (
    request.sessionSource === 'host-verified' ||
    (request.sessionSource === 'session-cookie' && request.sessionId !== undefined &&
      deps.auth.isExplicitOwnerSession?.(request.sessionId) === true)
  ))) {
    return finish(errorBody(403, 'FORBIDDEN_SCOPE', '此操作需要已验证的主人会话'))
  }
  if (activitySite) {
    const payload = request.body as { method?: unknown; path?: unknown; body?: unknown } | undefined
    if (activitySite==='douyin' && payload?.path==='/agent/web') {
      if(payload.method!=='GET' && (payload.method!=='POST'||!payload.body))return finish(errorBody(400,'INVALID_ARGUMENT','请检查验证请求'))
      const data=await deps.api.douyinWeb?.(payload.method==='GET'?undefined:payload.body)
      return finish({status:200,body:{data:data??{phase:'error'}},headers:{'cache-control':'no-store'}})
    }
    if (payload?.path === '/agent/activity') {
      if (payload.method !== 'GET' && (payload.method !== 'POST' || !payload.body)) return finish(errorBody(400, 'INVALID_ARGUMENT', '无效的记录操作'))
      const data = deps.api.platformActivity?.(activitySite, payload.method === 'GET' ? undefined : payload.body)
      return finish(data ? { status: 200, body: { data }, headers: { 'cache-control': 'no-store' } }
        : errorBody(400, 'INVALID_ARGUMENT', '请刷新记录后重试'))
    }
  }
  const privateWorkspace = request.path === PANEL_ROUTES.workspaceRead ||
    request.path === PANEL_ROUTES.workspaceOverview || request.path === PANEL_ROUTES.workspaceRaw
  const networkSettings = request.path === PANEL_ROUTES.searchGet ||
    request.path === PANEL_ROUTES.searchSave || request.path === PANEL_ROUTES.searchProbe
  if (request.path === PANEL_ROUTES.memoryViewers || graphOverview || requestedViewer !== undefined ||
    knowledgeContent || logsContent || usageContent || networkSettings || privateDiary || privateCreativeWorks || personaAvatar ||
    scheduleSettings || capabilityControl || ownerManagement || privateWorkspace || worldviewWrite) {
    const trustedOwner = (authz.role === 'owner' || authz.role === 'panel_admin') && (
      request.sessionSource === 'host-verified' ||
      (request.sessionSource === 'session-cookie' && request.sessionId !== undefined &&
        deps.auth.isExplicitOwnerSession?.(request.sessionId) === true)
    )
    if (!trustedOwner) {
      if (worldviewWrite) return finish(errorBody(403, 'FORBIDDEN_SCOPE', '请通过已验证的宿主会话保存世界观'))
      const content = privateWorkspace ? '工作区文件内容' : ownerManagement ? '主人绑定与关系设置' : capabilityControl ? '通用能力和运行自检' : scheduleSettings ? '日程生成设置' : privateDiary ? '私密日记' : networkSettings ? '联网设置' : usageContent ? '模型用量' :
        logsContent ? '运行日志' : knowledgeContent ? '知识库内容' : '私有记忆'
      return finish(errorBody(403, 'FORBIDDEN_SCOPE', `请通过已验证的宿主会话查看${content}`))
    }
  }
  if (graphOverview && ((query.all === '1' && requestedViewer !== undefined) || query.rootUid !== undefined)) {
    return finish(errorBody(400, 'INVALID_ARGUMENT', '全量星图不能指定联系人范围或根节点'))
  }
  const viewer = parseMemoryViewer(requestedViewer)
  if (requestedViewer !== undefined && viewer === undefined) {
    return finish(errorBody(400, 'INVALID_ARGUMENT', '记忆查看范围无效'))
  }
  const dispatch = () => dispatchPanelRequest(request, deps, query, page, timeoutMs)
  const result = await (viewer === undefined ? dispatch() : panelMemoryViewer.run(viewer, dispatch))
  return finish(result)
}

/** 实际分发（外面只包一层计时/调试）。 */
async function dispatchPanelRequest(
  request: PanelRequest,
  deps: PanelRouteDeps,
  query: Readonly<Record<string, string | undefined>>,
  page: PageRequest,
  timeoutMs: number,
): Promise<PanelResponse> {
  try {
    switch (request.path) {
      case PANEL_ROUTES.tokenUsage: {
        if(query.live==='1'&&deps.api.liveCompute){
          return {status:200,body:{data:deps.api.liveCompute()},headers:{'cache-control':'no-store'}}
        }
        const days = query.days ?? '7'
        if (days !== '1' && days !== '7' && days !== '30') return errorBody(400, 'INVALID_ARGUMENT', '用量周期只能选 1、7 或 30 天')
        if (deps.api.tokenUsage === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '模型用量未装配')
        return { status: 200, body: { data: await deps.api.tokenUsage(Number(days)) }, headers: { 'cache-control': 'no-store' } }
      }
      case PANEL_ROUTES.versionStatus:
      case PANEL_ROUTES.versionApply: {
        const updater = deps.api.versionUpdate
        if (!updater) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '未配置版本检查')
        const data = request.path === PANEL_ROUTES.versionApply ? updater.apply(request.body) : updater.get(query['refresh'] === '1')
        return data ? { status: 200, body: { data }, headers: { 'cache-control': 'no-store' } }
          : errorBody(409, 'INVALID_ARGUMENT', '此版本尚未就绪或已过期，请重新检查更新')
      }
      case PANEL_ROUTES.languageMonitor:
      case PANEL_ROUTES.languageChange: {
        const api = deps.api.language
        if (!api) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '语言学习未装配')
        const change = request.path === PANEL_ROUTES.languageChange ? readLanguageChange(request.body) : undefined
        if (request.path === PANEL_ROUTES.languageChange && !change) return errorBody(400, 'INVALID_ARGUMENT', '学习设置无效')
        const data = change ? api.change(change) : api.monitor()
        return !data ? errorBody(403, 'FORBIDDEN_SCOPE', '语言自我学习已关闭或记录不可用') : { status: 200, body: { data } }
      }
      case PANEL_ROUTES.quickCapabilities: {
        const controls = deps.api.quickCapabilities
        return controls === undefined ? errorBody(501, 'UNSUPPORTED_CAPABILITY', '通用设置未装配')
          : { status: 200, body: { data: controls.read() } }
      }
      case PANEL_ROUTES.saveQuickCapability: {
        const controls = deps.api.quickCapabilities
        if (controls === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '通用设置未装配')
        const toggle = readCapabilityToggle(request.body)
        if (toggle === undefined) return errorBody(400, 'INVALID_ARGUMENT', '功能设置无效')
        const result = controls.save(toggle)
        return result === undefined ? errorBody(503, 'UNAVAILABLE', '当前部署尚不能使用这项能力')
          : { status: 200, body: { data: result } }
      }
      case PANEL_ROUTES.inspectRuntime:
      case PANEL_ROUTES.repairRuntime: {
        const action = request.path === PANEL_ROUTES.inspectRuntime ? 'check' : 'repair'
        if (action === 'repair' && request.body !== undefined && (
          request.body === null || typeof request.body !== 'object' || Array.isArray(request.body) || Object.keys(request.body).length > 0
        )) return errorBody(400, 'INVALID_ARGUMENT', '修复只处理预定义的可恢复问题')
        const result = deps.api.quickCapabilities?.diagnose(action)
        return result === undefined ? errorBody(503, 'UNAVAILABLE', '运行自检暂不可用')
          : { status: 200, body: { data: result } }
      }
      case PANEL_ROUTES.logsRecent: {
        if (deps.api.runtimeLogs === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '运行日志未装配')
        const filters = asRuntimeLogQuery(query)
        if (filters === undefined) return errorBody(400, 'INVALID_ARGUMENT', '日志筛选条件无效')
        return { status: 200, body: { data: deps.api.runtimeLogs.recent(filters) }, headers: { 'cache-control': 'no-store' } }
      }
      case PANEL_ROUTES.memoryList:
        return fromResult(await withTimeout(deps.api.memory.list(asQuery(request.body ?? query), page), timeoutMs))
      case PANEL_ROUTES.memoryViewers:
        return deps.api.memory.viewers === undefined
          ? errorBody(501, 'UNSUPPORTED_CAPABILITY', '记忆范围列表未装配')
          : fromResult(await withTimeout(deps.api.memory.viewers(), timeoutMs))
      case PANEL_ROUTES.memoryGet: {
        const memoryId = query.memoryId
        if (memoryId === undefined || memoryId.length === 0) {
          return errorBody(400, 'INVALID_ARGUMENT', '缺少 memoryId')
        }
        return fromResult(await withTimeout(deps.api.memory.get(memoryId as never), timeoutMs))
      }
      case PANEL_ROUTES.memoryTimeline:
        return fromResult(await withTimeout(deps.api.memory.timeline(asQuery(request.body ?? query), page), timeoutMs))
      case PANEL_ROUTES.memoryGraph:
        if (query.all === '1' || query.all === 'visible') {
          if (deps.api.memory.graphOverview === undefined) {
            return errorBody(501, 'UNSUPPORTED_CAPABILITY', '全量星图未装配')
          }
          return fromResult(await withTimeout(deps.api.memory.graphOverview(asQuery(query), page, query.all === 'visible' ? 'visible' : undefined), timeoutMs))
        }
        return fromResult(
          await withTimeout(
            deps.api.memory.graph(asQuery(request.body ?? query), {
              ...(query.rootUid === undefined ? {} : { rootUid: query.rootUid }),
              ...(query.depth === undefined ? {} : { depth: Number(query.depth) === 2 ? 2 : 1 }),
              ...(query.nodeLimit === undefined ? {} : { nodeLimit: Math.min(Number(query.nodeLimit), 200) }),
            } as never),
            timeoutMs,
          ),
        )
      case PANEL_ROUTES.memoryStats:
        return fromResult(await withTimeout(deps.api.memory.stats(undefined), timeoutMs))
      case PANEL_ROUTES.memoryMutate: {
        const body = request.body as { mutation?: unknown; audience?: unknown } | undefined
        if (body?.mutation === undefined || body?.audience === undefined) {
          return errorBody(400, 'INVALID_ARGUMENT', 'mutate 需要 mutation 与 audience')
        }
        return fromResult(
          await withTimeout(
            deps.api.memory.mutate(body.mutation as never, body.audience as never),
            timeoutMs,
          ),
        )
      }
      case PANEL_ROUTES.memoryDiagnostics:
        return fromResult(await withTimeout(deps.api.memory.diagnostics(asQuery(request.body ?? query)), timeoutMs))
      case PANEL_ROUTES.memoryChanges: {
        const cursor = query.cursor
        if (cursor === undefined) return errorBody(400, 'INVALID_ARGUMENT', '缺少 cursor（首次请传 "0"）')
        return fromResult(await withTimeout(deps.api.memory.changes(cursor), timeoutMs))
      }
      case PANEL_ROUTES.egressReceipts: {
        if (deps.api.egress === undefined) {
          return {
            status: 200,
            body: {
              data: {
                items: [],
                supported: false,
                reason: '出站回执查询未装配',
              },
            },
          }
        }
        return fromResult(
          await withTimeout(
            deps.api.egress.receipts(
              {
                ...(query.states === undefined ? {} : { states: query.states.split(',') }),
                ...(query.uncertainOnly === '1' ? { uncertainOnly: true } : {}),
              },
              page,
            ),
            timeoutMs,
          ),
        )
      }
      case PANEL_ROUTES.personaSummary: {
        // 无数据 → 200 + 空结构 + reason（**不 404 不 501**）
        if (deps.api.persona === undefined) {
          return { status: 200, body: { data: { personaId: null, worldId: null, reason: '人设服务未装配' } } }
        }
        return { status: 200, body: { data: deps.api.persona.summary() } }
      }
      // --- 人设编辑（P1-C / 目录 07.2）--------------------------------------
      //
      // 三个原则（都体现在代码里）：
      // 1. **分层**：`detail` 把稳定层/成长层/世界书分开给，前端不用猜；
      // 2. **写前校验**：`save` 在 core 里校验 → 装配层再读回复验，读不回就恢复；
      // 3. **失败说人话**：`INVALID_ARGUMENT` 直接把原因回给用户（这是编辑器，用户要能改对）。
      case PANEL_ROUTES.personaDetail: {
        if (deps.api.persona?.detail === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设编辑未装配')
        }
        const result = deps.api.persona.detail() as Result<Record<string, unknown>>
        if (result.ok && result.value?.['worldbook']) {
          return fromResult({ ok: true, value: { ...result.value, worldviewVersion: worldviewVersion(result.value['worldbook']) } })
        }
        return fromResult(result)
      }
      case PANEL_ROUTES.personaRevisions: {
        if (deps.api.persona?.revisions === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设版本历史未装配')
        }
        const result = (deps.api.persona.revisions() as Result<unknown>)
        return fromResult(result)
      }
      /* ── 知识库（2026-11-09）─────────────────────────────────────────── */
      case PANEL_ROUTES.knowledgeList: {
        if (deps.api.knowledge?.list === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        return fromResult(await (deps.api.knowledge.list() as Promise<Result<unknown>>))
      }
      case PANEL_ROUTES.knowledgeScopes: {
        if (deps.api.knowledge?.scopes === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '会话选库未装配')
        return fromResult(deps.api.knowledge.scopes())
      }
      case PANEL_ROUTES.knowledgeSetScope: {
        if (deps.api.knowledge?.setScope === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '会话选库未装配')
        const rule = parseKnowledgeScopeRule(request.body)
        if (rule === undefined) return errorBody(400, 'INVALID_ARGUMENT', '会话范围无效，指定资料模式至少选择一份资料')
        return fromResult(await deps.api.knowledge.setScope(rule))
      }
      case PANEL_ROUTES.knowledgeFullText: {
        if (deps.api.knowledge?.fullText === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '资料全文未装配')
        const docId = query.docId ?? ''
        const offset = Number(query.offset ?? '0')
        const limit = Number(query.limit ?? '6000')
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(docId)) return errorBody(400, 'INVALID_ARGUMENT', '资料 ID 无效')
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 24_000) {
          return errorBody(400, 'INVALID_ARGUMENT', '全文分页参数无效')
        }
        return fromResult(await withTimeout(deps.api.knowledge.fullText({
          docId, offset, limit, ...(query.query === undefined ? {} : { query: query.query }),
        }), timeoutMs))
      }
      case PANEL_ROUTES.knowledgeChunks: {
        if (deps.api.knowledge?.chunks === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '资料预览未装配')
        }
        const docId = query.docId ?? ''
        const offset = Number(query.offset ?? '0')
        const limit = Number(query.limit ?? '20')
        if (!/^[A-Za-z0-9_-]{1,64}$/u.test(docId)) return errorBody(400, 'INVALID_ARGUMENT', '资料 ID 无效')
        if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 50) {
          return errorBody(400, 'INVALID_ARGUMENT', '切片预览分页参数无效')
        }
        return fromResult(await withTimeout(deps.api.knowledge.chunks({ docId, offset, limit }), timeoutMs))
      }
      case PANEL_ROUTES.knowledgeMount: {
        if (deps.api.knowledge?.mount === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const text = typeof body['text'] === 'string' ? body['text'] : ''
        if (text.trim().length === 0) {
          return errorBody(400, 'INVALID_ARGUMENT', 'text 不能为空')
        }
        const source = typeof body['source'] === 'string' && body['source'].trim().length > 0 ? body['source'] : '未命名.txt'
        const result = await deps.api.knowledge.mount({
          source,
          text,
          ...(typeof body['title'] === 'string' ? { title: body['title'] } : {}),
          ...(typeof body['kind'] === 'string' ? { kind: body['kind'] } : {}),
          ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
          ...(body['tier'] === 'world' || body['tier'] === 'skill' || body['tier'] === 'misc'
            ? { tier: body['tier'] }
            : {}),
        }) as Result<unknown>
        return fromResult(result)
      }
      case PANEL_ROUTES.knowledgeToggle: {
        if (deps.api.knowledge?.toggle === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const docId = typeof body['docId'] === 'string' ? body['docId'] : ''
        if (docId.length === 0) return errorBody(400, 'INVALID_ARGUMENT', '缺 docId')
        const result = await (deps.api.knowledge.toggle({ docId, enabled: body['enabled'] === true }) as Promise<Result<unknown>>)
        return fromResult(result)
      }
      case PANEL_ROUTES.knowledgeRemove: {
        if (deps.api.knowledge?.remove === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const docId = typeof body['docId'] === 'string' ? body['docId'] : ''
        if (docId.length === 0) return errorBody(400, 'INVALID_ARGUMENT', '缺 docId')
        return fromResult(await (deps.api.knowledge.remove({ docId }) as Promise<Result<unknown>>))
      }
      case PANEL_ROUTES.knowledgeProbe: {
        if (deps.api.knowledge?.probe === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const message = typeof body['message'] === 'string' ? body['message'] : ''
        if (message.trim().length === 0) return errorBody(400, 'INVALID_ARGUMENT', 'message 不能为空')
        const mode = body['mode']
        if (mode !== undefined && mode !== 'auto' && mode !== 'direct') {
          return errorBody(400, 'INVALID_ARGUMENT', '检索模式无效')
        }
        const scopeKey = body['scopeKey']
        if (scopeKey !== undefined && !isKnowledgeScopeKey(scopeKey)) {
          return errorBody(400, 'INVALID_ARGUMENT', '会话范围无效')
        }
        const result = await deps.api.knowledge.probe({
          message,
          ...(mode === undefined ? {} : { mode }),
          ...(scopeKey === undefined ? {} : { scopeKey }),
          ...(typeof body['budgetChars'] === 'number' ? { budgetChars: body['budgetChars'] } : {}),
          ...(typeof body['topK'] === 'number' ? { topK: body['topK'] } : {}),
        }) as Result<unknown>
        return fromResult(result)
      }
      case PANEL_ROUTES.knowledgeDiagnose: {
        if (deps.api.knowledge?.diagnose === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const limit = typeof request.query?.['limit'] === 'string' ? Number(request.query['limit']) : undefined
        const result = await (deps.api.knowledge.diagnose(
          limit === undefined || !Number.isFinite(limit) ? undefined : { limit },
        ) as Promise<Result<unknown>>)
        return fromResult(result)
      }
      case PANEL_ROUTES.knowledgeReceipts: {
        if (deps.api.knowledge?.receipts === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        const limit = typeof request.query?.['limit'] === 'string' ? Number(request.query['limit']) : undefined
        const result = await deps.api.knowledge.receipts(
          limit === undefined || !Number.isFinite(limit) ? undefined : { limit },
        ) as Result<unknown>
        return fromResult(result)
      }
      /*
       * 清空知识库（G10，2026-11-19）。
       *
       * 之前 `isWritePath()` 认得这个路径、`PanelApi.knowledge.clear()` 也装配了，
       * 但 `PANEL_ROUTES` 里没有它 —— 分发落空，面板永远 404。
       */
      case PANEL_ROUTES.knowledgeClear: {
        if (deps.api.knowledge?.clear === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库未装配')
        }
        return fromResult(await (deps.api.knowledge.clear() as Promise<Result<unknown>>))
      }
      /*
       * 重录视频总结（A6，2026-11-19）。
       *
       * POST only：它会重跑一次视频理解、覆盖 `docs.json` 里的总结质量，
       * 在 `recordWatch` 打开时还可能上报观看历史 —— 是写，不是查。
       * `authorizePanelRequest` 里有针对此路径的**只认 POST** 分支：
       * GET/PUT/PATCH/DELETE 一律 405（以前只拦 GET，`DELETE` 也能触发重录）。
       */
      case PANEL_ROUTES.knowledgeResummarize: {
        if (deps.api.knowledge?.resummarize === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '视频总结重录未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const docId = typeof body['docId'] === 'string' ? body['docId'] : ''
        if (docId.length === 0) return errorBody(400, 'INVALID_ARGUMENT', '缺 docId')
        return fromResult(await withTimeout(deps.api.knowledge.resummarize({ docId }), timeoutMs))
      }
      /*
       * 只读检索（B8，2026-11-19）。
       *
       * GET only，且**不在** `isWritePath()` 里：不写回执、不改统计、不落任何文件。
       * 参数在这里就地归一 —— 装配侧还会再夹一次，但路由层先把明显的垃圾挡掉，
       * 免得 `?topK=NaN` 这种输入一路走到检索器里。
       */
      case PANEL_ROUTES.knowledgeSearch: {
        if (deps.api.knowledge?.search === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '知识库检索未装配')
        }
        const rawQuery = (request.query ?? {}) as Record<string, unknown>
        const q = typeof rawQuery['q'] === 'string' ? rawQuery['q'].trim() : ''
        if (q.length === 0) return errorBody(400, 'INVALID_ARGUMENT', 'q 不能为空')
        const topK = readClampedQueryNumber(rawQuery['topK'], 1, 10)
        const budgetChars = readClampedQueryNumber(rawQuery['budgetChars'], 200, 2000)
        return fromResult(await withTimeout(
          deps.api.knowledge.search({
            q,
            ...(topK === undefined ? {} : { topK }),
            ...(budgetChars === undefined ? {} : { budgetChars }),
          }),
          timeoutMs,
        ))
      }
      case PANEL_ROUTES.personaSave: {
        if (deps.api.persona?.save === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设编辑未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        if (Object.hasOwn(body, 'worldview') || Object.hasOwn(body, 'worldviewVersion')) {
          if (request.method.toUpperCase() !== 'POST') return errorBody(405, 'METHOD_NOT_ALLOWED', '世界观保存只接受 POST')
          if (Object.keys(body).some((key) => key !== 'worldview' && key !== 'worldviewVersion') ||
              !Object.hasOwn(body, 'worldview') || !Object.hasOwn(body, 'worldviewVersion')) {
            return errorBody(400, 'INVALID_ARGUMENT', '请单独提交世界观及其读取版本')
          }
          return fromResult(deps.api.persona.save({
            worldview: body['worldview'], worldviewVersion: body['worldviewVersion'],
          }) as Result<unknown>)
        }
        if (body['worldbook'] !== undefined && !Array.isArray(body['worldbook'])) {
          return errorBody(400, 'INVALID_ARGUMENT', 'worldbook 只接受地点操作数组，请刷新面板后重试')
        }
        // 白名单：只把**允许的补丁字段**传下去（`revision`/`characterId` 这类系统字段一律忽略）。
        const patch: Record<string, unknown> = {}
        for (const key of [
          'displayName',
          'identity',
          'values',
          'temperament',
          'knowledgeBoundary',
          'relationshipBoundaries',
          'contradictions',
          'backstory',
          'interests',
          'habits',
          'preferences',
          'longTermGoals',
          'growthArc',
          'expression',
          'worldbook',
          'note',
          'v2',
        ]) {
          if (Object.hasOwn(body, key) && body[key] !== undefined) patch[key] = body[key]
        }
        if (Object.keys(patch).length === 0) {
          return errorBody(400, 'INVALID_ARGUMENT', '没有要修改的字段')
        }
        const result = (deps.api.persona.save(patch) as Result<unknown>)
        return fromResult(result)
      }
      case PANEL_ROUTES.personaRollback: {
        if (deps.api.persona?.rollback === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设回滚未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const revision = Number(body['revision'])
        if (!Number.isFinite(revision) || revision <= 0) {
          return errorBody(400, 'INVALID_ARGUMENT', '缺少 revision（要回滚到哪个版本）')
        }
        const result = (deps.api.persona.rollback(Math.floor(revision)) as Result<unknown>)
        return fromResult(result)
      }
      // --- 平台集成（P1-D）--------------------------------------------------
      //
      // 这一页的价值是"让人知道现在能连什么、还差什么"。
      // 所以：没实现的平台**不是** disconnected（前端不该画能点的按钮），
      // 二维码拿不到就明确失败（不自己画一张"看起来能扫"的图）。
      case PANEL_ROUTES.turnSelfTest: {
      /*
       * 一轮真实对话自检（2026-11-09）。
       *
       * POST —— 它会**真的推一轮模型**（有副作用：会写会话日志、可能调工具）。
       * 但不发 QQ 消息。
       */
      const body = (request.body ?? {}) as { conversation?: unknown; text?: unknown; waitMs?: unknown }
      const conversation =
        typeof body.conversation === 'string' && body.conversation.length > 0 ? body.conversation : undefined
      if (conversation === undefined) {
        return errorBody(400, 'INVALID_ARGUMENT', 'conversation 必须是非空字符串（如 snowluma:private:12345）')
      }
      const result = await deps.api.observability?.turnSelfTest?.({
        conversation,
        ...(typeof body.text === 'string' ? { text: body.text } : {}),
        ...(typeof body.waitMs === 'number' ? { waitMs: body.waitMs } : {}),
      })
      return { status: 200, body: { data: result ?? null } }
    }

    case PANEL_ROUTES.diagTools: {
      return { status: 200, body: { data: deps.api.observability?.diagTools?.() ?? null } }
    }

    case PANEL_ROUTES.diagSession: {
      /* 会话诊断（2026-11-09）：只读。查映射与内存注册表对不对得上。 */
      const target = (request.query ?? {})['conversation']
      const query = request.query ?? {}
      const tryResume = query['resume'] === '1'
      const forceNew = query['forceNew'] === '1'
      const result = await deps.api.observability?.diagSession?.(target, tryResume, forceNew)
      return { status: 200, body: { data: result ?? null } }
    }

    case PANEL_ROUTES.bilibiliProxy: {
      /*
       * B 站通道代理（2026-11-10）。
       *
       * 面板在浏览器里跑，它眼里的 `127.0.0.1` 是用户自己的电脑，
       * 不是 NAS —— 所以不能直连通道插件的 6721，必须由服务端转发。
       */
      const result = await proxyToChannel(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('bilibili')
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } }, headers: { 'cache-control': 'no-store' } }
    }

    case PANEL_ROUTES.zhihuProxy: {
      const result = await proxyToZhihuChannel(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('zhihu')
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } }, headers: { 'cache-control': 'no-store' } }
    }

    case PANEL_ROUTES.wechatProxy: {
      const result = await proxyToWechatChannel(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('wechat')
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } }, headers: { 'cache-control': 'no-store' } }
    }

    case PANEL_ROUTES.douyinProxy: {
      const result = await proxyToDouyin(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('douyin')
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')await deps.api.douyinWebLogout?.()
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } },
        headers: { 'cache-control': 'no-store' } }
    }
    case PANEL_ROUTES.tiebaProxy: {
      const result = await proxyToTieba(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('tieba')
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } },
        headers: { 'cache-control': 'no-store' } }
    }
    case PANEL_ROUTES.xiaoheiheProxy: {
      const result = await proxyToXiaoheiheChannel(request)
      if(result.ok&&(request.body as {path?:string})?.path==='/logout')deps.api.platforms?.loggedOut?.('xiaoheihe')
      return { status: result.status, body: { data: result.ok ? result.data : { ok: false, reason: result.reason } }, headers: { 'cache-control': 'no-store' } }
    }

      case PANEL_ROUTES.systemResources: {
        const snapshot = deps.api.systemResources
        if (snapshot === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '资源监视未装配')
        return { status: 200, body: { data: await withTimeout(snapshot(), timeoutMs) } }
      }
      case PANEL_ROUTES.identityOwnerBind:
      case PANEL_ROUTES.identityOwnerUnbind: {
        const bindings = deps.api.identity?.ownerBindings
        if (bindings === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '主人绑定未装配')
        const data = request.path === PANEL_ROUTES.identityOwnerBind ? bindings.bind(request.body) : bindings.unbind(request.body)
        return { status: 200, body: { data } }
      }
      case PANEL_ROUTES.platformsPluginsInstall:
      case PANEL_ROUTES.platformsPluginsInstallation:
      case PANEL_ROUTES.platformsPluginsCatalog:
      case PANEL_ROUTES.platformsPluginsSource:
      case PANEL_ROUTES.platformsPluginsDownload: {
        const catalog = deps.api.pluginCatalog
        if (catalog === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '插件清单未装配')
        if (request.path === PANEL_ROUTES.platformsPluginsInstall || request.path === PANEL_ROUTES.platformsPluginsInstallation) {
          const data = request.path === PANEL_ROUTES.platformsPluginsInstall
            ? await catalog.install(request.body) : catalog.installation()
          return { status: 200, body: { data }, headers: { 'cache-control': 'no-store' } }
        }
        if (request.path === PANEL_ROUTES.platformsPluginsSource) {
          return { status: 200, body: { data: { source: catalog.setSource(request.body) } } }
        }
        if (request.path === PANEL_ROUTES.platformsPluginsCatalog) {
          const data = await withTimeout(catalog.catalog(query['refresh'] === '1'), 12_000)
          return { status: 200, body: { data } }
        }
        if (request.channel !== 'http') return errorBody(405, 'METHOD_NOT_ALLOWED', '插件下载仅支持 HTTP')
        const { bytes, filename } = await catalog.download(query['id'])
        return {
          status: 200, body: null, raw: { bytes, mime: 'application/gzip' },
          headers: {
            'content-disposition': `attachment; filename="${filename}"`,
            'content-length': String(bytes.length),
            'cache-control': 'no-store',
          },
        }
      }
    case PANEL_ROUTES.platformsStatus: {
        if (deps.api.platforms === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '平台集成未装配')
        }
        const result = await Promise.resolve(deps.api.platforms.status())
        return { status: 200, body: { data: result } }
      }
      case PANEL_ROUTES.platformsAlerts: {
        if (deps.api.platforms?.alerts === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '连接提示未装配')
        }
        return { status: 200, body: { data: await Promise.resolve(deps.api.platforms.alerts()) } }
      }
      case PANEL_ROUTES.platformsAlertsSave: {
        if (deps.api.platforms?.saveAlerts === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '连接提示未装配')
        }
        try {
          const data = await Promise.resolve(deps.api.platforms.saveAlerts(request.body))
          return { status: 200, body: { data } }
        } catch (error) {
          return errorBody(400, 'INVALID_ARGUMENT', error instanceof Error ? error.message : '连接提示配置无效')
        }
      }
      case PANEL_ROUTES.platformsAlertsTest: {
        if (deps.api.platforms?.testAlerts === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '连接提示未装配')
        }
        const data = await deps.api.platforms.testAlerts(request.body)
        return { status: 200, body: { data } }
      }
      case PANEL_ROUTES.platformsQrcodeStatus: {
        if (deps.api.platforms === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '平台集成未装配')
        }
        const ticket = request.query?.['ticket']
        if (ticket === undefined || ticket === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '缺少 ticket')
        }
        const result = (await Promise.resolve(deps.api.platforms.qrcodeStatus({ ticket }))) as Result<unknown>
        // 未知 ticket → 404（而不是伪造一个 expired：那会让人以为"扫过但过期了"）
        return fromResult(result)
      }
      case PANEL_ROUTES.platformsQrcode: {
        if (deps.api.platforms === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '平台集成未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        if (body['platform'] === undefined || body['platform'] === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '缺少 platform')
        }
        const result = (await Promise.resolve(
          deps.api.platforms.requestQrcode({ platform: body['platform'] }),
        )) as Result<unknown>
        return fromResult(result)
      }
      case PANEL_ROUTES.identityContacts: {
        if (deps.api.identity === undefined) {
          return { status: 200, body: { data: { contacts: [], reason: '身份服务未装配' } } }
        }
        const contacts = deps.api.identity.contacts()
        return {
          status: 200,
          body: {
            data: {
              contacts,
              ...(contacts.length === 0 ? { reason: '还没有绑定任何平台身份（首次互动后自动建立）' } : {}),
            },
          },
        }
      }
      // --- 8 平台联系人视图（M42）------------------------------------------
      //
      // `unbound` 由服务层算（**8 个平台减已绑定**），路由不改写：路由一旦"补一个平台"，
      // 面板与后端就会各有一份平台清单，缺哪个平台对不上号。
      case PANEL_ROUTES.identityContactList: {
        if (deps.api.identity?.contactList === undefined) {
          const contacts = deps.api.identity?.contacts() ?? []
          return {
            status: 200,
            body: {
              data: {
                contacts,
                reason: '8 平台视图未装配（装配侧未注入 identity.contactList）：退回旧形状，没有头像与 bindings',
              },
            },
          }
        }
        const contacts = await withTimeout(Promise.resolve(deps.api.identity.contactList()), timeoutMs)
        return {
          status: 200,
          body: {
            data: {
              contacts,
              ...(contacts.length === 0 ? { reason: '还没有绑定任何平台身份（首次互动后自动建立）' } : {}),
            },
          },
        }
      }
      // --- 头像（M42）--------------------------------------------------------
      //
      // 三态一分都不能含糊（用户看到头像会默认"这是她真人"）：
      //   200 图片字节 = 真的抓到了这个账号的头像；
      //   302 远端地址 = 只有"落不了本地"时才给，并带 reason；
      //   404 AVATAR_MISSING = 抓不到，前端必须画中性占位，**不许**用品牌 Logo 顶上。
      case PANEL_ROUTES.identityAvatar: {
        const platform = query['platform']
        if (platform === undefined || platform.trim() === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '缺少 platform（8 个平台之一，例如 qq）')
        }
        if (deps.api.identity?.avatar === undefined) {
          return errorBody(404, 'AVATAR_MISSING', '头像端口未装配（装配侧未注入 identity.avatar）')
        }
        const accountId = (query['accountId'] ?? '').trim()
        // 抓图 + 下载可能比普通只读接口慢：超时给到 15s，避免把"网络慢"误判成"没有头像"
        const limitMs = Math.max(timeoutMs, 15_000)
        let resolution: AvatarResolution
        try {
          resolution = await withTimeout(deps.api.identity.avatar({ platform, accountId }), limitMs)
        } catch (error) {
          deps.onError?.(error, request)
          return errorBody(404, 'AVATAR_MISSING', '头像抓取超时或失败（详见宿主日志）')
        }
        const result = resolution.result
        if (result.kind === 'missing') {
          return errorBody(404, 'AVATAR_MISSING', result.reason)
        }
        if (result.kind === 'remote') {
          return {
            status: 302,
            body: { data: { url: result.url, reason: result.reason ?? '无法落本地，交给浏览器直连' } },
            headers: { location: result.url, 'cache-control': 'no-store' },
          }
        }
        if (resolution.bytes === undefined || resolution.bytes.byteLength === 0) {
          // 本地路径存在但读不出字节：如实报 missing（**不要**回 200 + 空 body 让前端裂图）
          return errorBody(404, 'AVATAR_MISSING', '本地头像文件读不到（可能已被清理），下次请求会重新抓取')
        }
        return {
          status: 200,
          body: { data: { path: result.path, fetchedAt: result.fetchedAt } },
          raw: { bytes: resolution.bytes, mime: resolution.mime ?? result.mime ?? 'application/octet-stream' },
          headers: {
            // 头像不是敏感内容但也不该被公共缓存：`private` + 1 天，过期由前端重新请求
            'cache-control': 'private, max-age=86400',
            ...(result.stale === true ? { 'x-avatar-stale': '1' } : {}),
          },
        }
      }
      case PANEL_ROUTES.lifePreviewSchedule: {
        if (deps.api.lifePreview === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日程预览未装配（装配侧未注入 lifePreview 端口）')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        // `patch` 走 PersonaPatch 白名单，**不允许**借预览端点绕过 save 的校验写盘
        // —— 这里只读：patch 与真实人设合并后算一次就丢。
        const rawPatch = (body['patch'] ?? {}) as Record<string, unknown>
        const patch: Record<string, unknown> = {}
        for (const key of ['displayName', 'identity', 'interests', 'habits', 'preferences', 'longTermGoals', 'growthArc', 'expression', 'rhythm']) {
          if (rawPatch[key] !== undefined) patch[key] = rawPatch[key]
        }
        try {
          const result = await deps.api.lifePreview.preview({
            patch,
            ...(typeof body['weekStart'] === 'string' ? { weekStart: body['weekStart'] } : {}),
            ...(typeof body['seed'] === 'number' ? { seed: body['seed'] } : {}),
          })
          return { status: 200, body: { data: result } }
        } catch (error) {
          deps.onError?.(error, request)
          return errorBody(500, 'INTERNAL', '日程预览失败（详见宿主日志）')
        }
      }
      case PANEL_ROUTES.lifeScheduleSettings:
        if (deps.api.life?.scheduleSettings === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日程生成设置未装配')
        return { status: 200, body: { data: deps.api.life.scheduleSettings() } }
      case PANEL_ROUTES.previewLifeScheduleSettings: {
        if (deps.api.life?.previewScheduleSettings === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日程预览未装配')
        const settings = parseLifeScheduleSettings(request.body)
        if (settings === undefined) return errorBody(400, 'INVALID_ARGUMENT', '日程生成设置不完整或无效')
        const preview = deps.api.life.previewScheduleSettings(settings)
        return preview === undefined
          ? errorBody(503, 'UNAVAILABLE', '生活引擎当前无法生成日程')
          : { status: 200, body: { data: preview } }
      }
      case PANEL_ROUTES.saveLifeScheduleSettings: {
        if (deps.api.life?.saveScheduleSettings === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日程生成设置未装配')
        const value = parseLifeScheduleSettings(request.body)
        if (value === undefined) return errorBody(400, 'INVALID_ARGUMENT', '日程生成设置不完整或无效')
        return { status: 200, body: { data: deps.api.life.saveScheduleSettings(value) } }
      }
      case PANEL_ROUTES.lifeCalendar: {
        if (deps.api.life === undefined) {
          return { status: 200, body: { data: { blocks: [], activities: [], reason: '生活引擎未启动' } } }
        }
        // `?range=week` 覆盖整周；`?date=YYYY-MM-DD` 指定某天；缺省"今天"
        const range = query['range'] === 'week' ? 'week' : 'day'
        const dateKey = query['date'] ?? ''
        if (dateKey !== '') {
          const parsed = Date.parse(dateKey)
          if (!/^\d{4}-\d{2}-\d{2}$/u.test(dateKey) || !Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== dateKey) {
            return errorBody(400, 'INVALID_ARGUMENT', '日程日期无效')
          }
        }
        return { status: 200, body: { data: deps.api.life.calendar({ range, dateKey }) } }
      }
      case PANEL_ROUTES.promptPreview: {
        /*
         * Prompt 预览（2026-11-09）。
         *
         * 没装配时说清楚「还没组装过」，而不是返回空槽位 ——
         * 空槽位会让用户以为"插件没生效"，而实际只是"这轮还没触发组装"。
         */
        if (deps.api.prompt === undefined) {
          return {
            status: 200,
            body: {
              data: {
                atIso: '',
                slots: [],
                reason: 'Prompt 内容源未装配（插件未完成初始化）',
              },
            },
          }
        }
        /* ?live=1 现场组装（默认）；?live=0 只看上一轮真实结果 */
        const preview = deps.api.prompt.preview({ live: query['live'] !== '0' })
        return {
          status: 200,
          body: {
            data: {
              atIso: preview.atIso,
              slots: preview.slots,
              /* 内容源自己给的 reason 优先 —— 它比我这里的通用文案准 */
              ...(preview.reason === undefined ? {} : { reason: preview.reason }),
              ...(preview.reason === undefined && preview.slots.length === 0
                ? { reason: '还没有组装结果：加 ?live=1 看当前会组装出什么' }
                : {}),
            },
          },
        }
      }
      case PANEL_ROUTES.lifeProjects: {
        if (deps.api.life === undefined) {
          return { status: 200, body: { data: { projects: [], reason: '生活引擎未启动或尚无项目线' } } }
        }
        return { status: 200, body: { data: deps.api.life.projects() } }
      }
      case PANEL_ROUTES.growthPortrait: {
        const ref=typeof query.id==='string'&&query.id.length<=48?deps.api.growthPortrait?.(query.id):undefined
        return ref?{status:200,body:null,raw:ref,headers:{'cache-control':'private, no-store','x-content-type-options':'nosniff'}}
          :errorBody(404,'NOT_FOUND','当前人设没有这张参考图')
      }
      case PANEL_ROUTES.companionGrowth: {
        if(!deps.api.companionGrowth)return errorBody(501,'UNSUPPORTED_CAPABILITY','陪伴成长未启动')
        return {status:200,body:{data:deps.api.companionGrowth(request.body)},headers:{'cache-control':'no-store'}}
      }
      case PANEL_ROUTES.extensions: {
        if(!deps.api.extensions)return errorBody(501,'UNSUPPORTED_CAPABILITY','扩展服务未启动')
        return {status:200,body:{data:await deps.api.extensions(request.body)},headers:{'cache-control':'no-store'}}
      }
      case PANEL_ROUTES.lifeCreativeWorks:
      case PANEL_ROUTES.lifeCreativeWorksV2: {
        if(deps.api.creativeEnabled?.()===false)return errorBody(403,'FORBIDDEN','创作扩展已停用')
        if (query.view === 'jobs' && deps.api.life?.creativeJobs) {
          return { status: 200, body: { data: deps.api.life.creativeJobs() } }
        }
        const raw = query.limit ?? '20'
        const limit = Number(raw)
        if (!/^\d{1,3}$/u.test(raw) || limit < 1 || limit > 100) {
          return errorBody(400, 'INVALID_ARGUMENT', '作品数量只接受 1–100')
        }
        return { status: 200, body: { data: deps.api.life?.creativeWorks?.(limit) ?? { items: [] } } }
      }
      case PANEL_ROUTES.lifeCreativeRun: {
        if(deps.api.creativeEnabled?.()===false)return errorBody(403,'FORBIDDEN','创作扩展已停用')
        if (deps.api.life?.creativeRun === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '自主创作服务未装配')
        }
        const body = request.body === undefined ? {} : request.body
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          return errorBody(400, 'INVALID_ARGUMENT', '创作请求须为 JSON 对象')
        }
        const { projectId, mode, perRunTokenLimit, async: runAsync } = body as Record<string, unknown>
        if (projectId !== undefined && (typeof projectId !== 'string' || projectId.trim() === '')) {
          return errorBody(400, 'INVALID_ARGUMENT', '创作项目 ID 须为非空字符串')
        }
        if (mode !== undefined && mode !== 'next' && mode !== 'continue') {
          return errorBody(400, 'INVALID_ARGUMENT', '创作模式只接受 next 或 continue')
        }
        if (perRunTokenLimit !== undefined && !isPerRunTokenLimit(perRunTokenLimit)) {
          return errorBody(400, 'INVALID_ARGUMENT', '单次创作 Token 上限须为 4000–256000 的整数')
        }
        if (runAsync !== undefined && typeof runAsync !== 'boolean') {
          return errorBody(400, 'INVALID_ARGUMENT', 'async 须为布尔值')
        }
        const data = await withTimeout(deps.api.life.creativeRun({
          projectId: projectId?.trim(), mode, perRunTokenLimit, async: runAsync,
        }), runAsync === false ? 95_000 : timeoutMs)
        return { status: 200, body: { data } }
      }
      case PANEL_ROUTES.lifeCreativeSettings: {
        if(deps.api.creativeEnabled?.()===false)return errorBody(403,'FORBIDDEN','创作扩展已停用')
        if (deps.api.life?.creativeSettings === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '自主创作服务未装配')
        }
        const perRunTokenLimit = (request.body as Record<string, unknown> | undefined)?.['perRunTokenLimit']
        if (!isPerRunTokenLimit(perRunTokenLimit)) {
          return errorBody(400, 'INVALID_ARGUMENT', '单次创作 Token 上限须为 4000–256000 的整数')
        }
        return { status: 200, body: { data: deps.api.life.creativeSettings(perRunTokenLimit) } }
      }
      case PANEL_ROUTES.social: {
        if(!deps.api.social)return errorBody(501,'UNSUPPORTED_CAPABILITY','动态服务未启用')
        return {status:200,body:{data:await deps.api.social(request.body)},headers:{'cache-control':'no-store'}}
      }
      case PANEL_ROUTES.profileAutomation: {
        if (!deps.api.profileAutomation) return errorBody(501,'UNSUPPORTED_CAPABILITY','平台资料服务未启用')
        return {status:200,body:{data:await deps.api.profileAutomation(request.body)},headers:{'cache-control':'no-store'}}
      }
      case PANEL_ROUTES.personaAvatar: {
        const avatar = deps.api.personaAvatar
        return avatar === undefined ? errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设头像未启用')
          : { status: 200, body: { data: await avatar.read() }, headers: { 'cache-control':'private, no-store' } }
      }
      case PANEL_ROUTES.mapArt: {
        const art = typeof query.name==='string' ? await deps.api.mapArt?.(query.name) : undefined
        return art ? {status:200,body:null,raw:art,headers:{'cache-control':'private, max-age=3600'}}
          : errorBody(404,'NOT_FOUND','地图素材不可用')
      }
      case PANEL_ROUTES.personaAvatarImage: {
        const image = await deps.api.personaAvatar?.image()
        return image === undefined ? errorBody(404, 'NOT_FOUND', '该人设还没有自定义头像')
          : { status: 200, body: null, raw: image, headers: { 'cache-control': 'private, no-store' } }
      }
      case PANEL_ROUTES.personaAvatarSave: {
        if (deps.api.personaAvatar === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设头像未启用')
        const data = (request.body as { dataUrl?: unknown } | undefined)?.dataUrl
        const saved = await deps.api.personaAvatar.save(data)
        return saved.ok ? { status: 200, body: { data: saved.value } } : errorBody(400, 'INVALID_ARGUMENT', saved.reason)
      }
      case PANEL_ROUTES.personaAvatarRemove: {
        if (deps.api.personaAvatar === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '人设头像未启用')
        return { status: 200, body: { data: await deps.api.personaAvatar.remove() } }
      }
      case PANEL_ROUTES.sharingHistory: {
        if (deps.api.sharing === undefined) {
          return { status: 200, body: { data: { items: [], reason: '分享记录服务未装配' } } }
        }
        return fromResult(await withTimeout(deps.api.sharing.history(page), timeoutMs))
      }
      /*
       * 待看清单（外链接收）。
       *
       * GET 是纯读：未装配时回 **200 + 空列表 + stats 全 0 + reason**，
       * 面板照常渲染一个空角标，不会因为没装队列就报错。
       * 两个 POST 是写语义：未装配回 501（让面板知道"能力不存在"而不是"参数错"），
       * 参数非法回 400。两者已登记在 `isWritePath()` 里，所以角色与 CSRF 校验
       * 在到达这里之前就已经做完了。
       */
      case PANEL_ROUTES.sharingWatchQueue: {
        if (deps.api.sharing?.watchQueue === undefined) {
          return {
            status: 200,
            body: {
              data: {
                items: [],
                stats: { queued: 0, scheduled: 0, watching: 0, watched: 0, failed: 0 },
                reason: '待看清单服务未装配',
              },
            },
          }
        }
        return { status: 200, body: { data: await withTimeout(deps.api.sharing.watchQueue(), timeoutMs) } }
      }
      case PANEL_ROUTES.sharingWatchQueueAdd: {
        if (deps.api.sharing?.watchQueueAdd === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '待看清单服务未装配')
        }
        const raw = request.body
        if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
          return errorBody(400, 'INVALID_ARGUMENT', '请求体须为 JSON 对象')
        }
        const fields = (raw ?? {}) as Record<string, unknown>
        if(fields['nextId']!==undefined){
          const nextId=fields['nextId']
          if(Object.keys(fields).length!==1||typeof nextId!=='string'||!/^[a-zA-Z0-9_-]{1,96}$/u.test(nextId))
            return errorBody(400,'INVALID_ARGUMENT','请检查待看编号')
          return fromResult(await withTimeout(deps.api.sharing.watchQueueAdd({nextId}),timeoutMs))
        }
        if (fields['retryId'] !== undefined) {
          const retryId = fields['retryId']
          if (Object.keys(fields).length !== 1 || typeof retryId !== 'string' || !/^[a-zA-Z0-9_-]{1,96}$/u.test(retryId)) {
            return errorBody(400, 'INVALID_ARGUMENT', '请指定一个要重试的待看项')
          }
          return fromResult(await withTimeout(deps.api.sharing.watchQueueAdd({ retryId }), timeoutMs))
        }
        const text = fields['text']
        const url = fields['url']
        const note = fields['note']
        if (text !== undefined && typeof text !== 'string') return errorBody(400, 'INVALID_ARGUMENT', 'text 须为字符串')
        if (url !== undefined && typeof url !== 'string') return errorBody(400, 'INVALID_ARGUMENT', 'url 须为字符串')
        if (note !== undefined && typeof note !== 'string') return errorBody(400, 'INVALID_ARGUMENT', 'note 须为字符串')
        const trimmedText = typeof text === 'string' ? text.trim() : ''
        const trimmedUrl = typeof url === 'string' ? url.trim() : ''
        const trimmedNote = typeof note === 'string' ? note.trim() : ''
        if (trimmedText === '' && trimmedUrl === '') {
          return errorBody(400, 'INVALID_ARGUMENT', 'text 与 url 至少需要一个')
        }
        if (trimmedText.length > 2_000) {
          return errorBody(400, 'INVALID_ARGUMENT', 'text 长度不能超过 2000 字符')
        }
        if (trimmedUrl.length > 2_048) {
          return errorBody(400, 'INVALID_ARGUMENT', 'url 长度不能超过 2048 字符')
        }
        if (trimmedNote.length > 300) {
          return errorBody(400, 'INVALID_ARGUMENT', 'note 长度不能超过 300 字符')
        }
        const input: WatchQueueAddInput = {
          ...(trimmedText === '' ? {} : { text: trimmedText }),
          ...(trimmedUrl === '' ? {} : { url: trimmedUrl }),
          ...(trimmedNote === '' ? {} : { note: trimmedNote }),
        }
        return fromResult(await withTimeout(deps.api.sharing.watchQueueAdd(input), timeoutMs))
      }
      case PANEL_ROUTES.sharingWatchQueueRemove: {
        if (deps.api.sharing?.watchQueueRemove === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '待看清单服务未装配')
        }
        const raw = request.body
        if (raw === undefined || raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
          return errorBody(400, 'INVALID_ARGUMENT', '请求体须为 JSON 对象')
        }
        const queueId = (raw as Record<string, unknown>)['queueId']
        if (typeof queueId !== 'string' || queueId.trim() === '') {
          return errorBody(400, 'INVALID_ARGUMENT', 'queueId 须为非空字符串')
        }
        return fromResult(
          await withTimeout(deps.api.sharing.watchQueueRemove({ queueId: queueId.trim() }), timeoutMs),
        )
      }
      case PANEL_ROUTES.runtimeState: {
        if (deps.api.observability === undefined) {
          return { status: 200, body: { data: { faults: [], dayRuns: [], reason: '运行态端口未装配' } } }
        }
        return { status: 200, body: { data: deps.api.observability.snapshot() } }
      }
      case PANEL_ROUTES.tick: {
        // 手动触发一次主动 tick（**写语义**：会推进世界时钟、写活动与事实）
        if (deps.api.observability === undefined) {
          return { status: 200, body: { data: { deliveries: 0, held: 0, faults: [], reason: '运行态端口未装配' } } }
        }
        try {
          // 请求体（可选）：`{ nowMs?: string | number, dryRun?: boolean }`
          // `dryRun=true` 用于**人工时间旅行**：跑一遍并把引擎状态回滚，不落库、不改真实数据。
          const rawBody = request.body as { nowMs?: unknown; dryRun?: unknown } | undefined
          const nowMsValue =
            typeof rawBody?.nowMs === 'number'
              ? rawBody.nowMs
              : typeof rawBody?.nowMs === 'string'
                ? Date.parse(rawBody.nowMs)
                : undefined
          if (nowMsValue !== undefined && !Number.isFinite(nowMsValue)) {
            return errorBody(400, 'INVALID_ARGUMENT', 'nowMs 需为毫秒数或可解析的 ISO 时间')
          }
          const options =
            nowMsValue === undefined && rawBody?.dryRun === undefined
              ? undefined
              : { ...(nowMsValue === undefined ? {} : { nowMs: nowMsValue }), ...(rawBody?.dryRun === true ? { dryRun: true } : {}) }
          return { status: 200, body: { data: await withTimeout(deps.api.observability.tick(options), timeoutMs) } }
        } catch (error) {
          deps.onError?.(error, request)
          return errorBody(500, 'INTERNAL', 'tick 执行失败（详见宿主日志）')
        }
      }
      case PANEL_ROUTES.inboundTest: {
        // 入站注入（m28）：走**与真实入站完全相同**的路径（ingest → recentMemories → composeReply → send），
        // 只是把触发源从"SnowLuma 推事件"换成"HTTP 调用"。
        // 存在的理由：bot 不能给自己发 QQ 消息，没人发消息时这条链路**永远无法验证**。
        //
        // P0-A 02.7：这是**测试设施**，默认关闭。关闭时返回 404（而非 403）——
        // 403 等于告诉探测者"这个端点存在但你没权限"，404 不给信号。
        // 打开方式：DSH_COMPANION_ENABLE_INBOUND_TEST=1。
        if (!isTestEndpointEnabled()) {
          return errorBody(404, 'NOT_FOUND', '未找到')
        }
        if (deps.api.inboundTest === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '入站注入端口未装配（需要 outbound transport）')
        }
        const body = request.body as
          | {
              text?: unknown
              senderId?: unknown
              conversation?: unknown
              atMe?: unknown
              simulate?: unknown
            }
          | undefined
        if (typeof body?.text !== 'string' || body.text.trim() === '') {
          return errorBody(400, 'INVALID_ARGUMENT', 'text 必须是非空字符串')
        }
        const simulate = (body.simulate ?? {}) as {
          placeName?: unknown
          activityTitle?: unknown
          activityState?: unknown
          energy?: unknown
          localHour?: unknown
        }
        try {
          const result = await withTimeout(
            deps.api.inboundTest({
              text: body.text,
              ...(typeof body.senderId === 'string' ? { senderId: body.senderId } : {}),
              ...(typeof body.conversation === 'string' ? { conversation: body.conversation } : {}),
              ...(typeof (body as { eventId?: unknown }).eventId === 'string'
                ? { eventId: (body as { eventId: string }).eventId }
                : {}),
              ...(body.atMe === true ? { atMe: true } : {}),
              ...(body.simulate === undefined
                ? {}
                : {
                    simulate: {
                      ...(typeof simulate.placeName === 'string' ? { placeName: simulate.placeName } : {}),
                      ...(typeof simulate.activityTitle === 'string' ? { activityTitle: simulate.activityTitle } : {}),
                      ...(typeof simulate.activityState === 'string' ? { activityState: simulate.activityState } : {}),
                      ...(typeof simulate.energy === 'number' ? { energy: simulate.energy } : {}),
                      ...(typeof simulate.localHour === 'number' ? { localHour: simulate.localHour } : {}),
                    },
                  }),
            }),
            timeoutMs,
          )
          return { status: 200, body: { data: result } }
        } catch (error) {
          deps.onError?.(error, request)
          return errorBody(500, 'INTERNAL', '入站注入失败（详见宿主日志）')
        }
      }
      case PANEL_ROUTES.providersHealth: {
        if (deps.api.providers === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', 'Provider 健康查询未装配')
        return fromResult(await withTimeout(deps.api.providers.health(), timeoutMs))
      }
      case PANEL_ROUTES.appearanceGet:
      case PANEL_ROUTES.appearanceSave:
      case PANEL_ROUTES.appearanceUpload:
      case PANEL_ROUTES.appearanceClearBackground: {
        // **两套注入 API 不是一回事**（2026-11-07 踩到）：
        //   · `setPanelApi()` → `PanelApi`，字段在这里（`deps.api.appearance`）
        //   · `installConfiguredPanelRoutes(ctx, options)` → `PanelRouteDeps`，是另一层
        // 先读 `PanelRouteDeps`（调用方显式给的最优先），没有再看 `PanelApi`（组合根统一注入的）。
        // 之前只读 `deps.appearance`，于是装配侧在 `setPanelApi` 里注入了、路由照样回 501。
        const store = deps.appearance ?? deps.api.appearance
        if (store === undefined) {
          // 501 而不是 404：让面板能区分"没实现"与"路径写错了"
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '外观存储未装配（装配侧未注入 appearance 端口）')
        }
        try {
          if (request.path === PANEL_ROUTES.appearanceGet) {
            const result = await store.read()
            return { status: 200, body: { data: result.state, fellBack: result.fellBack, ...(result.reason === undefined ? {} : { reason: result.reason }) } }
          }
          if (request.path === PANEL_ROUTES.appearanceClearBackground) {
            return { status: 200, body: { data: await store.clearBackground() } }
          }
          if (request.path === PANEL_ROUTES.appearanceUpload) {
            // 用 JSON + base64 上传：不引入 multipart 解析依赖，前端拿文件后自己编码
            const payload = (request.body ?? {}) as { dataBase64?: unknown }
            if (typeof payload.dataBase64 !== 'string' || payload.dataBase64.length === 0) {
              return errorBody(400, 'INVALID_ARGUMENT', '缺少 dataBase64')
            }
            const bytes = Buffer.from(payload.dataBase64.replace(/^data:[^;]+;base64,/, ''), 'base64')
            const saved = await store.saveBackground(new Uint8Array(bytes))
            return { status: 200, body: { data: { state: saved.state, file: saved.file, mime: saved.mime } } }
          }
          return { status: 200, body: { data: await store.save(request.body ?? {}) } }
        } catch (error) {
          // 校验失败（SVG/超大/坏格式）要给出**可读原因**，否则用户不知道为什么被拒
          const message = error instanceof Error ? error.message : '外观保存失败'
          return errorBody(400, 'INVALID_ARGUMENT', message)
        }
      }
      case PANEL_ROUTES.providersConflicts: {
        if (deps.api.providers === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', 'Provider 冲突查询未装配')
        return { status: 200, body: { data: deps.api.providers.conflicts() } }
      }
      case PANEL_ROUTES.modelsGet: {
        // 面板需要能区分"没配置"与"配置为空对象"：返回 `{configured:false, reason}` 而不是 `{}`
        if (deps.api.models === undefined) {
          return { status: 200, body: { data: { configured: false, reason: '模型配置服务未装配' } } }
        }
        const stored = modelRoutesForPanel(deps.api.models.read())
        const isEmpty = Object.keys(stored).length === 0
        return {
          status: 200,
          body: {
            data: isEmpty
              ? { configured: false, reason: '还没有保存过模型配置（面板里的设置尚未提交）' }
              : { configured: true, ...stored },
          },
        }
      }
      case PANEL_ROUTES.modelsCatalog: {
        // 只读目录：**不含凭据**，也不写任何状态，所以不要求 CSRF。
        // 宿主没有 llm 服务时回 200 + reason（面板据此退回手填），不回 501 ——
        // 面板要能区分"没这个能力"和"这个能力查不到东西"。
        if (deps.api.models?.catalog === undefined) {
          return {
            status: 200,
            body: { data: { providers: [], source: 'none', reason: '宿主未提供 llm 服务，无法列出服务商目录；请手填 ID。' } },
          }
        }
        return fromResult(await withTimeout(deps.api.models.catalog(), timeoutMs).then((value) => ({ ok: true as const, value })))
      }
      case PANEL_ROUTES.modelsCustomProbe: {
        if (deps.api.models?.probeCustom === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '模型配置服务未装配')
        }
        const body = request.body as { readonly baseUrl?: unknown; readonly apiKey?: unknown; readonly task?: unknown } | undefined
        if (body === null || typeof body !== 'object' || Array.isArray(body) ||
          typeof body.baseUrl !== 'string' || (body.apiKey !== undefined && typeof body.apiKey !== 'string')) {
          return errorBody(400, 'INVALID_ARGUMENT', '请提交端点地址和可选密钥')
        }
        const apiKey = body.apiKey ?? savedCustomModelKey(deps.api.models.read(), body.task, body.baseUrl)
        try {
          const value = await withTimeout(deps.api.models.probeCustom({ baseUrl: body.baseUrl, apiKey }), timeoutMs)
          const secret = apiKey?.trim() ?? ''
          const reason = value.reason === undefined ? undefined
            : redactText(secret === '' ? value.reason : value.reason.replaceAll(secret, '[已隐藏]'))
          const models = value.models?.filter((model) => secret === '' || !model.includes(secret))
          return { status: 200, body: { data: { ok: value.ok, models, reason } } }
        } catch (error) {
          if (error instanceof Error && error.message === 'PANEL_TIMEOUT') throw error
          return errorBody(502, 'MODEL_PROBE_FAILED', '模型探测失败，未收到有效的端点响应')
        }
      }
      /*
       * 向量检索配置（2026-11-09）。
       *
       * 三个端点：读、写、探活。向量端点不含密钥，探活继续使用 GET + query。
       */
      case PANEL_ROUTES.vectorGet: {
        if (deps.api.vector === undefined) {
          return { status: 200, body: { data: { enabled: false, reason: '向量服务未装配' } } }
        }
        return { status: 200, body: { data: deps.api.vector.read() } }
      }
      case PANEL_ROUTES.vectorSave:
        if (deps.api.vector === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '向量服务未装配')
        return { status: 200, body: { data: deps.api.vector.write(request.body) } }
      case PANEL_ROUTES.vectorProbe: {
        if (deps.api.vector?.probe === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '向量服务未装配')
        }
        const baseUrl = query['baseUrl'] ?? undefined
        const model = query['model'] ?? undefined
        return fromResult(
          await withTimeout(
            deps.api.vector.probe({
              ...(baseUrl === undefined ? {} : { baseUrl }),
              ...(model === undefined ? {} : { model }),
            }),
            timeoutMs,
          ).then((value) => ({ ok: true as const, value })),
        )
      }
      /*
       * 网页搜索配置（2026-11-09）。
       *
       * 三个端点：读、写、探活。探活用 POST —— 因为要拿面板上刚改还没保存的
       * 配置去试（切了渠道、填了 key，用户想在保存前先验一下）。
       * 它**不写任何持久状态**，所以进 `POST_READ_PATHS` 免 CSRF。
       */
      case PANEL_ROUTES.searchGet: {
        if (deps.api.search === undefined) {
          return { status: 200, body: { data: { enabled: false, reason: '搜索服务未装配' } } }
        }
        return { status: 200, body: { data: deps.api.search.read() } }
      }
      case PANEL_ROUTES.searchSave:
        if (deps.api.search === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '搜索服务未装配')
        try {
          return { status: 200, body: { data: deps.api.search.write(request.body) } }
        } catch (error) {
          return errorBody(400, 'INVALID_ARGUMENT', error instanceof Error ? error.message : '网络设置无效')
        }
      case PANEL_ROUTES.searchProbe: {
        if (deps.api.search?.probe === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '搜索服务未装配')
        }
        return fromResult(
          await withTimeout(deps.api.search.probe(request.body), Math.max(timeoutMs, 20_000)).then((value) => ({
            ok: true as const,
            value,
          })),
        )
      }
      /*
       * 日记（2026-11-09）。
       *
       * `list` / `read` 都是读；`generate` 是写（会落 txt），走 POST + CSRF。
       */
      case PANEL_ROUTES.diaryList: {
        if (deps.api.diary === undefined) {
          return { status: 200, body: { data: { root: '', startedAt: '', dates: [], entries: {}, reason: '日记服务未装配' } } }
        }
        return fromResult(await withTimeout(deps.api.diary.list(), timeoutMs).then((value) => ({ ok: true as const, value })))
      }
      case PANEL_ROUTES.diaryRead: {
        if (deps.api.diary === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日记服务未装配')
        const date = query['date'] ?? ''
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return errorBody(400, 'INVALID_ARGUMENT', 'date 要写成 YYYY-MM-DD')
        return fromResult(
          await withTimeout(deps.api.diary.read({ date }), timeoutMs).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.diaryGenerate: {
        if (deps.api.diary === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '日记服务未装配')
        const body = (request.body ?? {}) as Record<string, unknown>
        const date = typeof body['date'] === 'string' ? body['date'] : undefined
        /*
         * 写日记要调一次模型，可能几十秒 —— 用 90 秒而不是默认 5 秒。
         * 不放宽的话用户点「写今天」会看到超时，而实际上再等十几秒就成了。
         */
        return fromResult(
          await withTimeout(
            deps.api.diary.generate(date === undefined ? {} : { date }),
            90_000,
          ).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.modelsSave:
        if (deps.api.models === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '模型配置服务未装配')
        try {
          const next = preparePanelModelRoutes(request.body, deps.api.models.read())
          return { status: 200, body: { data: modelRoutesForPanel(deps.api.models.write(next)) } }
        } catch (error) {
          if (error instanceof Error && /配置|模型|服务商|功能|字段/u.test(error.message)) {
            return errorBody(400, 'INVALID_ARGUMENT', '模型配置无效，请检查主模型、备用模型及自定义端点字段。')
          }
          throw error
        }
      /*
       * 人设切换（2026-11-09）。
       *
       * 三个端点：盘点（GET）、导出（POST，落盘）、初始化（POST，清记忆）。
       * 导出与初始化都是写操作 —— 必须走 CSRF。
       */
      case PANEL_ROUTES.switchInventory: {
        if (deps.api.personaSwitch === undefined) {
          return { status: 200, body: { data: { personaId: '', worldId: '', memoryCount: 0, diaryCount: 0, hasLifeSnapshot: false, worthAsking: false } } }
        }
        return fromResult(
          await withTimeout(deps.api.personaSwitch.inventory(), timeoutMs).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.switchExport: {
        if (deps.api.personaSwitch?.exportData === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '导出服务未装配')
        }
        /* 导出可能写几十个文件，给 30 秒 */
        return fromResult(
          await withTimeout(deps.api.personaSwitch.exportData(), 30_000).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.switchReset: {
        if (deps.api.personaSwitch?.resetData === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '初始化服务未装配')
        }
        return fromResult(
          await withTimeout(deps.api.personaSwitch.resetData(), 30_000).then((value) => ({ ok: true as const, value })),
        )
      }
      /*
       * 人物关系（2026-11-09）。
       */
      case PANEL_ROUTES.relationList: {
        if (deps.api.relation === undefined) {
          return { status: 200, body: { data: { owner: undefined, items: [] } } }
        }
        return fromResult(
          await withTimeout(deps.api.relation.list(), timeoutMs).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.relationSetTier: {
        if (deps.api.relation === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '关系服务未装配')
        const body = (request.body ?? {}) as Record<string, unknown>
        const contactId = typeof body['contactId'] === 'string' ? body['contactId'] : ''
        const tier = typeof body['tier'] === 'string' ? body['tier'] : ''
        if (contactId === '' || tier === '') return errorBody(400, 'INVALID_ARGUMENT', '缺少 contactId 或 tier')
        return fromResult(
          await withTimeout(deps.api.relation.setTier({ contactId, tier }), timeoutMs).then((value) => ({
            ok: true as const,
            value,
          })),
        )
      }
      case PANEL_ROUTES.relationAdjust: {
        if (deps.api.relation === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '关系服务未装配')
        const body = (request.body ?? {}) as Record<string, unknown>
        const contactId = typeof body['contactId'] === 'string' ? body['contactId'] : ''
        const delta = typeof body['delta'] === 'number' ? body['delta'] : Number.NaN
        if (contactId === '' || !Number.isFinite(delta)) return errorBody(400, 'INVALID_ARGUMENT', '缺少 contactId 或 delta')
        return fromResult(
          await withTimeout(
            deps.api.relation.adjustFavor({
              contactId,
              delta,
              ...(typeof body['reason'] === 'string' ? { reason: body['reason'] } : {}),
            }),
            timeoutMs,
          ).then((value) => ({ ok: true as const, value })),
        )
      }
      /*
       * 梗百科（2026-11-09）。
       */
      case PANEL_ROUTES.memeLookup: {
        if (deps.api.memeLookup === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '梗百科未装配')
        const term = request.query?.['term'] ?? ''
        if (term.trim().length === 0) return errorBody(400, 'INVALID_ARGUMENT', '缺少 term')
        /* 查词要联网，给 25 秒 */
        return fromResult(
          await withTimeout(deps.api.memeLookup(term.trim()), 25_000).then((value) => ({ ok: true as const, value })),
        )
      }
      /*
       * 表情包（2026-11-09）。
       */
      case PANEL_ROUTES.stickersUpload: {
      if (deps.api.stickers === undefined) {
        return errorBody(501, 'UNSUPPORTED_CAPABILITY', '表情包未装配')
      }
      const body = (request.body ?? {}) as Record<string, unknown>
      const emotion = typeof body['emotion'] === 'string' ? body['emotion'] : 'happy'
      const dataBase64 = typeof body['dataBase64'] === 'string' ? body['dataBase64'] : ''
      if (dataBase64.length === 0) {
        return errorBody(400, 'INVALID_ARGUMENT', 'dataBase64 不能为空')
      }
      const result = deps.api.stickers.upload({
        emotion,
        dataBase64,
        ...(typeof body['ext'] === 'string' ? { ext: body['ext'] } : {}),
        ...(Array.isArray(body['tags'])
          ? { tags: (body['tags'] as unknown[]).filter((tag): tag is string => typeof tag === 'string') }
          : {}),
        ...(typeof body['note'] === 'string' ? { note: body['note'] } : {}),
      })
      return { status: result.ok ? 200 : 400, body: { data: result } }
    }

    case PANEL_ROUTES.stickersPick: {
      if (deps.api.stickers === undefined) return { status: 200, body: { data: { ok: false, reason: '未装配' } } }
      const target = (request.query ?? {})['emotion']
      return { status: 200, body: { data: deps.api.stickers.pick(target) } }
    }

    case PANEL_ROUTES.stickersSend: {
      if (deps.api.stickers === undefined) {
        return errorBody(501, 'UNSUPPORTED_CAPABILITY', '表情包未装配')
      }
      const body = (request.body ?? {}) as Record<string, unknown>
      const emotion = typeof body['emotion'] === 'string' ? body['emotion'] : 'happy'
      return { status: 200, body: { data: await deps.api.stickers.send({ emotion }) } }
    }

    case PANEL_ROUTES.stickersRead: {
      if (deps.api.stickers === undefined) return { status: 200, body: { data: { ok: false, reason: '未装配' } } }
      const stickerId = (request.query ?? {})['stickerId'] ?? ''
      if (stickerId === '') return errorBody(400, 'INVALID_ARGUMENT', 'stickerId 不能为空')
      return { status: 200, body: { data: deps.api.stickers.read({ stickerId }) } }
    }

    case PANEL_ROUTES.stickersList: {
        if (deps.api.stickers === undefined) {
          return { status: 200, body: { data: { total: 0, byEmotion: {}, byAddedBy: {}, items: [] } } }
        }
        return fromResult(
          await withTimeout(deps.api.stickers.list(), timeoutMs).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.stickersRemove: {
        if (deps.api.stickers === undefined) return errorBody(501, 'UNSUPPORTED_CAPABILITY', '表情包服务未装配')
        const body = (request.body ?? {}) as Record<string, unknown>
        const stickerId = typeof body['stickerId'] === 'string' ? body['stickerId'] : ''
        if (!/^s-[0-9a-f]{8}$/.test(stickerId)) return errorBody(400, 'INVALID_ARGUMENT', 'stickerId 格式不对')
        return fromResult(
          await withTimeout(deps.api.stickers.remove({ stickerId }), timeoutMs).then((value) => ({ ok: true as const, value })),
        )
      }
      case PANEL_ROUTES.storagePolicyGet: {
        if (deps.api.storagePolicy === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '存储策略与配额服务未装配')
        }
        return { status: 200, body: { data: deps.api.storagePolicy.read() } }
      }
      case PANEL_ROUTES.storagePolicySave: {
        if (deps.api.storagePolicy === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '存储策略与配额服务未装配')
        }
        const patch = (request.body ?? {}) as Record<string, unknown>
        const saved = deps.api.storagePolicy.save(patch)
        if (!saved.ok) return errorBody(400, 'INVALID_ARGUMENT', saved.reason)
        return { status: 200, body: { data: { policy: saved.policy, usage: saved.usage } } }
      }
      case PANEL_ROUTES.workspaceFiles: {
        if (deps.api.workspaceFs === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '工作区文件服务未装配')
        }
        const root = query['root'] === 'work' ? 'work' : 'download'
        const dir = typeof query['dir'] === 'string' ? query['dir'] : ''
        const rawLimit = Number(query['limit'] ?? '100')
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 100
        const listed = deps.api.workspaceFs.list({ root, dir, limit })
        if (!listed.ok) return errorBody(400, 'INVALID_ARGUMENT', listed.reason)
        return { status: 200, body: { data: { root, dir, entries: listed.entries } } }
      }
      case PANEL_ROUTES.workspaceOverview: {
        if (deps.api.workspaceFs === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '工作区文件服务未装配')
        }
        const root = query['root'] ?? 'all'
        if (root !== 'all' && root !== 'work' && root !== 'download') {
          return errorBody(400, 'INVALID_ARGUMENT', '请提供有效的 root（all/download/work）')
        }
        const category = WORKSPACE_FILE_CATEGORIES.find(({ id }) => id === query['category'])?.id
        if (category === undefined && query['category'] !== undefined && query['category'] !== '') {
          return errorBody(400, 'INVALID_ARGUMENT', '未知文件类别')
        }
        const q = query['q']
        const limit = readClampedQueryNumber(query['limit'], 1, 500)
        const data = deps.api.workspaceFs.overview({
          root,
          ...(category === undefined ? {} : { category }),
          ...(q === undefined ? {} : { q }),
          ...(limit === undefined ? {} : { limit }),
        })
        return { status: 200, body: { data } }
      }
      case PANEL_ROUTES.workspaceRaw: {
        if (request.channel !== 'http') return errorBody(405, 'METHOD_NOT_ALLOWED', '文件流仅支持 HTTP')
        if (deps.api.workspaceFs === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '工作区文件服务未装配')
        }
        const root = query['root']
        const path = query['path']
        if ((root !== 'download' && root !== 'work') || path === undefined || path.trim() === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '请提供有效的 root（download/work）和 path')
        }
        const opened = await deps.api.workspaceFs.openFile({ root, relativePath: path })
        if (!opened.ok) return errorBody(400, 'INVALID_ARGUMENT', opened.reason)
        return rawWorkspaceResponse(opened, request.headers['range'], query['download'] === '1')
      }
      case PANEL_ROUTES.workspaceRead: {
        if (deps.api.workspaceFs === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '工作区文件服务未装配')
        }
        const root = query['root']
        const path = query['path']
        if ((root !== 'download' && root !== 'work') || path === undefined || path.trim() === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '请提供有效的 root（download/work）和 path')
        }
        const result = await deps.api.workspaceFs.read({ root, relativePath: path })
        if (!result.ok) return errorBody(400, 'INVALID_ARGUMENT', result.reason)
        return { status: 200, headers: { 'cache-control': 'no-store' }, body: { data: { root, path, ...result } } }
      }
      case PANEL_ROUTES.workspaceRemove: {
        if (deps.api.workspaceFs === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '工作区文件服务未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const root = body['root'] === 'work' ? 'work' : body['root'] === 'download' ? 'download' : undefined
        const relativePath = typeof body['relativePath'] === 'string' ? body['relativePath'].trim() : ''
        if (root === undefined || relativePath === '') {
          return errorBody(400, 'INVALID_ARGUMENT', '请提供有效的 root（download/work）和 relativePath')
        }
        const removed = deps.api.workspaceFs.remove({
          root,
          relativePath,
          ...(typeof body['reason'] === 'string' && body['reason'].trim() !== '' ? { reason: body['reason'].trim() } : {}),
        })
        if (!removed.ok) return errorBody(400, 'INVALID_ARGUMENT', removed.reason)
        return { status: 200, body: { data: removed } }
      }
      case PANEL_ROUTES.workspaceAudit: {
        if (deps.api.workspaceFs === undefined) {
          return { status: 200, body: { data: { entries: [] } } }
        }
        const rawLimit = Number(query['limit'] ?? '40')
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 40
        return { status: 200, body: { data: { entries: deps.api.workspaceFs.audit(limit) } } }
      }
      case PANEL_ROUTES.stickersNativeList: {
        if (deps.api.nativeStickers === undefined) {
          return { status: 200, body: { data: { stats: { logicalCount: 0, qqSynced: 0, qqPending: 0, wechatSynced: 0, wechatPending: 0 }, items: [] } } }
        }
        const platform = query['platform'] === 'qq' || query['platform'] === 'wechat' ? query['platform'] : undefined
        const rawLimit = Number(query['limit'] ?? '200')
        const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(500, Math.floor(rawLimit)) : 200
        const data = await withTimeout(
          deps.api.nativeStickers.list({ ...(platform === undefined ? {} : { platform }), limit }),
          timeoutMs,
        )
        return { status: 200, body: { data } }
      }
      case PANEL_ROUTES.stickersNativeSync: {
        if (deps.api.nativeStickers === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '原生表情双端同步未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const rawPlatform = typeof body['platform'] === 'string' ? body['platform'] : 'all'
        if (rawPlatform !== 'all' && rawPlatform !== 'qq' && rawPlatform !== 'wechat') {
          return errorBody(400, 'INVALID_ARGUMENT', 'platform 只能是 qq / wechat / all')
        }
        const synced = await withTimeout(deps.api.nativeStickers.sync({ platform: rawPlatform }), 60_000)
        return { status: 200, body: { data: synced } }
      }
      case PANEL_ROUTES.stickersNativeUpload: {
        if (deps.api.nativeStickers === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '原生表情上传未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const dataBase64 = typeof body['dataBase64'] === 'string' ? body['dataBase64'].trim() : ''
        if (dataBase64 === '') return errorBody(400, 'INVALID_ARGUMENT', 'dataBase64 不能为空')
        const result = await withTimeout(
          deps.api.nativeStickers.upload({
            dataBase64,
            ...(typeof body['fileName'] === 'string' ? { fileName: body['fileName'] } : {}),
            ...(typeof body['hintText'] === 'string' ? { hintText: body['hintText'] } : {}),
            ...(body['purpose'] === 'share_asset' ? { purpose: 'share_asset' } : { purpose: 'sticker_import' }),
          }),
          45_000,
        )
        return { status: result.ok ? 200 : 400, body: { data: result } }
      }
      case PANEL_ROUTES.stickersNativeAcquire: {
        if (deps.api.nativeStickers === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '原生表情 URL 采集未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const url = typeof body['url'] === 'string' ? body['url'].trim() : ''
        if (url === '') return errorBody(400, 'INVALID_ARGUMENT', 'url 不能为空')
        const result = await withTimeout(
          deps.api.nativeStickers.acquire({
            url,
            ...(typeof body['hintText'] === 'string' ? { hintText: body['hintText'] } : {}),
            ...(body['purpose'] === 'share_asset' ? { purpose: 'share_asset' } : { purpose: 'sticker_import' }),
          }),
          45_000,
        )
        return { status: result.ok ? 200 : 400, body: { data: result } }
      }
      case PANEL_ROUTES.stickersNativeRemove: {
        if (deps.api.nativeStickers === undefined) {
          return errorBody(501, 'UNSUPPORTED_CAPABILITY', '原生表情删除未装配')
        }
        const body = (request.body ?? {}) as Record<string, unknown>
        const logicalId = typeof body['logicalId'] === 'string' ? body['logicalId'].trim() : ''
        if (logicalId === '') return errorBody(400, 'INVALID_ARGUMENT', 'logicalId 不能为空')
        const removed = await withTimeout(
          deps.api.nativeStickers.remove({ logicalId, removeRemote: body['removeRemote'] === true }),
          20_000,
        )
        return { status: removed.ok ? 200 : 400, body: { data: removed } }
      }
      default:
        return errorBody(404, 'NOT_FOUND', '未知面板端点')
    }
  } catch (error) {
    deps.onError?.(error, request)
    if (error instanceof OwnerBindingError) return errorBody(400, 'INVALID_ARGUMENT', error.message)
    if (error instanceof PluginCatalogError) {
      const status = error.code === 'INVALID_ARGUMENT' ? 400 : error.code === 'NOT_FOUND' ? 404 : 502
      return errorBody(status, error.code, error.message)
    }
    if (error instanceof Error && error.message === 'PANEL_TIMEOUT') {
      return errorBody(504, 'TIMEOUT', '服务层响应超时')
    }
    // **绝不**回原文：只给通用说明，细节进 onError（审计侧）。
    return errorBody(500, 'BACKEND_ERROR', '面板接口内部错误')
  }
}

function parseWorkspaceRange(value: string, bytes: number): { start: number; end: number } | undefined {
  const match = /^bytes=(\d*)-(\d*)$/iu.exec(value.trim())
  if (match === null || bytes === 0) return undefined
  const [, first, last] = match
  if (first === '') {
    const length = Number(last)
    if (!Number.isSafeInteger(length) || length <= 0) return undefined
    return { start: Math.max(0, bytes - length), end: bytes - 1 }
  }
  const start = Number(first)
  const end = last === '' ? bytes - 1 : Number(last)
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= bytes || start > end) return undefined
  return { start, end: Math.min(end, bytes - 1) }
}

const ACTIVE_WORKSPACE_EXTENSIONS = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml', '.js', '.mjs'])

async function rawWorkspaceResponse(
  opened: Extract<WorkspaceOpenFileResult, { ok: true }>,
  rangeHeader: string | undefined,
  download: boolean,
): Promise<PanelResponse> {
  const { file, bytes, name } = opened
  let streaming = false
  try {
    const range = rangeHeader === undefined ? undefined : parseWorkspaceRange(rangeHeader, bytes)
    if (rangeHeader !== undefined && range === undefined) {
      return { ...errorBody(416, 'RANGE_NOT_SATISFIABLE', '请求的字节范围无效'),
        headers: { 'accept-ranges': 'bytes', 'content-range': 'bytes */' + bytes } }
    }
    const extension = extname(name).toLowerCase()
    const active = ACTIVE_WORKSPACE_EXTENSIONS.has(extension)
    const mimeType = active ? BINARY_MIME : workspaceFileType(extension).mimeType
    const headers: Record<string, string> = {
      'accept-ranges': 'bytes',
      'content-type': mimeType,
      'content-length': String(range === undefined ? bytes : range.end - range.start + 1),
    }
    if (download || active) {
      const encoded = encodeURIComponent(name.replace(/\p{Surrogate}/gu, '\uFFFD')).replace(/[!'()*]/gu, (char) =>
        '%' + char.charCodeAt(0).toString(16).toUpperCase())
      headers['content-disposition'] = "attachment; filename*=UTF-8''" + encoded
    }
    if (bytes === 0) return { status: 200, body: null, headers, raw: { bytes: new Uint8Array(), mime: mimeType } }
    if (range !== undefined) headers['content-range'] = 'bytes ' + range.start + '-' + range.end + '/' + bytes
    const stream = file.createReadStream(range ?? { start: 0, end: bytes - 1 })
    streaming = true
    return { status: range === undefined ? 200 : 206, body: null, headers, stream }
  } finally {
    if (!streaming) await file.close()
  }
}

/** 解析 cookie 头里的某个键。 */
function cookieValue(header: string | undefined, key: string): string | undefined {
  if (header === undefined) return undefined
  for (const part of header.split(';')) {
    const [name, ...rest] = part.trim().split('=')
    if (name === key) return rest.join('=') || undefined
  }
  return undefined
}

/** 会话来源（进日志与能力表说明）。 */
export type PanelSessionSource = 'host-verified' | 'session-cookie' | 'auth-cookie-degraded' | 'none'

/** 会话识别结果。 */
export interface PanelSession {
  readonly sessionId?: string
  readonly source: PanelSessionSource
}

/**
 * 识别面板会话（**唯一入口**，三条来源按优先级）。
 *
 * 为什么需要三条：NAS 上宿主的会话 cookie 名是动态的 `dsh-auth-<hash>`、值是 `v1.<payload>.<sig>`，
 * 且宿主把**验签**封在 `BrowserAuth` 里（`dsh-client-connection`）。我们的 HTTP 适配器拿不到
 * 那个 secret，所以：
 * 1. `hostVerified`（由装配侧用 `connection.requestRejection()` 判定）→ **最可信**；
 * 2. 面板自己的 `dsh_panel_session` cookie（IPC/测试/旧客户端）；
 * 3. **降级**：`dsh-auth-*` cookie 且值形如 `v1.`/`v2.` → 视为已认证。
 *
 * 第 3 条**没有验签**，只在"同源 + 单用户"前提下成立：能看到宿主静态资源就说明会话有效。
 * 能力表与日志必须标注（见 `onSessionDegraded`）。
 */
export function resolvePanelSession(input: {
  readonly headers: Readonly<Record<string, string | undefined>>
  readonly hostVerified?: boolean
  readonly origin?: string
}): PanelSession {
  if (input.hostVerified === true) return { sessionId: 'host:verified', source: 'host-verified' }

  // ── P0-A 02.2：降级分支默认可用，但可以**整体关掉** ─────────────────────────
  //
  // 下面两条降级都**不验签**：
  //   · `dsh_panel_session`：任意非空字符串都当成会话；
  //   · `dsh-auth-*`：只按正则校验形状（`v1.x.y`），不校验签名。
  // 它们的作用是"没有宿主验签 API 时也能用面板"，代价是**构造 cookie 即可冒充**。
  //
  // 角色侧我已经把降级会话压到 `guest`（P0-A 02.1），所以现在伪造 cookie 只能读到
  // 那些对 guest 开放的数据；但"能进到分发器"本身仍然不是零风险（将来若有 guest 可读的
  // 敏感端点，漏洞就会重新打开）。
  //
  // 所以给一条**硬开关**：`DSH_COMPANION_STRICT_SESSION=1` 时，**只认宿主验签**，
  // 两条降级直接跳过（返回 `none` → 401）。需要更严格鉴权时它会立即生效，
  // 不需要时保持现状（单机可用优先）。
  const strict = (process.env.DSH_COMPANION_STRICT_SESSION ?? '').trim() === '1'
  if (strict) return { source: 'none' }

  const pinned = cookieValue(input.headers['cookie'], 'dsh_panel_session')
  // 宿主验签标记只允许由上面的验签分支产生。
  if (pinned !== undefined && pinned.length > 0 && pinned !== 'host:verified') return { sessionId: pinned, source: 'session-cookie' }

  // 降级：宿主签发的认证 cookie（名字动态，形如 `dsh-auth-<base64url(sha256(authority))>`）
  const cookieHeader = input.headers['cookie']
  if (cookieHeader !== undefined) {
    for (const part of cookieHeader.split(';')) {
      const at = part.indexOf('=')
      if (at === -1) continue
      const name = part.slice(0, at).trim()
      const value = part.slice(at + 1).trim()
      if (!name.startsWith('dsh-auth-')) continue
      if (!/^v[12]\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(value)) continue // 形状不对就当没有
      return { sessionId: `host:auth-cookie:${name.slice('dsh-auth-'.length, 20)}`, source: 'auth-cookie-degraded' }
    }
  }
  return { source: 'none' }
}

/**
 * HTTP 适配器：把 `IncomingMessage` 归一成 `PanelRequest`，再交给共享分发器。
 *
 * 失败语义：payload 过大 → 413；JSON 解析失败 → 400；两者都不抛给宿主。
 * 超时行为：读体有 `maxBodyBytes` 上限（先信 `content-length`，再累计校验）。
 */
async function handleHttp(request: IncomingMessage, response: ServerResponse, deps: PanelRouteDeps): Promise<void> {
  const origin = request.headers.origin
  const url = new URL(request.url ?? '/', 'http://localhost')
  /*
   * 单路径的 body 上限覆盖（2026-11-09）。
   *
   * 全局 256 KiB 是为面板的普通表单定的 —— 那个尺寸下内存峰值可控。
   * 但知识库上传要装**整本书**：500 万字中文按 UTF-8 约 15 MB，差 60 倍。
   *
   * 不把全局上限抬高，是因为那会让**每一个**端点都能吃进 24 MB ——
   * 一个被诱导的请求就能让进程峰值翻几十倍。只给上传这一个口子放宽。
   */
  const bodyLimit = PATH_BODY_LIMITS[url.pathname] ?? deps.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES

  let body: unknown
  if ((request.method ?? 'GET').toUpperCase() !== 'GET') {
    const declared = Number(request.headers['content-length'] ?? '0')
    if (Number.isFinite(declared) && declared > bodyLimit) {
      await writePanelResponse(
        response,
        errorBody(
          413,
          'PAYLOAD_TOO_LARGE',
          `请求体超出上限（${String(Math.round(bodyLimit / 1024))} KB）；大文件请分几次上传`,
        ),
      )
      return
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of request) {
      const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer)
      size += buf.byteLength
      if (size > bodyLimit) {
        await writePanelResponse(
          response,
          errorBody(
            413,
            'PAYLOAD_TOO_LARGE',
            `请求体超出上限（${String(Math.round(bodyLimit / 1024))} KB）；大文件请分几次上传`,
          ),
        )
        return
      }
      chunks.push(buf)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.length > 0) {
      try {
        body = JSON.parse(text)
      } catch {
        await writePanelResponse(response, errorBody(400, 'INVALID_ARGUMENT', '请求体不是合法 JSON'))
        return
      }
    }
  }

  // 重复键收集成数组（`?status=a&status=b`）——原实现是后值覆盖前值，会静默丢参数
  const query: Record<string, string | string[] | undefined> = {}
  for (const [key, value] of url.searchParams) {
    const existing = query[key]
    if (existing === undefined) query[key] = value
    else if (Array.isArray(existing)) existing.push(value)
    else query[key] = [existing, value]
  }

  // 会话识别顺序（m13，2026-11-06 NAS 的 401）：
  //   1. 宿主自己验过的（`connection.requestRejection()` 返回 undefined 就是有效会话）——**首选**；
  //   2. 面板会话 cookie（`dsh_panel_session`，IPC/旧客户端用）；
  //   3. **降级**：同源 + 宿主签发的 `dsh-auth-*` cookie（值形如 `v1.`/`v2.`）→ 视为已认证。
  //      注意这是**没验签**的降级，只在宿主不暴露验签 API 时用，且能力表/日志会标注。
  const hostVerified = deps.hostAuth?.verify(request) === true
  const session = resolvePanelSession({
    headers: request.headers as Record<string, string | undefined>,
    ...(hostVerified ? { hostVerified: true } : {}),
    ...(typeof origin === 'string' ? { origin } : {}),
  })
  if (session.source === 'auth-cookie-degraded') {
    deps.onSessionDegraded?.({ source: session.source, detail: '同源 + dsh-auth-* cookie（未验签，单用户假设）' })
  }

  const panelRequest: PanelRequest = {
    channel: 'http',
    method: request.method ?? 'GET',
    path: url.pathname,
    // `PanelRequest.query` 是 string 表；数组型键由 `normalizeMemoryQuery` 二次解析，
    // 这里把重复键折叠成逗号串（保持契约形状不变）。
    query: Object.fromEntries(
      Object.entries(query).map(([key, value]) => [key, Array.isArray(value) ? value.join(',') : value]),
    ),
    headers: request.headers as Record<string, string | undefined>,
    ...(typeof origin === 'string' ? { origin } : {}),
    ...(session.sessionId === undefined ? {} : { sessionId: session.sessionId }),
    sessionSource: session.source,
    ...(cookieValue(request.headers.cookie, 'dsh_panel_csrf') === undefined
      ? {}
      : { csrfCookie: cookieValue(request.headers.cookie, 'dsh_panel_csrf') as string }),
    ...(typeof request.headers['x-dsh-csrf'] === 'string' ? { csrfHeader: request.headers['x-dsh-csrf'] } : {}),
    ...(body === undefined ? {} : { body }),
  }

  await writePanelResponse(response, await handlePanelRequest(panelRequest, deps), request)
}

async function writePanelResponse(response: ServerResponse, result: PanelResponse, request?: { readonly headers: HeaderBag }): Promise<void> {
  const withCsrf = request === undefined ? result : ensureCsrfCookie(result, request)
  response.statusCode = withCsrf.status
  // 先写默认头，再让调用方覆盖（`headers` 里的 `cache-control` / `location` 优先）
  if (withCsrf.raw !== undefined) {
    response.setHeader('content-type', withCsrf.raw.mime)
    response.setHeader('cache-control', 'private, max-age=86400')
  } else {
    response.setHeader('content-type', 'application/json; charset=utf-8')
    response.setHeader('cache-control', 'no-store')
  }
  response.setHeader('x-content-type-options', 'nosniff')
  for (const [key, value] of Object.entries(withCsrf.headers ?? {})) response.setHeader(key, value)
  if (withCsrf.stream !== undefined) {
    // Pipeline closes the file stream when the browser disconnects.
    await pipeline(withCsrf.stream, response).catch(() => {})
    return
  }
  response.end(withCsrf.raw === undefined ? JSON.stringify(withCsrf.body ?? null) : Buffer.from(withCsrf.raw.bytes))
}

/**
 * 取可选的 `webServer` 服务（**不要写 `ctx.webServer`**）。
 *
 * 为什么：`webServer` **不在 `inject` 里**（加了它，headless 部署下插件会永远 pending，
 * 整个插件不工作——比 404 更糟）。所以它随时可能是 `undefined`：
 * - `ctx.get('webServer')` 拿不到时返回 `undefined`，不抛错；
 * - 直接写 `ctx.webServer.register(...)` 会抛 `TypeError: Cannot read properties of undefined`，
 *   而这个错在装配里会被 catch 吞成一行 `panel-routes: unavailable`——**线上表现就是"面板 404，日志没线索"**。
 *   （2026-11-06 NAS 实装踩到的就是这个。）
 */
function optionalWebServer(ctx: Context): { register(options: unknown): () => void } | undefined {
  const getter = (ctx as unknown as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof getter !== 'function') return undefined
  const service = getter.call(ctx, 'webServer', false)
  if (service === undefined || service === null || typeof service !== 'object') return undefined
  return service as { register(options: unknown): () => void }
}

/**
 * 注册面板路由（**只注册一个前缀**，内部表自管）。
 *
 * @param ctx 宿主上下文；`webServer` 是**可选服务**，缺失时返回 `undefined` 而不是抛错
 * @param deps 服务层视图 + 鉴权选项
 * @returns disposer（卸载即摘除路由）；`webServer` 不可用时返回 `undefined`
 */
export function installPanelRoutes(ctx: Context, deps: PanelRouteDeps): (() => void) | undefined {
  const webServer = optionalWebServer(ctx)
  if (webServer === undefined) return undefined
  return webServer.register({
    kind: 'prefix',
    path: PANEL_PREFIX,
    handler: (request: Parameters<typeof handleHttp>[0], response: Parameters<typeof handleHttp>[1]) =>
      handleHttp(request, response, deps),
  })
}

/** `webServer` 是否可用（装配侧据此决定是 `available` 还是 `unavailable`，并给出可读原因）。 */
export function panelRoutesCapability(ctx: Context): { readonly available: boolean; readonly reason?: string } {
  const getter = (ctx as unknown as { get?: (name: string, strict?: boolean) => unknown }).get
  if (typeof getter !== 'function') {
    return { available: false, reason: 'ctx.get 不可用（宿主版本缺 Reflect API）' }
  }
  const service = getter.call(ctx, 'webServer', false)
  if (service === undefined || service === null) {
    // 把"这台宿主上到底有哪些服务"探一遍写进原因里——
    // 否则线上只能看到"面板 404"，看不出是**服务名不同**还是**服务真没有**（NAS 上就卡在这）。
    const candidates = ['webServer', 'web-server', 'webserver', 'httpServer', 'server', 'http', 'app', 'router']
    const present = candidates.filter((name) => {
      const value = getter.call(ctx, name, false)
      return value !== undefined && value !== null
    })
    return {
      available: false,
      reason:
        '宿主没有 webServer 服务（headless 或未挂 dsh-host-webserver）：面板路由不装，其余能力正常' +
        (present.length > 0 ? `；同类候选服务存在：${present.join(', ')}` : `；候选名 ${candidates.join('/')} 均不存在`),
    }
  }
  return { available: true }
}

/**
 * 服务层视图注册点（M3 装配时由组合根填一次）。
 *
 * 为什么要登记而不是直接传：路由注册发生在插件 `apply(ctx)`，而服务层实例（默认记忆服务的
 * `MemoryQueryService` 实现）在 M3 才装配。分两步可以保证"没服务层就不注册路由"，
 * 避免面板拿到一堆 501 端点。
 */
let configuredApi: PanelApi | undefined

/** 设置面板服务层视图（覆盖式；传 `undefined` 清空）。 */
export function setPanelApi(api: PanelApi | undefined): void {
  configuredApi = api
}

/** 面板鉴权选项注册点（组合根填 `allowedOrigins` 与角色解析器）。 */
let configuredAuth: PanelAuthOptions | undefined

/** 设置面板鉴权选项。 */
export function setPanelAuthOptions(auth: PanelAuthOptions | undefined): void {
  configuredAuth = auth
}

/**
 * 条件安装：只有**服务层视图已配置**时才注册面板路由。
 *
 * 返回 `registered: false` 是正常状态（M3 装配前），不是错误。
 */
export function installConfiguredPanelRoutes(
  ctx: Context,
  options: Omit<PanelRouteDeps, 'api' | 'auth'> = {},
): { readonly registered: boolean; readonly reason?: string; readonly dispose?: () => void } {
  if (configuredApi === undefined) {
    return { registered: false, reason: 'no-panel-api（M3 装配时先调 setPanelApi）' }
  }
  if (configuredAuth === undefined) {
    return { registered: false, reason: 'no-panel-auth（先调 setPanelAuthOptions；缺省会拒一切带 Origin 的请求）' }
  }
  const dispose = installPanelRoutes(ctx, { ...options, api: configuredApi, auth: configuredAuth })
  // `installPanelRoutes` 在宿主没有 `webServer` 时返回 `undefined`——这时**不能**报 `registered: true`，
  // 否则装配侧会标 available，面板却必然 404（就是 NAS 上那次）。
  if (dispose === undefined) {
    return { registered: false, reason: 'no-webServer（宿主没有 webServer 服务：headless 或未挂 dsh-host-webserver）' }
  }
  return { registered: true, dispose }
}

/**
 * IPC 通道适配器：Electron 渲染进程经 IPC 桥发来的请求走这里。
 *
 * 语义：**同一个** `handlePanelRequest`，同样的鉴权裁决；形状差异只在入参/出参的包装。
 * 失败语义：与 HTTP 完全一致（便于测试逐例对比两条通道的结论）。
 */
export async function handleIpcPanelRequest(
  request: Omit<PanelRequest, 'channel' | 'headers'> & { readonly headers?: PanelRequest['headers'] },
  deps: PanelRouteDeps,
): Promise<PanelResponse> {
  return handlePanelRequest({ ...request, channel: 'ipc', headers: request.headers ?? {} }, deps)
}
