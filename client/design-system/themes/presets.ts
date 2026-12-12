/**
 * 风格预设（§08.3 / 交接文档 ① ②）
 *
 * 核心原则：**「换风格」不是「换一张背景图」**。
 * 每个预设同时协调四件事：环境背景、强调色、玻璃材质、文字对比。
 *
 * 与明暗模式**正交**：
 *   - `light` 用该预设原生亮色；
 *   - `dark` 用**同色系深色**渐变（绝不把亮图塞进深色主题，也不把深图塞进浅色主题）；
 *   - 某组合没有专用图时沿用该明暗对应的场景渐变。
 */

import { DEFAULT_APPEARANCE_FONT, type AppearanceFontFamily, type AppearanceFontScale } from '../../../src/contracts/appearance-typography.ts'
export type { AppearanceFontFamily, AppearanceFontScale } from '../../../src/contracts/appearance-typography.ts'

import { APPEARANCE_IMAGES, APPEARANCE_VARIANTS } from './assets.generated.ts'
import { PRESET_PALETTES } from './palettes.generated.ts'

/**
 * 预设 ID。
 *
 * 顺序与面板展示一致，默认预设置于首位。
 */
export type PresetId =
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
export type GlassTierId = 'full' | 'reduced' | 'solid'

export interface PresetPalette {
  /** 三层光斑（CSS 颜色）。 */
  readonly scene: readonly [string, string, string]
  /** 基底渐变。 */
  readonly base: string
  /** 强调色（边框/选中底/图标底共用）。 */
  readonly accent: string
  /** 强调色的弱化底。 */
  readonly accentSoft: string
  /** 预设插画：`undefined` = 该组合没有专用图，用渐变。 */
  readonly image?: { readonly dataUrl: string; readonly opacity: number }
}

export interface PresetMeta {
  readonly id: PresetId
  readonly displayName: string
  readonly description: string
  /** 预览缩略用的代表色（卡片小样）。 */
  readonly swatch: readonly [string, string]
  readonly light: PresetPalette
  readonly dark: PresetPalette
}

const photo = (id: keyof typeof APPEARANCE_IMAGES, opacity: number) => ({
  dataUrl: APPEARANCE_IMAGES[id].dataUrl,
  opacity,
})

