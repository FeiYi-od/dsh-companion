import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { test } from 'node:test'
import { encode } from 'silk-wasm'
import { prepareVoiceInput } from '../../src/host/dsh/voice-format.ts'

const limit = 8 * 1024 * 1024
const binary = (s: string) => Buffer.from(s, 'latin1')
const mp3 = Buffer.concat([Buffer.from('fffb9064', 'hex'), Buffer.alloc(413)])
const wav = Buffer.from('524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000', 'hex')
const opus = Buffer.concat([binary('OggS\0\x02'), Buffer.alloc(20), binary('\x01\x13OpusHead\x01\x01'), Buffer.alloc(9)])
const webm = Buffer.from('1a45dfa39f4286810142f7810142f2810442f381084282847765626d428781024285810218538067ff', 'hex')
const mp4 = binary('\0\0\0\x18ftypM4A \0\0\0\0isommp42\0\0\0\x08moov')

// 由本地 FFmpeg 编码的 330 Hz 正弦波，每条包含一个 20 ms 帧，不依赖编码器或用户录音。
const narrow = Buffer.from('IyFBTVIKPAQBt0gce8fIzND65CVHYMAACTIC4A5YAAUZEaXg+9A=', 'base64')
const wide = Buffer.from('IyFBTVItV0IKRPfGkjKWiziSiv8iQs3QlPD02asiCLAQeKlsABQhJhel/7bLKU7PaEeDyU2oviDnb5uyvJT1BIyhuv9z0A==', 'base64')

async function silk() {
  const pcm = Buffer.alloc(12 * 640)
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i * 2 * Math.PI * 440 / 16000)), i * 2)
  return Buffer.from((await encode(pcm, 16000)).data)
}

function expectWav(result: Awaited<ReturnType<typeof prepareVoiceInput>>, frames: number) {
  assert.equal(result?.mime, 'audio/wav')
  const audio = result?.audio
  assert.ok(audio)
  assert.equal(audio.length, 44 + frames * 640)
  assert.equal(audio.toString('latin1', 0, 4), 'RIFF')
  assert.equal(audio.readUInt32LE(4), audio.length - 8)
  assert.equal(audio.toString('latin1', 8, 16), 'WAVEfmt ')
  assert.equal(audio.readUInt16LE(20), 1)
  assert.equal(audio.readUInt16LE(22), 1)
  assert.equal(audio.readUInt32LE(24), 16000)
  assert.equal(audio.readUInt32LE(28), 32000)
  assert.equal(audio.readUInt16LE(34), 16)
  assert.equal(audio.toString('latin1', 36, 40), 'data')
  assert.equal(audio.readUInt32LE(40), audio.length - 44)
  return audio
}

test('五种 ASR 容器按文件头直通，保留原始 Buffer 和子视图边界', async () => {
  const tagged = Buffer.concat([binary('ID3\x04\0\0\0\0\0\x03abc'), mp3])
  for (const [input, mime] of [
    [mp3, 'audio/mpeg'], [tagged, 'audio/mpeg'], [wav, 'audio/wav'],
    [opus, 'audio/ogg'], [mp4, 'audio/mp4'], [webm, 'audio/webm'],
  ] as const) {
    const slice = Buffer.concat([Buffer.alloc(3), input, Buffer.alloc(7)]).subarray(3, 3 + input.length)
    const result = await prepareVoiceInput(slice)
    assert.equal(result?.mime, mime)
    assert.equal(result?.audio, slice)
    assert.deepEqual(slice, input)
  }
})

test('8 MiB 为含头上限，超出一字节、空输入或预先取消均不提交', async () => {
  const bytes = Buffer.alloc(limit + 1)
  mp3.copy(bytes)
  assert.equal((await prepareVoiceInput(bytes.subarray(0, limit)))?.mime, 'audio/mpeg')
  assert.equal(await prepareVoiceInput(bytes), undefined)
  assert.equal(await prepareVoiceInput(Buffer.alloc(0)), undefined)
  assert.equal(await prepareVoiceInput(wav, AbortSignal.abort()), undefined)
})

