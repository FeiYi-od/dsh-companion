/**
 * 外观设置：读写 + 应用的薄封装（§08.3 交接文档 ④）
 *
 * 存储选择：**后端 `appearance/get|save`**（跟着人走，不跟着浏览器走）。
 * 但面板可能在"后端还没提供这两个端点"的环境里打开（未部署新版 / 降级运行），
 * 所以这里**永远有本地兜底**：远端 404/500 时退回 localStorage，并在返回值里
 * 标明 `source: 'remote' | 'local' | 'default'` —— 界面据此显示"本次只存在本机"。
 */

import { readAppearanceTypography, type AppearanceFontFamily, type AppearanceFontScale } from '../../../src/contracts/appearance-typography.ts'
export type { AppearanceFontFamily, AppearanceFontScale } from '../../../src/contracts/appearance-typography.ts'

import { call, PanelApiError } from '../../api/transport.ts'
import type { AnyTransport } from '../../api/transport.ts'
import { DEFAULT_APPEARANCE, PRESET_IDS, type AppearanceMode, type GlassTierId, type PresetId } from '../themes/presets.ts'

export interface AppearanceState {
  readonly preset: PresetId
  readonly mode: AppearanceMode
  readonly glass: GlassTierId
  readonly fontFamily?: AppearanceFontFamily
  readonly fontScale?: AppearanceFontScale
  /** 自定义背景（data URI 或后端给的相对键）；无则 undefined。 */
  readonly customBackground?: string
}

export interface AppearanceLoadResult {
  readonly state: AppearanceState
  readonly source: 'remote' | 'local' | 'default'
  /** 远端失败时的原因（界面要如实显示，不能假装保存成功）。 */
  readonly warning?: string
}

const STORAGE_KEY = 'dshc.appearance.v1'
let pendingRemoteSave: Promise<void> = Promise.resolve()

const isPreset = (value: unknown): value is PresetId => typeof value === 'string' && (PRESET_IDS as readonly string[]).includes(value)
const isMode = (value: unknown): value is AppearanceMode => value === 'light' || value === 'dark' || value === 'system'

/** 任何来源的数据都要过一遍校验：坏数据一律退回默认，不让它把界面搞白。 */
export function normalizeAppearance(raw: unknown): AppearanceState {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  return {
    preset: isPreset(record.preset) ? record.preset : DEFAULT_APPEARANCE.preset,
    mode: isMode(record.mode) ? record.mode : DEFAULT_APPEARANCE.mode,
    // Legacy manual solid preferences use the closest selectable tier. Device fallbacks remain independent.
    glass: record.glass === 'solid' || record.glass === 'reduced' ? 'reduced' : DEFAULT_APPEARANCE.glass,
    ...readAppearanceTypography(record),
    customBackground: typeof record.customBackground === 'string' && record.customBackground.length > 0 ? record.customBackground : undefined,
  }
}

function readLocal(): AppearanceState | undefined {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY)
    return raw === null || raw === undefined ? undefined : normalizeAppearance(JSON.parse(raw))
  } catch {
    return undefined
  }
}

function writeLocal(state: AppearanceState): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // localStorage 不可用（file:// 某些策略/隐私模式）时静默降级：本次会话仍然生效
  }
}

/** 读外观：先问后端，失败退回本地，再失败用默认。 */
export async function loadAppearance(transport: AnyTransport | undefined): Promise<AppearanceLoadResult> {
  if (transport !== undefined) {
    try {
      await pendingRemoteSave
      const remote = normalizeAppearance(await call<unknown>(transport, 'appearanceGet'))
      return { state: remote, source: 'remote' }
    } catch (error) {
      const local = readLocal()
      const reason = error instanceof PanelApiError ? `${error.code}` : 'UNAVAILABLE'
      if (local !== undefined) return { state: local, source: 'local', warning: `远端不可用（${reason}），已用本机保存的设置` }
      return { state: DEFAULT_APPEARANCE, source: 'default', warning: `远端不可用（${reason}），使用默认外观` }
    }
  }
  const local = readLocal()
  return local === undefined ? { state: DEFAULT_APPEARANCE, source: 'default' } : { state: local, source: 'local' }
}

/** 保存外观：远端成功即权威；远端失败仍然写本地，并如实回报。 */
export async function saveAppearance(
  transport: AnyTransport | undefined,
  state: AppearanceState,
): Promise<{ readonly savedRemotely: boolean; readonly warning?: string }> {
  writeLocal(state)
  if (transport === undefined) return { savedRemotely: false, warning: '无远端通道：只保存在本机浏览器' }
  const save = pendingRemoteSave.then(() => call(transport, 'appearanceSave', { ...state }))
  pendingRemoteSave = save.then(() => undefined, () => undefined)
  try {
    await save
    return { savedRemotely: true }
  } catch (error) {
    const reason = error instanceof PanelApiError ? error.code : 'UNAVAILABLE'
    return { savedRemotely: false, warning: `远端保存失败（${reason}）：已存在本机，跨设备不会同步` }
  }
}

// ───────────────────────── 自定义背景上传的前置校验（客户端侧） ─────────────────────────

export interface UploadValidation {
  readonly ok: boolean
  readonly reason?: string
  readonly mimeType?: 'image/png' | 'image/jpeg' | 'image/webp'
  readonly bytes?: number
}

export const UPLOAD_LIMITS = { maxBytes: 4 * 1024 * 1024 } as const
const ALLOWED = ['image/png', 'image/jpeg', 'image/webp'] as const

/**
 * 用**魔数**判断真实类型（不信 `content-type`，也不看扩展名）：
 *   PNG `89 50 4E 47` · JPEG `FF D8 FF` · WebP `52 49 46 46 … 57 45 42 50`
 * SVG（`<svg`/`<?xml`）与可执行文件一律拒绝——SVG 能内嵌脚本。
 */
export function sniffImageType(bytes: Uint8Array): UploadValidation['mimeType'] | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }
  return undefined
}

export function validateUpload(input: { readonly bytes: Uint8Array; readonly contentType?: string }): UploadValidation {
  const { bytes, contentType } = input
  if (bytes.length === 0) return { ok: false, reason: '文件是空的' }
  if (bytes.length > UPLOAD_LIMITS.maxBytes) {
    return { ok: false, reason: `文件 ${(bytes.length / 1024 / 1024).toFixed(1)} MB，超过 4 MB 上限` }
  }
  // 先看魔数：SVG/可执行文件即使声明成 image/png 也会在这里被拒
  const sniffed = sniffImageType(bytes)
  if (sniffed === undefined) {
    const head = new TextDecoder().decode(bytes.slice(0, 16)).toLowerCase()
    const looksSvg = head.includes('<svg') || head.startsWith('<?xml')
    return {
      ok: false,
      reason: looksSvg ? '不接受 SVG（可内嵌脚本）' : '无法识别的图片格式（只接受 PNG / JPEG / WebP 的真实文件）',
    }
  }
  if (contentType !== undefined && contentType.length > 0 && !ALLOWED.includes(contentType as (typeof ALLOWED)[number])) {
    // 声明类型不对但魔数是对的：以魔数为准，只提示一句，不拒绝（浏览器给的类型并不总可信）
    return { ok: true, mimeType: sniffed, bytes: bytes.length }
  }
  return { ok: true, mimeType: sniffed, bytes: bytes.length }
}

/** 把合法上传转成 data URI（面板内直接用作背景，无需同源静态资源）。 */
export function toDataUri(bytes: Uint8Array, mimeType: string): string {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  const base64 = globalThis.btoa(binary)
  return `data:${mimeType};base64,${base64}`
}
