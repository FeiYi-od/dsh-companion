export const WORKSPACE_FILE_CATEGORIES = [
  { id: 'documents', label: '文档' },
  { id: 'novels', label: '小说' },
  { id: 'images', label: '图片' },
  { id: 'audio', label: '音频' },
  { id: 'video', label: '视频' },
  { id: 'files', label: '其他文件' },
  // 仅由工作区目录归类，扩展名映射仍供普通文件和 QQ 附件共用。
  { id: 'creations', label: '自主创作' },
  { id: 'diaries', label: '日记' },
] as const

export type WorkspaceFileCategory = typeof WORKSPACE_FILE_CATEGORIES[number]['id']
export type WorkspaceAttachmentCategory = Exclude<WorkspaceFileCategory, 'creations' | 'diaries'>
export type WorkspacePreviewKind = 'text' | 'image' | 'audio' | 'video' | 'none'

interface WorkspaceFileType {
  readonly category: WorkspaceAttachmentCategory
  readonly mimeType: string
  readonly previewable: WorkspacePreviewKind
}

const TEXT = 'text/plain; charset=utf-8'
export const BINARY_MIME = 'application/octet-stream'
const text = { category: 'documents', mimeType: TEXT, previewable: 'text' } as const
const document = { category: 'documents', mimeType: BINARY_MIME, previewable: 'none' } as const
const unknown = { category: 'files', mimeType: BINARY_MIME, previewable: 'none' } as const

const fileTypes: Readonly<Record<string, WorkspaceFileType>> = {
  '.txt': text, '.md': text, '.json': text, '.csv': text, '.log': text, '.yaml': text, '.yml': text,
  '.markdown': { ...document, mimeType: TEXT },
  '.tsv': { ...document, mimeType: TEXT },
  '.pdf': { ...text, mimeType: 'application/pdf' },
  '.docx': { ...text, mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' },
  '.doc': document, '.xml': document, '.xlsx': document, '.pptx': document, '.rtf': document, '.epub': document,
  '.png': { category: 'images', mimeType: 'image/png', previewable: 'image' },
  '.jpg': { category: 'images', mimeType: 'image/jpeg', previewable: 'image' },
  '.jpeg': { category: 'images', mimeType: 'image/jpeg', previewable: 'image' },
  '.webp': { category: 'images', mimeType: 'image/webp', previewable: 'image' },
  '.gif': { category: 'images', mimeType: 'image/gif', previewable: 'image' },
  '.bmp': { category: 'images', mimeType: 'image/bmp', previewable: 'image' },
  '.avif': { category: 'images', mimeType: 'image/avif', previewable: 'image' },
  '.svg': { category: 'images', mimeType: BINARY_MIME, previewable: 'none' },
  '.mp3': { category: 'audio', mimeType: 'audio/mpeg', previewable: 'audio' },
  '.flac': { category: 'audio', mimeType: 'audio/flac', previewable: 'audio' },
  '.wav': { category: 'audio', mimeType: 'audio/wav', previewable: 'audio' },
  '.m4a': { category: 'audio', mimeType: 'audio/mp4', previewable: 'audio' },
  '.aac': { category: 'audio', mimeType: 'audio/aac', previewable: 'audio' },
  '.ogg': { category: 'audio', mimeType: 'audio/ogg', previewable: 'audio' },
  '.opus': { category: 'audio', mimeType: 'audio/ogg', previewable: 'audio' },
  '.amr': { category: 'audio', mimeType: 'audio/amr', previewable: 'none' },
  '.silk': { category: 'audio', mimeType: 'audio/silk', previewable: 'none' },
  '.wma': { category: 'audio', mimeType: 'audio/x-ms-wma', previewable: 'none' },
  '.mp4': { category: 'video', mimeType: 'video/mp4', previewable: 'video' },
  '.mkv': { category: 'video', mimeType: 'video/x-matroska', previewable: 'video' },
  '.mov': { category: 'video', mimeType: 'video/quicktime', previewable: 'video' },
  '.webm': { category: 'video', mimeType: 'video/webm', previewable: 'video' },
  '.m4v': { category: 'video', mimeType: 'video/x-m4v', previewable: 'video' },
  '.avi': { category: 'video', mimeType: 'video/x-msvideo', previewable: 'none' },
  '.flv': { category: 'video', mimeType: 'video/x-flv', previewable: 'none' },
  '.wmv': { category: 'video', mimeType: 'video/x-ms-wmv', previewable: 'none' },
}

export function workspaceFileType(extension: string): WorkspaceFileType {
  return Object.hasOwn(fileTypes, extension) ? fileTypes[extension] ?? unknown : unknown
}
