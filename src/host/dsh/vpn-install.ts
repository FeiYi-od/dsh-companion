import { createHash } from 'node:crypto'
import {
  chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  renameSync, rmdirSync, unlinkSync, type Stats,
} from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join, parse, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

export const coreVersion = 'v1.19.35'
type Asset = { platform: string; size: number; sha256: string }
const assets: Readonly<Record<string, Asset>> = {
  'linux-x64': {
    platform: 'linux-amd64-compatible', size: 22782316,
    sha256: '798912cbd19709af3851cfa774870c60750f6475d78dbf3379b56c68cd81ed6f',
  },
  'linux-arm64': {
    platform: 'linux-arm64', size: 20698645,
    sha256: 'c905e5b269be631c0b0335ea23e26693d168f01ffc6bedcd818f6e7fa86fcf94',
  },
  'darwin-x64': {
    platform: 'darwin-amd64-compatible', size: 22234904,
    sha256: '59d6ff6d2e9d38ea5716e430edb400c3492eafb4e9e3eda6b3d933dd5f6f6147',
  },
  'darwin-arm64': {
    platform: 'darwin-arm64', size: 20665854,
    sha256: '82964a173f0c8741e22cf361dd9b78da1e8840c02ec0a1af6b5aa849a684aed7',
  },
}
const maxCore = 96 * 1024 ** 2
const blockSize = 64 * 1024
const currentAsset = () => assets[process.platform + '-' + process.arch]

export function coreSupported(): boolean {
  return !!currentAsset()
}

export function coreFile(dir: string): string {
  if (!dir.trim() || dir.includes('\0') || dir.split(/[\\/]/u).includes('..')) throw new Error('核心目录无效')
  const root = resolve(dir)
  if (root === parse(root).root) throw new Error('核心目录无效')
  return join(root, 'mihomo-' + coreVersion)
}

function checkDirectory(root: string, create: boolean): Stats {
  let path = parse(root).root
  let stat = lstatSync(path)
  for (const part of root.slice(path.length).split(sep)) {
    path = join(path, part)
    const existing = lstatSync(path, { throwIfNoEntry: false })
    if (!existing && create) mkdirSync(path, { mode: 0o700 })
    stat = existing ?? lstatSync(path)
    if (!stat.isDirectory()) throw new Error('核心目录不安全')
    if (!existing && create) chmodSync(path, 0o700)
  }
  return stat
}

function sameFile(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino
}

// Linux 上通过打开的目录描述符读写，即使下载期间父目录被改名也不会跟随替换链接。
function directory(root: string, mode: 'verify' | 'install' | 'scratch') {
  // 暂存目录是已检查目录的直接子目录，Linux 下其父路径为上一级固定的描述符。
  const inspect = (create = false) => mode === 'scratch' ? lstatSync(root) : checkDirectory(root, create)
  const initial = inspect(mode === 'install')
  if (!initial.isDirectory()) throw new Error('核心目录不安全')
  if (mode === 'scratch') chmodSync(root, 0o700)
  const fd = process.platform === 'linux' && sep === '/'
    ? openSync(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    : undefined
  if (fd !== undefined) {
    try {
      if (!sameFile(initial, fstatSync(fd))) throw new Error('核心目录已改变')
    } catch (error) {
      closeSync(fd)
      throw error
    }
  }
  const base = fd === undefined ? root : '/proc/self/fd/' + fd
  return {
    base,
    check() {
      if (!sameFile(initial, inspect())) throw new Error('核心目录已改变')
    },
    close() { if (fd !== undefined) closeSync(fd) },
  }
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('核心文件类型不安全')
  return stat
}

function unchanged(path: string, before: Stats | undefined) {
  const after = regular(path)
  if (before && after && sameFile(before, after) && before.size === after.size &&
      before.ctimeMs === after.ctimeMs && before.mtimeMs === after.mtimeMs) return
  if (before || after) throw new Error('核心文件已改变')
}

async function readExactly(file: FileHandle, buffer: Buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset)
    if (!bytesRead) throw new Error('核心文件不完整')
    offset += bytesRead
  }
}

