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

export interface GrowthView {
  ok: true
  settings: GrowthSettings
  refs: GrowthRef[]
  reviews: GrowthReview[]
  topics: GrowthTopic[]
}

export type GrowthAction =
  | { action: 'view' }
  | ({ action: 'addRef'; image: string } & ReferenceDetails)
  | ({ action: 'confirmRef'; id: string } & ReferenceDetails)
  | { action: 'removeRef' | 'done' | 'dismiss'; id: string }
  | { action: 'dismissReview'; day: string }
  | ({ action: 'settings' } & Partial<GrowthSettings>)

export async function requestGrowth(transport: AnyTransport, body: GrowthAction): Promise<GrowthView> {
  const result = await call<GrowthView | { ok: false; reason?: string; message?: string }>(transport, 'companionGrowth', body)
  if (result?.ok === false) throw new Error(result.reason || result.message || '陪伴服务未能处理这次请求。')
  if (result?.ok !== true || !result.settings ||
      !Array.isArray(result.refs) || !Array.isArray(result.reviews) || !Array.isArray(result.topics)) {
    throw new Error('陪伴成长数据不完整，请刷新后重试。')
  }
  return result
}