/** 每个预设：展示信息 + 调色板（生成产物）+ 该组合是否有专用插画。 */
export const PRESETS: readonly PresetMeta[] = [
  {
    id: 'cobaltLace',
    displayName: '晴窗鲸蓝',
    description: '晴窗钴蓝、珠白蕾丝与紫晶微光，明暗双图',
    swatch: PRESET_PALETTES.cobaltLace.swatch,
    light: { ...PRESET_PALETTES.cobaltLace.light, image: photo('cobaltLaceLight', 0.50) },
    dark: { ...PRESET_PALETTES.cobaltLace.dark, image: photo('cobaltLaceDark', 0.58) },
  },
  {
    id: 'sunlit',
    displayName: '晨光玻璃',
    description: '晨光透进来，暖白与淡紫交织',
    swatch: PRESET_PALETTES.sunlit.swatch,
    light: { ...PRESET_PALETTES.sunlit.light, image: photo('sunlit', 0.5) },
    dark: PRESET_PALETTES.sunlit.dark,
  },
  {
    id: 'nightSky',
    displayName: '暮夜星河',
    description: '深蓝靛紫微青：安静、适合夜里开着',
    swatch: PRESET_PALETTES.nightSky.swatch,
    light: PRESET_PALETTES.nightSky.light,
    dark: { ...PRESET_PALETTES.nightSky.dark, image: photo('nightSky', 0.55) },
  },
  {
    id: 'garden',
    displayName: '静谧花园',
    description: '鼠尾草绿、暖米与淡金：自然一点的浅色',
    swatch: PRESET_PALETTES.garden.swatch,
    light: { ...PRESET_PALETTES.garden.light, image: photo('garden', 0.42) },
    dark: PRESET_PALETTES.garden.dark,
  },
  {
    id: 'oceanGlass',
    displayName: '浅海微光',
    description: '明暗双图：浅海折射与深海微光，液态玻璃专属质感',
    swatch: PRESET_PALETTES.oceanGlass.swatch,
    light: { ...PRESET_PALETTES.oceanGlass.light, image: photo('oceanGlassLight', 0.48) },
    dark: { ...PRESET_PALETTES.oceanGlass.dark, image: photo('oceanGlassDark', 0.56) },
  },
  {
    id: 'plain',
    displayName: '纯净无图',
    description: '不加载任何插画：只有极淡的层次，最省电',
    swatch: PRESET_PALETTES.plain.swatch,
    light: PRESET_PALETTES.plain.light,
    dark: PRESET_PALETTES.plain.dark,
  },
  /**
   * ── 2026-11-08 新增六套（配 ComfyUI 生成的背景图）──────────────────────
   *
   * 每套都有**五种比例的插画**（16:9 / 16:10 / 21:9 / 3:4 / 9:19），
   * 由 `scripts/gen-style-backgrounds.mjs` 生成、`build-appearance-assets.mjs` 编码进产物。
   *
   * 明暗分工与旧三套一致：light 用亮图，dark 用同色系压暗的渐变（不套亮图）。
   * 插画透明度统一 0.45 —— 它们要垫在玻璃卡片下面，太实会抢正文。
   */
  {
    id: 'dawn',
    displayName: '晨雾',
    description: '灰蓝与淡粉的晨雾，最柔的一套',
    swatch: PRESET_PALETTES.dawn.swatch,
    light: { ...PRESET_PALETTES.dawn.light, image: photo('dawn', 0.45) },
    dark: PRESET_PALETTES.dawn.dark,
  },
  {
    id: 'dusk',
    displayName: '暮色',
    description: '深靛到暖琥珀的黄昏，适合傍晚开着',
    swatch: PRESET_PALETTES.dusk.swatch,
    light: PRESET_PALETTES.dusk.light,
    dark: { ...PRESET_PALETTES.dusk.dark, image: photo('dusk', 0.5) },
  },
  {
    id: 'paper',
    displayName: '宣纸',
    description: '暖白纸感，最不抢眼的一套',
    swatch: PRESET_PALETTES.paper.swatch,
    light: { ...PRESET_PALETTES.paper.light, image: photo('paper', 0.4) },
    dark: PRESET_PALETTES.paper.dark,
  },
  {
    id: 'jade',
    displayName: '青瓷',
    description: '淡青瓷绿，安静偏冷',
    swatch: PRESET_PALETTES.jade.swatch,
    light: { ...PRESET_PALETTES.jade.light, image: photo('jade', 0.45) },
    dark: PRESET_PALETTES.jade.dark,
  },
  {
    id: 'ink',
    displayName: '淡墨',
    description: '极淡的水墨层次，克制',
    swatch: PRESET_PALETTES.ink.swatch,
    light: { ...PRESET_PALETTES.ink.light, image: photo('ink', 0.42) },
    dark: PRESET_PALETTES.ink.dark,
  },
  {
    id: 'amber',
    displayName: '暖灯',
    description: '暖琥珀与深棕，昏暗里的一盏灯',
    swatch: PRESET_PALETTES.amber.swatch,
    light: PRESET_PALETTES.amber.light,
    dark: { ...PRESET_PALETTES.amber.dark, image: photo('amber', 0.5) },
  },
]

export const PRESET_IDS: readonly PresetId[] = PRESETS.map((preset) => preset.id)

export const DEFAULT_APPEARANCE = { preset: 'cobaltLace', mode: 'light', glass: 'full' } as const satisfies {
  preset: PresetId
  mode: AppearanceMode
  glass: GlassTierId
}

export const PRESET_BY_ID: Readonly<Record<PresetId, PresetMeta>> = Object.fromEntries(
  PRESETS.map((preset) => [preset.id, preset]),
) as Record<PresetId, PresetMeta>

/** 把 `system` 解析成实际明暗（浏览器上下文由调用方传入系统偏好）。 */
export function resolveMode(mode: AppearanceMode, systemPrefersDark: boolean): 'light' | 'dark' {
  if (mode === 'light' || mode === 'dark') return mode
  return systemPrefersDark ? 'dark' : 'light'
}

export function readCustomBackgroundImage(background: string | undefined): string | undefined {
  return background?.match(/^data:image\/(?:png|jpeg|webp);base64,[a-z0-9+/=]+$/i)?.[0]
}

