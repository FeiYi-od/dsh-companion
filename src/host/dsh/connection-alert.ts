/**
 * 平台掉线检测、优先自重连与多渠道连接提示（0.1.0-m190）。
 *
 * 支持 6 种主流通知途径（可自由组合，互为兜底）：
 * 1. Agent 跨在线平台联系主人（内置：QQ 掉线走微信、微信掉线走 QQ/B站/知乎，计入正常对话记忆与未完话头，恢复后自动收口）
 * 2. 方糖 / Server酱（微信推送，支持智能粘贴整条 URL 自动提取 SendKey）
 * 3. PushPlus 推送加（微信免费推送，支持智能粘贴自动提取 Token）
 * 4. Bark（iOS 苹果强提醒，支持纯 Key 或自建 HTTPS Bark 地址）
 * 5. 群机器人 Webhook（自动识别钉钉 / 企业微信 / 飞书 / 通用 JSON，强制 HTTPS）
 * 6. Telegram Bot（BotToken + ChatId）
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export type AlertPlatformId = 'qq' | 'wechat' | 'bilibili' | 'zhihu' | 'douyin' | 'xiaoheihe' | 'tieba' | 'xiaohongshu'

export type AlertChannelKind = 'serverchan' | 'pushplus' | 'bark' | 'webhook' | 'telegram'

export const PLATFORM_DISPLAY_NAME: Readonly<Record<string, string>> = {
  qq: 'QQ',
  wechat: '微信',
  bilibili: 'B站',
  zhihu: '知乎',
  douyin: '抖音',
  xiaoheihe: '小黑盒',
  tieba: '贴吧',
  xiaohongshu: '小红书',
}

export interface ConnectionAlertConfig {
  /** 是否启用外部掉线提醒通道（方糖 / PushPlus / Bark / 群机器人 / Telegram）；Agent 跨在线平台联系主人始终开启 */
  readonly enabled: boolean
  /** 发现掉线时是否优先由 Agent 尝试自动重连（独立于外部推送开关） */
  readonly autoReconnectFirst: boolean
  readonly notifyViaServerChan: boolean
  readonly serverChanKey?: string
  readonly notifyViaPushPlus: boolean
  readonly pushPlusToken?: string
  readonly notifyViaBark: boolean
  readonly barkUrl?: string
  readonly notifyViaWebhook: boolean
  readonly webhookUrl?: string
  readonly notifyViaTelegram: boolean
  readonly telegramBotToken?: string
  readonly telegramChatId?: string
}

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

export type PlatformStatusSnapshot =
  | { readonly id: string; readonly state: { readonly kind: string; readonly reason?: string; readonly account?: string } }
  | { readonly id: string; readonly kind: string; readonly reason?: string; readonly account?: string }

export interface ConnectionAlertSnapshotView {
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
  readonly channel?: AlertChannelKind
  readonly serverChanKey?: string
  readonly pushPlusToken?: string
  readonly barkUrl?: string
  readonly webhookUrl?: string
  readonly telegramBotToken?: string
  readonly telegramChatId?: string
}

export interface ConnectionAlertDeps {
  readonly dataDir: string
  readonly now?: () => number
  readonly attemptReconnect?: (platform: string) => Promise<boolean>
  readonly notifyViaAgent?: (input: {
    readonly droppedPlatform: string
    readonly droppedName: string
    readonly reason: string
    readonly onlinePlatforms: readonly string[]
  }) => Promise<{ readonly ok: boolean; readonly viaPlatform?: string; readonly memoryId?: string; readonly detail: string }>
  readonly resolveOpenThread?: (memoryId: string, platform: string) => Promise<void>
  readonly fetchImpl?: typeof fetch
  readonly log?: (level: 'info' | 'warn', message: string) => void
}

const DEFAULT_CONFIG: ConnectionAlertConfig = {
  enabled: true,
  autoReconnectFirst: true,
  notifyViaServerChan: false,
  notifyViaPushPlus: false,
  notifyViaBark: false,
  notifyViaWebhook: false,
  notifyViaTelegram: false,
}

const MAX_RECONNECT_ATTEMPTS = 2
const MAX_EVENTS = 30

function formatLocalTimestamp(ms: number): string {
  const d = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function maskSecret(value: string | undefined): string | undefined {
  if (!value || value.length === 0) return undefined
  if (value.length <= 8) return '****'
  return `${value.slice(0, 4)}****${value.slice(-4)}`
}

function maskUrl(raw: string | undefined): string | undefined {
  if (!raw || raw.length === 0) return undefined
  try {
    const parsed = new URL(raw)
    const segs = parsed.pathname.split('/').filter(Boolean)
    const tail = segs.length > 0 ? maskSecret(segs[segs.length - 1]) : '****'
    return `${parsed.origin}/…/${tail ?? '****'}`
  } catch {
    return maskSecret(raw)
  }
}

function isBlockedPrivateHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' || h.endsWith('.local')) return true
  if (/^(?:10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[0-1])\.)/.test(h)) return true
  return false
}

