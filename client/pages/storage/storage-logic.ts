/**
 * 文件存储页 · 纯逻辑（无 React、无 DOM）
 *
 * 抽出来单独一个文件，是为了让 `tests/visual/storage.logic.test.mjs`
 * 能直接跑 `node --test` —— 页面本身依赖 React/DOM，测起来太重，
 * 而真正容易出错的地方（字节格式化、类别映射、后缀徽标、配额分段、
 * 排序与筛选）全都是纯函数。
 */

import type { WorkspaceFileCategory } from '../../../src/host/dsh/workspace-file-types.ts'
import type { WorkspaceOverviewFile } from '../../api/storage.ts'

/** 归档目录放在最前面，方便直接翻找作品和日记。 */
export const STORAGE_CATEGORIES = [
  { id: 'creations', label: '自主创作', icon: '创', accent: 7 },
  { id: 'diaries', label: '日记', icon: '记', accent: 8 },
  { id: 'documents', label: '文档', icon: '文', accent: 1 },
  { id: 'novels', label: '小说', icon: '说', accent: 2 },
  { id: 'images', label: '图片', icon: '图', accent: 3 },
  { id: 'audio', label: '音频', icon: '音', accent: 4 },
  { id: 'video', label: '视频', icon: '影', accent: 5 },
  { id: 'files', label: '其他', icon: '件', accent: 6 },
] as const satisfies ReadonlyArray<{
  readonly id: WorkspaceFileCategory
  readonly label: string
  readonly icon: string
  readonly accent: number
}>

/** 类别中文名的查表；服务端给了 `label` 时优先用服务端的。 */
export const CATEGORY_LABELS: Readonly<Record<WorkspaceFileCategory, string>> = Object.fromEntries(
  STORAGE_CATEGORIES.map((category) => [category.id, category.label]),
) as Readonly<Record<WorkspaceFileCategory, string>>

export function isWorkspaceCategory(value: unknown): value is WorkspaceFileCategory {
  return typeof value === 'string' && Object.hasOwn(CATEGORY_LABELS, value)
}

