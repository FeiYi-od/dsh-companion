/**
 * 面板 API 路由表（**唯一常量来源**，已按 dev-contracts §11.4 定稿）
 *
 * 定稿形状：
 *   - 前缀 `/dsh-companion`，只注册这一个前缀；
 *   - 除 `mutate` 外全部 `GET`（GET 写会被 405 拒）；
 *   - 成功 `{ data }`，失败 `{ error: { code, message } }`（message 已脱敏）。
 *
 * 无宿主开发：把 `globalThis.__DSHC_API_BASE__` 指到
 * `tests/memory/fixtures/query-server.mjs` 起的只读服务即可（形状由 test-only 适配层处理）。
 */

/** 运行时覆盖优先（探针/无宿主开发），否则走定稿前缀。 */
export function apiBase(): string {
  const override = (globalThis as { __DSHC_API_BASE__?: string }).__DSHC_API_BASE__
  return typeof override === 'string' && override.length > 0 ? override : '/dsh-companion'
}

export interface RouteSpec {
  readonly path: string
  readonly method: 'GET' | 'POST'
  /** GET 时允许拼进查询串的参数名。 */
  readonly queryKeys?: readonly string[]
}

export const ROUTES = {
  versionStatus: { path: 'version/status', method: 'GET', queryKeys: ['refresh'] },
  versionApply: { path: 'version/apply', method: 'POST' },
  languageMonitor: { path: 'language/get', method: 'GET' },
  languageChange: { path: 'language/change', method: 'POST' },
  quickCapabilities: { path: 'capabilities/get', method: 'GET' },
  saveQuickCapability: { path: 'capabilities/save', method: 'POST' },
  inspectRuntime: { path: 'diag/runtime/check', method: 'GET' },
  repairRuntime: { path: 'diag/runtime/repair', method: 'POST' },
  /*
   * 筛选键必须在这里登记：routeUrl 只发出白名单里的键（漏登记 = 参数被静默丢弃，实测踩过）。
   *
   * G11 修复（2026-12）：`scope`→`scopes`、`kind`→`kinds` —— 服务端 `normalizeMemoryQuery`
   * 只认复数（ARRAY_QUERY_KEYS），单数键会被静默丢掉，面板筛选于是"看着生效其实没生效"。
   * 同时补上 `sort` / `pinnedOnly` / `includeArchived` / `dateField`（服务端早已支持，一直发不出去）。
   *
   * m108（GLM 建议）：`subjectId`→`subjectIds`、`ownerId`→`ownerIds` —— 同一类错位，
   * 服务端 ARRAY_QUERY_KEYS 里是 `ownerIds`/`subjectIds`（query-service 也只读复数字段），
   * 单数键虽会作为"剩余标量键"透传，但没人消费，等于静默丢弃。
   */
  list: { path: 'memory/list', method: 'GET', queryKeys: ['limit', 'cursor', 'text', 'scopes', 'status', 'kinds', 'sort', 'pinnedOnly', 'includeArchived', 'dateField', 'subjectIds', 'ownerIds', 'dateFrom', 'dateTo', 'includeDeleted'] },
  get: { path: 'memory/get', method: 'GET', queryKeys: ['memoryId'] },
  timeline: { path: 'memory/timeline', method: 'GET', queryKeys: ['limit', 'cursor', 'text', 'scopes', 'status', 'kinds', 'sort', 'pinnedOnly', 'includeArchived', 'dateField', 'subjectIds', 'ownerIds', 'dateFrom', 'dateTo', 'includeDeleted'] },
  graph: { path: 'memory/graph', method: 'GET', queryKeys: ['rootUid', 'depth', 'nodeLimit', 'status', 'kinds', 'scopes', 'text', 'sort', 'all', 'limit', 'cursor'] },
  stats: { path: 'memory/stats', method: 'GET' },
  mutate: { path: 'memory/mutate', method: 'POST' },
  diagnostics: { path: 'memory/diagnostics', method: 'GET', queryKeys: ['text', 'scope', 'status', 'kind', 'subjectIds', 'ownerIds', 'dateFrom', 'dateTo', 'includeDeleted'] },
  changes: { path: 'memory/changes', method: 'GET', queryKeys: ['cursor'] },
  memoryViewers: { path: 'memory/viewers', method: 'GET' },
  egressReceipts: { path: 'egress/receipts', method: 'GET', queryKeys: ['uncertainOnly', 'states'] },
  logsRecent: { path: 'logs/recent', method: 'GET', queryKeys: ['level', 'category', 'q', 'before', 'limit'] },
  tokenUsage: { path: 'models/usage', method: 'GET', queryKeys: ['days', 'live'] },
  providersHealth: { path: 'providers/health', method: 'GET' },
  providersConflicts: { path: 'providers/conflicts', method: 'GET' },
  // ── m15 起可用的只读面板接口（五页接线用） ──
  personaSummary: { path: 'persona/summary', method: 'GET' },
  // 人设编辑（P1-C / 07.2）：detail/revisions 只读；save/rollback 是**真写操作**
  // → 服务端走 isWritePath + CSRF，前端由 `call()` 自动带双提交头。
  personaDetail: { path: 'persona/detail', method: 'GET' },
  personaRevisions: { path: 'persona/revisions', method: 'GET' },
  personaSave: { path: 'persona/save', method: 'POST' },
  personaRollback: { path: 'persona/rollback', method: 'POST' },
  profileAutomation: { path: 'persona/profile/automation', method:'POST' },
  companionGrowth: { path: 'companion/growth', method: 'POST' },
  social: { path:'platforms/social',method:'POST' },
  extensions: { path:'extensions',method:'POST' },
  personaAvatar: { path: 'persona/avatar', method: 'GET' },
  personaAvatarSave: { path: 'persona/avatar/save', method: 'POST' },
  personaAvatarRemove: { path: 'persona/avatar/remove', method: 'POST' },
  personaAvatarImage: { path: 'persona/avatar/image', method: 'GET', queryKeys: ['v'] },
  identityContacts: { path: 'identity/contacts', method: 'GET' },
  // 8 平台联系人视图（M42）：头像 + bindings + unbound（后端算好，前端不硬编码平台清单）
  identityContactList: { path: 'identity/contact-list', method: 'GET' },
  /**
   * 头像出图（M42）：`<img src>` 直连，**不经过** `call()`。
   *
   * 三态：200 图片字节 / 302 远端地址 / 404 `AVATAR_MISSING`。
   * 404 时前端必须退回 `AvatarArt` 中性占位 —— 不许拿品牌 Logo 顶上（那是冒充）。
   */
  identityAvatar: { path: 'identity/avatar', method: 'GET', queryKeys: ['platform', 'accountId'] },
  lifeCalendar: { path: 'life/calendar', method: 'GET', queryKeys: ['range', 'date'] },
  lifeScheduleSettings: { path: 'life/schedule-settings/get', method: 'GET' },
  previewLifeScheduleSettings: { path: 'life/schedule-settings/preview', method: 'POST' },
  saveLifeScheduleSettings: { path: 'life/schedule-settings/save', method: 'POST' },
  lifeProjects: { path: 'life/projects', method: 'GET' },
  lifeCreativeWorks: { path: 'life/creative-works', method: 'GET', queryKeys: ['limit', 'view'] },
  lifeCreativeRun: { path: 'life/creative/run', method: 'POST' },
  lifeCreativeSettings: { path: 'life/creative/settings', method: 'POST' },
  identityOwnerBind: { path: 'identity/owner/bind', method: 'POST' },
  identityOwnerUnbind: { path: 'identity/owner/unbind', method: 'POST' },
  systemResources: { path: 'system/resources', method: 'GET' },
  platformsPluginsCatalog: { path: 'platforms/plugins/catalog', method: 'GET', queryKeys: ['refresh'] },
  platformsPluginsSource: { path: 'platforms/plugins/source', method: 'POST' },
  platformsPluginsInstall: { path: 'platforms/plugins/install', method: 'POST' },
  platformsPluginsInstallation: { path: 'platforms/plugins/installation', method: 'GET' },
  sharingHistory: { path: 'sharing/history', method: 'GET', queryKeys: ['limit'] },
  sharingCandidates: { path: 'sharing/candidates', method: 'GET', queryKeys: ['limit'] },
  sharingWatchQueue: { path: 'sharing/watch-queue', method: 'GET' },
  sharingWatchQueueAdd: { path: 'sharing/watch-queue/add', method: 'POST' },
  sharingWatchQueueRemove: { path: 'sharing/watch-queue/remove', method: 'POST' },
  modelsGet: { path: 'models/get', method: 'GET' },
  // ── 外观（风格跟随人走，不跟随浏览器） ──
  appearanceGet: { path: 'appearance/get', method: 'GET' },
  appearanceSave: { path: 'appearance/save', method: 'POST' },
  appearanceUpload: { path: 'appearance/upload', method: 'POST' },
  /** 只读目录（2026-11-07）：宿主真实可选的 provider / model，供下拉用，不含凭据。 */
  modelsCatalog: { path: 'models/catalog', method: 'GET' },
  modelsSave: { path: 'models/save', method: 'POST' },
  /**
   * 本地 Ollama 探活（2026-11-09）。
   *
   * POST 只是因为 baseUrl 在 body 里（可能是用户刚改还没保存的值），
   * 但它**只 GET /api/tags 拉列表，不写任何持久状态** ——
   * 所以宿主侧把它列进了 POST_READ_PATHS（免 CSRF）。
   */
  modelsCustomProbe: { path: 'models/custom/probe', method: 'POST' },
  /**
   * 向量检索配置（2026-11-09）：只走 Ollama，bge-m3 预设。
   *
   * 探活是 GET + query —— 读端点带 body 会被宿主拒掉（405）。
   */
  vectorGet: { path: 'vector/get', method: 'GET' },
  vectorSave: { path: 'vector/save', method: 'POST' },
  vectorProbe: { path: 'vector/probe', method: 'GET', queryKeys: ['baseUrl', 'model'] },
  /**
   * 网页搜索配置（2026-11-09）：五渠道，默认 DuckDuckGo。
   *
   * 探活用 POST —— 要拿面板上刚改还没保存的配置去试（切了渠道、填了 key，
   * 用户想在保存前先验一下）。它不写持久状态，宿主侧列进了 POST_READ_PATHS。
   */
  searchGet: { path: 'search/get', method: 'GET' },
  searchSave: { path: 'search/save', method: 'POST' },
  searchProbe: { path: 'search/probe', method: 'POST' },
  /** 日记（2026-11-09）：txt 存盘，按年月日收录。 */
  diaryList: { path: 'diary/list', method: 'GET' },
  diaryRead: { path: 'diary/read', method: 'GET', queryKeys: ['date'] },
  diaryGenerate: { path: 'diary/generate', method: 'POST' },
  /**
   * 人设切换（2026-11-09）。
   *
   * 盘点 → 问用户 → 导出 / 初始化。
   * 导出和初始化都会落盘/改数据，是写操作（要 CSRF）。
   */
  /**
   * 亲密关系（2026-11-09）。
   *
   * 用户要求：「后台标记那个命名为亲密关系栏，并在总览处有简况」。
   */
  /* B 站直播接入（2026-11-09）：status/recent 只读，save/reconnect 是写 */
  stickersList: { path: 'stickers/list', method: 'GET' },
  stickersRemove: { path: 'stickers/remove', method: 'POST' },
  stickersPick: { path: 'stickers/pick', method: 'GET', queryKeys: ['emotion'] },
  stickersUpload: { path: 'stickers/upload', method: 'POST' },
  stickersSend: { path: 'stickers/send', method: 'POST' },
  /* queryKeys 必须登记：routeUrl 只发白名单里的键，漏了就是静默丢弃 */
  stickersRead: { path: 'stickers/read', method: 'GET', queryKeys: ['stickerId'] },
  storagePolicyGet: { path: 'storage/policy/get', method: 'GET' },
  storagePolicySave: { path: 'storage/policy/save', method: 'POST' },
  workspaceFiles: { path: 'workspace/files', method: 'GET', queryKeys: ['root', 'dir', 'limit'] },
  /*
   * 面板内预览单个文件（m113）。
   *
   * 用户要求「能在插件内看到 agent 存储的文件」—— 只列文件名不够，
   * 得能点开看一眼。服务端只放 `download` / `work` 两个根，且**只读**；
   * 文本/PDF/docx 由 `workspaceFsGuard.readText` 抽正文。
   *
   * 注意：服务端把这个路径列进了 owner 专属（非 owner 会话 403
   * `FORBIDDEN_SCOPE`），面板要把那句提示原样透出来，不能当成崩溃。
   *
   * `root` / `path` 两个键必须登记，漏了 routeUrl 会静默丢掉。
   */
  workspaceRead: { path: 'workspace/read', method: 'GET', queryKeys: ['root', 'path'] },
  /*
   * 文件存储页（m114）：一次拿全「策略 + 占用 + 六类统计 + 文件清单」。
   *
   * 服务端 `workspaceFsGuard.overview()` 自己扫两个根（各 1000 条预算），
   * 按 `modifiedAt` 倒序给前 `limit` 条（默认 200，夹在 1–500）。
   * `root` 收 `all`（默认）/ `download` / `work`；`category` 只认六个 id，
   * 传别的会 400「未知文件类别」；`q` 是大小写不敏感的路径子串。
   *
   * 四个键都登记了：漏一个 routeUrl 就静默丢掉（见上面 workspaceFiles 的注释）。
   */
  workspaceOverview: {
    path: 'workspace/overview',
    method: 'GET',
    queryKeys: ['root', 'category', 'q', 'limit'],
  },
  /*
   * 原始字节流（m114）：`<img>` / `<audio>` / `<video>` 不能走 fetch 拿 JSON，
   * 只能直接塞一个 URL 给浏览器。**仅 HTTP 通道**（IPC 下服务端判 405
   * 「文件流仅支持 HTTP」），所以前端只拼 URL、不走 `call()`。
   *
   * `download=1` 才让服务端加 `content-disposition: attachment`；
   * html/svg/js 这类可执行后缀服务端**无条件**按附件发（防 XSS），
   * 预览与否只看 overview 给的 `previewable` / `mimeType`，别自己猜。
   */
  workspaceRaw: { path: 'workspace/raw', method: 'GET', queryKeys: ['root', 'path', 'download'] },
  workspaceRemove: { path: 'workspace/remove', method: 'POST' },
  workspaceAudit: { path: 'workspace/audit', method: 'GET', queryKeys: ['limit'] },
  stickersNativeList: { path: 'stickers/native/list', method: 'GET', queryKeys: ['platform', 'limit'] },
  stickersNativeSync: { path: 'stickers/native/sync', method: 'POST' },
  stickersNativeUpload: { path: 'stickers/native/upload', method: 'POST' },
  stickersNativeAcquire: { path: 'stickers/native/acquire', method: 'POST' },
  stickersNativeRemove: { path: 'stickers/native/remove', method: 'POST' },
  relationList: { path: 'relation/list', method: 'GET' },
  relationSetTier: { path: 'relation/set-tier', method: 'POST' },
  relationAdjust: { path: 'relation/adjust', method: 'POST' },
  switchInventory: { path: 'persona/switch/inventory', method: 'GET' },
  switchExport: { path: 'persona/switch/export', method: 'POST' },
  switchReset: { path: 'persona/switch/reset', method: 'POST' },
  lifePreviewSchedule: { path: 'life/preview-schedule', method: 'POST' },
  platformsStatus: { path: 'platforms/status', method: 'GET' },
  platformsAlerts: { path: 'platforms/alerts', method: 'GET' },
  platformsAlertsSave: { path: 'platforms/alerts/save', method: 'POST' },
  platformsAlertsTest: { path: 'platforms/alerts/test', method: 'POST' },
  bilibiliProxy: { path: 'bilibili/proxy', method: 'POST' },
  zhihuProxy: { path: 'zhihu/proxy', method: 'POST' },
  wechatProxy: { path: 'wechat/proxy', method: 'POST' },
  douyinProxy: { path: 'douyin/proxy', method: 'POST' },
  tiebaProxy: { path: 'tieba/proxy', method: 'POST' },
  xiaoheiheProxy: { path: 'xiaoheihe/proxy', method: 'POST' },
  platformsQrcode: { path: 'platforms/qrcode', method: 'POST' },
  platformsQrcodeStatus: { path: 'platforms/qrcode/status', method: 'GET', queryKeys: ['ticket'] },
  /*
   * ── 知识库（2026-11-09）─────────────────────────────────────────────
   * 读端点两个（`GET`），写端点四个（`POST`）。
   *
   * `knowledgeProbe` 看着像查询，其实是写：它会追加一条回执到 `receipts.jsonl`。
   * 服务端 `isWritePath` 也把它算进写路径，所以两边必须一致用 POST + CSRF ——
   * 一边按 GET、一边按写处理的话，请求会在 CSRF 双提交那里被拒。
   */
  knowledgeList: { path: 'knowledge/list', method: 'GET' },
  knowledgeScopes: { path: 'knowledge/scopes', method: 'GET' },
  knowledgeSetScope: { path: 'knowledge/scope/save', method: 'POST' },
  knowledgeChunks: { path: 'knowledge/chunks', method: 'GET', queryKeys: ['docId', 'offset', 'limit'] },
  /*
   * 资料全文（m115）：宿主侧键名是 `knowledgeFullText`（PANEL_ROUTES），路径同名全小写。
   * `query` 是**页内关键词检索**：非空时服务端回 `matchedExcerpts`（最多 6 段）而不是连续切片，
   * 所以它必须登记进白名单 —— 漏了就等于查找按钮静默失效。
   */
  knowledgeFulltext: { path: 'knowledge/fulltext', method: 'GET', queryKeys: ['docId', 'offset', 'limit', 'query'] },
  knowledgeReceipts: { path: 'knowledge/receipts', method: 'GET', queryKeys: ['limit'] },
  knowledgeDiagnose: { path: 'knowledge/diagnose', method: 'GET', queryKeys: ['limit'] },
  knowledgeMount: { path: 'knowledge/mount', method: 'POST' },
  knowledgeToggle: { path: 'knowledge/toggle', method: 'POST' },
  knowledgeRemove: { path: 'knowledge/remove', method: 'POST' },
  knowledgeProbe: { path: 'knowledge/probe', method: 'POST' },
  knowledgeClear: { path: 'knowledge/clear', method: 'POST' },
  /*
   * 重新总结 / 升级（A6）：POST + body `{ docId }`，走 180s 超时（对齐 mount）。
   * 视频理解含取字幕 + LLM 摘要，属于长耗时写路径。
   */
  knowledgeResummarize: { path: 'knowledge/resummarize', method: 'POST' },
  /*
   * 只读联想检索（B8）：GET + query —— 读端点带 body 会被宿主 405。
   *
   * 与 `knowledgeProbe` 的本质区别：**不追加回执、不做触发判定**，所以
   * 记忆抽屉 / 星图节点面板可以放心拿它做"相关知识"自动联想，
   * 不会把观测数据（receipts.jsonl）灌满机器查询。
   */
  knowledgeSearch: { path: 'knowledge/search', method: 'GET', queryKeys: ['q', 'topK', 'budgetChars'] },
} as const satisfies Record<string, RouteSpec>

