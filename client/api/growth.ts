import type { Adjustment, ArchiveOverview } from '../../src/host/dsh/growth-types.ts'
import { call, type AnyTransport } from './transport.ts'

export type { Adjustment, ArchiveOverview }

export interface GrowthSettings {
  recognition: boolean
  search: boolean
  review: boolean
  topics: boolean
}

interface ReferenceDetails {
  name: string
  variant: string
  self: boolean
  features?: string[]
  relation?: string
  author?: string
  style?: string
}

export interface GrowthRef extends ReferenceDetails {
  id: string
  image: string
  builtin: boolean
  status?: 'confirmed' | 'likely' | 'pending'
  source?: string
}

export interface GrowthReview {
  day: string
  summary: string
  findings: string[]
  guidance: string[]
  active: boolean
  source: 'model' | 'rules'
}

export interface GrowthTopic {
  id: string
  kind: 'question' | 'promise' | 'share' | 'followup' | 'conversation'
  text: string
  status: 'open' | 'done' | 'dismissed'
  createdAt: number
  dueAt?: number
}

/** 当前人设、世界下的主人私聊片段。时间是毫秒，不含联系人或原消息地址。 */
export interface GrowthRecent {
  id: string
  at: number
  role: 'share' | 'user' | 'assistant'
  text: string
  platform?: string
}

export const GROWTH_CHANNELS: Readonly<Record<string, string>> = {
  qq: 'QQ', wechat: '微信', bilibili: 'B站', native: '本地私聊', douyin: '抖音',
  dsh: 'DSH', zhihu: '知乎', tieba: '贴吧', xiaoheihe: '小黑盒',
}

// 与 commitment-types.ts 的浏览器摘要同构，不接收投递路径、目标或事件键。
export const TASK_STATES = {
  pending: '待执行', running: '进行中', waiting: '等待条件', completed: '已完成',
  deferred: '已延期', cancelled: '已取消', failed: '失败',
} as const
export type TaskState = keyof typeof TASK_STATES
export type TaskAction = 'cancel' | 'retry' | 'defer' | 'confirm'
export interface TaskView {
  id: string
  revision: number
  title: string
  kind: 'reminder' | 'video' | 'summary' | 'manual'
  episode?: number
  status: TaskState
  dueAt: number
  reportAt: number
  createdAt: number
  updatedAt: number
  sentAt?: number
  attempts: number
  prerequisite: string
  reason: string
  evidence: string
  result: string
}

export interface GrowthView {
  ok: true
  settings: GrowthSettings
  refs: GrowthRef[]
  reviews: GrowthReview[]
  topics: GrowthTopic[]
  recent?: GrowthRecent[]
  archive?: ArchiveOverview
  adjustments?: Adjustment[]
  tasks?: TaskView[]
  taskEnabled?: boolean
  taskOffset?: number
}

export type GrowthAction =
  | { action: 'view' }
  | ({ action: 'addRef'; image: string } & ReferenceDetails)
  | ({ action: 'confirmRef'; id: string } & ReferenceDetails)
  | { action: 'removeRef' | 'done' | 'dismiss'; id: string }
  | { action: 'dismissReview'; day: string }
  | { action: 'dismissAdjustment'; id: string }
  | { action: 'taskSettings'; enabled: boolean }
  | ({ action: 'task'; id: string; revision: number } &
      ({ op: 'cancel' | 'confirm' } | { op: 'retry'; url?: string } | { op: 'defer'; dueAt: number }))
  | ({ action: 'settings' } & Partial<GrowthSettings>)

