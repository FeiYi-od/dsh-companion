import { tiebaConnection } from '../../channels/tieba/channel-client.ts'
import type { PanelRequest } from './client-routes.ts'
import { createCompanionProxy } from './companion-proxy.ts'

const proxy = createCompanionProxy('贴吧', [
  ...['/state','/stats','/recent','/forum','/posts'].map(path => ({ path, method: 'GET' as const, timeoutMs: 22000 })),
  ...['/login/cookie','/logout','/poll','/config','/send'].map(path => ({ path, method: 'POST' as const, timeoutMs: 41000 })),
])

export function proxyToTieba(request: PanelRequest) {
  return proxy(request, tiebaConnection())
}
