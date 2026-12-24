import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compareVersions, type VersionStatus } from '../../contracts/providers/version.ts'
import { githubRequest, readLimited } from './plugin-catalog.ts'

const repo = 'FeiYi-od/dsh-companion'
const api = 'https://api.github.com/repos/' + repo + '/releases/latest'
const files = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')
const checkInterval = 30 * 60_000
const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {}

function atomic(path: string, bytes: string | Buffer) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, bytes, { flag: 'wx', flush: true, mode: 0o600 })
    renameSync(temp, path)
  } finally {
    rmSync(temp, { force: true })
  }
}

function read(path: string) {
  try { return record(JSON.parse(readFileSync(path, 'utf8'))) } catch { return {} }
}

export function createVersionUpdate(options: {
  dataDir: string
  packageRoot: string
  updateHome?: string
  fetch?: typeof fetch
  now?: () => number
}) {
  const request = githubRequest(options.fetch)
  const now = options.now ?? Date.now
  const pkgPath = join(options.packageRoot, 'package.json')
  const pkg = read(pkgPath)
  const current = String(pkg['version'] ?? '')
  const updatedAt = (() => {
    const raw = typeof pkg['releasedAt'] === 'string' && pkg['releasedAt'].trim().length > 0 ? pkg['releasedAt'].trim() : undefined
    if (raw !== undefined && Number.isFinite(Date.parse(raw))) return raw
    try { return statSync(pkgPath).mtime.toISOString() } catch { return undefined }
  })()
  const dir = join(options.dataDir, 'updates')
  const archive = join(dir, 'release.tgz')
  const ticket = join(dir, 'request.json')
  const result = join(dir, 'result.json')
  const supported = !!options.updateHome && resolve(options.updateHome, 'plugin') === resolve(options.packageRoot)
    && resolve(options.updateHome, 'data') === resolve(options.dataDir)
  if (supported) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      atomic(join(dir, 'running.json'), JSON.stringify({ version: current, pid: process.pid }))
    } catch { /* Read-only deployments still support checking for updates. */ }
  }
  let status: VersionStatus = { current, ...(updatedAt ? { updatedAt } : {}), phase: 'checking', canApply: false }
  let ready: { version: string; digest: string; size: number } | undefined
  let pending: Promise<void> | undefined
  let nextCheck = 0
  let requestedAt = 0
  const fail = (message: string) => {
    status = { ...status, phase: 'failed', canApply: false, message }
    nextCheck = now() + 60_000
    ready = undefined
  }

  async function check() {
    status = { current, ...(updatedAt ? { updatedAt } : {}), phase: 'checking', canApply: false }
    ready = undefined
    const response = await request(api, new Set(['api.github.com']), AbortSignal.timeout(12_000), 'application/vnd.github+json')
    if (!response.ok) {
      await response.body?.cancel()
      return fail('GitHub 版本查询失败（HTTP ' + response.status + '），请稍后重试。')
    }
    const release = record(JSON.parse((await readLimited(response, 1024 ** 2)).toString('utf8')))
    const tag = String(release['tag_name'])
    const latest = tag.slice(1)
    const diff = compareVersions(latest, current)
    if (!tag.startsWith('v') || latest.startsWith('v') || diff === undefined || release['prerelease'] || release['draft']) {
      return fail('无法识别正式发布版本，请核对 GitHub Release。')
    }
    const latestUpdatedAt = typeof release['published_at'] === 'string' && Number.isFinite(Date.parse(release['published_at']))
      ? release['published_at']
      : undefined
    nextCheck = now() + checkInterval
    status = {
      current,
      ...(updatedAt ? { updatedAt } : {}),
      latest,
      ...(latestUpdatedAt ? { latestUpdatedAt } : {}),
      checkedAt: now(),
      phase: diff === 0 ? 'current' : diff < 0 ? 'ahead' : 'downloading',
      canApply: false,
    }
    if (diff <= 0) return
    const name = 'dsh-companion-' + latest + '.tgz'
    const url = 'https://github.com/' + repo + '/releases/download/' + tag + '/' + name
    const assets = release['assets']
    const asset = Array.isArray(assets) ? assets.map(record).find(item => item['name'] === name) : undefined
    const digest = String(asset?.['digest'] ?? '')
    const size = asset?.['size']
    if (asset?.['browser_download_url'] !== url || !/^sha256:[a-f0-9]{64}$/u.test(digest) ||
        typeof size !== 'number' || !Number.isSafeInteger(size) || size < 2 || size > 48 * 1024 ** 2) {
      return fail('新版缺少可验证的官方安装包，已停止更新。')
    }
    const valid = (bytes: Buffer) => bytes.length === size && bytes[0] === 31 && bytes[1] === 139 && 'sha256:' + sha(bytes) === digest
    let cached = false
    try { cached = valid(readFileSync(archive)) } catch { /* First download. */ }
    if (!cached) {
      const file = await request(url, files, AbortSignal.timeout(90_000), 'application/octet-stream')
      if (!file.ok) {
        await file.body?.cancel()
        return fail('新版下载失败，请稍后重试。')
      }
      const bytes = await readLimited(file, size)
      if (!valid(bytes)) return fail('安装包校验失败，已阻止更新。')
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      atomic(archive, bytes)
    }
    ready = { version: latest, digest, size }
    status = { ...status, phase: 'ready', canApply: supported }
  }

  function get(refresh = false): VersionStatus {
    const last = read(result)
    const applying = read(ticket)
    if (existsSync(ticket)) {
      requestedAt = Number(applying['timestamp'])
      if (now() - requestedAt < 4 * 60_000) return {
        current, ...(updatedAt ? { updatedAt } : {}), latest: String(applying['version']), phase: 'applying', canApply: false,
      }
      fail('更新服务未及时响应，请检查服务状态。')
      return status
    }
    if (requestedAt || (last['ok'] === false && last['from'] === current && !nextCheck)) {
      requestedAt = 0
      if (last['ok'] !== true) fail('更新未完成，请核对宿主状态和更新日志后重试。')
    }
    if (!pending && (refresh || now() >= nextCheck)) {
      pending = check().catch(() => fail('检查或下载失败，请检查 GitHub 连接及存储空间。'))
        .finally(() => { pending = undefined })
    }
    return status
  }

  function apply(input: unknown): VersionStatus | undefined {
    if (!ready || status.phase !== 'ready' || !status.canApply || record(input)['version'] !== ready.version ||
      existsSync(ticket) || existsSync(join(options.dataDir, 'channel-installs/request.json')) || now() >= nextCheck) return
    // Only a local, preconfigured service can consume this fixed-path request.
    try {
      requestedAt = now()
      atomic(ticket, JSON.stringify({ ...ready, from: current, timestamp: requestedAt }))
      status = { ...status, phase: 'applying', canApply: false }
      ready = undefined
      return status
    } catch {
      requestedAt = 0
      fail('无法提交更新，请检查目录权限。')
      return status
    }
  }
  return { get, apply }
}
