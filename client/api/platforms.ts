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
  | { readonly kind: 'connected'; readonly account?: string; readonly since?: string }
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
        account: typeof item.account === 'string' ? item.account : undefined,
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
        return { image, available: true, expiresAt: typeof raw.expiresAt === 'string' ? raw.expiresAt : undefined, ticket: typeof raw.ticket === 'string' ? raw.ticket : undefined }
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
        return (await call(transport, 'platformsAlerts')) as ConnectionAlertSnapshot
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
