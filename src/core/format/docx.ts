/**
 * `.docx` 正文提取（纯函数，除 `DecompressionStream` 外无外部依赖）。
 *
 * ## 为什么自己写而不用 mammoth / docx-preview
 *
 * 这个项目**一个运行时依赖都不想加**（`build-appearance-assets.mjs` 的注释里
 * 也是同样的理由：机器上没有 sharp 就用浏览器自带 canvas）。而 `.docx` 需要的
 * 能力其实只有两件事：
 * ```
 * ① 解 zip          —— Word 文档就是个 zip，正文在 word/document.xml
 * ② 从 XML 里抽文字  —— 所有正文都在 <w:t> 里
 * ```
 * 两件都能用平台自带的能力做完（`DecompressionStream` + 正则）。
 *
 * ## 只提取文字，不保留格式
 *
 * 目标是**喂给知识库检索**，不是还原排版。所以：
 * ```
 * ✓ 段落 → 换行（保留段落边界，切段才有依据）
 * ✓ 表格单元格 → 用制表符分隔（不丢内容）
 * ✗ 加粗/字号/颜色 —— 全丢，对检索没用
 * ✗ 图片 —— 全丢（知识库是文本检索）
 * ```
 *
 * ## 安全边界
 *
 * zip 可以做成"炸弹"（42KB 解出 4GB）。这里有三道闸：
 * ```
 * 只读中央目录里明确是 word/document.xml 的条目
 * 单条目解压上限 MAX_ENTRY_BYTES
 * 解压后文本上限 MAX_TEXT_CHARS
 * ```
 */

/** 解压单条目的字节上限（防止 zip 炸弹）。20 MB 足够装下一本长篇小说。 */
const MAX_ENTRY_BYTES = 20 * 1024 * 1024

/** 提取文本的字符上限。超出就截断 —— 知识库吃不下更多，也不该吃。 */
const MAX_TEXT_CHARS = 2_000_000

/* ── zip 结构 ───────────────────────────────────────────────────────────── */

const SIG_EOCD = 0x06054b50
const SIG_CENTRAL = 0x02014b50
const SIG_LOCAL = 0x04034b50

/** 从 EOCD 里读 central directory 的位置。EOCD 在文件末尾，最多 65557 字节内。 */
function findCentralDirectory(view: DataView): { offset: number; count: number } | undefined {
  // EOCD 固定 22 字节 + 最多 65535 字节注释
  const limit = Math.max(0, view.byteLength - 22 - 0xffff)
  for (let i = view.byteLength - 22; i >= limit; i -= 1) {
    if (view.getUint32(i, true) === SIG_EOCD) {
      return {
        count: view.getUint16(i + 10, true),
        offset: view.getUint32(i + 16, true),
      }
    }
  }
  return undefined
}

interface ZipEntry {
  readonly name: string
  readonly compression: number
  readonly compressedSize: number
  readonly uncompressedSize: number
  readonly localHeaderOffset: number
}

/** 遍历 central directory，返回所有条目。 */
function listEntries(view: DataView, decoder: TextDecoder): readonly ZipEntry[] {
  const eocd = findCentralDirectory(view)
  if (eocd === undefined) return []

  const entries: ZipEntry[] = []
  let cursor = eocd.offset
  for (let index = 0; index < eocd.count; index += 1) {
    // 中央目录条目至少 46 字节
    if (cursor + 46 > view.byteLength) break
    if (view.getUint32(cursor, true) !== SIG_CENTRAL) break

    const compression = view.getUint16(cursor + 10, true)
    const compressedSize = view.getUint32(cursor + 20, true)
    const uncompressedSize = view.getUint32(cursor + 24, true)
    const nameLength = view.getUint16(cursor + 28, true)
    const extraLength = view.getUint16(cursor + 30, true)
    const commentLength = view.getUint16(cursor + 32, true)
    const localHeaderOffset = view.getUint32(cursor + 42, true)

    const nameStart = cursor + 46
    if (nameStart + nameLength > view.byteLength) break
    const name = decoder.decode(new Uint8Array(view.buffer, view.byteOffset + nameStart, nameLength))

    entries.push({ name, compression, compressedSize, uncompressedSize, localHeaderOffset })
    cursor = nameStart + nameLength + extraLength + commentLength
  }
  return entries
}

/** 读出某个条目的压缩数据（跳过 local header）。 */
function readEntryData(view: DataView, entry: ZipEntry): Uint8Array | undefined {
  const head = entry.localHeaderOffset
  if (head + 30 > view.byteLength) return undefined
  if (view.getUint32(head, true) !== SIG_LOCAL) return undefined
  const nameLength = view.getUint16(head + 26, true)
  const extraLength = view.getUint16(head + 28, true)
  const dataStart = head + 30 + nameLength + extraLength
  if (dataStart + entry.compressedSize > view.byteLength) return undefined
  return new Uint8Array(view.buffer, view.byteOffset + dataStart, entry.compressedSize)
}

