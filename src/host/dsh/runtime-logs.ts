import { randomUUID } from 'node:crypto'
import { createChannelJournal } from './channel-journal.ts'
import { closeSync, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import type { LogLevel } from '../../infrastructure/log-file.ts'

export const RUNTIME_LOG_LEVELS = ['info', 'warn', 'error'] as const satisfies readonly LogLevel[]
export const RUNTIME_LOG_CATEGORIES = ['lifecycle', 'channels', 'agent', 'memory', 'life', 'models', 'panel', 'other'] as const
export type RuntimeLogCategory = typeof RUNTIME_LOG_CATEGORIES[number]

interface EventDefinition {
  readonly category: RuntimeLogCategory
  readonly component: string
  readonly message: string
  readonly hint?: string
}

const EVENTS = {
  PLUGIN_START: { category: 'lifecycle', component: '插件', message: '陪伴插件开始初始化' },
  PLUGIN_ERROR: { category: 'lifecycle', component: '插件', message: '陪伴插件初始化失败', hint: '检查宿主日志中该时间的装配故障和数据库迁移状态。' },
  DATA_FALLBACK: { category: 'lifecycle', component: '数据目录', message: '数据目录回退到用户目录', hint: '检查宿主的陪伴数据目录配置。' },
  MIGRATION: { category: 'lifecycle', component: '数据库迁移', message: '数据库迁移步骤已执行' },
  SQLITE_UNAVAILABLE: { category: 'memory', component: 'SQLite', message: '记忆数据库运行时不可用', hint: '检查 DSH 当前 Node 版本与 SQLite 支持。' },
  QQ_READY: { category: 'channels', component: 'QQ', message: 'QQ 端点探测通过' },
  QQ_INBOUND_READY: { category: 'channels', component: 'QQ', message: 'QQ 入站连接已启动' },
  QQ_SETUP: { category: 'channels', component: 'QQ', message: 'QQ 端点未能完成启动', hint: '在「平台」核对端点配置、协议端运行状态和登录。' },
  QQ_AUTH: { category: 'channels', component: 'QQ', message: 'QQ 端点认证凭据不可用', hint: '在协议端与插件配置中核对对应令牌。' },
  QQ_PROBE: { category: 'channels', component: 'QQ', message: 'QQ 端点探测未通过', hint: '在「平台」检查 SnowLuma 或 NapCat 是否已登录，地址是否可达。' },
  QQ_MEDIA_ERROR: { category: 'channels', component: 'QQ', message: '入站媒体处理未完成', hint: '检查媒体资源是否可达及插件数据目录是否可以写入。' },
  BILI_START: { category: 'channels', component: 'B 站', message: 'B 站客户端开始轮询' },
  BILI_UNAVAILABLE: { category: 'channels', component: 'B 站', message: 'B 站通道请求未成功', hint: '在「平台」确认 B 站通道可达与账号登录状态。' },
  BILI_SEND_ERROR: { category: 'channels', component: 'B 站', message: 'B 站回复发送失败', hint: '检查通道登录状态和出站回执。' },
  BILI_SENT: { category: 'channels', component: 'B 站', message: 'B 站回复已发送' },
  CHANNEL_SEND_ERROR: { category: 'channels', component: '消息回发', message: '会话回复未能回发到平台', hint: '检查「平台」的通道状态以及出站回执。' },
  AGENT_QUEUED: { category: 'agent', component: '宿主会话', message: '平台对话已提交给宿主 Agent' },
  AGENT_RESUMED: { category: 'agent', component: '宿主会话', message: '宿主会话已从历史恢复' },
  AGENT_RESUME_ERROR: { category: 'agent', component: '宿主会话', message: '宿主会话恢复或创建失败', hint: '检查 DSH 主界面是否能创建会话及恢复历史。' },
  AGENT_TURN_ERROR: { category: 'agent', component: '回合', message: 'Agent 回合或会话事件处理异常', hint: '检查原生 DSH 会话状态和模型可用性。' },
  MEMORY_READY: { category: 'memory', component: '知识库', message: '知识库缓存已就绪' },
  MEMORY_ERROR: { category: 'memory', component: '记忆与知识库', message: '记忆沉淀或知识库读写失败', hint: '到「安全诊断」查看存储能力，核对记忆库与数据目录。' },
  LIFE_ERROR: { category: 'life', component: '生活引擎', message: '生活推进、日记或主动队列处理失败', hint: '检查「生活日程」「日记」及相关模型路由。' },
  LIFE_CLOCK_AHEAD: { category: 'life', component: '世界时钟', message: '世界时钟超前并触发校正', hint: '检查生活日程的补算时段，以及告警后是否继续推进。' },
  MODEL_ERROR: { category: 'models', component: '模型路由', message: '模型调用或回复生成未完成', hint: '检查「模型选择」对应任务的配置，并在 DSH 原生会话验证模型。' },
  MODEL_EMPTY_REPLY: { category: 'models', component: '平台回复', message: '模型未返回可发送文本', hint: '检查原生会话的回复结束状态和模型选路。' },
  PANEL_ERROR: { category: 'panel', component: '面板', message: '面板接口或会话校验出现故障', hint: '通过当前 DSH Web 启动入口打开面板，核对服务状态和登录。' },
  RUNTIME_SNAPSHOT_REPAIRED: { category: 'other', component: '运行诊断', message: '日志快照已恢复写入' },
  RUNTIME_SNAPSHOT_BLOCKED: { category: 'other', component: '运行诊断', message: '日志快照重写未成功', hint: '检查插件日志目录权限与可用空间。' },
  RUNTIME_CLOCK_REPAIRED: { category: 'life', component: '运行诊断', message: '生活时钟已与系统时间对齐' },
  RUNTIME_CLOCK_BLOCKED: { category: 'life', component: '运行诊断', message: '生活时钟对齐未成功', hint: '检查生活引擎的当前时钟。' },
  OTHER: { category: 'other', component: '插件', message: '插件记录了一条未分类告警', hint: '在宿主日志中按该时间核对上下文。' },
} as const satisfies Record<string, EventDefinition>

const CAPABILITIES: Readonly<Record<string, Pick<EventDefinition, 'category' | 'component'>>> = {
  'sqlite-runtime': { category: 'memory', component: 'SQLite 运行时' },
  'sqlite-fts5': { category: 'memory', component: '全文检索' },
  'identity-binding': { category: 'channels', component: '平台身份绑定' },
  'memory-core': { category: 'memory', component: '记忆库' },
  'turn-settlement': { category: 'memory', component: '记忆沉淀' },
  'life-engine': { category: 'life', component: '生活引擎' },
  'prompt-life-state': { category: 'life', component: '生活状态' },
  'proactive-scheduler': { category: 'life', component: '主动调度' },
  'persona-autofill': { category: 'life', component: '人设补全' },
  'panel-routes': { category: 'panel', component: '面板接口' },
  'outbound-share': { category: 'channels', component: '平台分享' },
  'outbound-transport': { category: 'channels', component: '出站传输' },
  'turn-entry': { category: 'agent', component: '会话入口' },
  'prompt-sections': { category: 'agent', component: 'Agent 提示词装配' },
  'security-gate': { category: 'agent', component: '工具权限守卫' },
  'tools': { category: 'agent', component: '陪伴工具' },
  'workspace-tools': { category: 'agent', component: '工作区工具' },
  'workspace-exec': { category: 'agent', component: '陪伴工作沙箱' },
}

const STATES = { available: '可用', degraded: '已降级', unavailable: '不可用' } as const
const CAUSES = {
  AUTH: '认证失败', CONNECTION: '连接失败', TIMEOUT: '请求超时', STORAGE: '存储失败',
  MODEL: '模型不可用', RATE_LIMIT: '触发限流',
} as const
type Cause = keyof typeof CAUSES

const EVENT_PATTERNS: readonly [keyof typeof EVENTS, RegExp][] = [
  ['RUNTIME_SNAPSHOT_REPAIRED', /^repair snapshot: repaired$/u],
  ['RUNTIME_SNAPSHOT_BLOCKED', /^repair snapshot: blocked$/u],
  ['RUNTIME_CLOCK_REPAIRED', /^repair clock: repaired$/u],
  ['RUNTIME_CLOCK_BLOCKED', /^repair clock: blocked$/u],
  ['PLUGIN_START', /^启动日志文件：/u],
  ['PLUGIN_ERROR', /^插件初始化失败/u],
  ['MIGRATION', /^migration:/u],
  ['SQLITE_UNAVAILABLE', /^node:sqlite 不可用/u],
  ['QQ_AUTH', /^端点 .+ 已配置但取不到 token：/u],
  ['QQ_PROBE', /^端点 .+ 已装配但探测未通过/u],
  ['QQ_READY', /^端点已装配：/u],
  ['QQ_INBOUND_READY', /^入站已启动：/u],
  ['QQ_SETUP', /^(?:QQ (?:端点装配|入站启动)失败|未装配端点|端点装配异常)/u],
  ['QQ_MEDIA_ERROR', /^入站媒体(?:下载失败|落盘失败|处理异常| MIME 认不出)/u],
  ['BILI_START', /^bilibili (?:客户端已启动|私信轮询已启动)/u],
  ['BILI_SEND_ERROR', /^(?:B 站回复发送失败|bilibili 私信拆条中途失败)/u],
  ['BILI_SENT', /^B 站回复已发出/u],
  ['BILI_UNAVAILABLE', /^bilibili (?:通道不可用|交付失败|轮询异常|拉私信(?:失败| HTTP |被拒)|扫码成功，但跳转地址里缺)/u],
  ['CHANNEL_SEND_ERROR', /^(?:模型回复回发失败|assistant 回复已生成，但没有发送通道|主动投递失败)/u],
  ['AGENT_QUEUED', /^(?:回合已入队|已新建宿主会话)/u],
  ['AGENT_RESUMED', /^已从磁盘恢复宿主会话/u],
  ['AGENT_RESUME_ERROR', /^(?:恢复宿主会话失败|建新会话也失败|旧会话[^：]*已换新会话)/u],
  ['AGENT_TURN_ERROR', /^(?:assistant 事件处理异常|回合钩子异常|runtime 未就绪)/u],
  ['MEMORY_READY', /^(?:knowledge )?知识库(?:就绪|缓存刷新)/u],
  ['MEMORY_ERROR', /^(?:knowledge )?(?:知识库加载失败|回执写入失败|沉淀失败|沉淀提取没成功|记忆(?:落库异常|回血写入失败|归档失败))/u],
  ['LIFE_CLOCK_AHEAD', /^(?:世界时钟超前|时钟回夹)/u],
  ['LIFE_ERROR', /^(?:主动 tick 异常|主动队列快照写入失败|换周检查失败|自动日记(?:检查失败|.*未写入)|日记预览读取失败|生活快照重置失败)/u],
  ['MODEL_EMPTY_REPLY', /^assistant\/message 里没有文本块/u],
  ['MODEL_ERROR', /^(?:回复生成失败|主动改写没拿到文本)/u],
  ['PANEL_ERROR', /^(?:面板端点异常|面板会话降级|panel-routes 安装抛错|panel-routes 降级)/u],
]

function causeOf(raw: string): Cause | undefined {
  if (/\b(?:401|403)\b|\b(?:unauthorized|forbidden|invalid_token)\b|认证失败|未登录|登录态失效|token 不可用/iu.test(raw)) return 'AUTH'
  if (/\b(?:429|rate.limit(?:ed)?)\b|限流/iu.test(raw)) return 'RATE_LIMIT'
  if (/\b(?:ETIMEDOUT|TimeoutError|timed out|timeout)\b|超时/iu.test(raw)) return 'TIMEOUT'
  if (/\b(?:ECONNREFUSED|ECONNRESET|ENETUNREACH|EHOSTUNREACH|ENOTFOUND|fetch failed)\b/iu.test(raw)) return 'CONNECTION'
  if (/\b(?:SQLITE_BUSY|SQLITE_CANTOPEN|SQLITE_CORRUPT|ENOSPC|EACCES|EROFS)\b/iu.test(raw)) return 'STORAGE'
  if (/\b(?:MODEL_UNAVAILABLE|MODEL_NOT_FOUND|PROVIDER_NOT_FOUND)\b|模型未配置/iu.test(raw)) return 'MODEL'
  return undefined
}

interface StoredEvent {
  readonly id: number
  readonly time: string
  readonly level: LogLevel
  readonly code: string
  readonly cause?: Cause
}

export interface RuntimeLogEntry extends StoredEvent, EventDefinition {
  readonly trace?: string
  readonly body?: string
}

export interface RuntimeLogQuery {
  readonly flow?: boolean
  readonly details?: boolean
  readonly level?: LogLevel
  readonly category?: RuntimeLogCategory
  readonly before?: number
  readonly limit?: number
  readonly q?: string
}

export interface RuntimeLogPage {
  readonly items: readonly RuntimeLogEntry[]
  readonly nextBefore?: number
  readonly retained: number
  readonly capacity: number
  readonly persistent: boolean
  readonly byLevel: Readonly<Record<LogLevel, number>>
  readonly byCategory: Readonly<Record<RuntimeLogCategory, number>>
}

export interface RuntimeLogStore {
  readonly journal?: ReturnType<typeof createChannelJournal>
  record(level: LogLevel, message: string): void
  recent(query?: RuntimeLogQuery): RuntimeLogPage
  snapshotStatus(): 'healthy' | 'blocked' | 'unavailable'
  flush(): void
}

const FILE_NAME = 'panel-runtime.json'
const MAX_FILE_BYTES = 512 * 1024
const CAPACITY = 512

function definitionOf(code: string): EventDefinition | undefined {
  if (Object.hasOwn(EVENTS, code)) return EVENTS[code as keyof typeof EVENTS]
  const match = /^CAPABILITY:([a-z0-9-]+):(available|degraded|unavailable)$/u.exec(code)
  if (match?.[1] === undefined || !Object.hasOwn(CAPABILITIES, match[1])) return undefined
  const capability = CAPABILITIES[match[1]]
  if (capability === undefined) return undefined
  return { ...capability, message: `${capability.component}${STATES[match[2] as keyof typeof STATES]}` }
}

function eventCode(level: LogLevel, message: string): string | undefined {
  const content = message.replace(/^\[companion(?::([a-z-]+))?\]\s*/u, (_prefix, component) => component ? `${component} ` : '')
  const capability = /^([a-z0-9-]+) → (available|degraded|unavailable)(?:$|[:：])/u.exec(content)
  if (capability?.[1] !== undefined && Object.hasOwn(CAPABILITIES, capability[1])) return `CAPABILITY:${capability[1]}:${capability[2]}`
  for (const [code, pattern] of EVENT_PATTERNS) if (pattern.test(content)) return code
  if (content.includes('DSH_COMPANION_HOME') && (content.includes('回退') || content.includes('未配置'))) return 'DATA_FALLBACK'
  return level === 'info' ? undefined : 'OTHER'
}

function restoreRecord(value: unknown): StoredEvent | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const record = value as Partial<StoredEvent>
  const { id, time, level, code, cause } = record
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > Number.MAX_SAFE_INTEGER - CAPACITY ||
    typeof time !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(time) || !Number.isFinite(Date.parse(time)) ||
    level === undefined || !RUNTIME_LOG_LEVELS.includes(level) || typeof code !== 'string' || definitionOf(code) === undefined) return undefined
  return { id, time, level, code, ...(cause !== undefined && Object.hasOwn(CAUSES, cause) ? { cause } : {}) }
}