/**
 * 人读的字节数。
 *
 * 规则跟 `StickersPage.formatBytes` 一致（1 KB = 1024 B、小数值两位、>= 100 取整），
 * 免得同一个仓库里两个页面把同一个文件显示成不同大小。
 * 负数 / NaN / 无穷都收敛到 `0 B` —— 服务端理论上不会给，但别让界面出现 `NaN MB`。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB'] as const
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  const fixed = index === 0 ? String(Math.round(value)) : value >= 100 ? value.toFixed(0) : value.toFixed(2)
  return `${fixed} ${units[index] ?? 'B'}`
}

/** 本地时间 `MM-DD HH:mm`；ISO 解析失败时原样回显（宁可难看也别吞掉线索）。 */
export function formatModifiedAt(iso: string): string {
  if (iso.trim() === '') return '—'
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return iso
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 行首的类型徽标：有后缀就用大写后缀，没有就是 `FILE`。 */
export function typeBadge(file: Pick<WorkspaceOverviewFile, 'ext' | 'name'>): string {
  const ext = file.ext.trim().replace(/^\./, '').toUpperCase()
  if (ext !== '') return ext.slice(0, 5)
  const dot = file.name.lastIndexOf('.')
  if (dot > 0 && dot < file.name.length - 1) return file.name.slice(dot + 1).toUpperCase().slice(0, 5)
  return 'FILE'
}

/** 根的短标签，贴在小徽标里。 */
export function rootLabel(root: 'download' | 'work'): string {
  return root === 'download' ? '下载区' : '工作区'
}

export interface QuotaSegment {
  readonly id: WorkspaceFileCategory
  readonly label: string
  /** 该段占整条（以配额上限为 100%）的百分比。 */
  readonly percent: number
  readonly bytes: number
}

/**
 * 把六类占用铺成一条以「空间上限」为分母的进度条。
 *
 * 分母刻意用 `limitBytes` 而不是 `totalBytes`：条子要回答的是"还差多少满"，
 * 用总量做分母永远显示满格，看不出余量。总量超出配额时各段按比例压到 100% 内，
 * 由外层的 `data-over='true'` 另外提示超限。
 */
export function buildQuotaSegments(
  categories: ReadonlyArray<{ readonly id: WorkspaceFileCategory; readonly label: string; readonly bytes: number }>,
  limitBytes: number,
): { readonly segments: readonly QuotaSegment[]; readonly usedPercent: number } {
  const limit = Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : 0
  const raw = categories.map((category) => ({ ...category, bytes: Math.max(0, category.bytes) }))
  const sum = raw.reduce((acc, category) => acc + category.bytes, 0)
  // 分母取「配额上限」和「实际合计」里大的那个：超限时条子仍是满的，但各段比例不变形。
  const denom = Math.max(limit, sum)
  const segments = raw.map((category) => ({
    id: category.id,
    label: CATEGORY_LABELS[category.id] ?? category.label,
    bytes: category.bytes,
    percent: denom === 0 ? 0 : (category.bytes / denom) * 100,
  }))
  // 超限时可能 >100%，条子只能画到 100%，超出部分交给 `data-over` 提示。
  const ratio = limit === 0 ? (denom === 0 ? 0 : 1) : sum / limit
  const usedPercent = Math.min(100, Math.max(0, Number.isFinite(ratio) ? ratio * 100 : 0))
  return { segments, usedPercent }
}

/**
 * 按「新 → 旧」排序，时间相同按根、再按路径稳定排序。
 *
 * 服务端已经排过一次（`limit` 之前的全量），这里再排是因为用户在页内
 * 切类别/搜索后拿到的子集顺序不该靠服务端兜底。
 */
export function sortNewestFirst(files: readonly WorkspaceOverviewFile[]): readonly WorkspaceOverviewFile[] {
  return [...files].sort(
    (a, b) =>
      b.modifiedAt.localeCompare(a.modifiedAt) ||
      a.root.localeCompare(b.root) ||
      a.relativePath.localeCompare(b.relativePath),
  )
}

/** 页内的类目筛选（`all` 表示不过滤）。 */
export function filterByCategory(
  files: readonly WorkspaceOverviewFile[],
  category: WorkspaceFileCategory | 'all',
): readonly WorkspaceOverviewFile[] {
  return category === 'all' ? files : files.filter((file) => file.category === category)
}

/** 页内的关键字筛选：对「相对路径 + 文件名」做大小写不敏感的子串匹配。 */
export function filterByQuery(files: readonly WorkspaceOverviewFile[], query: string): readonly WorkspaceOverviewFile[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') return files
  return files.filter(
    (file) =>
      file.relativePath.toLowerCase().includes(needle) || file.name.toLowerCase().includes(needle),
  )
}

/** 预览形态。`none` 表示不支持内嵌预览（仍可下载）。 */
export type PreviewKind = 'text' | 'image' | 'audio' | 'video' | 'none'

export function isArchiveCategory(category: string | undefined): category is 'creations' | 'diaries' {
  return category === 'creations' || category === 'diaries'
}

/** 托管范围跟守卫一致，按根和首段判断，不能只看类别或扩展名。 */
export function archiveFolder(file: Pick<WorkspaceOverviewFile, 'root' | 'relativePath'>) {
  if (file.root !== 'work') return undefined
  const folder = file.relativePath.split('/', 1)[0]?.toLowerCase()
  return isArchiveCategory(folder) ? folder : undefined
}

type PreviewFile = Pick<WorkspaceOverviewFile, 'root' | 'category' | 'relativePath' | 'ext' | 'previewable'>

/** 仅工作区的游戏和脚本可通过 workspace/read 读取源码，raw 仍按附件发。 */
export function isCreationSource(file: PreviewFile): boolean {
  return file.category === 'creations' && archiveFolder(file) === 'creations' &&
    ['.html', '.htm', '.js', '.mjs'].includes(file.ext.toLowerCase())
}

/** 媒体预览只信服务端的 previewable，绝不按后缀推断可内嵌。 */
export function previewKindOf(file: PreviewFile): PreviewKind {
  if (isCreationSource(file)) return 'text'
  switch (file.previewable) {
    case 'text':
    case 'image':
    case 'audio':
    case 'video':
      return file.previewable
    default:
      return 'none'
  }
}

/** PDF 单独给一个「打开/下载原 PDF」入口（正文只是抽出来的文本）。 */
export function isPdf(file: Pick<WorkspaceOverviewFile, 'ext'>): boolean {
  return file.ext.toLowerCase() === '.pdf'
}

/** 服务端上限：正文摘要最多给这么多字符（超出时 `truncated: true`）。 */
export function excerptTitle(file: Pick<WorkspaceOverviewFile, 'name'>): string {
  return `${file.name} · 正文摘录`
}

/** 存储策略输入里的 GB 文本 → 数字；非法时返回 `null`（由调用方提示，别静默改成 0）。 */
export function parseGigabytes(text: string): number | null {
  const trimmed = text.trim()
  if (trimmed === '') return null
  const value = Number(trimmed)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.round(value * 100) / 100
}

/** 状态徽标：`ok` 正常、`warn` 接近上限、`error` 已超限。 */
export function quotaTone(usage: { readonly softWarning: boolean; readonly hardExceeded: boolean }): 'ok' | 'warn' | 'error' {
  if (usage.hardExceeded) return 'error'
  if (usage.softWarning) return 'warn'
  return 'ok'
}