function authenticate(bytes: Buffer, asset: Asset) {
  if (bytes.length !== asset.size || createHash('sha256').update(bytes).digest('hex') !== asset.sha256) {
    throw new Error('核心安装包校验失败')
  }
}

// 只将通过固定摘要校验的同一份内存交给 zlib。忽略 gzip 文件名，按块写入或与已安装文件逐字节比较。
async function unpack(bytes: Buffer, file: FileHandle, compare: boolean, signal?: AbortSignal) {
  const scratch = compare ? Buffer.alloc(blockSize) : undefined
  let size = 0
  await pipeline([bytes], createGunzip({ chunkSize: blockSize }), async (chunks: AsyncIterable<Buffer>) => {
    for await (const chunk of chunks) {
      size += chunk.length
      if (size > maxCore) throw new Error('核心解压超限')
      if (!scratch) {
        await file.writeFile(chunk)
        continue
      }
      for (let i = 0; i < chunk.length; i += blockSize) {
        const part = chunk.subarray(i, i + blockSize)
        const actual = scratch.subarray(0, part.length)
        await readExactly(file, actual)
        if (!actual.equals(part)) throw new Error('核心内容不匹配')
      }
    }
  }, { signal })
  if (!size || (await file.stat()).size !== size) throw new Error('核心大小不匹配')
}

async function valid(file: string, asset: Asset, signal?: AbortSignal, reuse?: Buffer) {
  const gz = file + '.gz'
  const archive = regular(gz)
  const binary = regular(file)
  if (!archive || archive.size !== asset.size || !binary || binary.size < 1 || binary.size > maxCore) return false
  if (sep === '/' && (!(binary.mode & 0o100) || (binary.mode & 0o6022))) return false
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const bytes = reuse ?? Buffer.alloc(asset.size)
  const source = await open(gz, flags)
  try {
    if (!sameFile(archive, await source.stat())) return false
    await readExactly(source, bytes)
  } finally { await source.close() }
  authenticate(bytes, asset)
  signal?.throwIfAborted()
  const target = await open(file, flags)
  try {
    if (!sameFile(binary, await target.stat())) return false
    await unpack(bytes, target, true, signal)
  } finally { await target.close() }
  unchanged(gz, archive)
  unchanged(file, binary)
  return true
}

export async function verifiedCore(dir: string): Promise<string | undefined> {
  const asset = currentAsset()
  if (!asset) return
  try {
    const file = coreFile(dir)
    const folder = directory(dirname(file), 'verify')
    try {
      if (await valid(join(folder.base, basename(file)), asset)) {
        folder.check()
        return file
      }
    } finally { folder.close() }
  } catch { /* 缺失、损坏或路径不安全时不提供可执行路径。 */ }
  return
}