function readRecords(file: string): StoredEvent[] {
  if (!lstatSync(file).isFile()) return []
  const fd = openSync(file, 'r')
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.size < 1 || stat.size > MAX_FILE_BYTES) return []
    const bytes = Buffer.alloc(stat.size)
    const read = readSync(fd, bytes, 0, bytes.length, 0)
    const parsed: unknown = JSON.parse(bytes.toString('utf8', 0, read))
    if (!Array.isArray(parsed)) return []
    const valid = parsed.slice(-CAPACITY).flatMap((value) => {
      const record = restoreRecord(value)
      return record === undefined ? [] : [record]
    })
    // The external file contributes only the known event codes and safe metadata.
    return [...new Map(valid.map((record) => [record.id, record])).values()].sort((a, b) => a.id - b.id)
  } finally {
    closeSync(fd)
  }
}

/** Keeps structured diagnostics independently of the existing raw host/plugin logs. */
export function createRuntimeLogStore(options: { readonly directory?: string; readonly now?: () => number } = {}): RuntimeLogStore {
  const journal = createChannelJournal(options)
  const directory = options.directory
  const file = directory === undefined ? undefined : join(directory, FILE_NAME)
  let records: StoredEvent[] = []
  let persistent = directory !== undefined
  if (file !== undefined) {
    try { records = readRecords(file) } catch { /* New, damaged or inaccessible sidecar starts with a fresh ring. */ }
  }
  let nextId = (records.at(-1)?.id ?? 0) + 1
  let timer: ReturnType<typeof setTimeout> | undefined
  let dirty = false

  const flush = (retry = false) => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (!dirty || file === undefined || directory === undefined) return
    const temporary = join(directory, `${FILE_NAME}.${randomUUID()}.tmp`)
    try {
      mkdirSync(directory, { recursive: true })
      writeFileSync(temporary, JSON.stringify(records), { mode: 0o600, flag: 'wx' })
      renameSync(temporary, file)
      dirty = false
      persistent = true
    } catch {
      persistent = false
      try { rmSync(temporary, { force: true }) } catch { /* Log storage is best effort. */ }
      if (retry) {
        timer = setTimeout(flush, 5000)
        timer.unref()
      }
    }
  }

  return {
    journal,
    record(level, message) {
      const raw = message.slice(0, 1024)
      const code = eventCode(level, raw)
      if (code === undefined) return
      const time = options.now?.() ?? Date.now()
      if (!Number.isFinite(time) || Math.abs(time) > 8.64e15) return
      const cause = level === 'info' ? undefined : causeOf(raw)
      records.push({ id: nextId++, time: new Date(time).toISOString(), level, code, ...(cause === undefined ? {} : { cause }) })
      if (records.length > CAPACITY) records.shift()
      dirty = true
      if (file !== undefined && timer === undefined) {
        timer = setTimeout(() => flush(true), 1000)
        timer.unref()
      }
    },
    recent(query = {}) {
      if (query.flow) return journal.recent(query)
      const byLevel = { info: 0, warn: 0, error: 0 }
      const byCategory: Record<RuntimeLogCategory, number> = { lifecycle: 0, channels: 0, agent: 0, memory: 0, life: 0, models: 0, panel: 0, other: 0 }
      const maximum = Math.min(100, Math.max(1, Math.floor(query.limit ?? 80)))
      const keyword = query.q?.trim().slice(0, 120).toLowerCase()
      const matching: RuntimeLogEntry[] = []
      for (const record of records.toReversed()) {
        const definition = definitionOf(record.code)
        if (definition === undefined) continue
        byLevel[record.level]++
        byCategory[definition.category]++
        if (matching.length > maximum || (query.before !== undefined && record.id >= query.before) ||
          (query.level !== undefined && query.level !== record.level) || (query.category !== undefined && query.category !== definition.category)) continue
        const message = record.cause === undefined ? definition.message : `${definition.message} · ${CAUSES[record.cause]}`
        if (keyword && !`${record.code} ${record.level} ${definition.category} ${definition.component} ${message}`.toLowerCase().includes(keyword)) continue
        matching.push({ ...record, ...definition, message })
      }
      const items = matching.slice(0, maximum)
      const nextBefore = matching.length > items.length ? items.at(-1)?.id : undefined
      return { items, ...(nextBefore === undefined ? {} : { nextBefore }), retained: records.length, capacity: CAPACITY, persistent, byLevel, byCategory }
    },
    snapshotStatus: () => file === undefined ? 'unavailable' : persistent ? 'healthy' : 'blocked',
    flush: () => flush(),
  }
}
