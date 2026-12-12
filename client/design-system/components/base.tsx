/**
 * 组件基座：状态、聚焦、可访问性小工具（13 个组件共用）
 *
 * 约定：
 * - 每个组件都接受 `state?: DshcState`，用于**强制渲染某状态**（快照测试与文档预览用）；
 *   真实交互仍由 :hover / :focus-visible / :active 驱动，两者样式同源。
 * - 组件不读颜色、不拼样式字符串；所有视觉都在 components.css 里通过令牌表达。
 */

import { useEffect, useId, useRef, type ReactNode } from 'react'

/** 13 个组件统一支持的 8 个状态（§5.2 / 附录矩阵）。 */
export type DshcState = 'default' | 'hover' | 'focus' | 'active' | 'disabled' | 'loading' | 'empty' | 'error'

/** 组装 class 名：过滤假值，避免出现 `undefined` 类名。 */
export function cx(...parts: ReadonlyArray<string | false | null | undefined>): string {
  return parts.filter((part): part is string => typeof part === 'string' && part.length > 0).join(' ')
}

/** 稳定 id（React 18 useId，带前缀防止与其他插件冲突）。 */
export function useDshcId(prefix: string): string {
  return `dshc-${prefix}-${useId().replace(/[^a-zA-Z0-9_-]/g, '')}`
}

/** 把外部状态映射成 `data-dshc-state`，未指定就不写（交给伪类）。 */
export function stateAttrs(state: DshcState | undefined, disabled?: boolean, busy?: boolean): Record<string, string> {
  const effective = state ?? (disabled ? 'disabled' : busy ? 'loading' : undefined)
  const attrs: Record<string, string> = {}
  if (effective) attrs['data-dshc-state'] = effective
  if (disabled || effective === 'disabled') attrs['aria-disabled'] = 'true'
  if (busy || effective === 'loading') attrs['aria-busy'] = 'true'
  return attrs
}

/** 屏幕阅读器可见、视觉隐藏的文本（避免在组件里写 style）。 */
export function SrOnly({ children }: { readonly children: ReactNode }) {
  return <span className="dshc-sr-only">{children}</span>
}

/**
 * 焦点陷阱：只在浮层（抽屉/模态）打开时启用。
 * 行为：初始焦点落到容器（或第一个可聚焦元素）、Tab 循环、Esc 交给调用方（以便自行决定是否可关）。
 */
export function useFocusTrap(open: boolean, options: { readonly onEscape?: () => void; readonly initialFocusRef?: { current: HTMLElement | null } }) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const restoreRef = useRef<HTMLElement | null>(null)

  useEffect(() => {
    if (!open) return
    restoreRef.current = typeof document === 'undefined' ? null : (document.activeElement as HTMLElement | null)
    const container = containerRef.current
    const focusables = (): HTMLElement[] => {
      if (!container) return []
      return Array.from(
        container.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), textarea, input, select, [tabindex]:not([tabindex="-1"])',
        ),
      ).filter((el) => !el.hasAttribute('aria-hidden'))
    }

    const target = options.initialFocusRef?.current ?? focusables()[0] ?? container
    target?.focus()

    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        options.onEscape?.()
        return
      }
      if (event.key !== 'Tab') return
      const list = focusables()
      if (list.length === 0) {
        event.preventDefault()
        return
      }
      const first = list[0]
      const last = list[list.length - 1]
      if (!first || !last) return
      const active = document.activeElement as HTMLElement | null
      if (event.shiftKey && (active === first || active === container)) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && active === last) {
        event.preventDefault()
        first.focus()
      }
    }

    container?.addEventListener('keydown', onKeyDown)
    return () => {
      container?.removeEventListener('keydown', onKeyDown)
      restoreRef.current?.focus?.()
    }
  }, [open, options])

  return containerRef
}

/** 检测宿主是否已有其它模态打开（我们的浮层此时不入栈，§10.7 P4）。 */
export function hostHasForeignModal(root: HTMLElement | null): boolean {
  if (typeof document === 'undefined') return false
  const modal = document.querySelector('[aria-modal="true"]')
  if (!modal) return false
  return root ? !root.contains(modal) : true
}
