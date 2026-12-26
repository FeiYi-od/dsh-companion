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
  /** 仅限制 Agent 消息；外部通道仍可独立送达。重启时未结束的发送按回执不明处理。 */
  readonly agentNotice?: 'pending' | 'uncertain'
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
  readonly uncertain?: boolean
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
  /** 由宿主控制实际尝试次数和退避，retry 等下一轮有效离线快照。 */
  readonly recover?: (platform: string, reason: string) => Promise<'restored' | 'retry' | 'manual'>
  readonly observed?: (platform: string, online: boolean, reason: string, everConnected: boolean) => void
  readonly notifyViaAgent?: (input: {
    readonly droppedPlatform: string
    readonly droppedName: string
    readonly reason: string
    readonly onlinePlatforms: readonly string[]
    /** 宿主在异步生成后、提交发送前复核本轮掉线是否仍然有效。 */
    readonly isCurrent?: () => boolean
  }) => Promise<{
    readonly ok: boolean
    readonly uncertain?: boolean
    readonly viaPlatform?: string
    readonly memoryId?: string
    readonly detail: string
  }>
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
        return { ok: false, detail: `方糖返回错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200 非 JSON 视为受理
    }
    return { ok: true, detail: '方糖推送已发送' }
  } catch {
    return { ok: false, detail: `方糖请求失败，请检查网络和通道设置` }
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
        return { ok: false, detail: `PushPlus 错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'PushPlus 推送已发送' }
  } catch {
    return { ok: false, detail: `PushPlus 请求失败，请检查网络和通道设置` }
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
        return { ok: false, detail: `Bark 错误码 ${String(parsed.code)}` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'Bark 推送已发送' }
  } catch {
    return { ok: false, detail: `Bark 请求失败，请检查网络和通道设置` }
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
        return { ok: false, detail: `${label}拒绝了推送请求` }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: `${label}推送已发送` }
  } catch {
    return { ok: false, detail: `${label}请求失败，请检查网络和通道设置` }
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
        return { ok: false, detail: 'Telegram 拒绝了推送请求' }
      }
    } catch {
      // HTTP 200
    }
    return { ok: true, detail: 'Telegram 推送已发送' }
  } catch {
    return { ok: false, detail: `Telegram 请求失败，请检查网络和通道设置` }
  }
}

interface PersistedState {
  readonly platforms: Record<string, PlatformWatchRecord>
  readonly events: ConnectionAlertEvent[]
}

function supported(id: unknown): id is AlertPlatformId {
  return typeof id === 'string' && id !== 'xiaohongshu' && Object.hasOwn(PLATFORM_DISPLAY_NAME, id)
}

// 探测错误可能含账号、地址、密钥和远端正文。仅转交故障信号，优先保留风控和登录判据，
// 避免“通道不可达：登录过期”之类的包装错误导致宿主误判为可重试的网络故障。
function publicReason(raw: string, online = false): string {
  const text = raw.trim().replace(/\s+/gu, ' ')
  if (online) return text.includes('写签名熔断') ? '写签名熔断中（只读可用）' : ''
  const limited = /(?:HTTP ?)?\b429\b|限流|受限|风控|验证码|暂时暂停|封禁|risk|challenge|验证|频繁/iu.exec(text)
  if (limited) return limited[0]
  if (/频率限制|请求过多|rate limit|账号冻结|暂停|too many requests/iu.test(text)) return '平台暂时受限'
  const auth = /(?:HTTP ?)?\b(?:401|403)\b|被踢下线|异地登录|登录(?:态|状态)?(?:已)?(?:过期|失效)|(?:尚未|还没|未|等待扫码|等待|重新)登录|等待扫码|凭据失效|授权过期|未授权|unauthorized|login required|not logged in/iu.exec(text)
  if (auth) return auth[0]
  if (/cookie|auth|登录|扫码|凭据|过期|失效|forbidden|token.*(?:expired|invalid)/iu.test(text)) return '登录状态失效'
  const service = /ECONNREFUSED|通道没起来|通道未启动|进程退出|服务停止/iu.exec(text)
  if (service) return service[0]
  if (/refused|没起来/iu.test(text)) return '通道未启动'
  const network = /ECONNRESET|ENOTFOUND|EAI_AGAIN|timeout|(?:网络|连接|通道|服务|探测|请求|WS|WebSocket) ?超时/iu.exec(text)
  if (network) return network[0]
  if (/连不上|fetch failed|socket|network|timed ?out|超时/iu.test(text)) return '网络连接失败'
  const signal = /(?:网络|连接|通道|服务|探测|请求|WS|WebSocket) ?(?:已)?(?:断开|断连|中断|异常|故障|失败|不可达|不可用|未启动|没起来|离线|断了)|(?:HTTP ?)?\b(?:408|5\d\d)\b|offline|disconnected|断线|掉线|离线|断开/iu.exec(text)
  return signal?.[0] ?? (text.includes('网络') ? '网络连接失败' : '连接已断开')
}

