import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { AVATAR_MAX_BYTES, sniffAvatarImage } from './avatar-store.ts'

const BASE64_LIMIT = 4 * Math.ceil(AVATAR_MAX_BYTES / 3)
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const DATA_HEADER = /^data:(image\/(?:png|jpeg|webp));base64,/u
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u

type PersonaAvatarMime = 'image/png' | 'image/jpeg' | 'image/webp'

export interface PersonaAvatarSubject {
  readonly identity: string
  readonly personaId: string
  readonly worldId: string
}

export interface PersonaAvatarInfo {
  readonly mime: PersonaAvatarMime
  readonly byteLength: number
  readonly updatedAt: string
  /** Content hash for conditional requests or refreshing an avatar after update. */
  readonly etag: string
}

type Image = { readonly bytes: Buffer; readonly mime: PersonaAvatarMime }
type Invalid = { readonly ok: false; readonly reason: string }

function invalid(reason: string): Invalid {
  return { ok: false, reason }
}

function mimeOf(bytes: Buffer): PersonaAvatarMime | undefined {
  const detected = sniffAvatarImage(bytes)
  if (!detected.ok) return undefined
  switch (detected.mime) {
    case 'image/png':
      return bytes.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC) ? 'image/png' : undefined
    case 'image/jpeg':
      return 'image/jpeg'
    case 'image/webp':
      return 'image/webp'
    default:
      return undefined
  }
}

function decode(input: unknown): Image | Invalid {
  if (typeof input !== 'string' || input.length === 0) return invalid('请选择一张头像图片。')
  if (input.length > BASE64_LIMIT + 32) return invalid('头像最大为 2 MiB。')
  const header = DATA_HEADER.exec(input)
  const encoded = header === null ? input : input.slice(header[0].length)
  if (encoded.length > BASE64_LIMIT) return invalid('头像最大为 2 MiB。')
  if (encoded.length % 4 !== 0 || !BASE64.test(encoded)) return invalid('请上传有效的 PNG、JPEG 或 WebP 图片。')
  const padding = encoded.endsWith('==') ? 2 : encoded.endsWith('=') ? 1 : 0
  if (encoded.length / 4 * 3 - padding > AVATAR_MAX_BYTES) return invalid('头像最大为 2 MiB。')
  const bytes = Buffer.from(encoded, 'base64')
  if (bytes.toString('base64') !== encoded) return invalid('头像的 Base64 编码无效。')
  const mime = mimeOf(bytes)
  if (mime === undefined) return invalid('请上传有效的 PNG、JPEG 或 WebP 图片。')
  if (header !== null && header[1] !== mime) return invalid('图片内容与声明的格式不一致。')
  return { bytes, mime }
}

function metadata(image: Image, modified: Date): PersonaAvatarInfo {
  return {
    mime: image.mime, byteLength: image.bytes.length, updatedAt: modified.toISOString(),
    etag: createHash('sha256').update(image.bytes).digest('hex'),
  }
}

export function createPersonaAvatarStore(dataDir: string) {
  const folder = join(dataDir, 'persona-avatars')

  /**
   * 写盘串行化。
   *
   * 同一份头像的两个并发 `update`（两个标签页各换一次、或者前端重试 + 用户连点）
   * 会各自写临时文件再 `rename` 到同一个 `<key>.avatar`。在 Windows 上
   * `rename` 覆盖一个**正被另一个句柄短暂持有**的目标会失败（EPERM/EBUSY），
   * 于是其中一次返回"头像保存失败" —— 偶发、不可预测、用户只会觉得"点了没反应"。
   *
   * 串起来以后每次 rename 都独占目标路径，后一次直接覆盖前一次，语义也符合直觉
   * （最后提交的那张就是当前头像）。
   */
  let queue: Promise<unknown> = Promise.resolve()
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const next = queue.then(operation, operation)
    // 队列本身不能被失败的任务卡死：失败已经返回给调用方了。
    queue = next.then(() => undefined, () => undefined)
    return next
  }

  function pathFor(subject: PersonaAvatarSubject): string | undefined {
    const scope = [subject.identity, subject.personaId, subject.worldId]
    if (scope.some((part) => typeof part !== 'string' || part.trim().length === 0 || part.length > 512)) return undefined
    const key = createHash('sha256').update(JSON.stringify(scope)).digest('hex')
    return join(folder, `${key}.avatar`)
  }

  async function load(subject: PersonaAvatarSubject): Promise<{ image: Image; modified: Date } | undefined> {
    const path = pathFor(subject)
    if (path === undefined) return undefined
    try {
      const file = await open(path, 'r')
      try {
        const stored = await file.stat()
        if (!stored.isFile() || stored.size === 0 || stored.size > AVATAR_MAX_BYTES) return undefined
        const bytes = Buffer.alloc(stored.size)
        let offset = 0
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (bytesRead === 0) return undefined
          offset += bytesRead
        }
        const mime = mimeOf(bytes)
        return mime === undefined ? undefined : { image: { bytes, mime }, modified: stored.mtime }
      } finally {
        await file.close()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
      throw error
    }
  }

  return {
    async readInfo(subject: PersonaAvatarSubject): Promise<PersonaAvatarInfo | undefined> {
      const saved = await load(subject)
      return saved === undefined ? undefined : metadata(saved.image, saved.modified)
    },
    async read(subject: PersonaAvatarSubject): Promise<(PersonaAvatarInfo & { readonly bytes: Uint8Array }) | undefined> {
      const saved = await load(subject)
      return saved === undefined ? undefined : { ...metadata(saved.image, saved.modified), bytes: saved.image.bytes }
    },
    async update(subject: PersonaAvatarSubject, encoded: unknown): Promise<{ readonly ok: true; readonly info: PersonaAvatarInfo } | Invalid> {
      const path = pathFor(subject)
      if (path === undefined) return invalid('当前人设或世界无效。')
      const image = decode(encoded)
      if ('ok' in image) return image

      const temporary = `${path}.${randomUUID()}.tmp`
      return enqueue(async () => {
        try {
          await mkdir(folder, { recursive: true, mode: 0o700 })
          await writeFile(temporary, image.bytes, { flag: 'wx', mode: 0o600 })
          const saved = metadata(image, (await stat(temporary)).mtime)
          await rename(temporary, path)
          return { ok: true as const, info: saved }
        } catch {
          await unlink(temporary).catch(() => {})
          return invalid('头像保存失败，请检查插件数据目录。')
        }
      })
    },
    async clear(subject: PersonaAvatarSubject): Promise<boolean> {
      const path = pathFor(subject)
      if (path === undefined) return false
      try {
        await unlink(path)
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
        throw error
      }
    },
  }
}