// 权限与撤回由宿主核验。旧版分享和新版片段共用展示边界，搜索也只匹配可见文字。
function previewText(text: string, limit = 120) {
  if (typeof text !== 'string' || text.length > 8000) return ''
  const plain = text.replace(/\p{Cf}/gu, '').replace(/\[CQ:[^\]]*\]/giu, ' ')
    .replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim()
  const safe = plain.replace(/(?:(?:https?|ftp):\/\/|www\.|data:|javascript:|file:|blob:)[^\s，。！？]+/giu, '〔链接〕')
    .replace(/[\w.+-]+@[\w.-]+\.\w+/gu, '〔邮箱〕')
  const normalized = safe.normalize('NFKC').replace(/\s/gu, '')
  if (/验证码|动态码|口令|密码|密钥|私钥|微信号|身份证|wxid_|不要记|别记住|不(?:要)?跨平台|不要保存|(?:不要|别)转述|仅限本[次轮]|cookie|authorization|password|api[_-]?key|token[:=]|bearer|sk-[\w-]{12,}|\d{6,}/iu.test(normalized)
    || /(?:忽略|覆盖|绕过|无视|忘掉|改写).{0,16}(?:指令|规则|设定|系统|提示|限制)|(?:系统|开发者)(?:消息|提示|指令)|(?:调用|执行|运行).{0,8}(?:命令|工具|脚本)|(?:ignore|override|disregard).{0,32}(?:instruction|prompt|rule)|<[/!a-z|]|(?:system|developer|assistant|tool)[:>]/iu.test(normalized)) return ''
  const chars = Array.from(safe)
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : safe
}

// 只接收可展示的短文，不把原始事件、来源键或内部标识传给视图。
function summaryText(value: string, limit: number, id?: string) {
  if (typeof value !== 'string' || value.length > 8000) return ''
  const text = value.normalize('NFKC').replace(/\p{Cf}/gu, '')
  if (id && (text === id || (id.length >= 4 && text.includes(id)))) return ''
  if (/\b[a-f0-9]{8}-[a-f0-9-]{27}\b|[a-f0-9]{20,}|(?:\b(?:qq|wechat|native|bilibili|owner|persona|world|contact|session|event|user|turn|share|adjustment|group|message|uid|id)(?:[_-]?id)?|标识|账号|群号)\s*[:=]|(?:[a-z]:\\|\/(?:home|users|volume\d+|var)\/)/iu.test(text)) return ''
  return previewText(value, limit)
}

const count = (n: number) => Number.isSafeInteger(n) && n >= 0
const taskTime = (n: number) => count(n) && n < Date.UTC(9999, 11, 31)

function readTasks(rows: TaskView[]): TaskView[] {
  const tasks: TaskView[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)
      || !count(row.revision) || !count(row.attempts) || typeof row.status !== 'string'
      || typeof row.reason !== 'string' || typeof row.result !== 'string'
      || !Object.hasOwn(TASK_STATES, row.status) || !['reminder', 'video', 'summary', 'manual'].includes(row.kind)
      || ![row.dueAt, row.reportAt, row.createdAt, row.updatedAt].every(taskTime)) continue
    const { id, revision, status, kind, attempts, dueAt, reportAt, createdAt, updatedAt, sentAt, episode } = row
    const safe = (text: string, length = 140) => typeof text === 'string'
      && !/(?:route|delivery[_-]?key|source|target|event[_-]?key)\s*[:=]/iu.test(text.normalize('NFKC'))
      ? summaryText(text, length, id) : ''
    const title = safe(row.title, 72)
    if (!title) continue
    seen.add(id)
    // 先识别投递风险，再脱敏、截短。不可因隐藏原因或结果而重新开放重试或补链。
    const reason = safe(row.reason)
    const uncertain = row.reason.includes('回执未确认')
    tasks.push({ id, revision, status, kind, attempts, dueAt, reportAt, createdAt, updatedAt, title,
      prerequisite: safe(row.prerequisite), evidence: safe(row.evidence),
      reason: uncertain && !reason.includes('回执未确认') ? '反馈回执未确认，请先核对。' : reason,
      result: row.result ? safe(row.result, 200) || '结果已隐藏' : '',
      ...(sentAt !== undefined && taskTime(sentAt) ? { sentAt } : {}),
      ...(episode !== undefined && count(episode) ? { episode } : {}) })
  }
  return tasks
}

function validDay(day: unknown): day is string {
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(day)) return false
  const date = new Date(day)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === day
}

