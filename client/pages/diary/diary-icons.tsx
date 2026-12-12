/**
 * 日记页的内联 SVG 图标（天气八形 + 落笔小时钟）。
 *
 * 约定与 icons.tsx 一致：`currentColor` 描边、`aria-hidden`、viewBox 24、
 * stroke 1.6。颜色永远由父级的令牌色（`data-weather-tone` 四组）决定 ——
 * 这里一个色值都不写。
 *
 * 为什么不并进 diary-view.ts：那里要保持"无 DOM、无 JSX"，
 * `tests/visual/diary.logic.test.mjs` 直接 import 纯逻辑。
 */

import type { ReactElement } from 'react'

import type { DiaryWeatherIcon } from './diary-view.ts'

const STROKE = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

const WEATHER_PATHS: Record<DiaryWeatherIcon, ReactElement> = {
  sun: (
    <>
      <circle cx="12" cy="12" r="4.2" />
      <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />
    </>
  ),
  /*
   * 云底一版三用：cloud / rain / storm / snow / cloud-sun 共用同一条
   * "左瓣 + 大顶 + 右瓣 + 平底" 的弧线 —— 只换底下的落物。
   * 弧线走向（sweep=1）挨个手推过：左瓣向左鼓、顶向上鼓、右瓣向右鼓。
   */
  'cloud-sun': (
    <>
      <circle cx="5.6" cy="6.6" r="2.3" />
      <path d="M5.6 2.2v1.3M2 6.6h1.3M3 4l1 1M8.2 4l-1 1" />
      <path d="M10 18.5a3.4 3.4 0 0 1 0-6.8 4.6 4.6 0 0 1 9-1.1 3.4 3.4 0 0 1 .5 7.9z" />
    </>
  ),
  cloud: (
    <>
      <path d="M6.5 18.5a4.2 4.2 0 0 1 0-8.4 5.6 5.6 0 0 1 11-1.4 4.2 4.2 0 0 1 .6 9.8z" />
    </>
  ),
  rain: (
    <>
      <path d="M6.5 16.4a4.2 4.2 0 0 1 0-8.4 5.6 5.6 0 0 1 11-1.4 4.2 4.2 0 0 1 .6 9.8z" />
      <path d="M8.6 19.6l-.9 2.1M12.3 19.6l-.9 2.1M16 19.6l-.9 2.1" />
    </>
  ),
  storm: (
    <>
      <path d="M6.5 16.4a4.2 4.2 0 0 1 0-8.4 5.6 5.6 0 0 1 11-1.4 4.2 4.2 0 0 1 .6 9.8z" />
      <path d="M13.6 18.3l-2 2.3h2.8l-1.9 2.2" />
    </>
  ),
  snow: (
    <>
      <path d="M6.5 16.4a4.2 4.2 0 0 1 0-8.4 5.6 5.6 0 0 1 11-1.4 4.2 4.2 0 0 1 .6 9.8z" />
      <path d="M8.6 19.7v1.6M7.8 20.5h1.6M12.3 20.4v1.6M11.5 21.2h1.6M16 19.7v1.6M15.2 20.5h1.6" />
    </>
  ),
  fog: (
    <>
      <path d="M4.5 8.5h13M6.5 12h11M5 15.5h14M8.5 19h8" />
    </>
  ),
  wind: (
    <>
      <path d="M3.5 9.5h10.5a2.6 2.6 0 1 0-2.6-2.6" />
      <path d="M3.5 14.5h14.5a2.6 2.6 0 1 1-2.6 2.6" />
      <path d="M3.5 19h7.5" />
    </>
  ),
}

export function DiaryWeatherIcon({ icon, size = 16 }: { readonly icon: DiaryWeatherIcon; readonly size?: number }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width={size} height={size} className="dshc-diary__icon">
      <g {...STROKE}>{WEATHER_PATHS[icon]}</g>
    </svg>
  )
}

/** 「落笔 22:18」前的小时钟。 */
export function DiaryClockIcon({ size = 12 }: { readonly size?: number }): ReactElement {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width={size} height={size} className="dshc-diary__icon">
      <g {...STROKE}>
        <circle cx="12" cy="12" r="8.4" />
        <path d="M12 7.8V12l3 1.9" />
      </g>
    </svg>
  )
}