/** 智能提取方糖 SendKey（支持直接粘贴纯 Key 或完整 `https://sctapi.ftqq.com/SCTxxx.send`）。 */
export function normalizeServerChanKey(raw: string): string {
  const trimmed = raw.trim()
  const match = /sctapi\.ftqq\.com\/([A-Za-z0-9_-]{8,128})(?:\.send)?/iu.exec(trimmed)
  const key = match ? match[1]! : trimmed
  if (!/^[A-Za-z0-9_-]{8,128}$/u.test(key)) {
    throw new Error('方糖 SendKey 格式无效（可粘贴纯 SendKey 或完整推送地址）')
  }
  return key
}

/** 智能提取 PushPlus Token（支持纯 Token 或带 `?token=` 参数的 URL）。 */
export function normalizePushPlusToken(raw: string): string {
  const trimmed = raw.trim()
  let token = trimmed
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const q = u.searchParams.get('token')
      if (q) token = q.trim()
    } catch {
      // 交由下方正则校验
    }
  }
  if (!/^[A-Za-z0-9_-]{12,128}$/u.test(token)) {
    throw new Error('PushPlus Token 格式无效（应为 12–128 位字母或数字）')
  }
  return token
}

/** 智能归一化 Bark 推送地址（支持纯 Key，自动补全为 `https://api.day.app/<Key>`；或完整 HTTPS URL）。 */
export function normalizeBarkUrl(raw: string): string {
  const trimmed = raw.trim().replace(/\/+$/u, '')
  if (/^[A-Za-z0-9_-]{12,128}$/u.test(trimmed)) {
    return `https://api.day.app/${trimmed}`
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Bark 地址或 Key 格式无效（可粘贴纯 Key 或 https://api.day.app/你的Key）')
  }
  if (parsed.protocol !== 'https:') throw new Error('Bark 推送地址必须使用 HTTPS')
  if (isBlockedPrivateHost(parsed.hostname)) throw new Error('Bark 地址不支持内网回环主机')
  if (parsed.pathname === '' || parsed.pathname === '/') throw new Error('Bark 地址缺少设备 Key 路径')
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/u, '')}`
}

/** 校验并识别群机器人 Webhook（钉钉 / 企业微信 / 飞书 / 通用 JSON）。 */
export function detectWebhookProvider(raw: string | undefined): 'dingtalk' | 'wecom' | 'feishu' | 'generic' | undefined {
  if (!raw) return undefined
  try {
    const h = new URL(raw).hostname.toLowerCase()
    if (h.includes('dingtalk.com')) return 'dingtalk'
    if (h.includes('qyapi.weixin.qq.com')) return 'wecom'
    if (h.includes('feishu.cn') || h.includes('larksuite.com')) return 'feishu'
    return 'generic'
  } catch {
    return undefined
  }
}

export function normalizeWebhookUrl(raw: string): string {
  const trimmed = raw.trim()
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Webhook 地址格式无效，请粘贴完整的 https:// 机器人地址')
  }
  if (parsed.protocol !== 'https:') throw new Error('Webhook 地址必须使用 HTTPS')
  if (isBlockedPrivateHost(parsed.hostname)) throw new Error('Webhook 地址不允许指向内网或回环主机')
  return parsed.toString()
}

export function normalizeTelegramToken(raw: string): string {
  const trimmed = raw.trim()
  if (!/^\d{5,15}:[A-Za-z0-9_-]{20,80}$/u.test(trimmed)) {
    throw new Error('Telegram Bot Token 格式无效（形如 123456789:ABCdef...）')
  }
  return trimmed
}

export function normalizeTelegramChatId(raw: string): string {
  const trimmed = raw.trim()
  if (!/^-?\d{4,20}$/u.test(trimmed)) {
    throw new Error('Telegram Chat ID 格式无效（应为数字或负号开头的群 ID）')
  }
  return trimmed
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  mkdirSync(dirname(filePath), { recursive: true })
  const tmp = `${filePath}.${Date.now().toString(36)}.tmp`
  writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, filePath)
}

function readJsonSafe<T>(filePath: string, fallback: T): T {
  try {
    if (!existsSync(filePath)) return fallback
    return JSON.parse(readFileSync(filePath, 'utf8')) as T
  } catch {
    return fallback
  }
}

export async function sendServerChanNotification(
  sendKey: string,
  title: string,
  desp: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  let key: string
  try {
    key = normalizeServerChanKey(sendKey)
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : '方糖 SendKey 格式无效' }
  }
  const url = `https://sctapi.ftqq.com/${encodeURIComponent(key)}.send`
  const body = new URLSearchParams({ title: title.slice(0, 64), desp: desp.slice(0, 2000) })
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded;charset=UTF-8' },
      body: body.toString(),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { ok: false, detail: `方糖接口返回 HTTP ${String(response.status)}` }
    const text = await response.text().catch(() => '')
    try {
      const parsed = JSON.parse(text) as { code?: number; message?: string }
      if (typeof parsed.code === 'number' && parsed.code !== 0) {
        return { ok: false, detail: parsed.message ? `方糖拒绝：${parsed.message}` : `方糖返回错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200 非 JSON 视为受理
    }
    return { ok: true, detail: '方糖推送已发送' }
  } catch (error) {
    return { ok: false, detail: `方糖请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function sendPushPlusNotification(
  rawToken: string,
  title: string,
  content: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  let token: string
  try {
    token = normalizePushPlusToken(rawToken)
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : 'PushPlus Token 格式无效' }
  }
  try {
    const response = await fetchImpl('https://www.pushplus.plus/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        token,
        title: title.slice(0, 64),
        content: content.slice(0, 2000),
        template: 'markdown',
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { ok: false, detail: `PushPlus 返回 HTTP ${String(response.status)}` }
    const text = await response.text().catch(() => '')
    try {
      const parsed = JSON.parse(text) as { code?: number; msg?: string }
      if (typeof parsed.code === 'number' && parsed.code !== 200) {
        return { ok: false, detail: parsed.msg ? `PushPlus 拒绝：${parsed.msg}` : `PushPlus 错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'PushPlus 推送已发送' }
  } catch (error) {
    return { ok: false, detail: `PushPlus 请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function sendBarkNotification(
  rawBarkUrl: string,
  title: string,
  body: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  let baseUrl: string
  try {
    baseUrl = normalizeBarkUrl(rawBarkUrl)
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : 'Bark 地址格式无效' }
  }
  try {
    const response = await fetchImpl(baseUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({
        title: title.slice(0, 64),
        body: body.slice(0, 1000),
        group: '陪伴空间',
        level: 'timeSensitive',
      }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { ok: false, detail: `Bark 返回 HTTP ${String(response.status)}` }
    const text = await response.text().catch(() => '')
    try {
      const parsed = JSON.parse(text) as { code?: number; message?: string }
      if (typeof parsed.code === 'number' && parsed.code !== 200) {
        return { ok: false, detail: parsed.message ? `Bark 拒绝：${parsed.message}` : `Bark 错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'Bark 推送已发送' }
  } catch (error) {
    return { ok: false, detail: `Bark 请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function sendWebhookNotification(
  rawUrl: string,
  title: string,
  content: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  let url: string
  try {
    url = normalizeWebhookUrl(rawUrl)
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : 'Webhook 地址无效' }
  }
  const provider = detectWebhookProvider(url) ?? 'generic'
  const payload =
    provider === 'dingtalk'
      ? { msgtype: 'markdown', markdown: { title, text: `### ${title}\n\n${content}` } }
      : provider === 'wecom'
        ? { msgtype: 'markdown', markdown: { content: `### ${title}\n${content}` } }
        : provider === 'feishu'
          ? { msg_type: 'text', content: { text: `${title}\n${content}` } }
          : { title, text: content, timestamp: new Date().toISOString() }
  const label =
    provider === 'dingtalk' ? '钉钉机器人' : provider === 'wecom' ? '企业微信机器人' : provider === 'feishu' ? '飞书机器人' : 'Webhook'
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { ok: false, detail: `${label}返回 HTTP ${String(response.status)}` }
    const text = await response.text().catch(() => '')
    try {
      const parsed = JSON.parse(text) as { errcode?: number; code?: number; errmsg?: string; msg?: string }
      const errCode = parsed.errcode ?? parsed.code
      if (typeof errCode === 'number' && errCode !== 0) {
        return { ok: false, detail: `${label}拒绝：${parsed.errmsg ?? parsed.msg ?? String(errCode)}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: `${label}推送已发送` }
  } catch (error) {
    return { ok: false, detail: `${label}请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

export async function sendTelegramNotification(
  rawToken: string,
  rawChatId: string,
  title: string,
  content: string,
  fetchImpl: typeof fetch = globalThis.fetch,
): Promise<{ readonly ok: boolean; readonly detail: string }> {
  let token: string
  let chatId: string
  try {
    token = normalizeTelegramToken(rawToken)
    chatId = normalizeTelegramChatId(rawChatId)
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : 'Telegram 参数格式无效' }
  }
  const url = `https://api.telegram.org/bot${encodeURIComponent(token)}/sendMessage`
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json;charset=UTF-8' },
      body: JSON.stringify({ chat_id: chatId, text: `${title}\n\n${content}` }),
      signal: AbortSignal.timeout(10_000),
    })
    if (!response.ok) return { ok: false, detail: `Telegram 返回 HTTP ${String(response.status)}` }
    const text = await response.text().catch(() => '')
    try {
      const parsed = JSON.parse(text) as { ok?: boolean; description?: string }
      if (parsed.ok === false) {
        return { ok: false, detail: `Telegram 拒绝：${parsed.description ?? '未知错误'}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'Telegram 推送已发送' }
  } catch (error) {
    return { ok: false, detail: `Telegram 请求失败：${error instanceof Error ? error.message : String(error)}` }
  }
}

interface PersistedState {
  readonly platforms: Record<string, PlatformWatchRecord>
  readonly events: ConnectionAlertEvent[]
}

export function createConnectionAlertService(deps: ConnectionAlertDeps) {
  const now = deps.now ?? (() => Date.now())
  const configPath = join(deps.dataDir, 'connection-alert.json')
  const statePath = join(deps.dataDir, 'connection-alert-state.json')

  let config: ConnectionAlertConfig = (() => {
    const raw = readJsonSafe<Partial<ConnectionAlertConfig>>(configPath, {})
    return {
      enabled: typeof raw.enabled === 'boolean' ? raw.enabled : DEFAULT_CONFIG.enabled,
      autoReconnectFirst: typeof raw.autoReconnectFirst === 'boolean' ? raw.autoReconnectFirst : DEFAULT_CONFIG.autoReconnectFirst,
      notifyViaServerChan: typeof raw.notifyViaServerChan === 'boolean' ? raw.notifyViaServerChan : DEFAULT_CONFIG.notifyViaServerChan,
      ...(typeof raw.serverChanKey === 'string' && raw.serverChanKey.trim().length > 0 ? { serverChanKey: raw.serverChanKey.trim() } : {}),
      notifyViaPushPlus: typeof raw.notifyViaPushPlus === 'boolean' ? raw.notifyViaPushPlus : DEFAULT_CONFIG.notifyViaPushPlus,
      ...(typeof raw.pushPlusToken === 'string' && raw.pushPlusToken.trim().length > 0 ? { pushPlusToken: raw.pushPlusToken.trim() } : {}),
      notifyViaBark: typeof raw.notifyViaBark === 'boolean' ? raw.notifyViaBark : DEFAULT_CONFIG.notifyViaBark,
      ...(typeof raw.barkUrl === 'string' && raw.barkUrl.trim().length > 0 ? { barkUrl: raw.barkUrl.trim() } : {}),
      notifyViaWebhook: typeof raw.notifyViaWebhook === 'boolean' ? raw.notifyViaWebhook : DEFAULT_CONFIG.notifyViaWebhook,
      ...(typeof raw.webhookUrl === 'string' && raw.webhookUrl.trim().length > 0 ? { webhookUrl: raw.webhookUrl.trim() } : {}),
      notifyViaTelegram: typeof raw.notifyViaTelegram === 'boolean' ? raw.notifyViaTelegram : DEFAULT_CONFIG.notifyViaTelegram,
      ...(typeof raw.telegramBotToken === 'string' && raw.telegramBotToken.trim().length > 0 ? { telegramBotToken: raw.telegramBotToken.trim() } : {}),
      ...(typeof raw.telegramChatId === 'string' && raw.telegramChatId.trim().length > 0 ? { telegramChatId: raw.telegramChatId.trim() } : {}),
    }
  })()

  const loadedState = readJsonSafe<PersistedState>(statePath, { platforms: {}, events: [] })
  const watched = new Map<string, PlatformWatchRecord>(Object.entries(loadedState.platforms ?? {}))
  const events: ConnectionAlertEvent[] = Array.isArray(loadedState.events) ? loadedState.events.slice(0, MAX_EVENTS) : []

  let evaluating = false

  function persistConfig(): void {
    try {
      writeJsonAtomic(configPath, config)
    } catch (error) {
      deps.log?.('warn', `[connection-alert] 保存配置失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function persistState(): void {
    try {
      writeJsonAtomic(statePath, {
        platforms: Object.fromEntries(watched.entries()),
        events: events.slice(0, MAX_EVENTS),
      })
    } catch (error) {
      deps.log?.('warn', `[connection-alert] 保存状态失败：${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function pushEvent(entry: Omit<ConnectionAlertEvent, 'id' | 'at'>): void {
    const at = new Date(now()).toISOString()
    events.unshift({
      id: `ca-${now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at,
      ...entry,
    })
    if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
  }

  function publicConfig(): ConnectionAlertPublicConfig {
    const serverChanKeyMask = maskSecret(config.serverChanKey)
    const pushPlusTokenMask = maskSecret(config.pushPlusToken)
    const barkUrlMask = maskUrl(config.barkUrl)
    const webhookUrlMask = maskUrl(config.webhookUrl)
    const webhookProvider = detectWebhookProvider(config.webhookUrl)
    const telegramTokenMask = maskSecret(config.telegramBotToken)
    return {
      enabled: config.enabled,
      autoReconnectFirst: config.autoReconnectFirst,
      notifyViaServerChan: config.notifyViaServerChan,
      serverChanConfigured: Boolean(config.serverChanKey),
      ...(serverChanKeyMask ? { serverChanKeyMask } : {}),
      notifyViaPushPlus: config.notifyViaPushPlus,
      pushPlusConfigured: Boolean(config.pushPlusToken),
      ...(pushPlusTokenMask ? { pushPlusTokenMask } : {}),
      notifyViaBark: config.notifyViaBark,
      barkConfigured: Boolean(config.barkUrl),
      ...(barkUrlMask ? { barkUrlMask } : {}),
      notifyViaWebhook: config.notifyViaWebhook,
      webhookConfigured: Boolean(config.webhookUrl),
      ...(webhookUrlMask ? { webhookUrlMask } : {}),
      ...(webhookProvider ? { webhookProvider } : {}),
      notifyViaTelegram: config.notifyViaTelegram,
      telegramConfigured: Boolean(config.telegramBotToken && config.telegramChatId),
      ...(telegramTokenMask ? { telegramTokenMask } : {}),
      ...(config.telegramChatId ? { telegramChatId: config.telegramChatId } : {}),
    }
  }

  function snapshot(): ConnectionAlertSnapshotView {
    return {
      config: publicConfig(),
      platforms: [...watched.values()],
      events: [...events],
    }
  }

  function updateSecret(
    current: string | undefined,
    incoming: string | undefined,
    normalize: (val: string) => string,
  ): string | undefined {
    if (incoming === undefined) return current
    const trimmed = incoming.trim()
    if (trimmed === '') return undefined
    return normalize(trimmed)
  }

  function updateConfig(patch: ConnectionAlertConfigPatch): ConnectionAlertPublicConfig {
    const serverChanKey = updateSecret(config.serverChanKey, patch.serverChanKey, normalizeServerChanKey)
    const pushPlusToken = updateSecret(config.pushPlusToken, patch.pushPlusToken, normalizePushPlusToken)
    const barkUrl = updateSecret(config.barkUrl, patch.barkUrl, normalizeBarkUrl)
    const webhookUrl = updateSecret(config.webhookUrl, patch.webhookUrl, normalizeWebhookUrl)
    const telegramBotToken = updateSecret(config.telegramBotToken, patch.telegramBotToken, normalizeTelegramToken)
    const telegramChatId = updateSecret(config.telegramChatId, patch.telegramChatId, normalizeTelegramChatId)

    config = {
      enabled: typeof patch.enabled === 'boolean' ? patch.enabled : config.enabled,
      autoReconnectFirst: typeof patch.autoReconnectFirst === 'boolean' ? patch.autoReconnectFirst : config.autoReconnectFirst,
      notifyViaServerChan: typeof patch.notifyViaServerChan === 'boolean' ? patch.notifyViaServerChan : config.notifyViaServerChan,
      ...(serverChanKey ? { serverChanKey } : {}),
      notifyViaPushPlus: typeof patch.notifyViaPushPlus === 'boolean' ? patch.notifyViaPushPlus : config.notifyViaPushPlus,
      ...(pushPlusToken ? { pushPlusToken } : {}),
      notifyViaBark: typeof patch.notifyViaBark === 'boolean' ? patch.notifyViaBark : config.notifyViaBark,
      ...(barkUrl ? { barkUrl } : {}),
      notifyViaWebhook: typeof patch.notifyViaWebhook === 'boolean' ? patch.notifyViaWebhook : config.notifyViaWebhook,
      ...(webhookUrl ? { webhookUrl } : {}),
      notifyViaTelegram: typeof patch.notifyViaTelegram === 'boolean' ? patch.notifyViaTelegram : config.notifyViaTelegram,
      ...(telegramBotToken ? { telegramBotToken } : {}),
      ...(telegramChatId ? { telegramChatId } : {}),
    }
    persistConfig()
    return publicConfig()
  }

  async function testChannel(input: ConnectionAlertTestInput = {}): Promise<{ readonly ok: boolean; readonly detail: string }> {
    const channel: AlertChannelKind = input.channel ?? 'serverchan'
    const timeStr = formatLocalTimestamp(now())
    const title = '【掉线提醒 · 测试】QQ 掉线模拟通知'
    const markdownBody = [
      '### ⚠️ QQ 已掉线（测试演练）',
      '',
      '- **掉线平台**：QQ（`qq`）',
      `- **发现时间**：${timeStr}`,
      '- **掉线原因**：测试推送通道连通性（非真实掉线）',
      '- **自动重连**：测试模式（真实场景将优先自动重连）',
      '- **状态确认**：收到本条消息即表示该外部提醒通道已完全打通 ✅',
    ].join('\n')
    const plainBody = `【掉线平台】QQ（测试演练）\n【发现时间】${timeStr}\n【状态】该外部掉线提醒通道已完全打通。`

    if (channel === 'serverchan') {
      const key = input.serverChanKey?.trim() || config.serverChanKey
      if (!key) return { ok: false, detail: '尚未配置方糖 SendKey' }
      return sendServerChanNotification(key, title, markdownBody, deps.fetchImpl)
    }
    if (channel === 'pushplus') {
      const token = input.pushPlusToken?.trim() || config.pushPlusToken
      if (!token) return { ok: false, detail: '尚未配置 PushPlus Token' }
      return sendPushPlusNotification(token, title, markdownBody, deps.fetchImpl)
    }
    if (channel === 'bark') {
      const url = input.barkUrl?.trim() || config.barkUrl
      if (!url) return { ok: false, detail: '尚未配置 Bark Key 或推送地址' }
      return sendBarkNotification(url, title, plainBody, deps.fetchImpl)
    }
    if (channel === 'webhook') {
      const url = input.webhookUrl?.trim() || config.webhookUrl
      if (!url) return { ok: false, detail: '尚未配置群机器人 Webhook 地址' }
      return sendWebhookNotification(url, title, markdownBody, deps.fetchImpl)
    }
    if (channel === 'telegram') {
      const token = input.telegramBotToken?.trim() || config.telegramBotToken
      const chatId = input.telegramChatId?.trim() || config.telegramChatId
      if (!token || !chatId) return { ok: false, detail: '请填写完整的 Telegram Bot Token 与 Chat ID' }
      return sendTelegramNotification(token, chatId, title, plainBody, deps.fetchImpl)
    }
    return { ok: false, detail: '未知通知渠道' }
  }

  async function testServerChan(overrideKey?: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    return testChannel({ channel: 'serverchan', ...(overrideKey ? { serverChanKey: overrideKey } : {}) })
  }

  async function evaluate(items: readonly PlatformStatusSnapshot[]): Promise<void> {
    if (evaluating) return
    evaluating = true
    let stateChanged = false
    try {
      const nowMs = now()
      const nowIso = new Date(nowMs).toISOString()
      const kindOf = (item: PlatformStatusSnapshot): { readonly kind: string; readonly reason?: string } =>
        'state' in item ? item.state : item
      const onlinePlatforms = items
        .filter((item) => kindOf(item).kind === 'connected')
        .map((item) => item.id)

      for (const item of items) {
        const pid = item.id
        const prev = watched.get(pid)
        const status = kindOf(item)
        const kind = status.kind

        if (kind === 'connected') {
          const wasAlertedOrDropped = prev !== undefined && (prev.lastState === 'disconnected' || prev.openThreadMemoryId !== undefined)
          if (prev?.openThreadMemoryId !== undefined) {
            await deps.resolveOpenThread?.(prev.openThreadMemoryId, pid).catch(() => {})
          }
          if (wasAlertedOrDropped && prev?.alertedAt !== undefined) {
            pushEvent({
              platform: pid,
              kind: 'recovered',
              summary: `${PLATFORM_DISPLAY_NAME[pid] ?? pid} 已恢复在线，未完话头已自动收口`,
            })
            deps.log?.('info', `[connection-alert] ${pid} 已恢复在线`)
          }
          const nextRec: PlatformWatchRecord = {
            platform: pid,
            everConnected: true,
            lastState: 'connected',
            consecutiveFailures: 0,
            reconnectAttempts: 0,
            lastConnectedAt: nowIso,
          }
          if (!prev || !prev.everConnected || prev.lastState !== 'connected' || prev.openThreadMemoryId !== undefined) {
            stateChanged = true
          }
          watched.set(pid, nextRec)
          continue
        }

        // 从未连上过的平台：绝不触发掉线提醒
        if (!prev?.everConnected) {
          if (!prev) {
            watched.set(pid, {
              platform: pid,
              everConnected: false,
              lastState: 'unconfigured',
              consecutiveFailures: 0,
              reconnectAttempts: 0,
            })
            stateChanged = true
          }
          continue
        }

        const reason = status.reason?.trim() || '连接已断开'
        const failures = prev.consecutiveFailures + 1
        let reconnectAttempts = prev.reconnectAttempts
        let alertedAt = prev.alertedAt
        let openThreadMemoryId = prev.openThreadMemoryId
        stateChanged = true

        // 1. 若开启自动重连：发现掉线优先由 Agent 自行重连（独立于外部提醒开关）
        let triedAutoReconnect = false
        if (config.autoReconnectFirst && deps.attemptReconnect !== undefined && reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          triedAutoReconnect = true
          reconnectAttempts += 1
          const reconnected = await deps.attemptReconnect(pid).catch(() => false)
          if (reconnected) {
            if (openThreadMemoryId !== undefined) {
              await deps.resolveOpenThread?.(openThreadMemoryId, pid).catch(() => {})
            }
            pushEvent({
              platform: pid,
              kind: 'reconnected',
              summary: `${PLATFORM_DISPLAY_NAME[pid] ?? pid} 掉线后已自动重连成功`,
            })
            deps.log?.('info', `[connection-alert] ${pid} 自动重连成功`)
            watched.set(pid, {
              platform: pid,
              everConnected: true,
              lastState: 'connected',
              consecutiveFailures: 0,
              reconnectAttempts: 0,
              lastConnectedAt: nowIso,
            })
            continue
          }
        }

        // 2. 发现掉线即刻提醒（无冷却时间限制；同一轮持续掉线仅提醒一次，恢复后再掉线会立即再次提醒）
        if (alertedAt === undefined) {
          const pName = PLATFORM_DISPLAY_NAME[pid] ?? pid
          const timeStr = formatLocalTimestamp(nowMs)
          const fallbackOnline = onlinePlatforms.filter((id) => id !== pid)
          const onlineSummary = fallbackOnline.length > 0
            ? fallbackOnline.map((id) => PLATFORM_DISPLAY_NAME[id] ?? id).join('、')
            : '暂无其他在线平台'
          const reconnectSummary = config.autoReconnectFirst
            ? (triedAutoReconnect ? `已自动尝试重连（第 ${String(reconnectAttempts)} 次），未能恢复` : '已达自动重连上限，未能恢复')
            : '未开启自动重连'

          const title = `【掉线提醒】${pName} 已掉线`
          const bodyText = [
            `### ⚠️ ${pName} 已掉线`,
            '',
            `- **掉线平台**：${pName}（\`${pid}\`）`,
            `- **发现时间**：${timeStr}`,
            `- **掉线原因**：${reason}`,
            `- **自动重连**：${reconnectSummary}`,
            `- **当前在线**：${onlineSummary}`,
            `- **处理建议**：请打开陪伴空间「连接 → 平台」重新扫码或检查协议端状态。`,
          ].join('\n')
          const plainBody = [
            `【掉线平台】${pName}`,
            `【发现时间】${timeStr}`,
            `【掉线原因】${reason}`,
            `【自动重连】${reconnectSummary}`,
            `【当前在线】${onlineSummary}`,
            `请打开陪伴空间「连接 → 平台」重新连接。`,
          ].join('\n')

          let anySent = false

          // 固有能力（不受外部「掉线提醒」开关限制）：始终由 Agent 通过其他在线平台自然联系主人并记入未完话头记忆
          if (deps.notifyViaAgent !== undefined) {
            const agentRes = await deps.notifyViaAgent({
              droppedPlatform: pid,
              droppedName: pName,
              reason,
              onlinePlatforms: fallbackOnline,
            }).catch((err: unknown) => ({
              ok: false as const,
              detail: err instanceof Error ? err.message : String(err),
            }))
            if (agentRes.ok) {
              anySent = true
              if (agentRes.memoryId) openThreadMemoryId = agentRes.memoryId
              pushEvent({
                platform: pid,
                kind: 'alerted-agent',
                ...(agentRes.viaPlatform ? { viaPlatform: agentRes.viaPlatform } : {}),
                summary: `${pName} 掉线，已由 Agent 经由 ${PLATFORM_DISPLAY_NAME[agentRes.viaPlatform ?? ''] ?? agentRes.viaPlatform ?? '在线平台'} 联系主人并记入未完话头`,
              })
              deps.log?.('info', `[connection-alert] ${pid} 掉线已通过 Agent 通知主人`)
            } else {
              pushEvent({
                platform: pid,
                kind: 'alert-failed',
                summary: `${pName} 掉线，Agent 跨平台联系未送达：${agentRes.detail}`,
              })
            }
          }

          // 外部多渠道并行推送（仅在「掉线提醒」开关开启时触发）
          if (config.enabled) {
            const externalJobs: Array<Promise<void>> = []

            if (config.notifyViaServerChan && config.serverChanKey) {
              externalJobs.push(
                sendServerChanNotification(config.serverChanKey, title, bodyText, deps.fetchImpl).then((res) => {
                  if (res.ok) {
                    anySent = true
                    pushEvent({ platform: pid, kind: 'alerted-serverchan', summary: `${pName} 掉线，已通过方糖（Server酱）推送给主人` })
                  } else {
                    pushEvent({ platform: pid, kind: 'alert-failed', summary: `${pName} 掉线，方糖推送失败：${res.detail}` })
                  }
                }),
              )
            }

            if (config.notifyViaPushPlus && config.pushPlusToken) {
              externalJobs.push(
                sendPushPlusNotification(config.pushPlusToken, title, bodyText, deps.fetchImpl).then((res) => {
                  if (res.ok) {
                    anySent = true
                    pushEvent({ platform: pid, kind: 'alerted-pushplus', summary: `${pName} 掉线，已通过 PushPlus 推送给主人` })
                  } else {
                    pushEvent({ platform: pid, kind: 'alert-failed', summary: `${pName} 掉线，PushPlus 推送失败：${res.detail}` })
                  }
                }),
              )
            }

            if (config.notifyViaBark && config.barkUrl) {
              externalJobs.push(
                sendBarkNotification(config.barkUrl, title, plainBody, deps.fetchImpl).then((res) => {
                  if (res.ok) {
                    anySent = true
                    pushEvent({ platform: pid, kind: 'alerted-bark', summary: `${pName} 掉线，已通过 Bark 推送到主人手机` })
                  } else {
                    pushEvent({ platform: pid, kind: 'alert-failed', summary: `${pName} 掉线，Bark 推送失败：${res.detail}` })
                  }
                }),
              )
            }

            if (config.notifyViaWebhook && config.webhookUrl) {
              externalJobs.push(
                sendWebhookNotification(config.webhookUrl, title, bodyText, deps.fetchImpl).then((res) => {
                  if (res.ok) {
                    anySent = true
                    pushEvent({ platform: pid, kind: 'alerted-webhook', summary: `${pName} 掉线，${res.detail}` })
                  } else {
                    pushEvent({ platform: pid, kind: 'alert-failed', summary: `${pName} 掉线，群机器人推送失败：${res.detail}` })
                  }
                }),
              )
            }

            if (config.notifyViaTelegram && config.telegramBotToken && config.telegramChatId) {
              externalJobs.push(
                sendTelegramNotification(config.telegramBotToken, config.telegramChatId, title, plainBody, deps.fetchImpl).then((res) => {
                  if (res.ok) {
                    anySent = true
                    pushEvent({ platform: pid, kind: 'alerted-telegram', summary: `${pName} 掉线，已通过 Telegram Bot 推送给主人` })
                  } else {
                    pushEvent({ platform: pid, kind: 'alert-failed', summary: `${pName} 掉线，Telegram 推送失败：${res.detail}` })
                  }
                }),
              )
            }

            if (externalJobs.length > 0) await Promise.all(externalJobs)
          }

          if (anySent) alertedAt = nowIso
        }

        watched.set(pid, {
          platform: pid,
          everConnected: true,
          lastState: 'disconnected',
          consecutiveFailures: failures,
          reconnectAttempts,
          ...(prev.lastConnectedAt === undefined ? {} : { lastConnectedAt: prev.lastConnectedAt }),
          lastDisconnectedAt: prev.lastState === 'disconnected' && prev.lastDisconnectedAt ? prev.lastDisconnectedAt : nowIso,
          ...(alertedAt === undefined ? {} : { alertedAt }),
          ...(openThreadMemoryId === undefined ? {} : { openThreadMemoryId }),
          lastReason: reason,
        })
      }

      if (stateChanged) persistState()
    } finally {
      evaluating = false
    }
  }

  return {
    snapshot,
    getConfig: publicConfig,
    updateConfig,
    testChannel,
    testServerChan,
    evaluate,
  }
}
