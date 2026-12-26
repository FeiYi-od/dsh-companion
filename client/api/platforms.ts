/**
 * 平台集成（新独立栏目）
 *
 * 设计原则（最重要的一条）：**状态必须诚实**。
 *   - 真连着 → `connected`（绿点 + 「已连接」+ 账号）
 *   - 没连 → `disconnected`（灰圈 + 「未连接」+ 可扫码）
 *   - 后端没做 → `not-implemented`（虚线框 + 「未接入」+ 扫码按钮**禁用**）
 *   - 平台侧不允许 → `unsupported`
 *
 * 宁可在卡片上写"这个平台我们还没接"，也不给一个点不动的扫码按钮——
 * 用户看到"未接入"会去问怎么装；看到"扫码"点下去没反应，只会以为插件坏了。
 *
 * 八平台元数据**写死在前端**（不向后端要），后端只回状态。
 */

import { call, PanelApiError, type AnyTransport } from './transport.ts'
import type { HealthPanel, HealthEvent, HealthSignal, Incident, ServiceName } from '../../src/host/dsh/recovery-types.ts'

export type { HealthPanel, HealthEvent, HealthSignal, Incident, ServiceName }

export const PLATFORMS = [
  { id: 'qq', name: 'QQ', auth: 'qrcode', hint: 'OneBot v11（NapCat / SnowLuma）' },
  { id: 'bilibili', name: 'B站', auth: 'qrcode', hint: '扫码登录' },
  { id: 'wechat', name: '微信', auth: 'qrcode', hint: '扫码登录' },
  { id: 'xiaohongshu', name: '小红书', auth: 'unavailable', hint: '尚无接入通道' },
  { id: 'douyin', name: '抖音', auth: 'qrcode', hint: '扫码登录' },
  { id: 'zhihu', name: '知乎', auth: 'qrcode', hint: '扫码登录' },
  { id: 'xiaoheihe', name: '小黑盒', auth: 'qrcode', hint: '扫码登录' },
  { id: 'tieba', name: '贴吧', auth: 'cookie', hint: '公开阅读 · Cookie 登录' },
] as const

export type PlatformId = (typeof PLATFORMS)[number]['id']

export type PlatformState =
  | { readonly kind: 'connected'; readonly account?: string; readonly since?: string | undefined }
  | { readonly kind: 'disconnected'; readonly reason?: string }
  | { readonly kind: 'not-implemented'; readonly reason: string }
  | { readonly kind: 'unsupported'; readonly reason: string }

export interface PlatformStatus {
  readonly id: PlatformId
  readonly state: PlatformState
}

/** 整页级：接口本身就没装配时，页面显示这句话而不是空白/转圈。 */
export type PlatformsLoad =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly items: readonly PlatformStatus[]; readonly connectedCount: number; readonly delivery?: DeliverySummary }
  | { readonly kind: 'unavailable'; readonly reason: string; readonly items: readonly PlatformStatus[] }

const DEFAULT_NOT_IMPLEMENTED = '尚未接入：需要在 NAS 上部署对应协议的登录组件'

interface DeliverySummary {
  readonly title: string
  readonly detail: string
  readonly warning: boolean
}

