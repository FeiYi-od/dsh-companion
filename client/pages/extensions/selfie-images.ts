export const maxReferences = 3
export const maxReferenceBytes = 360 * 1024
export const totalReferenceBytes = 1024 * 1024

// 只解码本地位图，文件选择器的 accept 不约束拖放和改名后的文件。
async function rasterType(file: Blob) {
  const header = new Uint8Array(await file.slice(0, 12).arrayBuffer())
  if (header[0] === 255 && header[1] === 216 && header[2] === 255) return 'image/jpeg'
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => header[i] === value)) return 'image/png'
  const magic = String.fromCharCode(...header)
  if (magic.startsWith('RIFF') && magic.endsWith('WEBP')) return 'image/webp'
  throw new Error('请选择 JPEG、PNG 或 WebP 格式的参考图。')
}

export async function compressReference(file: Blob, limit: number, signal: AbortSignal): Promise<Blob> {
  const type = await rasterType(file)
  signal.throwIfAborted()
  const image = new Image()
  const canvas = document.createElement('canvas')
  const url = URL.createObjectURL(file.slice(0, file.size, type))
  try {
    image.src = url
    try {
      await image.decode()
    } catch {
      throw new Error('参考图无法读取，请检查图片是否完整。')
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error('浏览器无法处理图片，请更换浏览器后重试。')
    const { naturalWidth: width, naturalHeight: height } = image
    const longest = Math.max(width, height)
    if (!width || !height) throw new Error('参考图尺寸无效。')

    // 即使源图足够小也重绘像素，避免将原文件中的 EXIF、GPS 和文件名送出。
    for (let edge = Math.min(1536, longest); edge > 0; edge = Math.floor(edge * 0.75)) {
      signal.throwIfAborted()
      canvas.width = Math.max(1, Math.round(width * edge / longest))
      canvas.height = Math.max(1, Math.round(height * edge / longest))
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height)
      for (const quality of [0.9, 0.78, 0.66]) {
        const jpeg = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', quality))
        signal.throwIfAborted()
        if (!jpeg?.size || jpeg.type !== 'image/jpeg') throw new Error('浏览器无法转换为 JPEG。')
        if (jpeg.size <= limit) return jpeg
      }
      if (edge <= 320) break
    }
    throw new Error('参考图压缩后仍然过大，请换一张图片。')
  } finally {
    URL.revokeObjectURL(url)
    image.removeAttribute('src')
    canvas.width = canvas.height = 0
  }
}

/** 串行处理以控制解码峰值。整批成功后才交给页面，保留选择顺序。 */
export async function prepareReferences(files: readonly File[], previous: readonly Blob[], signal: AbortSignal) {
  if (previous.length + files.length > maxReferences) throw new Error('最多添加 3 张参考图，请先移除多余图片。')
  let remaining = totalReferenceBytes - previous.reduce((sum, blob) => sum + blob.size, 0)
  const prepared: Blob[] = []
  for (const file of files) {
    signal.throwIfAborted()
    const jpeg = await compressReference(file, Math.min(maxReferenceBytes, remaining), signal)
    remaining -= jpeg.size
    prepared.push(jpeg)
  }
  return prepared
}
