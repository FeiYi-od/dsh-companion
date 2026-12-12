/**
 * 外观设置区（§08.3 交接文档 ①②③⑤）
 *
 * 三组独立配置：
 *   风格预设（晨光/暮夜/花园/无图）· 明暗（浅/深/跟随系统）· 玻璃强度（完整/简化/实色）
 * **每张预设卡片自带预览**（渐变+插画缩略），不是选完才知道长什么样。
 *
 * 组合规则见 `presets.ts#resolveAppearance`：没有专用插画的组合用**同风格安全渐变**，
 * 绝不把亮图塞进深色、也不把深图塞进浅色。
 */

import { DEFAULT_APPEARANCE_FONT, type AppearanceFontFamily, type AppearanceFontScale } from '../../src/contracts/appearance-typography.ts'
import { useMemo } from 'react'
import { Button, Notice, Panel, Segmented } from '../design-system/components/index.ts'
import { PRESETS, readCustomBackgroundImage, resolveAppearance, type AppearanceMode, type GlassTierId } from '../design-system/themes/presets.ts'
import type { AppearanceLoadResult, AppearanceState } from '../design-system/appearance/appearance.ts'

export interface AppearanceSectionProps {
  readonly settings?: AppearanceLoadResult & { readonly saving?: boolean }
  readonly onUpdate: (patch: Partial<AppearanceState>) => void
}

const GLASS_OPTIONS: ReadonlyArray<{ value: GlassTierId; label: string }> = [
  { value: 'full', label: '完整玻璃' },
  { value: 'reduced', label: '简化' },
  { value: 'solid', label: '实色' },
]

const MODE_OPTIONS: ReadonlyArray<{ value: AppearanceMode; label: string }> = [
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' },
  { value: 'system', label: '跟随系统' },
]

const FONT_FAMILIES: ReadonlyArray<{ value: AppearanceFontFamily; label: string }> = [
  { value: 'sans', label: '现代无衬线' },
  { value: 'rounded', label: '柔和圆体' },
  { value: 'serif', label: '书卷宋体' },
  { value: 'system', label: '跟随系统' },
]

const FONT_SCALES: ReadonlyArray<{ value: AppearanceFontScale; label: string }> = [
  { value: 'compact', label: '紧凑' },
  { value: 'standard', label: '标准' },
  { value: 'comfortable', label: '舒朗' },
  { value: 'large', label: '大号' },
]

