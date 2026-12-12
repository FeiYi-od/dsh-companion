/**
 * DSH 陪伴底座 · 设计系统出口
 *
 * 职责：
 *   1. 幂等注入设计系统样式（`<style data-plugin="dsh-companion" data-plugin-css="design-system/<rev>">`，
 *      与宿主自身插件 CSS 注入机制一致，§10.2）；
 *   2. 导出令牌、模式、主题与组件（组件由调用方按需 import，避免把整个库塞进首屏）。
 *
 * 注意：`file://` 下（桌面端）**不得用相对路径加载 CSS 文件**，样式必须走这里注入的内联文本，
 * 或由构建期把 CSS 文本内联成字符串。禁止 `new URL('./x.css', import.meta.url)`（§10.9 F1/F2）。
 */

export * from './tokens/tokens.ts'
export * from './accessibility/preferences.ts'
export * from './themes/theme.ts'

const STYLE_MARKER = 'design-system/1'

/**
 * 幂等注入样式表。重复调用不会重复插入；返回卸载函数（热卸载时调用，§10.2）。
 * @param css 构建期内联的样式文本（tokens + materials + motion + accessibility 的合并结果）
 * @param doc 目标文档，默认当前文档
 */
export function injectDesignSystemStyles(css: string, doc: Document | undefined = globalThis.document): () => void {
  if (!doc) return () => {}
  const selector = `style[data-plugin="dsh-companion"][data-plugin-css="${STYLE_MARKER}"]`
  const existing = doc.querySelector(selector)
  if (existing) return () => existing.remove()

  const style = doc.createElement('style')
  style.dataset.plugin = 'dsh-companion'
  style.dataset.pluginCss = STYLE_MARKER
  style.textContent = css
  doc.head.appendChild(style)

  return () => {
    style.remove()
  }
}