/** 只展示聚合数字和已知状态，未知字段不进入面板。 */
export function deliverySummary(value: unknown): DeliverySummary | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (raw.storage === 'unavailable') return { title: '待收队列不可用', detail: '请检查磁盘空间、文件权限及迁移日志。', warning: true }
  if (raw.storage !== 'sqlite' && raw.storage !== 'json') return undefined
  const count = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0
  const time = (n: unknown) => new Date(count(n)).toLocaleTimeString('zh-CN', { hour12: false })
  const platform = (id: string) => PLATFORMS.find(p => p.id === (id.startsWith('qq-') ? 'qq' : id))?.name ?? '其他'
  const byChannel = raw.platforms && typeof raw.platforms === 'object' ? Object.entries(raw.platforms) : []
  const queued = count(raw.queued)
  const details: string[] = []
  if (queued) {
    details.push(...byChannel.map(([id, n]) => platform(id) + ' ' + count(n) + ' 条'))
    const age = Math.floor(count(raw.oldestMs) / 60000)
    details.push(age ? '最早已等 ' + age + ' 分钟' : '等待不足 1 分钟')
    const labels = new Map([['class', '上课'], ['sleep', '睡眠'], ['busy', '忙碌'], ['starting', '启动中'], ['temporary', '短暂休息，暂缓回放']])
    const reason = labels.get(String(raw.blocked))
    if (reason) details.push(reason + (count(raw.untilMs) ? '，本段至 ' + time(raw.untilMs) : ''))
    if (count(raw.offline)) details.push(count(raw.offline) + ' 条等待原账号上线')
    if (count(raw.retrying)) details.push(count(raw.retrying) + ' 条等待重试')
  }
  if (count(raw.review)) details.push(count(raw.review) + ' 条投递结果待核对，已暂停自动重发')
  if (count(raw.pendingCleanup)) details.push(count(raw.pendingCleanup) + ' 条等待清理')
  if (count(raw.lastAcceptedAt)) details.push('最近接纳 ' + time(raw.lastAcceptedAt))
  if (count(raw.lastRetryAt)) details.push('上次安排重试 ' + time(raw.lastRetryAt))
  const last = raw.lastSend as Record<string, unknown> | undefined
  if (last && count(last.at)) {
    const result = last.outcome === 'ok' || last.outcome === 'ok-but-empty' ? '成功' : last.outcome === 'failed' ? '失败' : '待核对'
    details.push('最近出站 ' + platform(String(last.platform)) + ' ' + time(last.at) + ' ' + result)
  }
  return {
    title: '待收 ' + queued + ' 条 · 回放中 ' + count(raw.sending) + ' 条',
    detail: details.join(' · ') || '当前人设和世界没有积压消息。',
    warning: Boolean(count(raw.review) || count(raw.pendingCleanup) || count(raw.offline) || count(raw.retrying)),
  }
}

/**
 * 归一化后端状态。**认不出的 kind 一律不当成已连接**：
 * 宁可显示"状态未知（未接入）"，也不能把未知读成"连上了"。
 */
export function normalizeStatus(raw: unknown): readonly PlatformStatus[] {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const items = Array.isArray(record.items) ? record.items : []
  const byId = new Map<string, PlatformState>()
  for (const entry of items) {
    const item = (typeof entry === 'object' && entry !== null ? entry : {}) as Record<string, unknown>
    const id = typeof item.id === 'string' ? item.id : undefined
    if (id === undefined) continue
    const kind = item.kind
    if (kind === 'connected') {
      byId.set(id, {
        kind: 'connected',
        ...(typeof item.account === 'string' ? { account: item.account } : {}),
        since: typeof item.since === 'string' ? item.since : undefined,
      })
    } else if (kind === 'disconnected') {
      byId.set(id, { kind: 'disconnected', ...(typeof item.reason === 'string' ? { reason: item.reason } : {}) })
    } else if (kind === 'not-implemented') {
      byId.set(id, { kind: 'not-implemented', reason: typeof item.reason === 'string' ? item.reason : DEFAULT_NOT_IMPLEMENTED })
    } else if (kind === 'unsupported') {
      byId.set(id, { kind: 'unsupported', reason: typeof item.reason === 'string' ? item.reason : '平台侧不允许第三方登录' })
    }
    // 其它 kind：不认识就不采纳，交给下面的默认值（未接入）
  }
  return PLATFORMS.map((platform) => ({
    id: platform.id,
    // 后端没回这条 → 一律按"未接入"呈现（不是"未连接"，避免误导用户去点扫码）
    state: byId.get(platform.id) ?? { kind: 'not-implemented', reason: DEFAULT_NOT_IMPLEMENTED },
  }))
}

export const connectedCountOf = (items: readonly PlatformStatus[]): number => items.filter((item) => item.state.kind === 'connected').length

export interface QrCodeTicket {
  readonly image: string
  readonly expiresAt?: string
  readonly ticket?: string
  /** 该平台是否真的能给二维码（未接入时为 false，界面禁用"刷新"）。 */
  readonly available: boolean
  readonly reason?: string
}

export type AlertChannelKind = 'serverchan' | 'pushplus' | 'bark' | 'webhook' | 'telegram'

