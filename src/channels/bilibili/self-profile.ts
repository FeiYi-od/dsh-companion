import { asRecord } from '../onebot11/raw-types.ts'

export interface OnlineBilibiliProfile {
  readonly accountId: string
  readonly nickname?: string
  readonly avatarUrl?: string
}

export function bilibiliAvatarUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 2048) return undefined
  try {
    const raw = value.trim()
    const url = new URL(raw.startsWith('//') ? `https:${raw}` : raw)
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username || url.password || url.port ||
      !/^(?:[a-z0-9-]+\.)*(?:hdslb\.com|biliimg\.com)$/iu.test(url.hostname)) return undefined
    url.protocol = 'https:'
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return undefined
  }
}

export function ownBilibiliProfile(raw: unknown): OnlineBilibiliProfile | undefined {
  const value = asRecord(raw)
  const id = value?.accountId ?? value?.uid
  const accountId = typeof id === 'string' ? id :
    typeof id === 'number' && Number.isSafeInteger(id) ? String(id) : ''
  if (!/^[1-9]\d{0,19}$/u.test(accountId)) return undefined
  const rawName = value?.nickname ?? value?.uname
  const nickname = typeof rawName === 'string'
    ? rawName.replace(/[\u0000-\u001f\u007f]/gu, ' ').trim().slice(0, 80)
    : ''
  const avatarUrl = bilibiliAvatarUrl(value?.avatarUrl ?? value?.face)
  return {
    accountId,
    ...(nickname === '' ? {} : { nickname }),
    ...(avatarUrl === undefined ? {} : { avatarUrl }),
  }
}
