/**
 * 侧栏条目图标（2026-11-09）。
 *
 * ## 为什么单独一个文件
 *
 * `client/index.ts` 是纯 TS（esbuild 入口），没有 JSX 转换。
 * 宿主的 `PluginsPanelIcon` 就是 `({ size }) => <Icon…/>` ——
 * 那需要 React 元素，所以图标必须放在 `.tsx` 里。
 *
 * ## 造型
 *
 * 一个对话气泡，里面一颗心：
 * ```
 * 气泡 = 她在跟你说话
 * 心   = 这是陪伴，不是工具
 * ```
 * 用 `currentColor` 而不是固定色 —— 侧栏会按选中态改文字色，
 * 图标要跟着走，写死颜色会在暗色主题或选中态下变成一块脏东西。
 *
 * 16×16 的 viewBox 是侧栏的图标规格（宿主传入 `size` 一般为 16）。
 */
import { type JSX } from 'react'

export function CompanionPanelIcon(props: { readonly size?: number }): JSX.Element {
  const size = typeof props.size === 'number' ? props.size : 16
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      focusable="false"
    >
      {/* 气泡：左上到右下，尾巴在左下 */}
      <path
        d="M13.5 8.2c0 2.6-2.46 4.7-5.5 4.7a6.6 6.6 0 0 1-1.86-.26L3.1 14.2l.7-2.06A4.4 4.4 0 0 1 2.5 8.2c0-2.6 2.46-4.7 5.5-4.7s5.5 2.1 5.5 4.7Z"
        stroke="currentColor"
        strokeWidth={1.2}
        strokeLinejoin="round"
      />
      {/* 心 */}
      <path
        d="M8 10.35 6.28 8.72a1.28 1.28 0 0 1 1.72-1.88 1.28 1.28 0 0 1 1.72 1.88L8 10.35Z"
        fill="currentColor"
      />
    </svg>
  )
}
