// 全程用 24 kHz 的采样帧定位。片段为干声时间轴上的半开区间 [start, end)。
export const mixRate = 24_000
export const maxSeconds = 300
const maxBytes = 48 * 1024 * 1024
const maxFrames = mixRate * maxSeconds
const durationError = '单轨最长 5 分钟，请先剪短音频。'
const decodeError = '无法读取这段音频，请检查文件或改用 WAV 格式。'

export type Clip = {start: number; end: number}
export type MixSettings = {
  vocal: number
  backing: number
  offsetMs: number
  reverb: number
  fadeIn: number
  fadeOut: number
}

// 先查元数据，避免直接把小体积的长录音完整解码到内存。每次只处理一个文件。
function checkDuration(blob: Blob, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const player = document.createElement('audio')
    const url = URL.createObjectURL(blob)
    const timeout = setTimeout(() => finish(decodeError), 12_000)
    const abort = () => finish('已取消读取。')
    function finish(message?: string) {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      player.onloadedmetadata = player.onerror = null
      player.removeAttribute('src')
      player.load()
      URL.revokeObjectURL(url)
      if (message) reject(new Error(message))
      else resolve()
    }
    player.preload = 'metadata'
    player.onloadedmetadata = () => {
      const seconds = player.duration
      if (!Number.isFinite(seconds) || seconds <= 0) finish('无法确认音频时长，请先转为 WAV 格式。')
      else finish(seconds > maxSeconds ? durationError : undefined)
    }
    player.onerror = () => finish(decodeError)
    signal.addEventListener('abort', abort, {once: true})
    player.src = url
  })
}

export async function decodeTrack(blob: Blob, signal: AbortSignal): Promise<AudioBuffer> {
  signal.throwIfAborted()
  if (!(blob instanceof Blob) || !blob.size) throw new Error('音频为空，请重新选择。')
  if (blob.size > maxBytes) throw new Error('单轨不能超过 48 MiB，请先剪短音频。')
  if (typeof OfflineAudioContext === 'undefined') throw new Error('此浏览器不支持本地音频混合。')
  await checkDuration(blob, signal)
  const bytes = await blob.arrayBuffer()
  signal.throwIfAborted()
  const context = new OfflineAudioContext(1, 1, mixRate)
  const audio = await context.decodeAudioData(bytes).catch(() => { throw new Error(decodeError) })
  signal.throwIfAborted()
  if (!audio.length) throw new Error(decodeError)
  if (audio.length > maxFrames) throw new Error(durationError)
  if (audio.numberOfChannels > 8) throw new Error('音轨声道过多，请先转为单声道或立体声。')

  const mono = audio.numberOfChannels === 1 ? audio : context.createBuffer(1, audio.length, mixRate)
  const out = mono.getChannelData(0)
  for (let ch = 0; ch < audio.numberOfChannels; ch++) {
    const data = audio.getChannelData(ch)
    for (let i = 0; i < data.length; i++) {
      const sample = Number.isFinite(data[i]) ? Math.max(-1, Math.min(1, data[i]!)) : 0
      out[i] = audio === mono ? sample : out[i]! + sample / audio.numberOfChannels
    }
  }
  return mono
}

function wav(samples: Float32Array, gain = 1) {
  const bytes = samples.length * 2
  const view = new DataView(new ArrayBuffer(44 + bytes))
  function tag(at: number, name: string) {
    for (let i = 0; i < name.length; i++) view.setUint8(at + i, name.charCodeAt(i))
  }
  tag(0, 'RIFF')
  view.setUint32(4, 36 + bytes, true)
  tag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, mixRate, true)
  view.setUint32(28, mixRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, bytes, true)
  for (let i = 0; i < samples.length; i++) {
    const value = samples[i]! * gain
    const sample = Math.round(value * (value < 0 ? 32768 : 32767))
    view.setInt16(44 + i * 2, Math.min(32767, Math.max(-32768, sample)), true)
  }
  return new Blob([view.buffer], {type: 'audio/wav'})
}

export function dryVocal(audio: AudioBuffer, {start, end}: Clip) {
  return wav(audio.getChannelData(0).subarray(start, end))
}

// 固定的短房间脉冲响应。留出 18 ms 直达声，反射随时间衰减，重复生成音色一致。
function room(context: OfflineAudioContext) {
  const reverb = context.createConvolver()
  const impulse = context.createBuffer(1, mixRate, mixRate)
  const data = impulse.getChannelData(0)
  let seed = 17
  for (let i = Math.round(0.018 * mixRate); i < data.length; i++) {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    data[i] = (seed / 2147483648 - 1) * Math.exp(-7 * i / mixRate)
  }
  reverb.buffer = impulse
  return reverb
}

export async function renderMix(
  vocal: AudioBuffer, backing: AudioBuffer | null, clip: Clip, settings: MixSettings,
  vocalStart = 0,
) {
  const frames = clip.end - clip.start
  if (!Number.isInteger(frames) || frames <= 0 || frames > maxFrames) throw new Error('请检查片段起止时间。')
  const context = new OfflineAudioContext(1, frames, mixRate)
  // 两轨独立求交。正偏移在片头补静音，负偏移跳过伴奏开头，变声不改变时间轴。
  function add(audio: AudioBuffer, start: number, volume: number) {
    const from = Math.max(0, clip.start - start)
    const when = Math.max(0, start - clip.start)
    if (from >= audio.length || when >= frames || volume === 0) return
    const source = context.createBufferSource()
    const gain = context.createGain()
    source.buffer = audio
    gain.gain.value = volume / 100
    source.connect(gain).connect(context.destination)
    source.start(when / mixRate, from / mixRate)
    return gain
  }

  const voice = add(vocal, vocalStart, settings.vocal)
  if (voice && settings.reverb) {
    const wet = context.createGain()
    wet.gain.value = settings.reverb / 100
    voice.connect(room(context)).connect(wet).connect(context.destination)
  }
  if (backing) add(backing, Math.round(settings.offsetMs * mixRate / 1000), settings.backing)

  const mixed = await context.startRendering()
  const samples = mixed.getChannelData(0)
  const rise = Math.round(settings.fadeIn * mixRate)
  const fall = Math.round(settings.fadeOut * mixRate)
  let peak = 0
  for (let i = 0; i < frames; i++) {
    const envelope = Math.min(1, rise ? i / rise : 1, fall ? (frames - 1 - i) / fall : 1)
    const value = samples[i]! * envelope
    samples[i] = value
    peak = Math.max(peak, Math.abs(value))
  }
  // 整段等比例衰减，只限制过高的峰值，保留音量比例和动态。
  return wav(samples, peak > 0.94 ? 0.94 / peak : 1)
}
