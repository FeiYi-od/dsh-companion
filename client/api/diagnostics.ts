import { PanelApiError } from './transport.ts'

type Row = Record<string, unknown>

function record(value: unknown): Row {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value as Row
  throw new PanelApiError('BACKEND_ERROR', '诊断数据格式不正确。')
}

function rows(value: unknown): Row[] {
  if (!Array.isArray(value)) throw new PanelApiError('BACKEND_ERROR', '诊断列表格式不正确。')
  return value.map(record)
}

function label(value: unknown, labels: Readonly<Record<string, string>>, fallback: string): string {
  return typeof value === 'string' && Object.hasOwn(labels, value) ? (labels[value] ?? fallback) : fallback
}

function timestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(value)) return undefined
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function identifier(value: unknown): string {
  // Only the protocol-defined identifier field is rendered. Never render descriptions
  // or exception messages here, which may include URLs, paths and credentials.
  return typeof value === 'string' && /^[a-z][a-z0-9._:-]{0,63}$/iu.test(value) ? value : '未公开'
}

const REJECTION_LABELS = {
  schema_invalid: '候选格式无效',
  pii_blocked: '检测到敏感信息',
  injection_suspected: '疑似提示注入',
  low_trust_source: '来源可信度不足',
} as const

const INTEGRITY_LABELS = { readable: '全文索引可读', unreadable: '全文索引不可读' } as const
const RECEIPT_LABELS = { queued: '排队中', sending: '发送中', acked: '已确认', failed: '失败', uncertain: '结果待核实' } as const
const UNCERTAINTY_LABELS = { timeout: '超时', 'connection-lost': '连接中断', 'no-envelope': '未收到协议回执', unknown: '原因未知' } as const
const PROVIDER_STATES = {
  available: '可用', healthy: '健康', callable: '可调用', degraded: '降级', unavailable: '不可用',
  unhealthy: '异常', faulted: '故障', installed: '已安装', discovered: '已发现', adapted: '已适配', authorized: '已授权',
} as const

export function securityReport(value: unknown) {
  const data = record(value)
  const index = record(data.indexHealth)
  return {
    index: { label: label(index.integrity, INTEGRITY_LABELS, '未报告'), at: timestamp(index.lastCheckAt) },
    rejected: rows(data.recentRejections).map((row) => ({
      at: timestamp(row.at),
      reason: label(row.code, REJECTION_LABELS, '其他拒绝原因'),
    })),
    quarantined: rows(data.quarantinedCandidates).map((row) => ({
      at: timestamp(row.at),
      reason: label(row.reason, REJECTION_LABELS, '其他隔离原因'),
    })),
  }
}

export function receiptReport(value: unknown) {
  const data = record(value)
  return {
    supported: data.supported !== false,
    items: rows(data.items).map((row) => {
      const endpoint = typeof row.endpointId === 'string' ? row.endpointId.toLowerCase() : ''
      const channel = /(?:^|[-.:])(?:qq|napcat|snowluma|onebot)(?:$|[-.:])/u.test(endpoint) ? 'QQ'
        : /(?:^|[-.:])(?:bilibili|bili)(?:$|[-.:])/u.test(endpoint) ? 'B 站' : endpoint === '' ? '未记录' : '其他端点'
      return {
        at: timestamp(row.updatedAt),
        state: label(row.state, RECEIPT_LABELS, '未知'),
        uncertainty: label(row.uncertaintyReason, UNCERTAINTY_LABELS, ''),
        retcode: typeof row.platformRetcode === 'number' && Number.isSafeInteger(row.platformRetcode) ? row.platformRetcode : undefined,
        attempts: typeof row.attempts === 'number' && Number.isSafeInteger(row.attempts) && row.attempts >= 0 ? row.attempts : undefined,
        channel,
      }
    }),
  }
}

export function providerReport(value: unknown) {
  return rows(value).map((row) => ({
    id: identifier(row.providerId),
    state: label(row.state ?? row.health, PROVIDER_STATES, '未知'),
    hasReason: typeof row.reason === 'string' && row.reason.length > 0,
  }))
}

export function conflictReport(value: unknown) {
  return rows(value).map((row) => ({
    key: identifier(row.key),
    parties: Array.isArray(row.parties) ? row.parties.map(identifier) : [],
  }))
}
