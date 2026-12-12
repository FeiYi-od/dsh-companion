import { Worker } from 'node:worker_threads'

import { extractDocxText } from './docx.ts'

/** 单件输入上限为 32 MiB。 */
export const MAX_INPUT_BYTES = 32 * 1024 * 1024

/** 摘录字符上限。 */
export const MAX_EXCERPT_CHARS = 20_000

const PDF_TIMEOUT_MS = 10_000
let activePdfWorkers = 0

export interface ChatDocumentInput {
  readonly name: string
  readonly mimeType?: string
  readonly bytes: Uint8Array
}

export type ChatDocumentResult =
  | { readonly status: 'ok'; readonly text: string; readonly truncated: boolean }
  | { readonly status: 'empty' | 'invalid' | 'unsupported' | 'pdf-unavailable' }

type Kind = 'text' | 'docx' | 'pdf'

/* ── 类型判定 ───────────────────────────────────────────────────────────── */

const TEXT_EXTENSIONS = new Set(['txt', 'md', 'markdown', 'csv', 'log', 'json'])

function extensionOf(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() ?? ''
  const dot = base.lastIndexOf('.')
  return dot <= 0 ? '' : base.slice(dot + 1).toLowerCase()
}

/** 只根据文件名后缀和 MIME 判定类型；不看内容的路径 / URL。 */
function classify(input: ChatDocumentInput, bytes: Uint8Array): Kind | undefined {
  const extension = extensionOf(input.name)
  if (TEXT_EXTENSIONS.has(extension)) return 'text'
  if (extension === 'docx') return 'docx'
  if (extension === 'pdf') return 'pdf'

  const mime = (input.mimeType ?? '').toLowerCase().split(';')[0]?.trim() ?? ''
  if (mime === 'text/plain' || mime === 'text/markdown' || mime === 'text/csv') return 'text'
  if (mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'docx'
  if (mime === 'application/pdf') return 'pdf'

  // 后缀不认识但内容明显是 PDF —— 仍按 PDF 处理
  if (hasPdfHeader(bytes)) return 'pdf'
  return undefined
}

function hasPdfHeader(bytes: Uint8Array): boolean {
  // 规范允许 %PDF- 前面有几个字节的垃圾，但一般就在开头
  const header = [0x25, 0x50, 0x44, 0x46, 0x2d]
  const limit = Math.min(bytes.byteLength, 1024)
  for (let start = 0; start + header.length <= limit; start += 1) {
    if (header.every((byte, index) => bytes[start + index] === byte)) return true
  }
  return false
}

/* ── 文本解码 ───────────────────────────────────────────────────────────── */

export function decodeChatText(bytes: Uint8Array, truncated = false): string | undefined {
  const bom = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le'
    : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be'
    : undefined
  if (bom === undefined && looksBinary(bytes)) return undefined
  for (const encoding of bom === undefined ? ['utf-8', 'gb18030'] : [bom]) {
    try {
      return new TextDecoder(encoding, { fatal: true }).decode(bytes, { stream: truncated })
    } catch { /* Try the next supported encoding. */ }
  }
  return undefined
}

/* ── 清洗 ───────────────────────────────────────────────────────────────── */

/** 二进制判定：含 NUL 或大量不可打印控制字符。 */
function looksBinary(bytes: Uint8Array): boolean {
  const sample = bytes.subarray(0, 8192)
  if (sample.length === 0) return false
  let bad = 0
  let nul = 0
  for (const byte of sample) {
    if (byte === 0) nul += 1
    else if (byte < 0x09 || (byte > 0x0d && byte < 0x20) || byte === 0x7f) bad += 1
  }
  return (nul + bad) / sample.length > 0.2
}

/** 去掉控制字符（保留换行、制表符、回车），统一换行，压缩空白行。 */
function cleanText(text: string): string {
  return text
    // 控制字符与替换字符
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    // 孤立代理项 / 行内 BOM
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
    .replace(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    // 行尾空白、连续空行
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/** 截断到上限，尽量不切坏代理对。 */
function truncate(text: string): { text: string; truncated: boolean } {
  if (text.length <= MAX_EXCERPT_CHARS) return { text, truncated: false }
  let cut = text.slice(0, MAX_EXCERPT_CHARS)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1)
  return { text: cut, truncated: true }
}

function finish(raw: string): ChatDocumentResult {
  const cleaned = cleanText(raw)
  if (cleaned.length === 0) return { status: 'empty' }
  const { text, truncated } = truncate(cleaned)
  return { status: 'ok', text, truncated }
}

/* ── PDF ────────────────────────────────────────────────────────────────── */

interface ParsedPdf {
  readonly text: string
  readonly truncated: boolean
}

function readPdf(bytes: Uint8Array): Promise<ParsedPdf | null | undefined> {
  if (activePdfWorkers >= 4) return Promise.resolve(undefined)
  const workerFile = import.meta.url.endsWith('.ts') ? './chat-pdf-worker.ts' : './chat-pdf-worker.js'
  return new Promise((resolve) => {
    let worker: Worker
    try {
      worker = new Worker(new URL(workerFile, import.meta.url), {
        workerData: bytes.slice(),
        resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24 },
        stdout: true,
        stderr: true,
      })
    } catch {
      resolve(undefined)
      return
    }
    worker.stdout.resume()
    worker.stderr.resume()
    activePdfWorkers += 1
    let settled = false
    const timeout = setTimeout(() => done(undefined), PDF_TIMEOUT_MS)
    const done = (value: ParsedPdf | null | undefined): void => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      void worker.terminate().catch(() => {}).finally(() => { activePdfWorkers -= 1 })
      resolve(value)
    }
    worker.once('message', (value: ParsedPdf | null) => done(value))
    worker.once('error', () => done(undefined))
    worker.once('exit', () => done(undefined))
  })
}

/* ── 主入口 ─────────────────────────────────────────────────────────────── */

export async function extractChatDocument(input: ChatDocumentInput): Promise<ChatDocumentResult> {
  const bytes = input.bytes
  if (bytes.byteLength === 0) return { status: 'empty' }
  if (bytes.byteLength > MAX_INPUT_BYTES) return { status: 'invalid' }

  const kind = classify(input, bytes)
  if (kind === undefined) return { status: 'unsupported' }

  if (kind === 'text') {
    const decoded = decodeChatText(bytes)
    if (decoded === undefined) return { status: 'invalid' }
    return finish(decoded)
  }

  if (kind === 'docx') {
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer
    const result = await extractDocxText(buffer)
    if (!result.ok) return { status: 'invalid' }
    return finish(result.text ?? '')
  }

  // pdf
  if (!hasPdfHeader(bytes)) return { status: 'invalid' }
  const output = await readPdf(bytes)
  if (output === undefined) return { status: 'pdf-unavailable' }
  if (output === null) return { status: 'invalid' }
  const result = finish(output.text)
  return result.status === 'ok' && output.truncated ? { ...result, truncated: true } : result
}
