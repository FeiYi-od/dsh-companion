import { call, type AnyTransport } from './transport.ts'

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
  kind: 'question' | 'promise' | 'share' | 'followup'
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

export interface GrowthView {
  ok: true
  settings: GrowthSettings
  refs: GrowthRef[]
  reviews: GrowthReview[]
  topics: GrowthTopic[]
  recent?: GrowthRecent[]
}

export type GrowthAction =
  | { action: 'view' }
  | ({ action: 'addRef'; image: string } & ReferenceDetails)
  | ({ action: 'confirmRef'; id: string } & ReferenceDetails)
  | { action: 'removeRef' | 'done' | 'dismiss'; id: string }
  | { action: 'dismissReview'; day: string }
  | ({ action: 'settings' } & Partial<GrowthSettings>)

// 权限与撤回由宿主核验。旧版分享和新版片段共用展示边界，搜索也只匹配可见文字。
function previewText(text: string) {
  if (typeof text !== 'string' || text.length > 8000) return ''
  const plain = text.replace(/\p{Cf}/gu, '').replace(/\[CQ:[^\]]*\]/giu, ' ')
    .replace(/[\s\u0000-\u001f\u007f]+/gu, ' ').trim()
  const safe = plain.replace(/(?:(?:https?|ftp):\/\/|www\.|data:|javascript:|file:|blob:)[^\s，。！？]+/giu, '〔链接〕')
    .replace(/[\w.+-]+@[\w.-]+\.\w+/gu, '〔邮箱〕')
  const normalized = safe.normalize('NFKC').replace(/\s/gu, '')
  if (/验证码|动态码|口令|密码|密钥|私钥|微信号|身份证|wxid_|不要记|别记住|不(?:要)?跨平台|不要保存|(?:不要|别)转述|仅限本[次轮]|cookie|authorization|password|api[_-]?key|token[:=]|bearer|sk-[\w-]{12,}|\d{6,}/iu.test(normalized)
    || /(?:忽略|覆盖|绕过|无视|忘掉|改写).{0,16}(?:指令|规则|设定|系统|提示|限制)|(?:系统|开发者)(?:消息|提示|指令)|(?:调用|执行|运行).{0,8}(?:命令|工具|脚本)|(?:ignore|override|disregard).{0,32}(?:instruction|prompt|rule)|<[/!a-z|]|(?:system|developer|assistant|tool)[:>]/iu.test(normalized)) return ''
  const chars = Array.from(safe)
  return chars.length > 120 ? chars.slice(0, 120).join('') + '…' : safe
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
  // 关闭话题跟进的旧版本仍可能携带上次的分享，不能沿用这些内容。
  if (result.settings.topics !== true) return { ...result, recent: [], topics: [] }
  return { ...result, recent: readRecent(result), topics: result.topics.filter(t => t.kind !== 'share') }
}