/** 解压（`0` = 存储，`8` = deflate）。 */
async function inflateEntry(data: Uint8Array, compression: number): Promise<Uint8Array | undefined> {
  if (compression === 0) {
    return data.byteLength > MAX_ENTRY_BYTES ? undefined : data
  }
  if (compression !== 8) return undefined
  if (typeof DecompressionStream === 'undefined') return undefined

  try {
    const stream = new DecompressionStream('deflate-raw')
    const writer = stream.writable.getWriter()
    /*
     * 复制一份再写。
     *
     * `data` 是 `Uint8Array<ArrayBufferLike>`（可能坐在 SharedArrayBuffer 上），
     * 而 `DecompressionStream` 要的是 `BufferSource`（明确基于 ArrayBuffer）。
     * `new Uint8Array(data)` 会把内容复制到一块普通 ArrayBuffer 上，类型也就对了。
     * 多一次复制换来类型正确 —— 输入本来就限制在 20 MB 内，代价可接受。
     */
    void writer.write(new Uint8Array(data))
    void writer.close()

    const reader = stream.readable.getReader()
    const parts: Uint8Array[] = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value === undefined) continue
      total += value.byteLength
      // zip 炸弹闸门：解到一半超限就放弃，不等它解完
      if (total > MAX_ENTRY_BYTES) {
        await reader.cancel()
        return undefined
      }
      parts.push(value)
    }

    const out = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
      out.set(part, offset)
      offset += part.byteLength
    }
    return out
  } catch {
    return undefined
  }
}

/* ── XML → 纯文本 ───────────────────────────────────────────────────────── */

/**
 * 从 `word/document.xml` 里抽正文。
 *
 * ## 三条规则
 *
 * ```
 * ① <w:t> 里的才是正文          —— 其它标签（<w:rPr> 等）是格式，丢掉
 * ② </w:p> 换成换行             —— 段落边界必须留，切段靠它
 * ③ <w:tab/> 换成制表符，<w:br/> 换成换行
 * ```
 *
 * 跳过两个容易误抓的区域：
 * ```
 * <w:instrText>  域代码（页码、目录的指令），不是正文
 * <w:delText>    修订模式下被删掉的字，不该出现在正文里
 * ```
 * 不跳过的话，提取出来会混进 `PAGE \* MERGEFORMAT` 这类东西。
 */
export function textFromDocumentXml(xml: string): string {
  let body = xml

  // 干掉不该进正文的区域（含内容一起删）
  body = body.replace(/<w:instrText[\s\S]*?<\/w:instrText>/g, '')
  body = body.replace(/<w:delText[\s\S]*?<\/w:delText>/g, '')

  const lines: string[] = []
  let buffer = ''

  // 单趟扫描：<w:t>…</w:t> 取文本，<w:p>…</w:p> 断段
  const token = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\s*\/>|<w:br\s*\/>|<\/w:p>/g
  for (const match of body.matchAll(token)) {
    const [whole, text] = match
    if (text !== undefined) {
      buffer += decodeXmlEntities(text)
      continue
    }
    if (whole === '<w:tab/>' || whole === '<w:tab />') {
      buffer += '\t'
      continue
    }
    if (whole === '<w:br/>' || whole === '<w:br />') {
      buffer += '\n'
      continue
    }
    // </w:p>
    const line = buffer.trim()
    if (line.length > 0) lines.push(line)
    buffer = ''
  }
  const tail = buffer.trim()
  if (tail.length > 0) lines.push(tail)

  return lines.join('\n').slice(0, MAX_TEXT_CHARS)
}

/** XML 实体解码（docx 里常见这五个）。 */
export function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, '&')
}

/* ── 主入口 ─────────────────────────────────────────────────────────────── */

export interface DocxExtractResult {
  readonly ok: boolean
  readonly text?: string
  /** 失败原因（人能看懂的那种）。 */
  readonly error?: string
  /** 非致命的提醒（例如"没找到正文，文档可能是空的"）。 */
  readonly warnings?: readonly string[]
}

/**
 * 从 `.docx` 字节里提取正文。
 *
 * 调用方拿 `ArrayBuffer`（`await file.arrayBuffer()`）直接喂进来即可。
 */
export async function extractDocxText(buffer: ArrayBuffer): Promise<DocxExtractResult> {
  if (buffer.byteLength === 0) return { ok: false, error: '文件是空的' }
  // zip 最小结构（EOCD 22 字节）都不到
  if (buffer.byteLength < 22) return { ok: false, error: '不是有效的 .docx（文件太短）' }

  const view = new DataView(buffer)
  const decoder = new TextDecoder('utf-8')
  const entries = listEntries(view, decoder)
  if (entries.length === 0) {
    return {
      ok: false,
      error: '不是有效的 .docx（没找到 zip 目录）。如果这是 .doc 老格式或改了后缀的其它文件，请先另存为 .docx。',
    }
  }

  const main = entries.find((entry) => entry.name === 'word/document.xml')
  if (main === undefined) {
    return { ok: false, error: '这个 zip 里没有 word/document.xml —— 不是 Word 文档。' }
  }
  if (main.uncompressedSize > MAX_ENTRY_BYTES) {
    return { ok: false, error: `正文超过 ${String(Math.round(MAX_ENTRY_BYTES / 1024 / 1024))} MB，拒绝解压` }
  }

  const compressed = readEntryData(view, main)
  if (compressed === undefined) return { ok: false, error: '读不到正文数据（zip 结构损坏）' }

  const raw = await inflateEntry(compressed, main.compression)
  if (raw === undefined) {
    return { ok: false, error: '解压失败（压缩方式不支持，或解压后体积异常）' }
  }

  const xml = decoder.decode(raw)
  const text = textFromDocumentXml(xml)
  if (text.trim().length === 0) {
    return { ok: true, text: '', warnings: ['文档能打开，但没提取到文字 —— 可能是空的，或正文全在图片里。'] }
  }
  return { ok: true, text }
}
