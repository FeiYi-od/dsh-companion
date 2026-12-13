import { createHash, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { supportedPackage, type createPluginInstaller } from './plugin-installer.ts'
import { isPlatformId, type PlatformId } from '../../core/platform/registry.ts'

export interface PluginSource {
  readonly owner: string
  readonly repo: string
  readonly branch: string
}

export interface CatalogPlugin {
  readonly id: string
  readonly name: string
  readonly platform?: PlatformId
  readonly version?: string
  readonly description?: string
  readonly downloadUrl: string
  readonly sha256?: string
}

export interface InstalledPlugin {
  readonly installed: boolean | null
  readonly running: boolean
  readonly installedVersion: string | null
}

export class PluginCatalogError extends Error {
  readonly code: 'INVALID_ARGUMENT' | 'NOT_FOUND' | 'UNAVAILABLE'
  constructor(code: PluginCatalogError['code'], message: string) {
    super(message)
    this.code = code
  }
}

const invalid = (message: string) => new PluginCatalogError('INVALID_ARGUMENT', message)
const unavailable = (message: string) => new PluginCatalogError('UNAVAILABLE', message)
const DEFAULT_SOURCE: PluginSource = { owner: 'FeiYi-od', repo: 'dsh-channel-plugins', branch: 'main' }
const CACHE_MS = 180_000
const MAX_CATALOG_BYTES = 1024 ** 2
const MAX_PACKAGE_BYTES = 25 * 1024 ** 2
const segment = /^[A-Za-z0-9._-]{1,64}$/u
const pluginId = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u
const downloadHosts = new Set(['raw.githubusercontent.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'])

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function parsePluginSource(input: unknown): PluginSource {
  const { owner, repo, branch } = record(input)
  const valid = (value: unknown): value is string =>
    typeof value === 'string' && segment.test(value) && value !== '.' && value !== '..'
  if (!valid(owner) || !valid(repo) || !valid(branch)) throw invalid('GitHub owner、repo、branch 必须是有效的单段名称')
  return { owner, repo, branch }
}

function githubUrl(value: string, allowedHosts: ReadonlySet<string>): URL {
  let url: URL
  try { url = new URL(value) } catch { throw unavailable('GitHub URL 无效') }
  const authority = /^https:\/\/([a-z0-9.-]+)\//iu.exec(value)?.[1]?.toLowerCase()
  if (url.protocol !== 'https:' || !allowedHosts.has(url.host) || url.username || url.password ||
    url.hash || authority !== url.hostname || /[\s\\\p{Cc}]/u.test(value)) {
    throw unavailable('GitHub URL 或重定向目标不在允许范围内')
  }
  return url
}

function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed.slice(0, max)
}

function platformOf(value: unknown, id: string): PlatformId | undefined {
  const inferred = /^dsh-channel-([a-z]+)(?:[._-]|$)/u.exec(id)?.[1]
  return isPlatformId(value) ? value : isPlatformId(inferred) ? inferred : undefined
}

export function parsePluginCatalog(payload: unknown, releases = false): readonly CatalogPlugin[] {
  const root = record(payload)
  const entries: unknown = releases ? root['assets'] : Array.isArray(payload) ? payload : root['plugins'] ?? root['items']
  if (!Array.isArray(entries)) throw unavailable('GitHub 插件清单格式无效')
  const ids = new Set<string>()
  const plugins: CatalogPlugin[] = []
  for (const entry of entries) {
    const item = record(entry)
    const filename = item['name']
    if (releases && (typeof filename !== 'string' || !filename.endsWith('.tgz'))) continue
    const id = releases && typeof filename === 'string' ? filename.slice(0, -4) : item['id']
    const url = releases ? item['browser_download_url'] : item['downloadUrl'] ?? item['url']
    if (typeof id !== 'string' || !pluginId.test(id) || ids.has(id) || typeof url !== 'string') {
      throw unavailable('GitHub 插件清单存在无效或重复的插件条目')
    }
    const digest = item['digest']
    const sha256 = releases && typeof digest === 'string' ? digest.replace(/^sha256:/u, '') : item['sha256']
    if (sha256 !== undefined && sha256 !== null && (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/iu.test(sha256))) {
      throw unavailable('GitHub 插件清单的 SHA-256 无效')
    }
    const downloadUrl = githubUrl(url, downloadHosts)
    if (downloadUrl.hostname !== 'objects.githubusercontent.com' && !downloadUrl.pathname.endsWith('.tgz')) {
      throw unavailable('插件下载地址必须指向 .tgz 文件')
    }
    ids.add(id)
    plugins.push({
      id, name: text(releases ? item['label'] : item['name'], 160) ?? id,
      platform: platformOf(item['platform'], id),
      description: text(item['description'], 500),
      version: text(releases ? root['tag_name'] : item['version'], 64),
      downloadUrl: downloadUrl.href,
      ...(typeof sha256 === 'string' ? { sha256: sha256.toLowerCase() } : {}),
    })
  }
  return plugins
}