export interface ConnectionAlertPublicConfig {
  readonly enabled: boolean
  readonly autoReconnectFirst: boolean
  readonly notifyViaServerChan: boolean
  readonly serverChanConfigured: boolean
  readonly serverChanKeyMask?: string
  readonly notifyViaPushPlus: boolean
  readonly pushPlusConfigured: boolean
  readonly pushPlusTokenMask?: string
  readonly notifyViaBark: boolean
  readonly barkConfigured: boolean
  readonly barkUrlMask?: string
  readonly notifyViaWebhook: boolean
  readonly webhookConfigured: boolean
  readonly webhookUrlMask?: string
  readonly webhookProvider?: 'dingtalk' | 'wecom' | 'feishu' | 'generic'
  readonly notifyViaTelegram: boolean
  readonly telegramConfigured: boolean
  readonly telegramTokenMask?: string
  readonly telegramChatId?: string
}

export interface PlatformWatchRecord {
  readonly platform: string
  readonly everConnected: boolean
  readonly lastState: 'connected' | 'disconnected' | 'unconfigured'
  readonly consecutiveFailures: number
  readonly reconnectAttempts: number
  readonly lastConnectedAt?: string
  readonly lastDisconnectedAt?: string
  readonly alertedAt?: string
  readonly openThreadMemoryId?: string
  readonly lastReason?: string
}

export interface ConnectionAlertEvent {
  readonly id: string
  readonly at: string
  readonly platform: string
  readonly kind:
    | 'reconnected'
    | 'alerted-agent'
    | 'alerted-serverchan'
    | 'alerted-pushplus'
    | 'alerted-bark'
    | 'alerted-webhook'
    | 'alerted-telegram'
    | 'recovered'
    | 'alert-failed'
  readonly viaPlatform?: string
  readonly summary: string
}

export interface ConnectionAlertSnapshot {
  readonly config: ConnectionAlertPublicConfig
  readonly platforms: readonly PlatformWatchRecord[]
  readonly events: readonly ConnectionAlertEvent[]
  readonly recovery?: HealthPanel
}

export const HEALTH_SERVICES = {
  qq: 'QQ', wechat: '微信', bilibili: 'B站', zhihu: '知乎', douyin: '抖音', xiaoheihe: '小黑盒', tieba: '贴吧',
  model: '模型', sandbox: '沙箱',
} satisfies Record<ServiceName, string>
export const HEALTH_FEATURES = {
  login: '登录', receive: '接收', send: '发送', receipt: '回执', browse: '浏览', model: '模型调用', sandbox: '沙箱运行',
} satisfies Record<HealthEvent['feature'], string>
export const FAULTS = {
  network: '网络异常', offline: '连接中断', auth: '登录或授权失效', limited: '访问受限',
  service: '服务异常', model: '模型异常', sandbox: '沙箱异常', unknown: '原因待确认',
} satisfies Record<HealthEvent['kind'], string>
export const RECOVERY_ACTIONS = {
  retry: '重试', reconnect: '重连', restart: '重启服务', notify: '通知主人', fallback: '切换备用模型',
  retest: '重新测试', manual: '人工处理', observe: '观察',
} satisfies Record<HealthEvent['action'], string>
export const RECOVERY_PHASES = {
  observed: '已记录', retrying: '重试中', waiting: '等待中', paused: '已暂停', recovered: '已恢复', failed: '恢复失败',
} satisfies Record<HealthEvent['phase'], string>

const count = (value: number) => Number.isSafeInteger(value) && value >= 0
const timestamp = (value: number) => count(value) && value > 0 && value < Date.UTC(10000, 0, 1)
function validPair({ service, feature }: HealthEvent | HealthSignal) {
  if (typeof service !== 'string' || typeof feature !== 'string'
    || !Object.hasOwn(HEALTH_SERVICES, service) || !Object.hasOwn(HEALTH_FEATURES, feature)) return false
  return service === 'model' || service === 'sandbox' ? feature === service : feature !== 'model' && feature !== 'sandbox'
}

function readEvent(row: HealthEvent): HealthEvent | undefined {
  if (!row || !validPair(row) || !timestamp(row.at)) return
  const { service, feature, kind, action, phase, at, nextAt } = row
  if (typeof kind !== 'string' || !Object.hasOwn(FAULTS, kind)
    || typeof action !== 'string' || !Object.hasOwn(RECOVERY_ACTIONS, action)
    || typeof phase !== 'string' || !Object.hasOwn(RECOVERY_PHASES, phase)) return
  return { service, feature, kind, action, phase, at,
    ...(phase !== 'recovered' && nextAt !== undefined && timestamp(nextAt) ? { nextAt } : {}) }
}

