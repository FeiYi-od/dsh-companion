import { parentPort, workerData } from 'node:worker_threads'
import { getDocumentProxy } from 'unpdf'

const MAX_PAGES = 80
const MAX_CHARS = 20_000

try {
  const pdf = await getDocumentProxy(workerData as Uint8Array, {
    useSystemFonts: false,
    useWasm: false,
    disableFontFace: true,
    useWorkerFetch: false,
  })
  let text = ''
  const lastPage = Math.min(pdf.numPages, MAX_PAGES)
  let truncated = pdf.numPages > lastPage
  try {
    for (let pageNumber = 1; pageNumber <= lastPage; pageNumber++) {
      const page = await pdf.getPage(pageNumber)
      const content = await page.getTextContent()
      for (const item of content.items) {
        if (!('str' in item)) continue
        text += item.str + (item.hasEOL ? '\n' : ' ')
        if (text.length > MAX_CHARS) break
      }
      text += '\n'
      page.cleanup()
      if (text.length > MAX_CHARS) {
        truncated = true
        break
      }
    }
    parentPort?.postMessage({ text: text.slice(0, MAX_CHARS + 1), truncated })
  } finally {
    await pdf.loadingTask.destroy()
  }
} catch {
  parentPort?.postMessage(null)
}