const inactiveKind = /^(?:not[-_]implemented|not[-_]configured|unconfigured|unsupported|disabled|logged[-_]?out|logout|signed[-_]?out|unbound)$/iu
const inactiveReason = /未装配|未配置|配置缺失|尚未接入|未接入|不支持|未实现|已禁用|已停用|未启用|(?:主动|手动|用户)(?:断开|下线|退出|登出)|已(?:退出登录|登出|解绑)|^(?:已退出|退出登录|登出)$|not[ _-](?:configured|implemented|supported)|unconfigured|unsupported|logged[ _-]?out|signed[ _-]?out|\blogout\b/iu

function eventSummary(platform: string, kind: ConnectionAlertEvent['kind'], via?: string, uncertain = false): string {
  const name = PLATFORM_DISPLAY_NAME[platform]
  const descriptions = {
    reconnected: '掉线后已自动重连成功',
    recovered: '已恢复在线',
    'alerted-agent': '掉线，已由 Agent 经由 ' + (via ? PLATFORM_DISPLAY_NAME[via] : '在线平台') + ' 联系主人',
    'alerted-serverchan': '掉线，已通过方糖（Server酱）推送给主人',
    'alerted-pushplus': '掉线，已通过 PushPlus 推送给主人',
    'alerted-bark': '掉线，已通过 Bark 推送到主人手机',
    'alerted-webhook': '掉线，已通过群机器人推送给主人',
    'alerted-telegram': '掉线，已通过 Telegram Bot 推送给主人',
    'alert-failed': uncertain ? '掉线，Agent 消息回执不明，本轮不再自动重发' : '掉线，提醒未送达',
  }
  return Object.hasOwn(descriptions, kind) ? name + ' ' + descriptions[kind] : ''
}

function memoryKey(value: unknown): value is string {
  return typeof value === 'string' && /^[\w:.-]{1,128}$/u.test(value)
}

const timestamp = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value) && Number.isFinite(Date.parse(value))
const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : 0

function unconfigured(platform: string): PlatformWatchRecord {
  return { platform, everConnected: false, lastState: 'unconfigured', consecutiveFailures: 0, reconnectAttempts: 0 }
}

// 兼容旧文件，只取已知字段。历史中来自平台或推送接口的任意错误正文不再展示或回写。
function restoredRecord(platform: string, row: PlatformWatchRecord): PlatformWatchRecord | undefined {
  if (!supported(platform) || row?.platform !== platform) return
  if (row.everConnected !== true || row.lastState === 'unconfigured') return unconfigured(platform)
  if (row.lastConnectedAt !== undefined && !timestamp(row.lastConnectedAt)) return
  const base = { platform, everConnected: true,
    ...(row.lastConnectedAt ? { lastConnectedAt: row.lastConnectedAt } : {}) }
  if (row.lastState === 'connected') return { ...base, lastState: 'connected', consecutiveFailures: 0, reconnectAttempts: 0 }
  if (row.lastState !== 'disconnected' || (typeof row.lastReason === 'string' && inactiveReason.test(row.lastReason))) return
  return {
    ...base, lastState: 'disconnected', consecutiveFailures: count(row.consecutiveFailures),
    reconnectAttempts: count(row.reconnectAttempts),
    ...(timestamp(row.lastDisconnectedAt) ? { lastDisconnectedAt: row.lastDisconnectedAt } : {}),
    ...(timestamp(row.alertedAt) ? { alertedAt: row.alertedAt } : {}),
    ...(row.agentNotice === 'pending' || row.agentNotice === 'uncertain' ? { agentNotice: row.agentNotice } : {}),
    ...(memoryKey(row.openThreadMemoryId) ? { openThreadMemoryId: row.openThreadMemoryId } : {}),
    ...(typeof row.lastReason === 'string' ? { lastReason: publicReason(row.lastReason) } : {}),
  }
}

