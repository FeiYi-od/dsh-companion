import {inputAudio} from './voice-audio.ts'

const rate = 24_000
const durationError = '声线录音需为 3～15 秒，请剪辑或重新录制。'
const decodeError = '无法解码这段音频，请检查文件或改用 WAV 格式。'

// 小体积的压缩音频也可能很长。先检查容器时长，给编码延迟留余量，最终以解码帧数为准。
function checkDuration(blob: Blob, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const probe = document.createElement('audio')
    const url = URL.createObjectURL(blob)
    const timer = setTimeout(() => finish(decodeError), 10_000)
    const abort = () => finish('已取消转换。')
    function finish(error?: string) {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      probe.onloadedmetadata = probe.onseeked = probe.onerror = null
      probe.removeAttribute('src')
      probe.load()
      URL.revokeObjectURL(url)
      if (error) reject(new Error(error))
      else resolve()
    }
    function check() {
      if (!Number.isFinite(probe.duration)) finish(decodeError)
      else finish(probe.duration > 16 ? durationError : undefined)
    }
    probe.preload = 'metadata'
    probe.onloadedmetadata = () => {
      // MediaRecorder 生成的 WebM 有时没有时长字段，定位到末尾后再读。
      if (probe.duration === Infinity) {
        probe.onseeked = check
        probe.currentTime = 16
      } else check()
    }
    probe.onerror = () => finish(decodeError)
    signal.addEventListener('abort', abort, {once: true})
    probe.src = url
  })
}

function monoWav(buffer: AudioBuffer) {
  const channels = Array.from({length: buffer.numberOfChannels}, (_, i) => buffer.getChannelData(i))
  const size = buffer.length * 2
  const view = new DataView(new ArrayBuffer(44 + size))
  function tag(offset: number, name: string) {
    for (let i = 0; i < name.length; i++) view.setUint8(offset + i, name.charCodeAt(i))
  }
  tag(0, 'RIFF')
  view.setUint32(4, 36 + size, true)
  tag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, size, true)
  // 和声线库 clipSeconds 一致，混成单声道后至少要有 10 ms 的非静音采样。
  let audible = 0
  for (let i = 0; i < buffer.length; i++) {
    let sum = 0
    for (const channel of channels) sum += channel[i]!
    const pcm = Number.isFinite(sum) ? Math.round(sum * 32768 / channels.length) : 0
    if (Math.abs(pcm) > 32) audible++
    view.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, pcm)), true)
  }
  if (audible < 240) throw new Error('录音几乎没有声音，请检查音量后重新录制。')
  return new Blob([view.buffer], {type: 'audio/wav'})
}

export async function preparePersonalVoice(blob: Blob, signal: AbortSignal, filename?: string) {
  signal.throwIfAborted()
  const audio = inputAudio(blob, filename)
  if (typeof OfflineAudioContext === 'undefined') throw new Error('当前浏览器不支持本地音频转换。')
  await checkDuration(audio, signal)
  signal.throwIfAborted()
  let buffer: AudioBuffer
  try {
    const bytes = await audio.arrayBuffer()
    signal.throwIfAborted()
    // decodeAudioData 按上下文的采样率重采样，不打开扬声器或麦克风。
    buffer = await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes)
  } catch {
    signal.throwIfAborted()
    throw new Error(decodeError)
  }
  // Web Audio 的解码不能中途停止，取消后丢弃迟到的结果。
  signal.throwIfAborted()
  if (buffer.sampleRate !== rate || !buffer.numberOfChannels || !buffer.length) throw new Error(decodeError)
  if (buffer.length < 3 * rate || buffer.length > 15 * rate) throw new Error(durationError)
  return {audio: monoWav(buffer), seconds: buffer.length / rate}
}
