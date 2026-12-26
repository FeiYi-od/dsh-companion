export type Adjustment = {
  id: string
  kind: string
  label: string
  status: 'observing' | 'trial' | 'kept' | 'weakened' | 'revoked'
  reason: string
  action: string
  evidence: number
  updatedAt: number
}
export type ArchiveOverview = {
  days: number
  events: number
  earliest?: string
  latest?: string
  recent: {day:string; summary:string; count:number}[]
}