export type RouteName = keyof typeof ROUTES

/** 拼出完整请求 URL。 */
export function routeUrl(name: RouteName, query?: Record<string, string | number | boolean | undefined>): string {
  const spec: RouteSpec = ROUTES[name]
  const url = `${apiBase()}/${spec.path}`
  const pairs: string[] = []
  for (const key of spec.queryKeys ?? []) {
    const value = query?.[key]
    if (value === undefined || value === '') continue
    pairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return pairs.length > 0 ? `${url}?${pairs.join('&')}` : url
}

/** 鉴权相关名称（两条通道共用同一裁决函数，前端只需按通道附加不同凭证）。 */
export const AUTH = {
  /** 双提交 CSRF：cookie 名与请求头名必须相等。 */
  csrfCookie: 'dsh_panel_csrf',
  csrfHeader: 'x-dsh-csrf',
  /** 会话 cookie（HttpOnly，前端只读不到也不该读）。 */
  sessionCookie: 'dsh_panel_session',
  /** 查看范围（我正在看谁的数据）：面板显式告知服务端当前视角。 */
  viewerHeader: 'x-dshc-viewer',
  /** IPC 通道的每窗口一次性 nonce 头。 */
  nonceHeader: 'x-dshc-nonce',
  requestIdHeader: 'x-dshc-request-id',
} as const

/** 契约限制：body 上限 256 KiB（超出 413），limit 上限 200（超出被夹到 200）。 */
export const LIMITS = { maxBodyBytes: 256 * 1024, maxPageSize: 200 } as const