export function AppearanceSection({ settings, onUpdate }: AppearanceSectionProps) {
  const previews = useMemo(
    () =>
      PRESETS.map((preset) => {
        const light = resolveAppearance({ preset: preset.id, mode: 'light', glass: 'full' })
        const dark = resolveAppearance({ preset: preset.id, mode: 'dark', glass: 'full' })
        return {
          preset,
          lightStyle: previewStyle(light.style),
          darkStyle: previewStyle(dark.style),
        }
      }),
    [],
  )

  if (settings === undefined) {
    return (
      <Panel title="外观" variant="plain" state="loading">
        <div className="dshc-skeleton" data-dshc-size="block" />
      </Panel>
    )
  }
  const { state, source, warning, saving } = settings
  const fontFamily = state.fontFamily ?? DEFAULT_APPEARANCE_FONT.fontFamily
  const fontScale = state.fontScale ?? DEFAULT_APPEARANCE_FONT.fontScale
  const hasCustomImage = readCustomBackgroundImage(state.customBackground) !== undefined

  return (
    <Panel
      title="外观"
      variant="read"
      subtitle={saving ? '保存中…' : source === 'remote' ? '已同步到后端' : source === 'local' ? '仅保存在本机' : '默认外观'}
    >
      <div className="dshc-stack">
        <div>
          <p className="dshc-read__meta">场景风格</p>
          <div className="dshc-preset-grid">
            {previews.map(({ preset, lightStyle, darkStyle }) => {
              const active = state.preset === preset.id
              return (
                <button
                  key={preset.id}
                  type="button"
                  className={`dshc-preset-card${active ? ' dshc-preset-card--active' : ''}`}
                  aria-pressed={active}
                  onClick={() => {
                    if (!active) onUpdate({ preset: preset.id, ...(hasCustomImage ? { customBackground: undefined } : {}) })
                  }}
                >
                  <span className="dshc-preset-card__thumb" style={lightStyle} aria-hidden="true" />
                  <span className="dshc-preset-card__thumb dshc-preset-card__thumb--dark" style={darkStyle} aria-hidden="true" />
                  <span className="dshc-preset-card__name">{preset.displayName}</span>
                  <span className="dshc-read__meta">{preset.description}</span>
                </button>
              )
            })}
          </div>
        </div>

        <div className="dshc-row">
          <Segmented label="明暗模式" value={state.mode} onChange={(next) => onUpdate({ mode: next as AppearanceMode })} options={[...MODE_OPTIONS]} />
          <Segmented label="玻璃强度" value={state.glass} onChange={(next) => onUpdate({ glass: next as GlassTierId })} options={[...GLASS_OPTIONS]} />
        </div>

        <section className="dshc-stack" aria-label="字体与字号">
          <h3 className="dshc-panel__title">字体与字号</h3>
          <div className="dshc-row dshc-appearance-font__controls">
            <div className="dshc-appearance-font__control">
              <span className="dshc-read__meta">字体风格</span>
              <Segmented label="字体风格" as="radiogroup" value={fontFamily} options={FONT_FAMILIES}
                onChange={value => onUpdate({ fontFamily: value as AppearanceFontFamily })} />
            </div>
            <div className="dshc-appearance-font__control">
              <span className="dshc-read__meta">字号大小</span>
              <Segmented label="字号大小" as="radiogroup" value={fontScale} options={FONT_SCALES}
                onChange={value => onUpdate({ fontScale: value as AppearanceFontScale })} />
            </div>
          </div>
          <div className="dshc-font-preview dshc-glass dshc-glass--2" data-dshc-font={fontFamily} data-dshc-font-scale={fontScale}>
            <strong>晴窗鲸蓝 · 字体预览</strong>
            <p>今天风很轻，窗边的光线落在书页上。</p>
            <span className="dshc-read__meta">09:36 · 100%</span>
          </div>
        </section>

        {/*
         * 2026-11-08：**移除「上传自定义背景」入口**。
         *
         * 理由：它和后端的能力不匹配 —— 后端 `appearance/upload` 会把图落到
         * `data/backgrounds/<uuid>.<ext>` 并返回**文件名**，而这里把图转成 data URI
         * 塞进 `appearance.json`。两条路各写各的，结果是：
         *   · 大图（几 MB base64）撑爆 JSON，`read()` 解析失败 → 整个外观退回默认；
         *   · 后端那份文件永远没人引用，成了孤儿。
         *
         * 与其留一个"看起来能用、实际会坏"的入口，不如先去掉。
         * 要恢复的话，正确做法是走 `appearance/upload` 拿文件名，再让 `read()` 回传可访问的 URL
         * —— 那是后端 + 静态资源服务的活，不是这里加个 input 能解决的。
         *
         * 上传相关的工具函数（`validateUpload` / `toDataUri` / `sniffImageType`）
         * 保留在 `appearance.ts` 里不动：后端 `saveBackground` 的魔数校验用的是同一套规则，
         * 将来接回来时直接复用。
         */}
        {state.customBackground === undefined ? null : (
          <div className="dshc-row">
            <span className="dshc-read__meta">{hasCustomImage ? '换场景会恢复预设插画。' : '已保留旧版自定义背景设置，当前显示预设场景。'}</span>
            <Button variant="ghost" size="sm" onClick={() => onUpdate({ customBackground: undefined })}>
              清除
            </Button>
          </div>
        )}

        {warning === undefined ? null : (
          <Notice kind="warn" variant="inline" title="保存不完整">
            {warning}
          </Notice>
        )}
      </div>
    </Panel>
  )
}

/** 把解析出的 CSS 变量转成预览样式（缩略图就是真实取值，不是另配一套颜色）。 */
function previewStyle(style: Readonly<Record<string, string>>): Record<string, string> {
  return {
    backgroundImage: `${style['--dshc-preset-image']}, radial-gradient(120px 90px at 20% 15%, ${style['--dshc-scene-1']}, transparent 65%), radial-gradient(140px 100px at 85% 30%, ${style['--dshc-scene-2']}, transparent 60%), ${style['--dshc-scene-base']}`,
    backgroundSize: 'cover',
    backgroundPosition: 'center',
  }
}