export async function readLimited(response: Response, max: number): Promise<Buffer> {
  const length = response.headers.get('content-length')
  if (length !== null && Number(length) > max) {
    await response.body?.cancel()
    throw unavailable('GitHub 响应超过大小限制')
  }
  if (response.body === null) throw unavailable('GitHub 响应缺少内容')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(chunks, size)
      size += chunk.value.byteLength
      if (size > max) throw unavailable('GitHub 响应超过大小限制')
      chunks.push(chunk.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export function githubRequest(network: typeof fetch = fetch) {
  return async function request(url: string, hosts: ReadonlySet<string>, signal: AbortSignal, accept: string): Promise<Response> {
    let target = githubUrl(url, hosts)
    for (let hop = 0; hop <= 4; hop++) {
      const response = await network(target, {
        redirect: 'manual', signal, credentials: 'omit', headers: { accept, 'user-agent': 'dsh-companion' },
      }).catch(() => { throw unavailable(signal.aborted ? 'GitHub 请求超时' : 'GitHub 连接失败') })
      if (![301, 302, 303, 307, 308].includes(response.status)) return response
      const location = response.headers.get('location')
      await response.body?.cancel()
      if (location === null || hop === 4 || /[\s\\\p{Cc}]/u.test(location)) break
      target = githubUrl(new URL(location, target).href, hosts)
    }
    throw unavailable('GitHub 重定向无效或次数过多')
  }
}

export function createPluginCatalog(options: {
  readonly dataDir: string
  readonly installer?: ReturnType<typeof createPluginInstaller>
  readonly fetch?: typeof fetch
  readonly now?: () => number
  readonly status?: () => Promise<ReadonlyMap<PlatformId, InstalledPlugin>>
  readonly onError?: (error: unknown) => void
}) {
  const file = join(options.dataDir, 'plugin-sources.json')
  const now = options.now ?? Date.now
  let source = DEFAULT_SOURCE
  try {
    source = parsePluginSource(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.onError?.(error)
  }

  type Catalog = { readonly source: PluginSource; readonly plugins: readonly CatalogPlugin[]; readonly collectedAt: string }
  let cache: { readonly value: Catalog; readonly expires: number } | undefined
  let pending: Promise<Catalog> | undefined

  const request = githubRequest(options.fetch)
  const downloads = join(options.dataDir, 'plugin-downloads')
  const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
  const cachePath = (plugin: CatalogPlugin) => join(downloads, digest(plugin.id) + '.cache')
  const key = (plugin: CatalogPlugin, origin: PluginSource) =>
    digest(JSON.stringify([origin, plugin.id, plugin.version, plugin.downloadUrl, plugin.sha256]))

  // A single, replaceable file per plugin, with identity + checksum before the gzip payload.
  async function saved(plugin: CatalogPlugin, origin: PluginSource) {
    const path = cachePath(plugin)
    try {
      const stat = await lstat(path)
      if (!stat.isFile() || stat.size > MAX_PACKAGE_BYTES + 128 ||
        (!plugin.sha256 && now() - stat.mtimeMs >= CACHE_MS)) return
      const file = await readFile(path)
      if (file.toString('ascii', 0, 64) !== key(plugin, origin)) return
      const bytes = file.subarray(128)
      const sha = digest(bytes)
      if (bytes[0] === 0x1f && bytes[1] === 0x8b && file.toString('ascii', 64, 128) === sha &&
        (!plugin.sha256 || plugin.sha256 === sha)) return bytes
    } catch { /* A deleted or unreadable copy is available to download again. */ }
    return
  }

  async function store(plugin: CatalogPlugin, origin: PluginSource, bytes: Buffer) {
    const path = cachePath(plugin)
    const temp = path + '.' + randomUUID()
    await mkdir(downloads, { recursive: true, mode: 0o700 })
    try {
      await writeFile(temp, Buffer.concat([Buffer.from(key(plugin, origin) + digest(bytes)), bytes]), { mode: 0o600, flag: 'wx' })
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true })
    }
  }

  async function fetchCatalog(selected: PluginSource): Promise<Catalog> {
    const { owner, repo, branch } = selected
    const signal = AbortSignal.timeout(10_000)
    const rawHost = 'raw.githubusercontent.com'
    const apiHost = 'api.github.com'
    let response = await request(`https://${rawHost}/${owner}/${repo}/${branch}/catalog.json`,
      new Set([rawHost]), signal, 'application/json')
    const releases = response.status === 404
    if (releases) {
      await response.body?.cancel()
      response = await request(`https://${apiHost}/repos/${owner}/${repo}/releases/latest`,
        new Set([apiHost]), signal, 'application/vnd.github+json')
    }
    if (!response.ok) {
      await response.body?.cancel()
      throw unavailable(`GitHub 插件清单返回 HTTP ${response.status}`)
    }
    const data = await readLimited(response, MAX_CATALOG_BYTES)
    let payload: unknown
    try { payload = JSON.parse(data.toString('utf8')) }
    catch { throw unavailable('GitHub 插件清单不是有效 JSON') }
    const plugins = parsePluginCatalog(payload, releases)
    return { source: selected, plugins, collectedAt: new Date(now()).toISOString() }
  }

  function load(refresh = false): Promise<Catalog> {
    if (pending !== undefined) return pending
    if (!refresh && cache !== undefined && cache.expires > now()) return Promise.resolve(cache.value)
    const selected = source
    pending = fetchCatalog(selected).then((value) => {
      if (source === selected) cache = { value, expires: now() + CACHE_MS }
      return value
    }).finally(() => { if (source === selected) pending = undefined })
    return pending
  }

  let submitting = false
  return {
    installation: () => options.installer?.status() ?? { enabled: false, pending: false, phase: 'idle' },
    async install(input: unknown) {
      const installer = options.installer
      if (!installer?.enabled) throw unavailable('宿主尚未启用插件安装服务')
      if (submitting || installer.status().pending) throw unavailable('已有安装任务，请稍后再试')
      submitting = true
      try {
        const request = record(input)
        const catalog = await load()
        const plugin = catalog.plugins.find(p => p.id === request['id'])
        if (!plugin || !supportedPackage(plugin, catalog.source) || catalog.source !== source ||
            plugin.version !== request['version'] || plugin.sha256 !== request['sha256']) {
          throw invalid('仅支持官方通道的当前版本，请刷新清单')
        }
        const { bytes } = await this.download(plugin.id)
        if (catalog.source !== source) throw unavailable('插件源已变更，请刷新清单')
        try { return installer.submit(plugin, source, bytes) }
        catch (e) { throw unavailable(e instanceof Error ? e.message : '提交安装失败') }
      } finally { submitting = false }
    },
    setSource(input: unknown): PluginSource {
      const next = parsePluginSource(input)
      const temp = `${file}.${randomUUID()}.tmp`
      try {
        writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
        renameSync(temp, file)
      } finally {
        rmSync(temp, { force: true })
      }
      source = next
      cache = undefined
      pending = undefined
      return source
    },
    async catalog(refresh = false) {
      const [catalog, statuses] = await Promise.all([load(refresh), options.status?.()])
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      const downloaded = new Set<string>()
      // Bound memory use even for a large custom catalog.
      for (const plugin of catalog.plugins) if (await saved(plugin, catalog.source)) downloaded.add(plugin.id)
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      return {
        source: catalog.source, collectedAt: catalog.collectedAt,
        plugins: catalog.plugins.map((plugin) => ({
          ...plugin, downloaded: downloaded.has(plugin.id),
          installable: !!options.installer?.enabled && supportedPackage(plugin, catalog.source),
          configured: options.installer?.inspect(plugin.id)?.configured,
          ...((plugin.platform === undefined ? undefined : statuses?.get(plugin.platform)) ??
            { installed: null, running: false, installedVersion: null }),
        })),
      }
    },
    async download(id: unknown) {
      if (typeof id !== 'string' || !pluginId.test(id)) throw invalid('插件 id 无效')
      const catalog = await load()
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      const plugin = catalog.plugins.find((item) => item.id === id)
      if (plugin === undefined) throw new PluginCatalogError('NOT_FOUND', '插件不在当前清单中')
      const copy = await saved(plugin, catalog.source)
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      if (copy) return { bytes: copy, filename: id + '.tgz' }
      const response = await request(plugin.downloadUrl, downloadHosts, AbortSignal.timeout(10_000), 'application/octet-stream')
      if (!response.ok) {
        await response.body?.cancel()
        throw unavailable(`GitHub 插件下载返回 HTTP ${response.status}`)
      }
      const bytes = await readLimited(response, MAX_PACKAGE_BYTES)
      if (plugin.sha256 !== undefined && createHash('sha256').update(bytes).digest('hex') !== plugin.sha256) {
        throw unavailable('插件包 SHA-256 校验失败')
      }
      if (bytes.length < 2 || bytes[0] !== 0x1f || bytes[1] !== 0x8b) throw unavailable('插件包不是 gzip 文件')
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      await store(plugin, catalog.source, bytes)
      if (catalog.source !== source) throw unavailable('插件源已变更，请重试')
      return { bytes, filename: `${id}.tgz` }
    },
  }
}
