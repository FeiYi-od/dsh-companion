import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'
import { deflateRawSync } from 'node:zlib'

import { extractChatDocument, MAX_EXCERPT_CHARS, MAX_INPUT_BYTES } from '../../src/core/format/chat-document.ts'

/* ── 用同一套 zip 规则造真 docx（与 docx.ts 读法对应） ───────────────────── */

function crc32(buf: Uint8Array): number {
  let c = 0
  let crc = 0xffffffff
  for (let n = 0; n < buf.length; n += 1) {
    c = (crc ^ (buf[n] ?? 0)) & 0xff
    for (let k = 0; k < 8; k += 1) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    crc = (crc >>> 8) ^ c
  }
  return (crc ^ 0xffffffff) >>> 0
}

function makeZip(files: readonly (readonly [string, string])[]): Uint8Array {
  const locals: Buffer[] = []
  const centrals: Buffer[] = []
  let offset = 0
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, 'utf8')
    const raw = Buffer.from(content, 'utf8')
    const comp = deflateRawSync(raw)
    const crc = crc32(raw)

    const lh = Buffer.alloc(30)
    lh.writeUInt32LE(0x04034b50, 0)
    lh.writeUInt16LE(20, 4)
    lh.writeUInt16LE(8, 8)
    lh.writeUInt32LE(crc, 14)
    lh.writeUInt32LE(comp.length, 18)
    lh.writeUInt32LE(raw.length, 22)
    lh.writeUInt16LE(nameBuf.length, 26)
    locals.push(lh, nameBuf, comp)

    const ch = Buffer.alloc(46)
    ch.writeUInt32LE(0x02014b50, 0)
    ch.writeUInt16LE(20, 4)
    ch.writeUInt16LE(20, 6)
    ch.writeUInt16LE(8, 10)
    ch.writeUInt32LE(crc, 16)
    ch.writeUInt32LE(comp.length, 20)
    ch.writeUInt32LE(raw.length, 24)
    ch.writeUInt16LE(nameBuf.length, 28)
    ch.writeUInt32LE(offset, 42)
    centrals.push(ch, nameBuf)

    offset += lh.length + nameBuf.length + comp.length
  }
  const cd = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(files.length, 8)
  eocd.writeUInt16LE(files.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]))
}