test('拒绝路径、网址、图像、空壳文件、损坏标签及相邻容器', async () => {
  for (const input of [
    binary('file:///fixture.mp3'), binary('https://fixture.invalid/audio.wav'), binary('RIFF0000WEBPVP8 '),
    binary('ID3\x04\0\0\0\0\0\0'), binary('ID3\x04\0\0\x80\0\0\0'), binary('\xff\xf1\x50\x80\0\0\0'),
    binary('RIFF0000WAVE'), wav.subarray(0, -1), binary('OggS'), opus.subarray(0, -1),
    binary('\0\0\0\x18ftypavif\0\0\0\0avifmif1\0\0\0\x08meta'),
    Buffer.from('1a45dfa38b4282886d6174726f736b61', 'hex'), binary('\xd2IFF0000WAVE'),
  ]) assert.equal(await prepareVoiceInput(input), undefined)
})

test('SILK 实际编解码，支持 QQ 02 前缀、标准头和可选结束标记，样本保持隔离', async () => {
  const encoded = await silk()
  const original = Buffer.from(encoded)
  assert.equal(encoded[0], 2)
  const pcm = expectWav(await prepareVoiceInput(encoded), 12)
  assert.ok(pcm.subarray(44).some(byte => byte !== 0))
  for (const variant of [encoded.subarray(1), Buffer.concat([encoded.subarray(1), binary('\xff\xff')])]) {
    assert.deepEqual(expectWav(await prepareVoiceInput(variant), 12), pcm)
  }
  assert.deepEqual(encoded, original)
  assert.equal((await prepareVoiceInput(pcm))?.audio, pcm)
})

test('QQ 03 前缀语音与 02 逐字节解码一致，保留原输入并拒绝未知前缀', async () => {
  const encoded = await silk()
  const ai = Buffer.concat([Buffer.of(3), encoded.subarray(1)])
  const original = Buffer.from(ai)
  const expected = expectWav(await prepareVoiceInput(encoded), 12)
  assert.deepEqual(expectWav(await prepareVoiceInput(ai), 12), expected)
  assert.deepEqual(ai, original)
  assert.equal(await prepareVoiceInput(Buffer.concat([Buffer.of(4), encoded.subarray(1)])), undefined)
  assert.equal(await prepareVoiceInput(binary('\x03#!SILK_V3')), undefined)
})

test('SILK 和 AMR 拒绝截断帧、非法帧及解码后必然超过上限的录音', async () => {
  const encoded = await silk()
  const head = encoded.subarray(0, 10)
  const first = encoded.subarray(10, 12 + encoded.readUInt16LE(10))
  const oversized = Buffer.concat([head, ...Array(13108).fill(first)])
  for (const input of [
    head, Buffer.concat([head, first]), encoded.subarray(0, -1), Buffer.concat([encoded, binary('\0')]),
    Buffer.concat([encoded, binary('\0\0')]), Buffer.concat([encoded, binary('\xff\xff\x01')]),
    Buffer.concat([head, binary('\x01\x04'), Buffer.alloc(1025), first]), oversized,
    narrow.subarray(0, -1), wide.subarray(0, -1), binary('#!AMR\n'), binary('#!AMR-WB\n\x64'),
    Buffer.concat([narrow.subarray(0, 6), ...Array(13108).fill(narrow.subarray(6))]),
  ]) assert.equal(await prepareVoiceInput(input), undefined)
})

test('SILK 与 AMR 取消后不返回部分结果，后续解码正常', async () => {
  const encoded = await silk()
  for (const bytes of [encoded, narrow]) {
    const controller = new AbortController()
    const pending = prepareVoiceInput(bytes, controller.signal)
    controller.abort()
    assert.equal(await pending, undefined)
  }
  expectWav(await prepareVoiceInput(encoded), 12)
})

test('SILK 超时时停止解码线程', async t => {
  const encoded = await silk()
  t.mock.method(AbortSignal, 'timeout', () => AbortSignal.abort())
  assert.equal(await prepareVoiceInput(encoded), undefined)
})

test('本机 FFmpeg 解码 AMR-NB / WB，输出带准确长度的 PCM WAV', async t => {
  const probe = spawnSync('ffmpeg', ['-nostdin', '-v', 'error', '-decoders'], {
    windowsHide: true, encoding: 'utf8', timeout: 4000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
  })
  if (probe.status !== 0 || !probe.stdout.includes('amrnb') || !probe.stdout.includes('amrwb')) {
    t.skip('当前环境未提供完整的 FFmpeg AMR 解码能力')
    return
  }
  for (const input of [narrow, wide]) {
    const audio = expectWav(await prepareVoiceInput(input), 1)
    assert.equal((await prepareVoiceInput(audio))?.audio, audio)
  }
})
