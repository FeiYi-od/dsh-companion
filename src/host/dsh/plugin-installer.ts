import { createHash, randomUUID } from 'node:crypto'
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { compareVersions } from '../../contracts/providers/version.ts'
import type { CatalogPlugin, PluginSource } from './plugin-catalog.ts'

const official = 'https://raw.githubusercontent.com/FeiYi-od/dsh-channel-plugins/main/packages/'
const idPattern = /^dsh-channel-(bilibili|wechat|zhihu|xiaoheihe|douyin|tieba)$/u

export function supportedPackage(plugin: CatalogPlugin, source: PluginSource): boolean {
  return source.owner === 'FeiYi-od' && source.repo === 'dsh-channel-plugins' && source.branch === 'main' &&
    idPattern.test(plugin.id) && plugin.id === 'dsh-channel-' + plugin.platform &&
    /^[a-f0-9]{64}$/u.test(plugin.sha256 ?? '') && /^\d{1,8}\.\d{1,8}\.\d{1,8}$/u.test(plugin.version ?? '') &&
    plugin.downloadUrl === official + plugin.id + '-' + plugin.version + '.tgz'
}

const messages = {
  queued: '已校验安装包，等待宿主安装',
  preparing: '正在检查插件和运行依赖',
  configuring: '正在写入插件目录和接入配置',
  restarting: '正在重启宿主并检查通道，请稍候',
  installed: '插件已安装并启用，账号登录状态请在平台管理中查看。',
  rejected: '插件校验失败或清单已更新，请刷新清单后重试。',
  busy: '当前有创作、消息投递或主程序更新任务，请稍后重试。',
  dependency: '运行依赖安装失败，请检查宿主网络、Python 和 npm 环境。',
  conflict: '插件路径、端口或宿主配置冲突，已停止安装。',
  rolledback: '通道启动检查失败，已恢复原插件和接入配置。',
  failed: '安装未完成，请检查宿主安装服务和备份。',
  timeout: '安装服务未及时响应，请检查安装服务。请勿重复提交。',
}
type Phase = keyof typeof messages

function read(file: string): Record<string, unknown> {
  try {
    const stat = lstatSync(file)
    if (stat.isFile() && stat.size <= 1024 * 1024) {
      const value = JSON.parse(readFileSync(file, 'utf8'))
      if (value && typeof value === 'object') return value
    }
  } catch { /* New installation or no job. */ }
  return {}
}
function atomic(path: string, bytes: Buffer | string, exclusive = false) {
  const temp = path + '.' + randomUUID()
  try {
    writeFileSync(temp, bytes, { mode: 0o600, flag: 'wx', flush: true })
    if (exclusive) linkSync(temp, path)
    else renameSync(temp, path)
  } finally { rmSync(temp, { force: true }) }
}

export function createPluginInstaller(options: { dataDir: string; packageRoot: string; installHome?: string }) {
  const { installHome: home, dataDir, packageRoot } = options
  const enabled = !!home && resolve(home, 'plugin') === resolve(packageRoot) && resolve(home, 'data') === resolve(dataDir)
  const dir = join(dataDir, 'channel-installs')
  const ticket = join(dir, 'request.json')
  const result = join(dir, 'result.json')
  const root = resolve(dataDir, '../..')
  const profile = join(root, 'dsh-home/profiles/web')
  if (enabled) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (realpathSync(dir) === resolve(dir)) atomic(join(dir, 'running.json'), JSON.stringify({ pid: process.pid }))
    } catch { /* Submit reports storage errors to the owner. */ }
  }

  function inspect(id: string) {
    if (!enabled || !idPattern.test(id)) return undefined
    const plugin = join(root, id, 'plugin')
    const manifest = read(join(plugin, 'package.json'))
    const version = manifest['name'] === id && typeof manifest['version'] === 'string' ? manifest['version'] : null
    const host = read(join(profile, 'package.json')) as {
      dependencies?: Record<string,string>; dsh?: {profile?: {bundles?: string[]}}
    }
    let configured = false
    try {
      const bundles = host.dsh?.profile?.bundles
      configured = !!version && host.dependencies?.[id] === 'link:' + plugin &&
        Array.isArray(bundles) && bundles.includes(id) && realpathSync(join(profile, 'node_modules', id)) === plugin
    } catch { /* A missing link can be repaired. */ }
    return { version, configured }
  }

  function status() {
    const pending = existsSync(ticket)
    const task = pending ? read(ticket) : undefined
    const last = read(result)
    const current = task ?? last
    const id = current['id']
    if (typeof id !== 'string' || !idPattern.test(id)) return { enabled, pending, phase: 'idle' as const }
    const progress = task && task['job'] !== last['job'] ? 'queued' : last['phase']
    const age = Date.now() - Number(current['timestamp'])
    const phase: Phase = pending && age > 420_000 ? 'timeout' :
      typeof progress === 'string' && Object.hasOwn(messages, progress) ? progress as Phase : 'failed'
    return { enabled, pending, phase, id, message: messages[phase], timestamp: Number(current['timestamp']) }
  }

  function submit(plugin: CatalogPlugin, source: PluginSource, bytes: Buffer) {
    if (!enabled) throw new Error('宿主尚未启用安装服务')
    if (!supportedPackage(plugin, source) || createHash('sha256').update(bytes).digest('hex') !== plugin.sha256) {
      throw new Error('只允许安装清单中经过校验的官方通道')
    }
    const current = inspect(plugin.id)
    if (current?.version) {
      const order = compareVersions(plugin.version!, current.version)
      if (order !== 1 && !(order === 0 && !current.configured)) throw new Error('当前版本已安装或版本冲突，请刷新清单')
    }
    if (existsSync(ticket) || existsSync(join(dataDir, 'updates/request.json'))) throw new Error('已有安装或更新任务，请稍后重试')
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (realpathSync(dir) !== resolve(dir)) throw new Error()
      const job = randomUUID()
      const request = { id: plugin.id, version: plugin.version, sha256: plugin.sha256, job, timestamp: Date.now() }
      const file = join(dir, job + '.tgz')
      atomic(file, bytes)
      try { atomic(ticket, JSON.stringify(request), true) }
      catch (err) { rmSync(file, { force: true }); throw err }
      return status()
    } catch { throw new Error('无法提交安装任务，请检查宿主存储和安装服务') }
  }
  return { enabled, inspect, status, submit }
}

/** Report channel login even when the owner has disabled automatic replies. */
export async function probeDouyin(includeIdentity=false) {
  try {
    const token = process.env['DSH_DOUYIN_TOKEN']
    const response = await fetch('http://127.0.0.1:6732/state', {
      redirect: 'error', signal: AbortSignal.timeout(1200), headers: token ? { 'x-douyin-token': token } : {},
    })
    if (!response.ok) return undefined
    const body = await response.json() as {ok?:boolean; data?:{port?:number; loggedIn?:boolean; phase?:string; relay?:boolean; uname?:unknown;uid?:unknown}}
    if (body.ok && body.data?.port === 6732 && typeof body.data.phase === 'string') {
      const uname = body.data.loggedIn===true && typeof body.data.uname==='string' ? body.data.uname.trim().slice(0,80) : ''
      const uid=includeIdentity&&body.data.loggedIn===true&&typeof body.data.uid==='string'?body.data.uid:''
      return { channelOnline:true,loggedIn:body.data.loggedIn===true,relay:body.data.relay===true,...(uname?{uname}:{}),...(uid?{uid}:{}) }
    }
  } catch { /* Not installed. */ }
  return undefined
}