export function createConnectionAlertService(deps: ConnectionAlertDeps) {
  const now = deps.now ?? (() => Date.now())
  const configPath = join(deps.dataDir, 'connection-alert.json')
  const statePath = join(deps.dataDir, 'connection-alert-state.json')

  let config: ConnectionAlertConfig = (() => {
    const raw = readJsonSafe<Partial<ConnectionAlertConfig>>(configPath, {}) ?? {}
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
  const watched = new Map<string, PlatformWatchRecord>()
  for (const [id, row] of Object.entries(loadedState?.platforms ?? {})) {
    const record = restoredRecord(id, row)
    if (record) watched.set(id, record)
  }
  const events: ConnectionAlertEvent[] = []
  if (Array.isArray(loadedState?.events)) {
    for (const event of loadedState.events.slice(0, MAX_EVENTS)) {
      if (!supported(event?.platform) || !timestamp(event.at) || typeof event.id !== 'string' ||
          !/^ca-[a-z0-9]+-[a-z0-9]{0,4}$/u.test(event.id) || typeof event.kind !== 'string') continue
      const { id, at, kind, platform } = event
      const via = supported(event.viaPlatform) ? event.viaPlatform : undefined
      const uncertain = kind === 'alert-failed' && event.uncertain === true
      const summary = eventSummary(platform, kind, via, uncertain)
      if (summary) events.push({ id, at, kind, platform, summary,
        ...(via ? { viaPlatform: via } : {}), ...(uncertain ? { uncertain } : {}) })
    }
  }

  // 同平台的进行中操作共享一个标识。上线、登出或移除配置立即使旧的异步结果失效。
  const inFlight = new Map<string, symbol>()
  const lifetime = new AbortController()
  const fetchChannel: typeof fetch = (input, init) => {
    lifetime.signal.throwIfAborted()
    const signal = init?.signal ? AbortSignal.any([lifetime.signal, init.signal]) : lifetime.signal
    return (deps.fetchImpl ?? globalThis.fetch)(input, { ...init, signal })
  }

  /** 仅结束本实例。保留跨重启的掉线、通知回执与去重状态。 */
  function dispose(): void {
    if (lifetime.signal.aborted) return
    inFlight.clear()
    lifetime.abort()
  }

  function persistConfig(): void {
    try {
      writeJsonAtomic(configPath, config)
    } catch {
      deps.log?.('warn', '[connection-alert] 保存配置失败')
    }
  }

  function persistState(): void {
    if (lifetime.signal.aborted) return
    try {
      writeJsonAtomic(statePath, {
        platforms: Object.fromEntries(watched.entries()),
        events: events.slice(0, MAX_EVENTS),
      })
    } catch {
      deps.log?.('warn', '[connection-alert] 保存状态失败')
    }
  }

  function pushEvent(platform: string, kind: ConnectionAlertEvent['kind'], via?: string, uncertain = false): void {
    const at = new Date(now()).toISOString()
    events.unshift({
      id: `ca-${now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      at,
      platform, kind, summary: eventSummary(platform, kind, via, uncertain),
      ...(via ? { viaPlatform: via } : {}),
      ...(uncertain ? { uncertain } : {}),
    })
    if (events.length > MAX_EVENTS) events.length = MAX_EVENTS
  }

  // 进程在提交消息与记录回执之间中断，无法判定主人是否已收到。只转换一次，保留外部兜底。
  let interrupted = false
  for (const [pid, record] of watched) {
    if (record.agentNotice !== 'pending') continue
    watched.set(pid, { ...record, agentNotice: 'uncertain' })
    pushEvent(pid, 'alert-failed', undefined, true)
    interrupted = true
  }
  if (interrupted) persistState()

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
      platforms: [...watched.values()].map(row => ({ ...row })),
      events: events.map(event => ({ ...event })),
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
    if (lifetime.signal.aborted) return publicConfig()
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
    if (lifetime.signal.aborted) return { ok: false, detail: '连接提醒已停止' }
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
      return sendServerChanNotification(key, title, markdownBody, fetchChannel)
    }
    if (channel === 'pushplus') {
      const token = input.pushPlusToken?.trim() || config.pushPlusToken
      if (!token) return { ok: false, detail: '尚未配置 PushPlus Token' }
      return sendPushPlusNotification(token, title, markdownBody, fetchChannel)
    }
    if (channel === 'bark') {
      const url = input.barkUrl?.trim() || config.barkUrl
      if (!url) return { ok: false, detail: '尚未配置 Bark Key 或推送地址' }
      return sendBarkNotification(url, title, plainBody, fetchChannel)
    }
    if (channel === 'webhook') {
      const url = input.webhookUrl?.trim() || config.webhookUrl
      if (!url) return { ok: false, detail: '尚未配置群机器人 Webhook 地址' }
      return sendWebhookNotification(url, title, markdownBody, fetchChannel)
    }
    if (channel === 'telegram') {
      const token = input.telegramBotToken?.trim() || config.telegramBotToken
      const chatId = input.telegramChatId?.trim() || config.telegramChatId
      if (!token || !chatId) return { ok: false, detail: '请填写完整的 Telegram Bot Token 与 Chat ID' }
      return sendTelegramNotification(token, chatId, title, plainBody, fetchChannel)
    }
    return { ok: false, detail: '未知通知渠道' }
  }

  async function testServerChan(overrideKey?: string): Promise<{ readonly ok: boolean; readonly detail: string }> {
    return testChannel({ channel: 'serverchan', ...(overrideKey ? { serverChanKey: overrideKey } : {}) })
  }

  async function closeThread(id: string | undefined, platform: string): Promise<void> {
    if (lifetime.signal.aborted || !memoryKey(id)) return
    try { await deps.resolveOpenThread?.(id, platform) } catch {
      if (!lifetime.signal.aborted) deps.log?.('warn', '[connection-alert] 未完话头归档失败')
    }
  }

  /** 主动退出 / 解绑时同步撤销资格。即使旧回调晚于下一次登录返回，也不能影响新一轮。 */
  function forget(platform: string): void {
    if (lifetime.signal.aborted || !supported(platform)) return
    inFlight.delete(platform)
    const previous = watched.get(platform)
    watched.delete(platform)
    const size = events.length
    for (let i = size - 1; i >= 0; i--) {
      if (events[i]?.platform === platform) events.splice(i, 1)
    }
    if (previous || size !== events.length) persistState()
    if (previous?.openThreadMemoryId) void closeThread(previous.openThreadMemoryId, platform)
  }

  function connected(platform: string, at: string, automatic: boolean): void {
    const previous = watched.get(platform)
    inFlight.delete(platform)
    watched.set(platform, {
      platform, everConnected: true, lastState: 'connected', consecutiveFailures: 0, reconnectAttempts: 0,
      lastConnectedAt: at,
    })
    if (automatic || previous?.alertedAt) {
      pushEvent(platform, automatic ? 'reconnected' : 'recovered')
      deps.log?.('info', '[connection-alert] ' + platform + ' 已恢复在线')
    }
  }

  async function handleDrop(record: PlatformWatchRecord, token: symbol, online: readonly string[]): Promise<void> {
    const pid = record.platform
    const current = () => !lifetime.signal.aborted && inFlight.get(pid) === token
    const reason = record.lastReason ?? '连接已断开'
    let reconnectSummary = '未开启自动重连'
    try {
      if (!current()) return
      if (config.autoReconnectFirst) {
        let restored = false
        if (deps.recover) {
          // 宿主掌握重试预算。轮询命中退避也会返回 retry，不能在这里另计一次失败。
          let result: 'restored' | 'retry' | 'manual'
          try { result = await deps.recover(pid, reason) } catch { result = 'manual' }
          if (!current() || result === 'retry') return
          restored = result === 'restored'
          reconnectSummary = '未能自动恢复，需要手动检查'
        } else if (deps.attemptReconnect && record.reconnectAttempts < MAX_RECONNECT_ATTEMPTS) {
          record = { ...record, reconnectAttempts: record.reconnectAttempts + 1 }
          watched.set(pid, record)
          persistState()
          try { restored = await deps.attemptReconnect(pid) } catch { restored = false }
          if (!current()) return
          reconnectSummary = '已自动尝试重连（第 ' + record.reconnectAttempts + ' 次），未能恢复'
        } else {
          reconnectSummary = deps.attemptReconnect ? '已达自动重连上限，未能恢复' : '需手动检查连接'
        }
        if (restored) {
          connected(pid, new Date(now()).toISOString(), true)
          persistState()
          await closeThread(record.openThreadMemoryId, pid)
          return
        }
      }

      if (!current() || record.alertedAt) return
      const pName = PLATFORM_DISPLAY_NAME[pid]!
      const timeStr = formatLocalTimestamp(now())
      const fallbackOnline = online.filter(id => id !== pid && watched.get(id)?.lastState === 'connected')
      const onlineSummary = fallbackOnline.map(id => PLATFORM_DISPLAY_NAME[id]).join('、') || '暂无其他在线平台'
      const title = '【掉线提醒】' + pName + ' 已掉线'
      const bodyText = [
        '### ⚠️ ' + pName + ' 已掉线',
        '',
        '- **掉线平台**：' + pName + '（`' + pid + '`）',
        '- **发现时间**：' + timeStr,
        '- **掉线原因**：' + reason,
        '- **自动重连**：' + reconnectSummary,
        '- **当前在线**：' + onlineSummary,
        '- **处理建议**：请打开陪伴空间「连接 → 平台」重新扫码或检查协议端状态。',
      ].join('\n')
      const plainBody = [
        '【掉线平台】' + pName,
        '【发现时间】' + timeStr,
        '【掉线原因】' + reason,
        '【自动重连】' + reconnectSummary,
        '【当前在线】' + onlineSummary,
        '请打开陪伴空间「连接 → 平台」重新连接。',
      ].join('\n')

      // 首个成功回执立即落盘，避免慢通道尚未返回时重启导致另一通道重复提醒。
      function received(kind: ConnectionAlertEvent['kind'], via?: string, memoryId?: string): void {
        if (!current()) return
        pushEvent(pid, kind, via)
        if (kind !== 'alert-failed' && !record.alertedAt) {
          record = { ...record, alertedAt: new Date(now()).toISOString(),
            ...(memoryKey(memoryId) ? { openThreadMemoryId: memoryId } : {}) }
          watched.set(pid, record)
        }
        persistState()
      }

      // Agent 跨平台联系不依赖外部通道开关。
      if (deps.notifyViaAgent && !record.agentNotice) {
        const previous = record
        record = { ...previous, agentNotice: 'pending' }
        watched.set(pid, record)
        persistState()
        let response: Awaited<ReturnType<typeof deps.notifyViaAgent>>
        try {
          response = await deps.notifyViaAgent({
            droppedPlatform: pid, droppedName: pName, reason, onlinePlatforms: fallbackOnline, isCurrent: current,
          })
        } catch { response = { ok: false, uncertain: true, detail: '回执不明' } }
        if (!current()) {
          if (response.ok || response.uncertain) await closeThread(response.memoryId, pid)
          return
        }
        record = previous
        if (response.uncertain) {
          record = { ...previous, agentNotice: 'uncertain',
            ...(memoryKey(response.memoryId) ? { openThreadMemoryId: response.memoryId } : {}) }
        }
        watched.set(pid, record)
        if (response.uncertain) {
          pushEvent(pid, 'alert-failed', undefined, true)
          persistState()
        } else if (response.ok) {
          received('alerted-agent', supported(response.viaPlatform) ? response.viaPlatform : undefined, response.memoryId)
          deps.log?.('info', '[connection-alert] ' + pid + ' 掉线已通过 Agent 通知主人')
        } else received('alert-failed')
      }
      if (!config.enabled || !current()) return
      const jobs: Promise<void>[] = []
      function send(kind: AlertChannelKind, job: Promise<{ readonly ok: boolean }>) {
        jobs.push(job.then(res => received(res.ok ? `alerted-${kind}` : 'alert-failed'), () => received('alert-failed')))
      }
      if (config.notifyViaServerChan && config.serverChanKey)
        send('serverchan', sendServerChanNotification(config.serverChanKey, title, bodyText, fetchChannel))
      if (config.notifyViaPushPlus && config.pushPlusToken)
        send('pushplus', sendPushPlusNotification(config.pushPlusToken, title, bodyText, fetchChannel))
      if (config.notifyViaBark && config.barkUrl)
        send('bark', sendBarkNotification(config.barkUrl, title, plainBody, fetchChannel))
      if (config.notifyViaWebhook && config.webhookUrl)
        send('webhook', sendWebhookNotification(config.webhookUrl, title, bodyText, fetchChannel))
      if (config.notifyViaTelegram && config.telegramBotToken && config.telegramChatId)
        send('telegram', sendTelegramNotification(config.telegramBotToken, config.telegramChatId, title, plainBody, fetchChannel))
      await Promise.all(jobs)
    } finally {
      if (current()) inFlight.delete(pid)
    }
  }

  async function evaluate(items: readonly PlatformStatusSnapshot[]): Promise<void> {
    if (lifetime.signal.aborted) return
    // 同批矛盾快照不能证明掉线。明确停用优先，其次在线，每个平台每批最多处理一次。
    const batch = new Map<string, { online: boolean; reason: string } | null>()
    for (const item of items) {
      if (!supported(item?.id)) continue
      const status = 'state' in item ? item.state : item
      if (typeof status?.kind !== 'string') continue
      const raw = typeof status.reason === 'string' ? status.reason.trim() : ''
      if (inactiveKind.test(status.kind) || (status.kind === 'disconnected' && inactiveReason.test(raw))) {
        batch.set(item.id, null)
        continue
      }
      const online = status.kind === 'connected'
      if (!online && status.kind !== 'disconnected') continue
      const seen = batch.get(item.id)
      if (seen === null || seen?.online) continue
      batch.set(item.id, { online, reason: publicReason(raw, online) })
    }

    const at = new Date(now()).toISOString()
    const online: string[] = []
    const work: Array<() => Promise<void>> = []
    let dirty = false
    for (const [pid, status] of batch) {
      if (lifetime.signal.aborted) return
      if (!status) {
        forget(pid)
        continue
      }
      const prev = watched.get(pid)
      if (status.online) {
        online.push(pid)
        connected(pid, at, false)
        if (prev?.lastState !== 'connected') dirty = true
        if (prev?.openThreadMemoryId) work.push(() => closeThread(prev.openThreadMemoryId, pid))
      } else if (!prev?.everConnected) {
        if (!prev) {
          watched.set(pid, unconfigured(pid))
          dirty = true
        }
      } else if (!inFlight.has(pid)) {
        const token = Symbol(pid)
        const next: PlatformWatchRecord = {
          ...prev, lastState: 'disconnected', consecutiveFailures: prev.consecutiveFailures + 1,
          lastDisconnectedAt: prev.lastDisconnectedAt ?? at, lastReason: status.reason,
        }
        watched.set(pid, next)
        inFlight.set(pid, token)
        dirty = true
        work.push(() => handleDrop(next, token, online))
      }
      try {
        deps.observed?.(pid, status.online, status.reason, status.online || !!prev?.everConnected)
      } catch {
        deps.log?.('warn', '[connection-alert] 被动状态记录失败')
      }
    }
    if (dirty) persistState()
    await Promise.all(work.map(job => job()))
  }

  return {
    snapshot,
    getConfig: publicConfig,
    updateConfig,
    testChannel,
    testServerChan,
    evaluate,
    forget,
    dispose,
  }
}
