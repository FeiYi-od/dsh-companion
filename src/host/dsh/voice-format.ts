import { execFile } from 'node:child_process'
import { Worker } from 'node:worker_threads'

type VoiceInput = { mime: string; audio: Buffer }
const maxBytes = 8 * 1024 * 1024
const headerBytes = 44
const pcmRate = 16000
const pcmBytesPerFrame = pcmRate * 2 / 50 // 单声道 s16le，每帧 20 ms
const maxFrames = Math.floor((maxBytes - headerBytes) / pcmBytesPerFrame)
const timeoutMs = 8000

function has(bytes: Buffer, signature: string, at = 0): boolean {
  // latin1 保留高位，不能把类似 ASCII 的任意二进制误判为文件头。
  return bytes.toString('latin1', at, at + signature.length) === signature
}

function mp3(bytes: Buffer): boolean {
  let at = 0
  if (has(bytes, 'ID3')) {
    // 跳过 ID3v2 标签，再验 Layer III 帧。独立标签、AAC 的 ADTS 同步字都不能当 MP3。
    if (bytes.length < 10 || bytes[3]! < 2 || bytes[3]! > 4) return false
    let size = 0
    for (let i = 6; i < 10; i++) {
      if (bytes[i]! > 127) return false
      size = size * 128 + bytes[i]!
    }
    at = 10 + size + (bytes[3] === 4 && (bytes[5]! & 16) ? 10 : 0)
  }
  if (at + 4 >= bytes.length || bytes[at] !== 0xff) return false
  const flags = bytes[at + 1]!
  const rate = bytes[at + 2]!
  return (flags & 0xe6) === 0xe2 && (flags & 0x18) !== 0x08 && (rate & 0x0c) !== 0x0c && rate < 0xf0
}

function wave(bytes: Buffer): boolean {
  if (!has(bytes, 'RIFF') || !has(bytes, 'WAVE', 8)) return false
  // fmt / data 之间可能有 LIST、JUNK 等块。管道输出允许用 0xffffffff 占位。
  let format = false
  let at = 12
  for (let chunks = 0; at + 8 <= bytes.length && chunks < 512; chunks++) {
    const size = bytes.readUInt32LE(at + 4)
    if (has(bytes, 'data', at)) {
      const available = bytes.length - at - 8
      return format && available > 0 && size > 0 && (size <= available || size === 0xffffffff)
    }
    if (has(bytes, 'fmt ', at)) {
      if (size < 16 || at + 8 + size > bytes.length || !bytes.readUInt16LE(at + 10) || !bytes.readUInt32LE(at + 12)) return false
      format = true
    }
    at += 8 + size + (size & 1)
  }
  return false
}

function directMime(bytes: Buffer): string | undefined {
  if (mp3(bytes)) return 'audio/mpeg'
  if (wave(bytes)) return 'audio/wav'
  if (has(bytes, 'OggS') && bytes[4] === 0 && bytes[26]) {
    const packet = 27 + bytes[26]
    if (packet + bytes[27]! <= bytes.length &&
      ['OpusHead', '\x01vorbis', 'Speex   ', '\x7fFLAC', 'fLaC'].some(tag => has(bytes, tag, packet))) return 'audio/ogg'
  }
  // ftyp 也用于 HEIF/AVIF；EBML 也用于普通 Matroska。只接受对应的容器标记。
  if (has(bytes, 'ftyp', 4)) {
    const size = bytes.readUInt32BE(0)
    const brand = bytes.toString('latin1', 8, 12)
    if (size >= 16 && size < bytes.length && /^(?:M4[ABP] |mp4[12]|iso[m2-9]|dash|3g[p2]\w)$/u.test(brand)) return 'audio/mp4'
  }
  if (has(bytes, '\x1a\x45\xdf\xa3') && bytes.subarray(4, 4096).includes('\x42\x82\x84webm', 'latin1')) return 'audio/webm'
}

// RFC 4867 单通道存储格式。表中为各模式含帧头的字节数，预先拒绝截断、保留模式及过长录音。
const amrNB = [13, 14, 16, 18, 20, 21, 27, 32, 6]
const amrWB = [18, 24, 33, 37, 41, 47, 51, 59, 61, 6]
function amrFrames(bytes: Buffer): number {
  const wide = has(bytes, '#!AMR-WB\n')
  if (!wide && !has(bytes, '#!AMR\n')) return 0
  const sizes = wide ? amrWB : amrNB
  let frames = 0
  for (let at = wide ? 9 : 6; at < bytes.length;) {
    const tag = bytes[at]!
    const size = sizes[(tag >> 3) & 15]
    if ((tag & 0x83) || !size || at + size > bytes.length || ++frames > maxFrames) return 0
    at += size
  }
  return frames
}

