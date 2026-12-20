import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { requestMedia, type MediaJob } from '../../src/host/dsh/media-http.ts'

const target = { baseUrl: 'https://fixture.invalid/prefix/v1', key: 'fixture-secret', model: 'draw-or-speak', asr: 'recognizer', voice: 'sample' }
const image: MediaJob = { kind: 'image', prompt: '测试画面', size: '1024x1024', refs: [] }
const speak: MediaJob = { kind: 'speak', text: '测试语音' }
const transcribe: MediaJob = { kind: 'transcribe', audio: Buffer.from('test-audio'), mime: 'audio/webm;codecs=opus' }
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const jpeg = Buffer.from('ffd8ffe000', 'hex')
const webp = Buffer.from('RIFF0000WEBPVP8 ')
const mp3 = Buffer.from('ID3\x04\x00\x00test')
const wav = Buffer.from('RIFF0000WAVEfmt ')
const MiB = 1024 ** 2
const run = (job: MediaJob, signal = new AbortController().signal) => requestMedia(target, job, signal)
const picture = (data: Buffer) => Response.json({ data: [{ b64_json: data.toString('base64') }] })
const expected = (mime: string, bytes: Buffer) => ({ ok: true, value: 'data:' + mime + ';base64,' + bytes.toString('base64') })

function stub(t: TestContext, respond: () => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init })
    return respond()
  })
  return calls
}

function rejected(result: Awaited<ReturnType<typeof requestMedia>>, fallback = false) {
  assert.equal(result.ok, false)
  assert.equal(result.fallback, fallback)
  assert(result.reason.length > 0)
  assert.doesNotMatch(result.reason, /fixture-secret|private-data|fixture\.invalid|测试画面|测试语音/)
}

test('生成图片沿用前缀，JSON 请求只使用指定模型和尺寸，响应按文件头识别', async t => {
  let bytes = png
  const calls = stub(t, () => picture(bytes))
  const { signal } = new AbortController()
  for (const [input, mime] of [[png, 'image/png'], [jpeg, 'image/jpeg'], [webp, 'image/webp']] as const) {
    bytes = input
    assert.deepEqual(await run(image, signal), expected(mime, bytes))
  }
  assert.equal(calls.length, 3)
  const { url, init } = calls[0]!
  assert.equal(url, target.baseUrl + '/images/generations')
  assert.equal(init.method, 'POST')
  assert.equal(init.redirect, 'error')
  assert.equal(init.credentials, 'omit')
  assert.equal(init.signal, signal)
  const headers = new Headers(init.headers)
  assert.equal(headers.get('authorization'), 'Bearer ' + target.key)
  assert.equal(headers.get('content-type'), 'application/json')
  assert.deepEqual(JSON.parse(String(init.body)), {
    model: target.model, prompt: '测试画面', size: '1024x1024', response_format: 'b64_json',
  })
})

test('编辑保留多张 JPEG 的顺序与重复项，表单边界交给 fetch，无密钥时不传认证头', async t => {
  const calls = stub(t, () => picture(webp))
  const refs = [jpeg, Buffer.from('ffd8ffee01', 'hex'), jpeg]
  const baseUrl = 'https://fixture.invalid/api/custom'
  const result = await requestMedia({ ...target, key: '', baseUrl }, { ...image, refs }, new AbortController().signal)
  assert.deepEqual(result, expected('image/webp', webp))
  const { url, init } = calls[0]!
  assert.equal(url, baseUrl + '/images/edits')
  assert.equal(new Headers(init.headers).has('authorization'), false)
  assert.equal(new Headers(init.headers).has('content-type'), false)
  const form = init.body
  assert(form instanceof FormData)
  assert.equal(form.get('model'), target.model)
  assert.equal(form.get('prompt'), '测试画面')
  assert.equal(form.get('size'), '1024x1024')
  assert.equal(form.get('response_format'), 'b64_json')
  const files = form.getAll('image[]')
  assert.equal(files.length, refs.length)
  for (const [i, file] of files.entries()) {
    assert(typeof file !== 'string')
    assert.equal(file.type, 'image/jpeg')
    assert.match(file.name, /\.jpg$/)
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), refs[i])
  }
})

