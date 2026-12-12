/**
 * 外观设置存储（§08.3 交接文档 ④⑤）
 *
 * 存在 `data/appearance.json`，**不塞进 SQLite**：它是界面偏好，不是记忆数据，
 * 也不该参与记忆的导入导出与迁移。
 *
 * 自定义背景：`data/backgrounds/<uuid>.<ext>`
 *   - 文件名**不用用户给的**（防路径穿越/覆盖）；
 *   - 先验**魔数**再落盘（不信 `content-type`，也不看扩展名）；
 *   - 拒收 SVG（能内嵌脚本）与可执行文件；
 *   - 上限 4 MB；
 *   - 文件丢失/损坏时 `read()` 自动退回预设（不让界面白屏）。
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, writeFile, stat } from 'node:fs/promises'
import { readAppearanceTypography, type AppearanceFontFamily, type AppearanceFontScale } from '../../contracts/appearance-typography.ts'
export type { AppearanceFontFamily, AppearanceFontScale } from '../../contracts/appearance-typography.ts'

import { dirname, join } from 'node:path'

/**
 * 预设 ID（**前后端必须一致**）。
 *
 * ── 2026-11-08 修复：新增风格被后端静默丢弃 ──────────────────────────────
 *
 * 前端 `presets.ts` 加了六套新风格（dawn / dusk / paper / jade / ink / amber），
 * 但这里的白名单还是旧的四个。于是：
 *   · 前端点「晨雾」→ 请求体 `{preset:'dawn'}` 发出；
 *   · 后端 `normalizeAppearance` 发现 `dawn` 不在白名单 → **静默归一化成 `sunlit`**；
 *   · 响应 200，前端拿到 `sunlit`，界面回到默认。
 *
 * 表现就是"点了新风格没反应"，而且**没有任何报错** —— 白名单的兜底逻辑
 * 本意是"坏数据不要搞崩界面"，但它把"新增的合法值"也一起吞了。
 *
 * 这类前端加值、后端忘改的问题，靠人记是记不住的。所以：
 *   ① 白名单在这里**只此一处**，加预设只改这一行；
 *   ② 冒烟里有一条断言（3.45 附近）比对前后端预设集合，不一致就红。
 */
export type AppearancePreset =
  | 'cobaltLace'
  | 'sunlit'
  | 'nightSky'
  | 'garden'
  | 'oceanGlass'
  | 'plain'
  | 'dawn'
  | 'dusk'
  | 'paper'
  | 'jade'
  | 'ink'
  | 'amber'
export type AppearanceMode = 'light' | 'dark' | 'system'
export type AppearanceGlass = 'full' | 'reduced' | 'solid'

export interface AppearanceState {
  readonly preset: AppearancePreset
  readonly mode: AppearanceMode
  readonly glass: AppearanceGlass
  readonly fontFamily?: AppearanceFontFamily
  readonly fontScale?: AppearanceFontScale
  /** 自定义背景的**文件名**（不含目录），不是用户给的路径。 */
  readonly customBackground?: string
}

export const APPEARANCE_DEFAULT: AppearanceState = { preset: 'cobaltLace', mode: 'light', glass: 'full' }
export const UPLOAD_LIMIT_BYTES = 4 * 1024 * 1024

/** 全部合法预设（顺序与前端 `PRESETS` 一致，便于比对）。 */
export const APPEARANCE_PRESETS: readonly AppearancePreset[] = [
  'cobaltLace',
  'sunlit',
  'nightSky',
  'garden',
  'oceanGlass',
  'plain',
  'dawn',
  'dusk',
  'paper',
  'jade',
  'ink',
  'amber',
]
const PRESETS = APPEARANCE_PRESETS
const MODES: readonly AppearanceMode[] = ['light', 'dark', 'system']
const GLASSES: readonly AppearanceGlass[] = ['full', 'reduced', 'solid']

const pick = <T extends string>(value: unknown, allowed: readonly T[], fallback: T): T =>
  typeof value === 'string' && (allowed as readonly string[]).includes(value) ? (value as T) : fallback

/** 任何来源（磁盘/请求体）都要过校验：坏数据退回默认，不让界面炸。 */
export function normalizeAppearance(raw: unknown): AppearanceState {
  const record = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const background = record.customBackground
  const safeBackground =
    typeof background === 'string' && /^[0-9a-f-]{36}\.(png|jpg|webp)$/i.test(background) ? background : undefined
  return {
    preset: pick(record.preset, PRESETS, APPEARANCE_DEFAULT.preset),
    mode: pick(record.mode, MODES, APPEARANCE_DEFAULT.mode),
    glass: pick(record.glass, GLASSES, APPEARANCE_DEFAULT.glass),
    ...readAppearanceTypography(record),
    ...(safeBackground === undefined ? {} : { customBackground: safeBackground }),
  }
}

