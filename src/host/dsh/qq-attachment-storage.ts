import { createHash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { extname } from 'node:path'
import type { InboundMedia } from '../../channels/onebot11/inbound.ts'
import { decodeChatText } from '../../core/format/chat-document.ts'
import type { WorkspaceFsGuard } from './workspace-fs-guard.ts'
import { workspaceFileType, type WorkspaceAttachmentCategory } from './workspace-file-types.ts'

export type InboundSavedFolder = WorkspaceAttachmentCategory

type SavedAttachment =
  | { readonly ok: true; readonly relativePath: string; readonly fullPath: string }
  | { readonly ok: false; readonly reason: string }

const NOVEL_NAME = /《.+》|作者|全本|校对版|精校|小说|完结/u
const CHAPTER_HEADING = /^(第[零一二三四五六七八九十百千万两\d]{1,6}[章回节卷]|楔子|序章|引子|番外)(?=$|[\s:：、.．—-]|\p{Script=Han})/u
const NOVEL_SAMPLE_BYTES = 64 * 1024

export function classifyInboundSavedFile(
  name: string | undefined,
  bytes: Uint8Array,
  kind: InboundMedia['kind'] = 'file',
  mimeType?: string,
): InboundSavedFolder {
  if (kind === 'image') return 'images'
  if (kind === 'audio' || kind === 'video') return kind

  const leaf = (name ?? '').split(/[/\\]/u).at(-1)?.trim() ?? ''
  const extension = extname(leaf).toLowerCase()
  const category = workspaceFileType(extension).category
  if (category === 'images' || category === 'audio' || category === 'video') return category
  const mime = mimeType?.toLowerCase()
  if (mime?.startsWith('image/')) return 'images'
  if (mime?.startsWith('audio/')) return 'audio'
  if (mime?.startsWith('video/')) return 'video'

  if (extension === '.txt' && bytes.byteLength >= 32 * 1024) {
    if (NOVEL_NAME.test(leaf)) return 'novels'
    const sample = decodeChatText(bytes.subarray(0, NOVEL_SAMPLE_BYTES), bytes.byteLength > NOVEL_SAMPLE_BYTES)
    const headings = new Set<string>()
    for (const rawLine of sample?.split(/\r\n?|\n/u) ?? []) {
      const line = rawLine.trim()
      if (line.length > 80) continue
      const heading = CHAPTER_HEADING.exec(line)?.[1]
      if (heading === undefined) continue
      headings.add(heading)
      if (headings.size >= 2) return 'novels'
    }
  }
  return category
}

function safeFileName(name: string | undefined): string {
  const leaf = (name ?? '').split(/[/\\]/u).at(-1) ?? ''
  const cleaned = leaf.replace(/\p{Cc}/gu, '').replace(/[<>:"|?*]/gu, '_')
    .replace(/\.{2,}/gu, '_').trim().replace(/\.+$/u, '')
  if (cleaned === '' || leaf === '..') return 'attachment.bin'
  const extension = extname(cleaned)
  let stem = cleaned.slice(0, cleaned.length - extension.length)
  if (/^(?:CON|PRN|AUX|NUL|(?:COM|LPT)[1-9¹²³])(?:\.|$)/iu.test(stem)) stem = '_' + stem
  // Leave room for the collision suffix and the guard's temporary filename.
  const suffix = Buffer.byteLength(extension) <= 64 ? extension : ''
  let safeStem = ''
  for (const char of stem) {
    if (Buffer.byteLength(safeStem + char + suffix) > 180) break
    safeStem += char
  }
  return (safeStem.trimEnd().replace(/\.+$/u, '') || 'attachment') + suffix
}

export function saveQqAttachment(
  guard: WorkspaceFsGuard,
  name: string | undefined,
  content: Uint8Array,
  folder: InboundSavedFolder,
): SavedAttachment {
  const safeName = safeFileName(name)
  const extension = extname(safeName)
  const stem = safeName.slice(0, safeName.length - extension.length)
  const md5 = createHash('md5').update(content).digest('hex')
  for (let attempt = 0; ; attempt += 1) {
    const suffix = attempt === 0 ? '' : '-' + md5.slice(0, 8) + (attempt === 1 ? '' : '-' + attempt)
    const relativePath = folder + '/' + stem + suffix + extension
    const resolved = guard.resolveSafePath('download', relativePath)
    if (!resolved.ok) return resolved
    const existing = lstatSync(resolved.fullPath, { throwIfNoEntry: false })
    if (existing === undefined) {
      const saved = guard.writeFile({ root: 'download', relativePath, content, purpose: 'share_asset', note: 'QQ 收到文件' })
      return saved.ok ? { ok: true, relativePath: saved.relativePath, fullPath: saved.fullPath } : saved
    }
    if (existing.isFile() && existing.size === content.byteLength &&
      createHash('md5').update(readFileSync(resolved.fullPath)).digest('hex') === md5) {
      return resolved
    }
  }
}