test('生成和参考图编辑均只按模型末段识别 GPT Image，完整模型名原样发送', async t => {
  const calls = stub(t, () => picture(png))
  for (const [model, omit] of [
    ['gpt-image-1', true], ['openai/gpt-image-1.5', true], ['gateway/openai/GPT-IMAGE-1-mini', true],
    ['gpt-image', true], ['gpt-image-1/other', false], ['vendor/my-gpt-image-1', false],
    ['vendor/gpt-imagery', false], ['openai/dall-e-3', false],
  ] as const) {
    for (const refs of [[], [jpeg]]) {
      const result = await requestMedia({ ...target, model }, { ...image, refs }, new AbortController().signal)
      assert.deepEqual(result, expected('image/png', png))
      const { url, init: { body } } = calls.at(-1)!
      assert.equal(url, target.baseUrl + (refs.length ? '/images/edits' : '/images/generations'))
      if (refs.length) {
        assert(body instanceof FormData)
        assert.equal(body.get('model'), model)
        assert.equal(body.has('response_format'), !omit, model)
        if (!omit) assert.equal(body.get('response_format'), 'b64_json')
      } else {
        assert(typeof body === 'string')
        const fields = JSON.parse(body)
        assert.equal(fields.model, model)
        assert.equal(Object.hasOwn(fields, 'response_format'), !omit, model)
        if (!omit) assert.equal(fields.response_format, 'b64_json')
      }
    }
  }
})

test('语音请求 MP3，响应可为 ID3、MP3 帧或 WAV，不依赖响应头', async t => {
  let bytes = mp3
  const calls = stub(t, () => new Response(bytes, { headers: { 'content-type': 'text/plain' } }))
  for (const input of [mp3, Buffer.from('fffb9064', 'hex'), Buffer.from('fff34000', 'hex'), wav]) {
    bytes = input
    assert.deepEqual(await run(speak), expected(bytes === wav ? 'audio/wav' : 'audio/mpeg', bytes))
  }
  assert.equal(calls[0]!.url, target.baseUrl + '/audio/speech')
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), {
    model: target.model, input: '测试语音', voice: target.voice, response_format: 'mp3',
  })
})

test('转写使用 asr 和上传文件，正确合并跨分片 UTF-8 字符', async t => {
  const data = Buffer.from(JSON.stringify({ text: '  你好，世界  ' }))
  const calls = stub(t, () => new Response(new ReadableStream({
    start(c) { for (const byte of data) c.enqueue(Uint8Array.of(byte)); c.close() },
  })))
  assert.deepEqual(await run(transcribe), { ok: true, value: '你好，世界' })
  const { url, init } = calls[0]!
  assert.equal(url, target.baseUrl + '/audio/transcriptions')
  const body = init.body
  assert(body instanceof FormData)
  assert.equal(body.get('model'), target.asr)
  const file = body.get('file')
  assert(file instanceof File)
  assert.equal(file.type, 'audio/webm')
  assert.match(file.name, /\.webm$/)
  assert.equal(await file.text(), 'test-audio')
})

test('只接受有效内嵌数据，不下载链接，不回显响应或认证信息', async t => {
  let response: Response
  const calls = stub(t, () => response)
  const cases: [MediaJob, Response][] = [
    [image, Response.json({ data: [{ url: 'https://fixture.invalid/private-data' }] })],
    [image, Response.json({ data: [{ b64_json: png.toString('base64') + '!!!!' }] })],
    [image, picture(Buffer.from('GIF89a'))], [image, picture(Buffer.from('xxxx0000WEBP'))],
    [image, picture(Buffer.from('89504e4700000000', 'hex'))],
    [image, new Response(null, { status: 204 })],
    [speak, new Response('private-data', { headers: { 'content-type': 'audio/mpeg' } })],
    [speak, new Response(webp)], [speak, new Response(Buffer.from('fff15080', 'hex'))],
    [transcribe, new Response('private-data')], [transcribe, Response.json({ text: ' ' })],
    [transcribe, Response.json({ text: 'private-data', error: 'fixture-secret' })],
    [transcribe, Response.json({ text: 'echo ' + target.key })],
  ]
  for (const [job, reply] of cases) { response = reply; rejected(await run(job)) }
  assert.equal(calls.length, cases.length)
  assert(calls.every(c => c.init.redirect === 'error' && c.init.credentials === 'omit'))
})

test('HTTP 仅明确拒绝允许回退，重定向和不确定错误不重试，错误正文被取消', async t => {
  let status = 0, cancelled = 0
  const calls = stub(t, () => new Response(new ReadableStream({ cancel() { cancelled++ } }), {
    status, statusText: 'private-data', headers: { location: 'https://fixture.invalid/private-data' },
  }))
  for (const code of [301, 307, 400, 401, 403, 404, 405, 408, 429, 500, 501, 502, 503, 504]) {
    status = code
    rejected(await run(image), [404, 405, 429, 501, 503].includes(code))
  }
  assert.equal(calls.length, 14)
  assert.equal(cancelled, 14)
})

