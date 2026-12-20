import { useEffect, useRef, useState } from 'react'
import { Button, Textarea, useDshcId } from '../../design-system/components/index.ts'

export function downloadFile(url: string, filename: string) {
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  document.body.appendChild(link)
  link.click()
  link.remove()
}

// 剪贴板使用兼容性更好的 PNG。下载始终保留生成的原图。
function png(image: HTMLImageElement) {
  const canvas = document.createElement('canvas')
  canvas.width = image.naturalWidth
  canvas.height = image.naturalHeight
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.width || !canvas.height) throw new Error('图片尚未就绪')
  ctx.drawImage(image, 0, 0)
  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      canvas.width = canvas.height = 0
      if (blob) resolve(blob)
      else reject(new Error('无法转换图片'))
    }, 'image/png')
  })
}

export function SelfieDraft({ url, filename }: { url: string; filename: string }) {
  const [caption, setCaption] = useState('')
  const [message, setMessage] = useState('')
  const image = useRef<HTMLImageElement | null>(null)
  const id = useDshcId('selfie-caption')
  const empty = !caption.trim()
  useEffect(() => { setMessage('') }, [url])

  async function copyText() {
    try {
      await navigator.clipboard.writeText(caption)
      setMessage('已复制文案。')
    } catch {
      const field = document.getElementById(id)
      if (field instanceof HTMLTextAreaElement) {
        field.focus()
        field.select()
      }
      setMessage('请手动复制已选中的文案，或导出文本文件。')
    }
  }

  async function copyImage() {
    try {
      if (!image.current || typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) throw new Error()
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png(image.current) })])
      setMessage('已复制草稿图片。')
    } catch {
      setMessage('浏览器无法复制图片，请使用「导出图片」。')
    }
  }

  function exportText() {
    const link = URL.createObjectURL(new Blob([caption], { type: 'text/plain;charset=utf-8' }))
    downloadFile(link, '动态草稿-' + filename.replace(/\.[^.]+$/u, '') + '.txt')
    window.setTimeout(() => URL.revokeObjectURL(link), 1000)
  }

  return <section className="dshc-selfie-draft" aria-label="动态草稿">
    <h2>动态草稿</h2>
    <small>仅在本页编辑，不会发布。离开前请复制或导出图文。</small>
    <div className="dshc-selfie-prompt">
      <label htmlFor={id}>动态文案</label>
      <Textarea id={id} rows={3} value={caption} placeholder="写下这张图背后的故事…"
        onChange={e => { setCaption(e.currentTarget.value); setMessage('') }} />
    </div>
    <figure className="dshc-selfie-post" aria-label="图文预览">
      <figcaption>{empty ? <small>在上方输入文案即可预览。</small> : caption}</figcaption>
      <img ref={image} src={url || undefined} alt="动态草稿配图" />
    </figure>
    <div className="dshc-selfie-tools">
      <Button size="sm" disabled={empty} onClick={copyText}>复制文案</Button>
      <Button size="sm" disabled={!url} onClick={copyImage}>复制图片</Button>
      <Button size="sm" disabled={empty} onClick={exportText}>导出文案</Button>
      <Button size="sm" disabled={!url} onClick={() => downloadFile(url, '动态草稿-' + filename)}>导出图片</Button>
    </div>
    <div role="status">{message}</div>
  </section>
}
