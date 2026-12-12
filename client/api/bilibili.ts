import { call, type AnyTransport } from './transport.ts'

export interface BilibiliRequest {
  readonly method?: 'GET' | 'POST'
  readonly body?: object
  readonly query?: Readonly<Record<string, string | number>>
}

/** The proxy can report channel failures inside an HTTP 200 response. */
export async function callBilibili<T>(
  transport: AnyTransport,
  path: string,
  request: BilibiliRequest = {},
): Promise<T> {
  const payload = await call<T | { readonly ok: false; readonly reason?: unknown }>(
    transport, 'bilibiliProxy', { path, method: 'GET', ...request },
  )
  if (payload !== null && typeof payload === 'object' && 'ok' in payload && payload.ok === false) {
    const reason = 'reason' in payload ? payload.reason : undefined
    throw new Error(typeof reason === 'string' && reason.length > 0 ? reason : 'B 站通道返回失败')
  }
  return payload as T
}
