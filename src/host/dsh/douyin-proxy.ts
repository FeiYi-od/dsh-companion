import type { PanelRequest } from './client-routes.ts'
import { createCompanionProxy } from './companion-proxy.ts'
import { douyinConnection } from '../../channels/douyin/channel-client.ts'

function loginStatus(value: unknown) {
  const data = (value ?? {}) as Record<string, unknown>
  const result: Record<string, string | boolean> = {}
  for (const key of ['phase', 'qrStatus', 'uid', 'qrcodeBase64']) {
    if (typeof data[key] === 'string') result[key] = data[key]
  }
  if (data['verification'] === 'mobile-sms' || data['verification'] === 'push' || data['verification'] === 'other') {
    result['verification'] = data['verification']
  }
  if (typeof data['retryAfter'] === 'number') result['retryAfter'] = String(data['retryAfter'])
  for (const key of ['loggedIn', 'relay', 'submitted', 'loggedOut', 'sent']) {
    if (typeof data[key] === 'boolean') result[key] = data[key]
  }
  return result
}

const proxy = createCompanionProxy('抖音', [
  { path: '/login/qr', method: 'POST', project: loginStatus },
  { path: '/login/qr', method: 'GET', project: loginStatus },
  { path: '/login/sms/request', method: 'POST', project: loginStatus },
  { path: '/login/sms', method: 'POST', project: loginStatus },
  { path: '/relay', method: 'POST', project: loginStatus },
  { path: '/logout', method: 'POST', project: loginStatus },
])

export function proxyToDouyin(request: PanelRequest, fetchImpl: typeof fetch = fetch) {
  return proxy(request, { ...douyinConnection(), fetch: fetchImpl })
}