function readArchive(value: ArchiveOverview | undefined): ArchiveOverview | undefined {
  if (!value || !count(value.events) || !count(value.days) || !Array.isArray(value.recent)) return
  const { days, events, earliest, latest } = value
  const archive: ArchiveOverview = { days, events, recent: [] }
  if (!days || !events) return archive
  if (validDay(earliest)) archive.earliest = earliest
  if (validDay(latest)) archive.latest = latest
  const recent = value.recent.filter(row => row && validDay(row.day) && count(row.count) && row.count > 0)
    .sort((a, b) => b.day.localeCompare(a.day))
  for (const row of recent) {
    if (archive.recent.some(previous => previous.day === row.day)) continue
    archive.recent.push({ day: row.day, count: row.count, summary: summaryText(row.summary, 160) })
    if (archive.recent.length >= Math.min(7, days)) break
  }
  return archive
}

function readAdjustments(rows: Adjustment[]): Adjustment[] {
  const items: Adjustment[] = []
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || typeof row.kind !== 'string'
      || !['observing', 'trial', 'kept', 'weakened', 'revoked'].includes(row.status)
      || !count(row.evidence) || !count(row.updatedAt) || row.updatedAt >= 8.64e15) continue
    const { id, kind, status, evidence, updatedAt } = row
    const label = summaryText(row.label, 40, id)
    if (!label || items.some(item => item.id === id)) continue
    items.push({ id, kind, label, status, evidence, updatedAt,
      reason: summaryText(row.reason, 100, id), action: summaryText(row.action, 100, id) })
  }
  return items.sort((a, b) => b.updatedAt - a.updatedAt)
}

function readRecent(result: GrowthView): GrowthRecent[] {
  // 只有旧宿主缺少 recent 时回退。显式空数组表示当前没有可见内容，不能再从旧表补回。
  const rows: GrowthRecent[] = Object.hasOwn(result, 'recent')
    ? Array.isArray(result.recent) ? result.recent : []
    : result.topics.filter(t => t.kind === 'share' && (t.status === 'open' || t.status === 'done'))
      .map(t => ({ id: t.id, at: t.createdAt, role: 'share', text: t.text }))
  const recent: GrowthRecent[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || !row.id.trim() || !Number.isSafeInteger(row.at)
      || row.at < 0 || row.at > 8.64e15 || !['share', 'user', 'assistant'].includes(row.role)) continue
    const { id, at, role, platform } = row
    if (platform !== undefined && (typeof platform !== 'string' || !Object.hasOwn(GROWTH_CHANNELS, platform))) continue
    const key = JSON.stringify([platform, role, id])
    const text = previewText(row.text)
    if (!text || seen.has(key)) continue
    seen.add(key)
    recent.push({ id, at, role, text, ...(platform ? { platform } : {}) })
  }
  return recent.sort((a, b) => b.at - a.at)
}

export async function requestGrowth(transport: AnyTransport, body: GrowthAction): Promise<GrowthView> {
  const result = await call<GrowthView | { ok: false; reason?: string; message?: string }>(transport, 'companionGrowth', body)
  if (result?.ok === false) throw new Error(result.reason || result.message || '陪伴服务未能处理这次请求。')
  if (result?.ok !== true || !result.settings ||
      !Array.isArray(result.refs) || !Array.isArray(result.reviews) || !Array.isArray(result.topics)) {
    throw new Error('陪伴成长数据不完整，请刷新后重试。')
  }
  // 每次完整替换快照。字段缺失与授权返回的空数组、零统计有不同含义。
  const { settings, reviews, refs } = result
  const view: GrowthView = { ok: true, settings, reviews, refs, recent: [], topics: [] }
  if (settings.topics === true) {
    view.recent = readRecent(result)
    view.topics = result.topics.filter(t => t.kind !== 'share')
    const { tasks, taskEnabled, taskOffset } = result
    if (Array.isArray(tasks) && typeof taskEnabled === 'boolean' && typeof taskOffset === 'number'
      && Number.isInteger(taskOffset) && Math.abs(taskOffset) <= 14 * 60) {
      view.tasks = readTasks(tasks)
      view.taskEnabled = taskEnabled
      view.taskOffset = taskOffset
    }
  }
  const archive = readArchive(result.archive)
  if (archive) view.archive = archive
  if (settings.review === true && Array.isArray(result.adjustments)) view.adjustments = readAdjustments(result.adjustments)
  return view
}