export interface ResolvedAppearance {
  readonly preset: PresetId
  readonly mode: 'light' | 'dark'
  readonly glass: GlassTierId
  readonly fontFamily: AppearanceFontFamily
  readonly fontScale: AppearanceFontScale
  /** 供 `applyAppearance` 写到根节点的 CSS 变量。 */
  readonly style: Readonly<Record<string, string>>
  /** 该组合是否有专用插画（验收时要能说清"用的是图还是回退渐变"）。 */
  readonly usesImage: boolean
  /** 自定义背景（用户上传）的 data URI；有值时优先于预设插画。 */
  readonly customBackground?: string
}

/**
 * 解析出最终外观。
 *
 * 组合规则（对应交接文档 ②）：
 * 低透明度偏好可停用插画。其余情况下优先使用自定义背景，其次使用对应明暗的预设插画。
 */
export function resolveAppearance(input: {
  readonly preset: PresetId
  readonly mode: AppearanceMode
  readonly glass: GlassTierId
  readonly fontFamily?: AppearanceFontFamily
  readonly fontScale?: AppearanceFontScale
  readonly systemPrefersDark?: boolean
  readonly customBackground?: string
  /** 减少透明度时只用渐变。 */
  readonly forceGradient?: boolean
}): ResolvedAppearance {
  const mode = resolveMode(input.mode, input.systemPrefersDark ?? false)
  const preset = (Object.hasOwn(PRESET_BY_ID, input.preset) ? PRESET_BY_ID[input.preset] : undefined) ?? PRESET_BY_ID.cobaltLace
  const palette = mode === 'dark' ? preset.dark : preset.light
  // 旧版可能保存了服务端文件名。没有读取 URL 时继续显示预设场景。
  const customImage = readCustomBackgroundImage(input.customBackground)
  const image = input.forceGradient ? undefined : customImage ?? palette.image?.dataUrl

  const style: Record<string, string> = {
    '--dshc-scene-1': palette.scene[0],
    '--dshc-scene-2': palette.scene[1],
    '--dshc-scene-3': palette.scene[2],
    '--dshc-scene-base': palette.base,
    '--dshc-nav-icon-fill-active': palette.accent,
    '--dshc-bg-selected': palette.accentSoft,
    '--dshc-preset-image': image === undefined ? 'none' : `url("${image}")`,
    '--dshc-preset-image-opacity': image === undefined ? '0' : String(customImage === undefined ? palette.image?.opacity ?? 0.45 : 0.45),
  }

  // 自定义背景和缺少相应比例的预设共用主图，避免在根节点重复写入大图。
  const variantsByPreset: Partial<Record<PresetId, Partial<Record<string, { readonly dataUrl: string }>>>> = APPEARANCE_VARIANTS
  const variants = image === undefined || customImage !== undefined ? undefined : variantsByPreset[preset.id]
  for (const ratio of ['16x10', '21x9', '3x4', '9x19'] as const) {
    const variant = variants?.[ratio]
    style[`--dshc-preset-image-${ratio}`] = variant === undefined ? 'var(--dshc-preset-image)' : `url("${variant.dataUrl}")`
  }

  return {
    fontFamily: input.fontFamily ?? DEFAULT_APPEARANCE_FONT.fontFamily,
    fontScale: input.fontScale ?? DEFAULT_APPEARANCE_FONT.fontScale,
    preset: preset.id, mode, glass: input.glass, style, usesImage: image !== undefined,
    customBackground: input.customBackground,
  }
}

/** 把解析结果写到根节点：`data-*`（供 CSS 分支）+ CSS 变量。 */
export function applyAppearance(root: HTMLElement, resolved: ResolvedAppearance): void {
  const rootMode = resolved.mode === 'dark' ? 'dark' : 'light'
  root.setAttribute('data-dshc-theme', rootMode)
  root.setAttribute('data-dshc-preset', resolved.preset)
  root.setAttribute('data-dshc-glass', resolved.glass)
  root.setAttribute('data-dshc-font', resolved.fontFamily)
  root.setAttribute('data-dshc-font-scale', resolved.fontScale)
  root.setAttribute('data-dshc-preset-image', resolved.usesImage ? 'true' : 'false')
  for (const [name, value] of Object.entries(resolved.style)) root.style.setProperty(name, value)
}
