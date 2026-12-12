/**
 * 主题控制（§11.9 / §8.8 / §10.3）
 *
 * 职责分三件，且只有这三件：
 *   1. 维护本插件的模式状态（浅/深跟随宿主，或用户手动锁定）；
 *   2. 把状态写到 `.dshc-root` 的 data 属性上（唯一写入面）；
 *   3. 手动选择持久化到宿主设置底座（`configForms`），**不写 settings.json、不写宿主主题字段**。
 *
 * 明确不做：不调用宿主 `overrideTokens`、不注册主题、不写 `body` 上的任何变量。
 * 宿主主题呈现器是全局变量的唯一写入方（已核验）。
 */

import {
  applyModeAttributes,
  readDeviceCapability,
  readSystemPreferences,
  resolveInitialMode,
  watchSystemPreferences,
  type GlassTier,
  type ManualModeState,
  type ModeState,
  type ThemeMode,
} from '../accessibility/preferences.ts'

/** 持久化端口：由宿主 `configForms` 适配实现（M3-D 接线，字段名待核验见规范 §13.2）。 */
export interface ModePersistence {
  /** 读回手动选择；没有则返回空对象。 */
  load(): Promise<ManualModeState>
  /** 写入手动选择；带修订号提交，冲突时不得静默覆盖（§12.2）。 */
  save(next: ManualModeState, revision: number): Promise<{ revision: number }>
}

export interface ThemeControllerOptions {
  readonly root: HTMLElement
  /** 宿主 `theme` 服务的最小面；字段名在 M3-D 第一天核验后填实（§13.2 #1）。 */
  readonly hostTheme?: {
    getMode(): 'light' | 'dark' | 'system'
    onChange(listener: () => void): () => void
  }
  readonly persistence?: ModePersistence
}

export interface ThemeController {
  getState(): ModeState
  /** 手动设定某个维度（会持久化）。 */
  setMode(patch: ManualModeState): Promise<void>
  /** 清空手动选择，回到跟随系统/设备。 */
  reset(): Promise<void>
  dispose(): void
}

const EMPTY_MANUAL: ManualModeState = {}

export function createThemeController(options: ThemeControllerOptions): ThemeController {
  const { root } = options
  let manual: ManualModeState = EMPTY_MANUAL
  let revision = 0
  let state: ModeState = resolveInitialMode(manual, readSystemPreferences(), readDeviceCapability())

  const render = (): void => {
    state = resolveInitialMode(manual, readSystemPreferences(), readDeviceCapability())
    applyModeAttributes(root, state)
  }

  render()

  // 跟随系统：系统偏好变化时重算（手动选择在 resolveInitialMode 里优先）
  const stopWatch = watchSystemPreferences(() => {
    if (manual.theme === undefined || manual.motion === undefined || manual.contrast === undefined) render()
  })

  // 跟随宿主主题：宿主是明暗的权威（桌面端可能被系统/设置覆盖）
  const stopHost = options.hostTheme?.onChange(() => {
    const hostMode = options.hostTheme?.getMode() ?? 'system'
    if (manual.theme !== undefined) return
    if (hostMode === 'light' || hostMode === 'dark') {
      manual = { ...manual }
      state = { ...state, theme: hostMode }
      applyModeAttributes(root, state)
      return
    }
    render()
  })

  // 读回持久化的手动选择
  void options.persistence?.load().then((loaded) => {
    manual = loaded
    render()
  })

  return {
    getState: () => state,
    async setMode(patch) {
      manual = { ...manual, ...patch }
      render()
      if (!options.persistence) return
      const saved = await options.persistence.save(manual, revision)
      revision = saved.revision
    },
    async reset() {
      manual = EMPTY_MANUAL
      render()
      if (!options.persistence) return
      const saved = await options.persistence.save(manual, revision)
      revision = saved.revision
    },
    dispose() {
      stopWatch()
      stopHost?.()
    },
  }
}

/** 玻璃强度手动循环（设置页的"玻璃强度"三档开关用）。 */
export function cycleGlassTier(current: GlassTier, direction: 1 | -1): GlassTier {
  const order: readonly GlassTier[] = ['full', 'reduced', 'solid']
  const index = order.indexOf(current)
  const next = order[Math.min(Math.max(index + direction, 0), order.length - 1)]
  return next ?? 'full'
}

/** 主题显示名（设置页用，避免在组件里散落文案）。 */
export const THEME_LABELS: Readonly<Record<ThemeMode | 'system', string>> = {
  system: '跟随系统/宿主',
  light: '浅色',
  dark: '深色',
}

export const GLASS_LABELS: Readonly<Record<GlassTier, string>> = {
  full: '完整玻璃',
  reduced: '半透明（无模糊）',
  solid: '实色',
}