async function download(asset: Asset, signal: AbortSignal) {
  const name = 'mihomo-' + asset.platform + '-' + coreVersion + '.gz'
  let url = 'https://github.com/MetaCubeX/mihomo/releases/download/' + coreVersion + '/' + name
  for (let hop = 0; hop <= 3; hop++) {
    signal.throwIfAborted()
    const response = await fetch(url, {
      redirect: 'manual', credentials: 'omit', signal,
      headers: { accept: 'application/octet-stream', 'accept-encoding': 'identity' },
    })
    const reader = response.body?.getReader()
    const cancel = () => { void reader?.cancel().catch(() => {}) }
    signal.addEventListener('abort', cancel, { once: true })
    try {
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get('location')
        if (!location || !/^https:\/\/(?:release-assets|objects)\.githubusercontent\.com\//u.test(location) ||
            /[\s\\#\p{Cc}]/u.test(location)) break
        url = location
        continue
      }
      const length = response.headers.get('content-length')
      const encoding = response.headers.get('content-encoding')
      if (response.status !== 200 || !reader || (length !== null && length !== String(asset.size)) ||
          (encoding && encoding !== 'identity')) break
      const bytes = Buffer.alloc(asset.size)
      let offset = 0
      for (;;) {
        signal.throwIfAborted()
        const chunk = await reader.read()
        if (chunk.done) break
        if (offset + chunk.value.length > bytes.length) throw new Error('核心下载超限')
        bytes.set(chunk.value, offset)
        offset += chunk.value.length
      }
      authenticate(bytes.subarray(0, offset), asset)
      return bytes
    } finally {
      signal.removeEventListener('abort', cancel)
      cancel()
    }
  }
  throw new Error('核心下载响应无效')
}

type Directory = ReturnType<typeof directory>

async function stage(folder: Directory, bytes: Buffer, asset: Asset, signal: AbortSignal, commit: (path: string) => void) {
  const scratch = mkdtempSync(join(folder.base, '.mihomo-'))
  let work: Directory | undefined
  const created = new Map<string, Stats>()

  async function write(path: string, mode: number, fill: (file: FileHandle) => Promise<void>) {
    const file = await open(path, 'wx', 0o600)
    try {
      created.set(path, await file.stat())
      await fill(file)
      // NAS 继承的 ACL 可能把创建时的 mode 变为 000，写完后用同一个描述符设置权限。
      await file.chmod(mode)
      await file.sync()
    } finally { await file.close() }
  }

  try {
    work = directory(scratch, 'scratch')
    const temp = join(work.base, 'core')
    await write(temp + '.gz', 0o600, file => file.writeFile(bytes, { signal }))
    folder.check()
    work.check()
    await write(temp, 0o700, file => unpack(bytes, file, false, signal))
    folder.check()
    work.check()
    // 在替换旧包前回读落盘结果，复用下载缓冲区。
    if (!await valid(temp, asset, signal, bytes)) throw new Error('暂存核心校验失败')
    folder.check()
    work.check()
    signal.throwIfAborted()
    commit(temp)
  } finally {
    try {
      folder.check()
      work?.check()
      for (const [path, initial] of created) {
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (info && sameFile(initial, info)) unlinkSync(path)
      }
      rmdirSync(scratch)
    } catch { /* 目录被替换或仍有未恢复的备份时停止清理。 */ }
    finally { work?.close() }
  }
}

// 以最后一次原子改名提交可执行文件。回滚失败时保留备份，绝不递归删除目录。
function publish(temp: string, file: string, hasArchive: boolean) {
  const gz = file + '.gz'
  const backup = temp + '.old'
  if (hasArchive) renameSync(gz, backup)
  let moved = false
  try {
    renameSync(temp + '.gz', gz)
    moved = true
    renameSync(temp, file)
  } catch (error) {
    if (hasArchive) renameSync(backup, gz)
    else if (moved) unlinkSync(gz)
    throw error
  }
  if (hasArchive) {
    try { unlinkSync(backup) } catch { /* 新版本已提交，保留无法清理的旧包。 */ }
  }
}

export async function installCore(dir: string, signal: AbortSignal): Promise<string> {
  const asset = currentAsset()
  if (!asset) throw new Error('当前平台不支持 Mihomo 核心，可使用外部代理。')
  const limit = AbortSignal.any([signal, AbortSignal.timeout(180_000)])
  try {
    limit.throwIfAborted()
    const file = coreFile(dir)
    const folder = directory(dirname(file), 'install')
    try {
      const dest = join(folder.base, basename(file))
      const binary = regular(dest)
      const archive = regular(dest + '.gz')
      const ready = await valid(dest, asset, limit).catch(() => false)
      limit.throwIfAborted()
      folder.check()
      if (ready) return file
      const bytes = await download(asset, limit)
      limit.throwIfAborted()
      folder.check()
      await stage(folder, bytes, asset, limit, temp => {
        unchanged(dest, binary)
        unchanged(dest + '.gz', archive)
        publish(temp, dest, !!archive)
      })
      return file
    } finally { folder.close() }
  } catch {
    if (signal.aborted) throw new DOMException('核心安装已取消。', 'AbortError')
    if (limit.aborted) throw new Error('核心安装超时。')
    throw new Error('Mihomo 核心安装失败，请检查 GitHub 连接、安装包校验和目录权限。')
  }
}
