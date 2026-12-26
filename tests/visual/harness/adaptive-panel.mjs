import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { DESIGN_SYSTEM_CSS_SOURCES } from '../../../client/design-system/styles.generated.ts'

// 只在内存里加载面板测试入口。按原顺序读取 CSS 源码，避免旧的生成样式覆盖待测改动。
export async function adaptivePanel() {
  const css = DESIGN_SYSTEM_CSS_SOURCES.map(path => readFileSync(path, 'utf8')).join('\n')
  const bundle = await build({
    stdin: { loader: 'tsx', resolveDir: process.cwd(), contents: `
      import { createRoot } from 'react-dom/client'
      import { ProbePanel } from './client/panel.tsx'
      createRoot(document.querySelector('main')).render(<ProbePanel css={${JSON.stringify(css)}}/>)
    ` },
    jsx: 'automatic', bundle: true, write: false, define: { 'process.env.NODE_ENV': '"production"' },
  })
  return bundle.outputFiles[0].text
}
