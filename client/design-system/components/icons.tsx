/**
 * 内联 SVG 图标（§08.3：不用 iconfont、不用 emoji）
 *
 * 约定：
 *   - 一律 `currentColor` 描边，父级用 `.dshc-nav-icon` / `.dshc-panel__icon` 给底色；
 *   - `aria-hidden`，语义由相邻文字承担（图标只是视觉锚点，不是唯一信息通道）；
 *   - viewBox 统一 24，stroke 1.6（与 `.dshc-nav-icon svg` 的样式规则配合）。
 */

import type { ReactElement } from 'react'

export type NavIconName = 'persona' | 'identities' | 'calendar' | 'projects' | 'sharing' | 'graph' | 'memory' | 'security' | 'overview' | 'integrations' | 'knowledge' | 'appearance' | 'worldview' | 'logs' | 'camera' | 'voice'

const stroke = {
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 1.6,
  strokeLinecap: 'round' as const,
  strokeLinejoin: 'round' as const,
}

const PATHS: Record<NavIconName, ReactElement> = {
  camera: (<><path d="M3 8a2 2 0 0 1 2-2h3l1.5-2h5L16 6h3a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><circle cx="12" cy="13" r="4"/></>),
  voice: (<><rect x="9" y="3" width="6" height="12" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3M9 21h6"/></>),
  logs: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="2.5" />
      <path d="M8 8h8M8 12h8M8 16h5" />
    </>
  ),
  // 调色盘：外观/风格入口（§08.3 可切换样式）
  appearance: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="9" cy="9.5" r="1.2" />
      <circle cx="15" cy="9.5" r="1.2" />
      <circle cx="9.5" cy="15" r="1.2" />
      <path d="M14 16.5c1.4-.4 2.4-1.5 2.6-2.9" />
    </>
  ),
  overview: (
    <>
      <rect x="3.5" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="13.5" y="3.5" width="7" height="7" rx="1.6" />
      <rect x="3.5" y="13.5" width="7" height="7" rx="1.6" />
      <rect x="13.5" y="13.5" width="7" height="7" rx="1.6" />
    </>
  ),
  persona: (
    <>
      <circle cx="12" cy="8" r="3.4" />
      <path d="M5 20c0-3.3 3.1-5.6 7-5.6s7 2.3 7 5.6" />
    </>
  ),
  identities: (
    <>
      <rect x="3" y="5.5" width="18" height="13" rx="2.4" />
      <path d="M3 10h18" />
      <circle cx="8" cy="14.5" r="1.4" />
    </>
  ),
  calendar: (
    <>
      <rect x="3.5" y="5" width="17" height="15.5" rx="2.2" />
      <path d="M3.5 10h17M8.5 3v4M15.5 3v4" />
    </>
  ),
  projects: (
    <>
      <path d="M4 7.5h7l2 2.5h7v9.5H4z" />
      <path d="M4 7.5V5.5h6" />
    </>
  ),
  sharing: (
    <>
      <path d="M4 12l16-7-6 16-3.2-6.2z" />
      <path d="M10.8 14.8L20 5" />
    </>
  ),
  memory: (
    <>
      <path d="M12 4.5c3.6 0 6.5 2.4 6.5 5.4S15.6 15.3 12 15.3 5.5 12.9 5.5 9.9 8.4 4.5 12 4.5z" />
      <path d="M8 19.5h8" />
    </>
  ),
  /*
   * 知识库：摊开的两页书 + 中间书脊 + 两行字。
   *
   * 用「书」而不是「数据库/齿轮」：这个功能的隐喻是"她读过的东西"，
   * 书比磁盘阵列贴切，也和「记忆」那个云朵图标在视觉上区分得开。
   */
  knowledge: (
    <>
      <path d="M4.5 6.5h4.2c1 0 1.8.8 1.8 1.8v9.2c0-.8-.7-1.5-1.5-1.5H4.5z" />
      <path d="M19.5 6.5h-4.2c-1 0-1.8.8-1.8 1.8v9.2c0-.8.7-1.5 1.5-1.5h4.5z" />
      <path d="M12 8.3v9.2" />
      <path d="M6.8 9.6h1.6M15.6 9.6h1.6" />
    </>
  ),
  graph: (
    <>
      <circle cx="6" cy="17" r="2.2" />
      <circle cx="17.5" cy="15" r="2.2" />
      <circle cx="12" cy="6.5" r="2.2" />
      <path d="M7.6 15.4l3-5.6M13.7 8.1l3 5.1M8.2 17.2h7" />
    </>
  ),
  security: (
    <>
      <path d="M12 3.5l7 2.8v5.4c0 4.1-2.9 7.5-7 8.8-4.1-1.3-7-4.7-7-8.8V6.3z" />
      <path d="M9.2 12.2l2 2 3.6-3.9" />
    </>
  ),
  integrations: (
    <>
      <circle cx="8" cy="8" r="3" />
      <circle cx="16" cy="16" r="3" />
      <path d="M10.4 10.4l3.2 3.2" />
    </>
  ),
  /*
   * 世界观：一个球体 + 经线。
   * 比 knowledge（两页书）更容易和人设（人形）区分 —— 侧栏里这两个挨着。
   */
  worldview: (
    <>
      <circle cx="12" cy="12" r="8.5" />
      <path d="M3.5 12h17" />
      <path d="M12 3.5c2.6 2.6 2.6 14.4 0 17" />
      <path d="M12 3.5c-2.6 2.6-2.6 14.4 0 17" />
    </>
  ),
}

export interface IconProps {
  readonly name: NavIconName
  readonly size?: number
}

/** 通用图标：默认 16px，`currentColor`，aria-hidden。 */
export function Icon({ name, size = 16 }: IconProps) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" width={size} height={size} {...stroke}>
      {PATHS[name]}
    </svg>
  )
}