// 旧库的模块和错误码来自自由文本。只允许已知分类进入界面，绝不显示原始错误、账号或地址。
export const LEGACY_MODULES: Readonly<Record<string, string>> = {
  'platform-browse': '平台浏览', 'video-pipeline': '视频处理', 'model-endpoint': '模型端点',
  'model-gateway': '模型网关', storage: '存储', clock: '时钟', sandbox: '沙箱', unknown: '其他模块',
}
export const LEGACY_CODES: Readonly<Record<string, string>> = {
  PUBLIC_BROWSE_NETWORK: '浏览网络异常', PUBLIC_BROWSE_CHALLENGE: '需要平台验证', RISK_BLOCKED: '访问受限',
  VIDEO_INCOMPLETE: '视频未完整处理', VIDEO_TIMEOUT: '视频处理超时', MODEL_UPSTREAM_503: '模型服务不可用',
  SQLITE_CORRUPT: '数据库损坏', CLOCK_DRIFT: '时钟偏移', SANDBOX_PATH_ESCAPE: '沙箱路径越界', UNKNOWN: '历史异常',
}

// 只投影白名单字段，不把未知状态当故障，也不从登录状态推测消息或回执是否正常。
function readRecovery(raw: HealthPanel | undefined): HealthPanel | undefined {
  if (!raw || !Array.isArray(raw.signals) || !Array.isArray(raw.incidents)
    || ![raw.open, raw.resolved, raw.legacyOpen].every(count)) return
  const latest = new Map<string, HealthSignal>()
  for (const row of raw.signals) {
    if (!row || !validPair(row) || !timestamp(row.at)) continue
    const { service, feature, state, at } = row
    const key = service + '/' + feature
    if ((latest.get(key)?.at ?? 0) > at) continue
    latest.set(key, { service, feature, at, state: ['ok', 'pending', 'failed'].includes(state) ? state : 'unknown' })
  }
  const incidents: Incident[] = []
  for (const row of raw.incidents) {
    const event = readEvent(row)
    if (!event || !timestamp(row.firstAt) || !count(row.attempts) || !count(row.recurrences)) continue
    const history = Array.isArray(row.history) ? row.history.map(readEvent)
      .filter((item): item is HealthEvent => !!item && item.service === event.service && item.feature === event.feature)
      .sort((a, b) => b.at - a.at) : []
    incidents.push({ ...event, firstAt: row.firstAt, attempts: row.attempts, recurrences: row.recurrences, history })
  }
  const result: HealthPanel = { open: raw.open, resolved: raw.resolved, legacyOpen: raw.legacyOpen,
    signals: [...latest.values()], incidents: incidents.sort((a, b) => b.at - a.at) }
  if (raw.legacyOpen && Array.isArray(raw.legacy)) {
    result.legacy = raw.legacy.filter(row => row && count(row.count) && timestamp(row.at))
      .map(row => ({
        module: typeof row.module === 'string' && Object.hasOwn(LEGACY_MODULES, row.module) ? row.module : 'unknown',
        code: typeof row.code === 'string' && Object.hasOwn(LEGACY_CODES, row.code) ? row.code : 'UNKNOWN',
        count: row.count, at: row.at }))
  }
  return result
}

export interface ConnectionAlertConfigPatch {
  readonly enabled?: boolean
  readonly autoReconnectFirst?: boolean
  readonly notifyViaServerChan?: boolean
  readonly serverChanKey?: string
  readonly notifyViaPushPlus?: boolean
  readonly pushPlusToken?: string
  readonly notifyViaBark?: boolean
  readonly barkUrl?: string
  readonly notifyViaWebhook?: boolean
  readonly webhookUrl?: string
  readonly notifyViaTelegram?: boolean
  readonly telegramBotToken?: string
  readonly telegramChatId?: string
}

export interface ConnectionAlertTestInput {
  readonly channel: AlertChannelKind
  readonly serverChanKey?: string
  readonly pushPlusToken?: string
  readonly barkUrl?: string
  readonly webhookUrl?: string
  readonly telegramBotToken?: string
  readonly telegramChatId?: string
}