// 不保留原录音的附带信息。自行写入已知长度的 WAV 头，避免把不可回填的流式占位长度交给 ASR。
function wavFromPcm(pcm: Buffer): VoiceInput {
  const header = Buffer.alloc(headerBytes)
  header.write('RIFF', 0)
  header.writeUInt32LE(pcm.length + 36, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(pcmRate, 24)
  header.writeUInt32LE(pcmRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return { mime: 'audio/wav', audio: Buffer.concat([header, pcm]) }
}

function decodeAmr(bytes: Buffer, frames: number, signal?: AbortSignal): Promise<VoiceInput | undefined> {
  const expected = frames * pcmBytesPerFrame
  return new Promise(resolve => {
    // 固定解复用器、协议和管道。禁止文件名、网络地址、外部命令参数及 FFREPORT 等环境变量进入解码器。
    const child = execFile('ffmpeg', [
      '-nostdin', '-v', 'quiet', '-xerror', '-protocol_whitelist', 'pipe', '-f', 'amr',
      '-threads', '1', '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', String(pcmRate),
      '-threads', '1', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ], {
      windowsHide: true, encoding: 'buffer', timeout: timeoutMs, signal, killSignal: 'SIGKILL', maxBuffer: expected,
      env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }, (error, pcm) => {
      resolve(error || signal?.aborted || pcm.length !== expected ? undefined : wavFromPcm(pcm))
    })
    // 解码器缺失、提前退出或取消时，管道可能先于进程回执报 EPIPE。
    child.stdin?.on('error', () => {}).end(bytes)
  })
}

// silk-wasm 3.7.1 的解码器会预取两个包，并在读取下一个长度后判定结束。
// 先逐包检查，再统一补腾讯前缀和结束标记。只传独占的音频字节，避免传出 Buffer 池中的其他数据。
function silkPackets(bytes: Buffer) {
  // QQ 普通录音和 AI 语音分别使用 02 和 03，标准 SILK 没有前缀。
  const prefix = bytes[0] === 2 || bytes[0] === 3 ? 1 : 0
  if (!has(bytes, '#!SILK_V3', prefix)) return
  let at = prefix + 9
  let packets = 0
  while (at < bytes.length) {
    if (at + 2 > bytes.length) return
    const len = bytes.readUInt16LE(at)
    if (len === 0xffff && at + 2 === bytes.length) break
    if (!len || len > 1024 || at + 2 + len > bytes.length || ++packets > maxFrames) return
    at += 2 + len
  }
  if (packets < 2) return
  const input = new Uint8Array(at - prefix + 3)
  input[0] = 2
  input.set(bytes.subarray(prefix, at), 1)
  input.fill(255, input.length - 2)
  return { input, packets }
}

// WASM 的同步计算无法由 Promise.race 中断。在独立线程解码，退出时连同 WASM 内存一起释放。
// 本地测试使用开发依赖，发行包随宿主入口放置原版 index.mjs（改名）和同目录的 silk.wasm。
const silkWorker = new URL('data:text/javascript,' + encodeURIComponent(`
  import { parentPort, workerData } from 'node:worker_threads'
  const { entry, input, rate, limit } = workerData
  const { decode } = await import(entry)
  const { data } = await decode(input, rate)
  if (!(data instanceof Uint8Array) || !data.length || data.length > limit) throw Error('invalid PCM')
  parentPort.postMessage(data, [data.buffer])
`))

async function decodeSilk(source: NonNullable<ReturnType<typeof silkPackets>>, signal?: AbortSignal): Promise<VoiceInput | undefined> {
  const { input, packets } = source
  const entry = import.meta.url.endsWith('.ts')
    ? new URL('./index.mjs', import.meta.resolve('silk-wasm'))
    : new URL('./silk-codec.mjs', import.meta.url)
  const limit = Math.min(maxBytes - headerBytes, packets * 5 * pcmBytesPerFrame)
  const worker = new Worker(silkWorker, {
    workerData: { entry: entry.href, input, rate: pcmRate, limit }, transferList: [input.buffer],
    execArgv: [], env: {}, stdout: true, stderr: true,
    resourceLimits: { maxOldGenerationSizeMb: 48, maxYoungGenerationSizeMb: 8 },
  })
  worker.stdout.resume()
  worker.stderr.resume()
  const deadline = AbortSignal.timeout(timeoutMs)
  const cancelled = signal ? AbortSignal.any([signal, deadline]) : deadline
  let pcm: Uint8Array | undefined
  try {
    pcm = await new Promise<Uint8Array | undefined>(resolve => {
      const stop = () => resolve(undefined)
      worker.once('message', resolve)
      worker.once('error', stop)
      worker.once('exit', stop)
      cancelled.addEventListener('abort', stop, { once: true })
      worker.once('exit', () => cancelled.removeEventListener('abort', stop))
      if (cancelled.aborted) stop()
    })
  } finally {
    await worker.terminate()
  }
  if (cancelled.aborted || !(pcm instanceof Uint8Array) || pcm.length < packets * pcmBytesPerFrame ||
      pcm.length > limit || pcm.length % pcmBytesPerFrame !== 0) return
  return wavFromPcm(Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength))
}

/** 只处理内存中的语音。未知格式、损坏、超限、取消或本地解码器不可用时不提交给 ASR。 */
export async function prepareVoiceInput(bytes: Buffer, signal?: AbortSignal): Promise<VoiceInput | undefined> {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > maxBytes || signal?.aborted) return
  const mime = directMime(bytes)
  if (mime) return { mime, audio: bytes }
  const frames = amrFrames(bytes)
  if (frames) return decodeAmr(bytes, frames, signal).catch(() => undefined)
  const silk = silkPackets(bytes)
  if (silk) return decodeSilk(silk, signal).catch(() => undefined)
}
