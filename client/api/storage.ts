/**
 * 面板 API · 文件存储（m114）
 *
 * 「文件存储」页专用的薄封装，把三件事收在一处：
 *   1. `workspace/overview`  —— 策略 + 占用 + 六类统计 + 文件清单，一次 GET 全拿到；
 *   2. `workspace/raw`       —— 给 `<img>` / `<audio>` / `<video>` 直接用的**相对 URL**；
 *   3. 写路径（策略保存、删文件）与正文读取 —— 复用 `stickers.ts` 里已经跑通的实现，
 *      这里只做改名再导出，免得页面同时 import 两个模块。
 *
 * 为什么 raw 只拼 URL 不走 `call()`：媒体元素要的是一个能交给浏览器的地址，
 * 拿不到 JSON 信封。服务端那个端点也只支持 HTTP 通道（IPC 下 405
 * 「文件流仅支持 HTTP」），所以这里不做通道分支 —— 页面只在本机面板里渲染。
 *
 * 相对路径必须跟 `routeUrl()` 同源：`apiBase()` 可能会被宿主改写成别的前缀
 * （`globalThis.__DSHC_API_BASE__`），手拼 `'/dsh-companion/...'` 在那种部署下会 404。
 */

import type { WorkspaceFileCategory, WorkspacePreviewKind } from '../../src/host/dsh/workspace-file-types.ts'
import type {
  DownloadAssetPurpose,
  WorkspaceRootKind,
  WorkspaceStoragePolicy,
  WorkspaceStorageUsage,
} from '../../src/contracts/workspace-storage.ts'
import { call, type AnyTransport } from './transport.ts'
import { routeUrl } from './routes.ts'
import {
  getStoragePolicy as readStoragePolicy,
  saveStoragePolicy,
  listWorkspaceFiles,
  readWorkspaceFile,
  removeWorkspaceFile,
  type StoragePolicySnapshot,
  type WorkspaceFilesResponse,
  type WorkspaceReadResponse,
  type WorkspaceRemoveResult,
} from './stickers.ts'

export type {
  StoragePolicySnapshot,
  WorkspaceFileEntry,
  WorkspaceFilesResponse,
  WorkspaceReadResponse,
  WorkspaceRemoveResult,
  WorkspaceRootKind,
  WorkspaceStoragePolicy,
  WorkspaceStorageUsage,
} from './stickers.ts'

/* ────────────────────────── 契约（对应 workspace-fs-guard 的 overview） ────────────────────────── */

/**
 * 扫描范围：`all` 是两个根都扫（服务端默认值）。
 *
 * 注意服务端 `WorkspaceOverviewOptions.root` 是可选的，不传等于 `all`；
 * 这里显式写死三个字面量，避免页面里冒出 `undefined` 被 routeUrl 跳过、
 * 看着像"筛了但其实没筛"。
 */
export type WorkspaceScope = WorkspaceRootKind | 'all'

/** 文件清单里的一行：`WorkspaceFileEntry` 去掉 `kind`（overview 只回文件），再加派生字段。 */
export interface WorkspaceOverviewFile {
  readonly root: WorkspaceRootKind
  /** POSIX 分隔、相对于根目录；直接回传给 read/raw 端点，前端不做任何加工。 */
  readonly relativePath: string
  readonly bytes: number
  /** UTC ISO 字符串。 */
  readonly modifiedAt: string
  readonly name: string
  /** 带点的小写后缀（`.pdf`），没有后缀时是空串。 */
  readonly ext: string
  readonly category: WorkspaceFileCategory
  readonly mimeType: string
  readonly previewable: WorkspacePreviewKind
  /** 服务端给的可选标注（下载资产用途 / 备注），面板只读展示。 */
  readonly purpose?: DownloadAssetPurpose
  readonly note?: string
}

export interface WorkspaceCategoryStat {
  readonly id: WorkspaceFileCategory
  readonly label: string
  readonly count: number
  readonly bytes: number
}

/** `workspace/overview` 的 `{ data }` 内容。字段名与 `WorkspaceOverview` 一一对应。 */
export interface WorkspaceOverview {
  readonly policy: WorkspaceStoragePolicy
  readonly usage: WorkspaceStorageUsage
  readonly categories: readonly WorkspaceCategoryStat[]
  readonly files: readonly WorkspaceOverviewFile[]
  /** 扫描预算（每个根 1000 条）被打满时为 true —— 此时统计是"至少这么多"。 */
  readonly scanTruncated: boolean
}

export interface WorkspaceOverviewQuery {
  readonly root?: WorkspaceScope
  readonly category?: WorkspaceFileCategory
  readonly q?: string
  /** 服务端夹在 1–500，默认 200。 */
  readonly limit?: number
}

/* ────────────────────────── 读 ────────────────────────── */

/**
 * 拉一次总览。
 *
 * `category` / `q` / `limit` 交给服务端过滤 —— 前端再筛一遍只会让"计数"和
 * "列表"对不上（统计永远按全量算）。要"点类别只看那一类"的正确做法是把这个
 * 参数带上重新请求，而不是本地 array.filter。
 */
export async function fetchWorkspaceOverview(
  transport: AnyTransport,
  query: WorkspaceOverviewQuery = {},
): Promise<WorkspaceOverview> {
  return call<WorkspaceOverview>(transport, 'workspaceOverview', undefined, {
    root: query.root,
    category: query.category,
    q: query.q,
    limit: query.limit,
  })
}

/**
 * 原始字节流的**相对** URL（可以直接塞进 `src` / `href`）。
 *
 * - `root` / `path` 交给 `routeUrl` 统一 `encodeURIComponent`，文件名里的
 *   空格、`#`、`+`、中文都不会撕坏查询串；
 * - `download` 为真时补 `download=1`：服务端只认字符串 `'1'`
 *   （`query['download'] === '1'`），传 `true` 会变成 `download=true` 而被当成下载请求失败；
 * - 可执行后缀（html/svg/js/xml…）服务端无条件按附件发，这里不需要额外处理。
 */
export function workspaceRawUrl(
  root: WorkspaceRootKind,
  relativePath: string,
  download = false,
): string {
  return routeUrl('workspaceRaw', {
    root,
    path: relativePath,
    download: download ? '1' : undefined,
  })
}

/* ────────────────────────── 写 ────────────────────────── */

export async function fetchStoragePolicy(transport: AnyTransport): Promise<StoragePolicySnapshot> {
  return readStoragePolicy(transport)
}

/** 保存路径与配额（POST，走 CSRF 双提交）。返回落库后的策略 + 重新统计的占用。 */
export async function updateStoragePolicy(
  transport: AnyTransport,
  patch: Partial<WorkspaceStoragePolicy>,
): Promise<StoragePolicySnapshot> {
  return saveStoragePolicy(transport, patch)
}

export async function readWorkspaceFileContent(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly path: string },
): Promise<WorkspaceReadResponse> {
  return readWorkspaceFile(transport, input)
}

export async function removeWorkspaceEntry(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly relativePath: string; readonly reason?: string },
): Promise<WorkspaceRemoveResult> {
  return removeWorkspaceFile(transport, input)
}

export async function listEntries(
  transport: AnyTransport,
  input: { readonly root: WorkspaceRootKind; readonly dir?: string; readonly limit?: number },
): Promise<WorkspaceFilesResponse> {
  return listWorkspaceFiles(transport, input)
}