function makeDocx(paragraphs: readonly string[]): Uint8Array {
  const body = paragraphs.map((text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`).join('')
  const xml = `<?xml version="1.0"?><w:document xmlns:w="x"><w:body>${body}</w:body></w:document>`
  return makeZip([
    ['[Content_Types].xml', '<?xml version="1.0"?><Types/>'],
    ['word/document.xml', xml],
  ])
}

const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, 'utf8'))

/* ── TXT ────────────────────────────────────────────────────────────────── */

test('TXT：UTF-8 中文', async () => {
  const result = await extractChatDocument({ name: '笔记.txt', bytes: utf8('你好，世界。\n第二行') })
  assert.deepEqual(result, { status: 'ok', text: '你好，世界。\n第二行', truncated: false })
})

test('TXT：UTF-16LE BOM', async () => {
  const body = Buffer.from('中文 UTF16', 'utf16le')
  const bytes = new Uint8Array(Buffer.concat([Buffer.from([0xff, 0xfe]), body]))
  const result = await extractChatDocument({ name: 'a.log', bytes })
  assert.equal(result.status, 'ok')
  assert.equal(result.status === 'ok' ? result.text : '', '中文 UTF16')
})

test('TXT：GB18030 中文（无 BOM）', async () => {
  // "中文" 的 GBK 编码：D6 D0 CE C4
  const bytes = new Uint8Array([0xd6, 0xd0, 0xce, 0xc4, 0x2c, 0x20, 0x6f, 0x6b])
  const result = await extractChatDocument({ name: 'gb.csv', mimeType: 'text/csv', bytes })
  assert.equal(result.status, 'ok')
  assert.equal(result.status === 'ok' ? result.text : '', '中文, ok')
})

test('TXT：控制字符与 \\r\\n 被清理', async () => {
  const result = await extractChatDocument({ name: 'x.md', bytes: utf8('a\u0000b\r\nc\u0007d\r\ne') })
  assert.equal(result.status, 'ok')
  assert.equal(result.status === 'ok' ? result.text : '', 'ab\ncd\ne')
})

test('TXT：二进制内容 → invalid', async () => {
  const bytes = new Uint8Array(64)
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = (i * 37) % 256
  bytes[10] = 0
  const result = await extractChatDocument({ name: 'blob.txt', bytes })
  assert.equal(result.status, 'invalid')
})

test('TXT：空内容 → empty', async () => {
  assert.equal((await extractChatDocument({ name: 'e.txt', bytes: new Uint8Array() })).status, 'empty')
  assert.equal((await extractChatDocument({ name: 'b.txt', bytes: utf8('  \n\n\t ') })).status, 'empty')
})

test('TXT：超长截断到 20000 字符', async () => {
  const result = await extractChatDocument({ name: 'long.txt', bytes: utf8('字'.repeat(MAX_EXCERPT_CHARS + 500)) })
  assert.equal(result.status, 'ok')
  if (result.status === 'ok') {
    assert.equal(result.truncated, true)
    assert.equal(result.text.length, MAX_EXCERPT_CHARS)
  }
})

test('超过 32 MiB → invalid', async () => {
  assert.equal(MAX_INPUT_BYTES, 32 * 1024 * 1024)
  const result = await extractChatDocument({ name: 'big.txt', bytes: new Uint8Array(MAX_INPUT_BYTES + 1) })
  assert.equal(result.status, 'invalid')
})

test('不支持的扩展名 → unsupported', async () => {
  assert.equal((await extractChatDocument({ name: 'a.exe', bytes: utf8('MZ') })).status, 'unsupported')
  assert.equal((await extractChatDocument({ name: 'noext', bytes: utf8('hi') })).status, 'unsupported')
})

/* ── DOCX ───────────────────────────────────────────────────────────────── */

test('DOCX：真实 zip 结构，段落换行', async () => {
  const result = await extractChatDocument({ name: '报告.docx', bytes: makeDocx(['第一段中文', '第二段']) })
  assert.deepEqual(result, { status: 'ok', text: '第一段中文\n第二段', truncated: false })
})

test('DOCX：坏的 zip → invalid', async () => {
  const result = await extractChatDocument({ name: 'bad.docx', bytes: utf8('not a zip at all, just text padding......') })
  assert.equal(result.status, 'invalid')
})

/* ── PDF ────────────────────────────────────────────────────────────────── */

test('PDF：坏文件头 → invalid', async () => {
  const result = await extractChatDocument({ name: 'bad.pdf', bytes: utf8('hello world, not a pdf') })
  assert.equal(result.status, 'invalid')
})

function buildPdf(text: string): Uint8Array {
  const stream = text === '' ? '' : `BT /F1 14 Tf 20 80 Td (${text}) Tj ET\n`
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}endstream`,
  ]
  let document = '%PDF-1.4\n'
  const offsets = objects.map((object, index) => {
    const offset = document.length
    document += `${index + 1} 0 obj\n${object}\nendobj\n`
    return offset
  })
  const xref = document.length
  document += 'xref\n0 6\n0000000000 65535 f \n'
  document += offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  document += `trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return utf8(document)
}

test('PDF：有效 PDF 的文本层离线提取，空白页面明确返回 empty', async () => {
  assert.deepEqual(await extractChatDocument({ name: 'report.pdf', bytes: buildPdf('Verified PDF attachment') }),
    { status: 'ok', text: 'Verified PDF attachment', truncated: false })
  assert.deepEqual(await extractChatDocument({ name: 'blank.pdf', bytes: buildPdf('') }), { status: 'empty' })
})

test('workspace read reopens saved DOCX, PDF, GB18030 TXT and JSON', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-ws-documents-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const store = createStoragePolicyStore(join(dir, 'data'))
  assert.ok(store.update({ downloadDir: join(dir, 'chosen-downloads') }).ok)
  const guard = createWorkspaceFsGuard({ getPolicy: () => store.get() })
  const gbk = Uint8Array.of(0xd6, 0xd0, 0xce, 0xc4)
  const fixtures = [
    ['作品.DOCX', makeDocx(['第一段中文', '第二段']), '第一段中文\n第二段'],
    ['report.PDF', buildPdf('Saved PDF text'), 'Saved PDF text'],
    ['小说.txt', gbk, '中文'],
    ['data.json', utf8('{"name":"中文"}'), '{"name":"中文"}'],
  ] as const
  for (const [name, bytes, content] of fixtures) {
    const path = 'inbox/' + name
    assert.ok(guard.writeFile({ root: 'download', relativePath: path, content: bytes }).ok)
    assert.deepEqual(await guard.readText('download', path), {
      ok: true, content, bytes: bytes.byteLength, truncated: false,
    })
  }
  assert.deepEqual(await guard.readText('download', 'inbox/小说.txt', 3), {
    ok: true, content: '中', bytes: gbk.byteLength, truncated: true,
  })
  truncateSync(join(store.get().downloadDir, 'inbox', 'report.PDF'), MAX_INPUT_BYTES + 1)
  assert.deepEqual(await guard.readText('download', 'inbox/report.PDF'), { ok: false, reason: '超过 32 MiB 上限' })
})