export type UploadVerdict =
  | { readonly ok: true; readonly ext: 'png' | 'jpg' | 'webp'; readonly mime: string }
  | { readonly ok: false; readonly reason: string }

/** 魔数嗅探：PNG / JPEG / WebP；其余（含 SVG、可执行文件）一律拒绝。 */
export function sniffImage(bytes: Uint8Array): UploadVerdict {
  if (bytes.length === 0) return { ok: false, reason: '文件为空' }
  if (bytes.length > UPLOAD_LIMIT_BYTES) {
    return { ok: false, reason: `超过 4 MB 上限（实际 ${(bytes.length / 1024 / 1024).toFixed(1)} MB）` }
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return { ok: true, ext: 'png', mime: 'image/png' }
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return { ok: true, ext: 'jpg', mime: 'image/jpeg' }
  }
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
    return { ok: true, ext: 'webp', mime: 'image/webp' }
  }
  const head = new TextDecoder().decode(bytes.slice(0, 24)).trim().toLowerCase()
  if (head.startsWith('<svg') || head.startsWith('<?xml')) return { ok: false, reason: '不接受 SVG（可内嵌脚本）' }
  return { ok: false, reason: '无法识别的图片格式（只接受 PNG / JPEG / WebP）' }
}

export interface AppearanceStoreOptions {
  /** 数据目录（挂载点，容器里通常是 `/data`）。 */
  readonly dataDir: string
}

export interface AppearanceStore {
  readonly read: () => Promise<{ readonly state: AppearanceState; readonly fellBack: boolean; readonly reason?: string }>
  readonly save: (raw: unknown) => Promise<AppearanceState>
  readonly saveBackground: (bytes: Uint8Array) => Promise<{ readonly state: AppearanceState; readonly file: string; readonly mime: string }>
  /** 自定义背景的绝对路径（文件缺失时返回 undefined）。 */
  readonly backgroundPath: (state: AppearanceState) => Promise<string | undefined>
  readonly clearBackground: () => Promise<AppearanceState>
}

export function createAppearanceStore(options: AppearanceStoreOptions): AppearanceStore {
  const file = join(options.dataDir, 'appearance.json')
  const backgroundsDir = join(options.dataDir, 'backgrounds')

  const readState = async (): Promise<AppearanceState> => {
    try {
      return normalizeAppearance(JSON.parse(await readFile(file, 'utf8')))
    } catch {
      return APPEARANCE_DEFAULT
    }
  }

  /** 原子写：先写临时文件再 rename，避免半截 JSON 让下次启动读崩。 */
  const writeState = async (state: AppearanceState): Promise<void> => {
    await mkdir(dirname(file), { recursive: true })
    const temp = `${file}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify(state, null, 2), 'utf8')
    await rename(temp, file)
  }

  const backgroundPath = async (state: AppearanceState): Promise<string | undefined> => {
    if (state.customBackground === undefined) return undefined
    const target = join(backgroundsDir, state.customBackground)
    try {
      const info = await stat(target)
      return info.isFile() ? target : undefined
    } catch {
      return undefined
    }
  }

  return {
    async read() {
      const state = await readState()
      if (state.customBackground === undefined) return { state, fellBack: false }
      // 文件被删/损坏 → 自动退回预设（并如实告知调用方"退回过"）
      const exists = await backgroundPath(state)
      if (exists !== undefined) return { state, fellBack: false }
      const fallback: AppearanceState = { ...state, customBackground: undefined }
      await writeState(fallback).catch(() => undefined)
      return { state: fallback, fellBack: true, reason: '自定义背景文件不存在，已退回预设' }
    },

    async save(raw) {
      const state = normalizeAppearance(raw)
      await writeState(state)
      return state
    },

    async saveBackground(bytes) {
      const verdict = sniffImage(bytes)
      if (!verdict.ok) throw new Error(verdict.reason)
      await mkdir(backgroundsDir, { recursive: true })
      // 文件名由服务端生成：不接受用户给的名字（防路径穿越）
      const name = `${randomUUID()}.${verdict.ext}`
      const target = join(backgroundsDir, name)
      await writeFile(target, bytes)
      const current = await readState()
      const next: AppearanceState = { ...current, customBackground: name }
      await writeState(next)
      return { state: next, file: name, mime: verdict.mime }
    },

    backgroundPath,

    async clearBackground() {
      const current = await readState()
      const next: AppearanceState = { ...current, customBackground: undefined }
      await writeState(next)
      return next
    },
  }
}