export interface PlatformsApi {
  readonly status: () => Promise<PlatformsLoad>
  readonly qrcode: (platform: PlatformId) => Promise<QrCodeTicket>
  readonly qrcodeStatus: (ticket: string) => Promise<'waiting' | 'scanned' | 'confirmed' | 'expired' | 'failed' | 'unknown'>
  readonly alerts: () => Promise<ConnectionAlertSnapshot | undefined>
  readonly saveAlerts: (patch: ConnectionAlertConfigPatch) => Promise<ConnectionAlertPublicConfig>
  readonly testAlerts: (input: ConnectionAlertTestInput) => Promise<{ readonly ok: boolean; readonly detail: string }>
}

export function createPlatformsApi(transport: AnyTransport): PlatformsApi {
  return {
    async status() {
      try {
        const raw = await call(transport, 'platformsStatus')
        const items = normalizeStatus(raw)
        const delivery = deliverySummary((raw as { delivery?: unknown })?.delivery)
        return { kind: 'ready', items, connectedCount: connectedCountOf(items), ...(delivery ? { delivery } : {}) }
      } catch (error) {
        const code = error instanceof PanelApiError ? error.code : 'UNAVAILABLE'
        const items = normalizeStatus({ items: [] })
        const reason =
          code === 'UNSUPPORTED_CAPABILITY' || code === 'NOT_FOUND'
            ? '平台状态接口未装配（后端还没有 `/platforms/status`）'
            : `平台状态接口不可用（${code}）`
        return { kind: 'unavailable', reason, items }
      }
    },

    async qrcode(platform) {
      try {
        const raw = (await call(transport, 'platformsQrcode', { platform })) as Record<string, unknown>
        const image = typeof raw.image === 'string' ? raw.image : undefined
        if (image === undefined) {
          return { image: '', available: false, reason: '后端没有返回二维码图片' }
        }
        return { image, available: true,
          ...(typeof raw.expiresAt === 'string' ? { expiresAt: raw.expiresAt } : {}),
          ...(typeof raw.ticket === 'string' ? { ticket: raw.ticket } : {}) }
      } catch (error) {
        const code = error instanceof PanelApiError ? error.code : 'UNAVAILABLE'
        return {
          image: '',
          available: false,
          reason:
            platform === 'qq' && code === 'UNSUPPORTED_CAPABILITY'
              ? '请在 NapCat 或 SnowLuma 的 WebUI 扫码；面板转发需要配置 DSH_COMPANION_QRCODE_URL'
              : code === 'UNSUPPORTED_CAPABILITY'
                ? '该平台的登录组件尚未部署，暂无二维码可扫'
                : `获取二维码失败（${code}）`,
        }
      }
    },

    async qrcodeStatus(ticket) {
      try {
        const raw = (await call(transport, 'platformsQrcodeStatus', undefined, { ticket })) as { state?: string }
        const state = raw?.state
        if (state === 'waiting' || state === 'scanned' || state === 'confirmed' || state === 'expired' || state === 'failed') return state
        return 'unknown'
      } catch {
        return 'unknown'
      }
    },

    async alerts() {
      try {
        const raw = await call<ConnectionAlertSnapshot>(transport, 'platformsAlerts')
        if (!raw?.config || !Array.isArray(raw.platforms) || !Array.isArray(raw.events)) return undefined
        const recovery = readRecovery(raw.recovery)
        return { config: raw.config, platforms: raw.platforms, events: raw.events, ...(recovery ? { recovery } : {}) }
      } catch {
        return undefined
      }
    },

    async saveAlerts(patch) {
      const raw = (await call(transport, 'platformsAlertsSave', patch)) as { config: ConnectionAlertPublicConfig }
      return raw.config
    },

    async testAlerts(input) {
      return (await call(transport, 'platformsAlertsTest', input)) as {
        readonly ok: boolean
        readonly detail: string
      }
    },
  }
}

export const STATE_LABELS: Readonly<Record<PlatformState['kind'], string>> = {
  connected: '已连接',
  disconnected: '未连接',
  'not-implemented': '未接入',
  unsupported: '平台不支持',
}