test('只根据连接阶段的明确系统错误码回退，不能从异常文本或中途断流推断', async t => {
  let error: unknown
  const calls = stub(t, () => { throw error })
  for (const code of ['ECONNREFUSED', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH',
    'ECONNRESET', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT', 'ETIMEDOUT', 'UND_ERR_SOCKET']) {
    error = new TypeError('private-data ' + target.key, { cause: { code } })
    rejected(await run(speak), ['ECONNREFUSED', 'ENETUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH'].includes(code))
  }
  error = new Error('fetch failed ECONNREFUSED fixture-secret')
  rejected(await run(speak))
  for (const name of ['AbortError', 'TimeoutError']) {
    error = Object.assign(new Error('private-data'), { name, code: 'ECONNREFUSED' })
    rejected(await run(speak))
  }
  assert.equal(calls.length, 13)
})

test('已收到响应后即使读取异常带有连接错误码也不回退', async t => {
  stub(t, () => new Response(new ReadableStream({
    start(c) { c.error(Object.assign(new Error('private-data'), { code: 'ECONNREFUSED' })) },
  })))
  rejected(await run(transcribe))
})

test('多地址连接中存在超时或接收状态不明时不回退', async t => {
  let code = 'ENETUNREACH'
  const calls = stub(t, () => {
    const cause = Object.assign(new AggregateError([{ code: 'ECONNREFUSED' }, { code }]), { code: 'ECONNREFUSED' })
    throw new TypeError('fetch failed', { cause })
  })
  rejected(await run(image), true)
  code = 'ETIMEDOUT'
  rejected(await run(image))
  code = 'ECONNRESET'
  rejected(await run(image))
  assert.equal(calls.length, 3)
})

test('取消优先于连接拒绝，未发起、在途和阻塞读流均安全结束', { timeout: 2500 }, async t => {
  let cancelled = false
  const controller = new AbortController()
  const calls = stub(t, () => {
    if (!controller.signal.aborted) {
      controller.abort('private-data')
      throw Object.assign(new Error('private-data'), { code: 'ECONNREFUSED' })
    }
    return new Response(new ReadableStream({ cancel() { cancelled = true } }))
  })
  rejected(await run(transcribe, AbortSignal.abort('private-data')))
  assert.equal(calls.length, 0)
  rejected(await run(image, controller.signal))
  const other = new AbortController()
  const pending = run(speak, other.signal)
  setImmediate(() => other.abort('private-data'))
  rejected(await pending)
  assert.equal(cancelled, true)
})

test('图片限额按解码大小检查，含相同 Base64 长度的超限情况', async t => {
  let size = 10 * MiB
  stub(t, () => { const data = Buffer.alloc(size); png.copy(data); return picture(data) })
  const result = await run(image)
  assert(result.ok && result.value.startsWith('data:image/png;base64,'))
  size++
  rejected(await run(image))
})

test('流式限制图片 JSON、音频和转写，分别覆盖虚报、漏报、提前超限和精确边界', async t => {
  let response: Response
  stub(t, () => response)
  const exact = Buffer.alloc(8 * MiB)
  wav.copy(exact)
  response = new Response(exact)
  const result = await run(speak)
  assert(result.ok && result.value.startsWith('data:audio/wav;base64,'))
  const text = 'a'.repeat(16384 - Buffer.byteLength('{"text":""}'))
  response = Response.json({ text })
  assert.deepEqual(await run(transcribe), { ok: true, value: text })
  for (const [job, size] of [[image, 15 * MiB], [speak, 8 * MiB + 1], [transcribe, 16385]] as const) {
    let cancelled = false
    response = new Response(new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(size - 1)); c.enqueue(Uint8Array.of(1)) },
      cancel() { cancelled = true },
    }), { headers: job.kind === 'speak' ? {} : { 'content-length': '1' } })
    rejected(await run(job))
    assert(cancelled)
  }
  let pulled = false
  response = new Response(new ReadableStream({ pull() { pulled = true } }, { highWaterMark: 0 }),
    { headers: { 'content-length': '99999999' } })
  rejected(await run(image))
  assert.equal(pulled, false)
})
