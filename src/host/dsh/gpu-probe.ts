import { isIPv4 } from 'node:net'
import type { GpuJob, GpuReport } from '../../contracts/gpu.ts'

type Target = { baseUrl: string; key?: string; model: string }
type Json = Record<string, unknown>
const loaders = ['CLIPLoader', 'UNETLoader', 'VAELoader', 'CheckpointLoaderSimple',
  'MOSSImageHFLoader', 'TextEncodeQwenImage21'] as const
const controllable = new Set(['moss-bf16', 'moss-int8', 'animagine', 'sd15'])
type Endpoint = '/system_stats' | '/dsh-models/status' | '/dsh-models/install' | '/dsh-models/cancel' |
  `/object_info/${typeof loaders[number]}`

function object(value: unknown): Json | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Json
}

function localBase(value: string) {
  // URL 解析会先折叠百分号编码的点目录，原始输入必须先检查。
  if (value.length > 500 || !/^https?:\/\/[^/]/iu.test(value) ||
    /[\u0000-\u0020\\?#@%]|(?:^|\/)\.{1,2}(?:\/|$)/u.test(value)) return
  const url = URL.parse(value)
  if (!url || !/^[/a-zA-Z0-9_.~-]*$/u.test(url.pathname) || url.pathname.includes('//')) return
  const host = url.hostname
  if (host !== 'localhost' && host !== '[::1]' &&
    !(isIPv4(host) && /^(?:127|10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./u.test(host))) return
  return url.origin + url.pathname.replace(/\/+$/u, '').replace(/\/v1$/iu, '')
}

function connection(target: Target) {
  const base = localBase(target.baseUrl)
  if (!base) throw new Error('请填写本机或局域网的 ComfyUI 服务地址。')
  const key = target.key ?? ''
  if (key.length > 4096 || /[^\x21-\x7e]/u.test(key)) throw new Error('请检查本地服务的访问密钥格式。')
  return { base, key }
}

// 同时限制声明长度与解压后的字节。超时或取消要主动释放尚未返回下一块的流。
async function readJson(response: Response, limit: number, signal: AbortSignal) {
  if (!response.body) throw new Error()
  const reader = response.body.getReader()
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    if (Number(response.headers.get('content-length')) > limit) throw new Error()
    const bytes = Buffer.allocUnsafe(limit)
    let length = 0
    for (;;) {
      const { value, done } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      if (value.byteLength > limit - length) throw new Error()
      bytes.set(value, length)
      length += value.byteLength
    }
    const result = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length))))
    if (!result || result.error) throw new Error()
    return result
  } catch (error) {
    cancel()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

async function request(server: ReturnType<typeof connection>, path: Endpoint, signal: AbortSignal, id?: string) {
  signal.throwIfAborted()
  const stop = AbortSignal.any([signal, AbortSignal.timeout(path === '/dsh-models/status' ? 2500 : 5000)])
  const headers = new Headers({ Accept: 'application/json' })
  if (server.key) headers.set('Authorization', 'Bearer ' + server.key)
  if (id !== undefined) headers.set('Content-Type', 'application/json')
  const response = await fetch(server.base + path, {
    headers, signal: stop, redirect: 'error', credentials: 'omit', cache: 'no-store',
    ...(id === undefined ? { method: 'GET' } : { method: 'POST', body: JSON.stringify({ id }) }),
  })
  if (stop.aborted || !response.ok || response.redirected) {
    void response.body?.cancel().catch(() => {})
    throw new Error()
  }
  return readJson(response, path.startsWith('/object_info/') ? 1024 * 1024 : 64 * 1024, stop)
}

function metric(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function text(value: unknown, key: string, max = 512): string | undefined {
  if (typeof value !== 'string' || value.length > max || !value.trim() ||
    /[\p{Cc}\p{Cf}]|bearer\s|https?:\/\/|(?:token|api[_-]?key|password)\s*[:=]/iu.test(value) ||
    (key && value.includes(key))) return
  return value.trim()
}

function modelId(value: unknown, key: string): value is string {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,63}$/iu.test(value) &&
    !value.includes('..') && (controllable.has(value) || !value.includes(key))
}

function parseJob(value: unknown, key: string): GpuJob | undefined {
  const job = object(value)
  if (!job) return
  const { id, state, bytes, total } = job
  if (!modelId(id, key) || !metric(bytes) || !metric(total) ||
      (state !== 'downloading' && state !== 'done' && state !== 'failed' && state !== 'cancelled')) return
  const reason = text(job.reason, key, 192)
  return { id, state, bytes, total, ...(reason ? { reason } : {}) }
}

// 旧版 COMBO 把候选值放在首项，新版可返回 ["COMBO", { options: [...] }]。
function choices(node: Json | undefined, field: string, key: string): string[] {
  const input = object(node?.input)
  const spec = object(input?.required)?.[field] ?? object(input?.optional)?.[field]
  if (!Array.isArray(spec)) return []
  const values = Array.isArray(spec[0]) ? spec[0] : object(spec[1])?.options
  if (!Array.isArray(values)) return []
  const names = new Set<string>()
  for (const value of values) {
    const name = text(value, key)
    if (name && !/[:]|(?:^|[\\/])\.{1,2}(?:[\\/]|$)|^[\\/]/u.test(name)) names.add(name)
  }
  return [...names]
}

export async function probeGpu(target: Target, signal: AbortSignal): Promise<GpuReport> {
  const server = connection(target)
  const { key } = server
  const stats = await request(server, '/system_stats', signal).catch(() => undefined)
  if (signal.aborted) throw new Error('已取消显卡检测。')
  // ComfyUI 把当前执行设备放在首位，不累加其他设备的显存。
  const device = Array.isArray(stats?.devices) ? object(stats.devices[0]) : undefined
  const name = text(device?.name, key, 256)
  const total = device?.vram_total
  const free = device?.vram_free
  if (!name || !metric(total) || !metric(free) || free > total) {
    throw new Error('未能读取 ComfyUI 主设备和显存信息，请检查本地地址与访问权限。')
  }

  // 节点与助手均为独立能力，缺少任意一项不影响其余结果。
  const [nodes, status] = await Promise.all([
    Promise.all(loaders.map(async node => {
      const info = await request(server, `/object_info/${node}`, signal).catch(() => undefined)
      return object(info?.[node])
    })),
    key ? request(server, '/dsh-models/status', signal).catch(() => undefined) : undefined,
  ])
  if (signal.aborted) throw new Error('已取消显卡检测。')
  const [clip, unet, vae, checkpoint, moss, qwen] = nodes
  const helper = Array.isArray(status?.installed)
  const installed = new Set<string>()
  if (Array.isArray(status?.installed)) {
    for (const id of status.installed) if (modelId(id, key)) installed.add(id)
  }
  const path = helper ? text(status?.mossPath, key) : undefined
  const mossPath = path && !/^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)|:\/\//u.test(path) ? path : undefined
  const job = helper ? parseJob(status?.job, key) : undefined
  return {
    name, total, free, checkpoints: choices(checkpoint, 'ckpt_name', key),
    unets: choices(unet, 'unet_name', key), clips: choices(clip, 'clip_name', key), vaes: choices(vae, 'vae_name', key),
    mossNative: choices(clip, 'type', key).includes('moss_image'), mossLoader: !!moss, qwen: !!qwen,
    helper, installed: [...installed], ...(mossPath ? { mossPath } : {}), ...(job ? { job } : {}),
  }
}

export async function controlGpu(
  target: Target, action: 'install' | 'cancel', id: string, signal: AbortSignal,
): Promise<GpuJob> {
  const server = connection(target)
  if (!server.key) throw new Error('请先配置本地模型安装助手的访问密钥。')
  if ((action !== 'install' && action !== 'cancel') || !controllable.has(id)) throw new Error('不支持的模型操作或编号。')
  const path = action === 'install' ? '/dsh-models/install' : '/dsh-models/cancel'
  const response = await request(server, path, signal, id).catch(() => undefined)
  const job = parseJob(response?.job, server.key)
  if (signal.aborted || !job || job.id !== id) throw new Error('未确认安装助手的操作结果，请刷新状态核对，避免重复提交。')
  return job
}
