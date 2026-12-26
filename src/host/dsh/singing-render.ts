import { execFile } from 'node:child_process'
import { setImmediate } from 'node:timers/promises'

const rate = 24000
const hop = 120 // 5 ms
const maxSamples = rate * 48
const tau = 2 * Math.PI
type Note = { midi: number; beats: number }
type TimedNote = { midi: number; end: number }
type Frame = { level: number; period: number }
type Analysis = { frames: Frame[]; voiced: number[]; floor: number }

function score(notes: readonly Note[], bpm: number) {
  if (!Array.isArray(notes) || !notes.length || notes.length > 48 || !Number.isFinite(bpm) || bpm <= 0) return
  const plan: TimedNote[] = []
  let beats = 0
  let last = 0
  for (const note of notes) {
    if (!note || !Number.isFinite(note.midi) || note.midi < 0 || note.midi > 127 ||
        !Number.isFinite(note.beats) || note.beats <= 0) return
    beats += note.beats
    // 在累计拍点取整，避免三连音等产生累积误差。
    const at = beats * 60 * rate / bpm
    const end = Math.round(at)
    if (!Number.isFinite(at) || at > maxSamples + 1e-6 || end <= last || hz(note.midi) >= rate / 2) return
    plan.push({ midi: note.midi, end })
    last = end
  }
  return plan
}

function hz(midi: number) {
  return 440 * 2 ** ((midi - 69) / 12)
}

function waveData(audio: Buffer) {
  let direct = false, format = false
  let at = 12
  for (let i = 0; i < 512 && at + 8 <= audio.length; i++) {
    const tag = audio.toString('latin1', at, at + 4)
    const size = audio.readUInt32LE(at + 4)
    const begin = at + 8
    if (tag === 'data' && format) {
      const length = size === 0xffffffff ? audio.length - begin : size
      if (!length || length > audio.length - begin) return
      if (direct) {
        if (length % 2 || length > maxSamples * 2) return
        return { pcm: audio.subarray(begin, begin + length) }
      }
      // 管道 WAV 无法回填长度。给解码器已知大小，否则 -xerror 会拒绝末包。
      if (size === 0xffffffff) {
        audio = Buffer.from(audio)
        audio.writeUInt32LE(audio.length - 8, 4)
        audio.writeUInt32LE(length, at + 4)
      }
      return { audio }
    }
    if (tag === 'fmt ') {
      if (size < 16 || begin + size > audio.length) return
      format = true
      direct = audio.readUInt16LE(begin) === 1 && audio.readUInt16LE(begin + 2) === 1 &&
        audio.readUInt32LE(begin + 4) === rate && audio.readUInt16LE(begin + 14) === 16
    }
    at = begin + size + (size & 1)
  }
}

async function decode(audio: Buffer, signal: AbortSignal): Promise<Buffer | undefined> {
  const wav = audio.toString('latin1', 0, 4) === 'RIFF' && audio.toString('latin1', 8, 12) === 'WAVE'
  const mp3 = audio.toString('latin1', 0, 3) === 'ID3' || (audio[0] === 255 && (audio[1]! & 0xe6) === 0xe2)
  if (!wav && !mp3) return
  if (wav) {
    const source = waveData(audio)
    if (!source || source.pcm) return source?.pcm
    audio = source.audio
  }
  return new Promise(resolve => {
    const child = execFile('ffmpeg', [
      '-nostdin', '-v', 'quiet', '-xerror', '-protocol_whitelist', 'pipe', '-f', wav ? 'wav' : 'mp3',
      '-threads', '1', '-i', 'pipe:0', '-map', '0:a:0', '-ac', '1', '-ar', String(rate),
      '-threads', '1', '-c:a', 'pcm_s16le', '-f', 's16le', 'pipe:1',
    ], {
      encoding: 'buffer', windowsHide: true, timeout: 8000, killSignal: 'SIGKILL', signal,
      maxBuffer: maxSamples * 2, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot },
    }, (error, pcm) => resolve(error || signal.aborted ? undefined : pcm))
    child.stdin?.on('error', () => {}).end(audio)
  })
}

// 定期把控制权还给宿主，使外部取消和超时在 DSP 循环中同样生效。
async function checkpoint(signal: AbortSignal) {
  await setImmediate()
  signal.throwIfAborted()
}

function parabola(a: number, b: number, c: number) {
  return b > (a + c) / 2 ? 0.5 * (a - c) / (a + c - 2 * b) : 0
}

// 在 6 kHz 上比较中心对称的两段信号。选择接近最高相关度的首个峰，减少倍周期误判。
function pitch(x: Float32Array, center: number, corr: Float32Array) {
  let best = 0
  for (let lag = 9; lag <= 96; lag++) {
    let aa = 0, bb = 0, ab = 0
    const start = center - 66 - (lag >> 1)
    for (let j = start; j < start + 132; j++) {
      const a = x[j]!, b = x[j + lag]!
      aa += a * a
      bb += b * b
      ab += a * b
    }
    corr[lag] = 2 * ab / (aa + bb + 1e-12)
    if (corr[lag]! > best) best = corr[lag]!
  }
  for (let i = 10; i < 96; i++) {
    const a = corr[i - 1]!, b = corr[i]!, c = corr[i + 1]!
    if (b >= Math.max(0.58, 0.91 * best) && b >= a && b > c) return 4 * (i + parabola(a, b, c))
  }
  return 0
}

async function analyse(pcm: Buffer, signal: AbortSignal) {
  const samples = new Float32Array(pcm.length / 2)
  const frames: Frame[] = []
  const pad = 120
  const low = new Float32Array(Math.ceil(samples.length / 4) + pad * 2)
  let peak = 0, dc = 0
  for (let start = 0; start + hop <= samples.length; start += hop) {
    if (start % (hop * 512) === 0) await checkpoint(signal)
    let energy = 0
    for (let j = start; j < start + hop; j++) {
      const sample = pcm.readInt16LE(2 * j) / 32768
      dc += 0.006 * (sample - dc)
      const v = sample - dc
      samples[j] = v
      energy += v * v
      const index = pad + (j >> 2)
      low[index] = low[index]! + v * 0.25
    }
    const level = Math.sqrt(energy / hop)
    peak = Math.max(peak, level)
    frames.push({ level, period: 0 })
  }

  const floor = Math.max(0.0004, peak * 0.015)
  const corr = new Float32Array(97)
  const raw = new Float32Array(frames.length)
  for (let i = 0; i < frames.length; i++) {
    if (i % 48 === 0) await checkpoint(signal)
    if (frames[i]!.level > floor) raw[i] = pitch(low, pad + (i + 0.5) * hop / 4, corr)
  }
  const voiced: number[] = []
  for (let i = 0; i < frames.length; i++) {
    const a = raw[i - 1] ?? 0, b = raw[i]!, c = raw[i + 1] ?? 0
    const median = Math.max(Math.min(a, b), Math.min(b, c), Math.min(a, c))
    if (median && frames[i]!.level > floor) {
      frames[i]!.period = median
      voiced.push(i)
    }
  }
  return { samples, frames, voiced, floor }
}

// 按有效发声时长做全局分字。静音不占字数，清辅音、能量谷和音高突变提供边界证据。
// 原声是朗读，不能用谱中某个长音的拍数去瓜分原声。
async function boundaries({ frames, voiced }: Analysis, count: number, signal: AbortSignal) {
  const n = voiced.length
  if (n < count * 3) return
  if (count === 1) return [0, n]
  const mean = n / count
  const cuts = [0], rewards = [0]
  const stride = Math.ceil(mean / 24)
  for (let i = 1; i < n; i += stride) {
    let best = -1, cut = i
    for (let j = i; j < Math.min(i + stride, n); j++) {
      const a = voiced[j - 1]!, b = voiced[j]!
      let left = 0, right = 0
      for (let k = 1; k <= 14; k++) {
        left = Math.max(left, frames[a - k]?.level ?? 0)
        right = Math.max(right, frames[b + k]?.level ?? 0)
      }
      const valley = (frames[a]!.level + frames[b]!.level) / (2 * Math.min(left, right) + 1e-9)
      const jump = Math.abs(Math.log2(frames[a]!.period / frames[b]!.period))
      const reward = Math.min(3, (b - a - 1) * 0.65) + 2 * Math.max(0, 0.82 - valley) + Math.min(0.55, jump)
      if (reward > best) { best = reward; cut = j }
    }
    cuts.push(cut)
    rewards.push(best)
  }
  cuts.push(n)
  rewards.push(0)
  const back: Int32Array[] = []
  let cost = new Float64Array(cuts.length).fill(Infinity)
  cost[0] = 0
  for (let step = 1; step <= count; step++) {
    if (step % 3 === 0) await checkpoint(signal)
    const next = new Float64Array(cuts.length).fill(Infinity)
    const prev = new Int32Array(cuts.length)
    for (let j = step; j < cuts.length; j++) {
      for (let k = j - 1; k >= step - 1; k--) {
        const width = cuts[j]! - cuts[k]!
        if (width > mean * 5) break
        if (width < 3) continue
        const value = cost[k]! + (width / mean - 1) ** 2 - rewards[j]!
        if (value < next[j]!) { next[j] = value; prev[j] = k }
      }
    }
    back.push(prev)
    cost = next
  }
  let index = cuts.length - 1
  if (!Number.isFinite(cost[index])) return
  const result = [n]
  for (let i = count - 1; i >= 0; i--) {
    index = back[i]![index]!
    result.unshift(cuts[index]!)
  }
  return result
}

// 以局部周期为预测，再在邻域内寻找和上一周波相位一致的位置。
// 按波形对齐可避免变调或重复使用同一段元音时出现相消、拍频。
function advance(x: Float32Array, at: number, period: number, scores: Float32Array) {
  let best = -Infinity, delta = Math.round(period)
  const half = Math.floor(period / 2)
  const lo = Math.round(period * 0.88), hi = Math.round(period * 1.12)
  for (let d = lo; d <= hi; d++) {
    let diff = 0, energy = 1e-9
    for (let j = at - half; j <= at + half; j += 3) {
      const a = x[j] ?? 0, b = x[j + d] ?? 0
      diff += (a - b) ** 2
      energy += a * a + b * b
    }
    const similarity = 1 - diff / energy - 2 * (d / period - 1) ** 2
    scores[d - lo] = similarity
    if (similarity > best) { best = similarity; delta = d }
  }
  // 周期通常不是整数个样本，逐周期取整会累积相位漂移。
  const i = delta - lo
  return delta + (delta > lo && delta < hi ? parabola(scores[i - 1]!, scores[i]!, scores[i + 1]!) : 0)
}

// 周期同步重叠相加 (TD-PSOLA)。用 Hann 窗投影出原声基波的幅度和相位。
// 它单独按目标周期重叠，防止大幅移调时基波被窗函数抵消。剩余波形保留原采样间距，
// 共振峰不会像整段重采样那样随音符一起移动。
function grain(x: Float32Array, at: number, period: number) {
  const half = Math.ceil(period)
  const base = Math.floor(at), frac = at - base
  const residual = new Float32Array(2 * half + 1)
  let cosine = 0, sine = 0
  for (let i = 1 - half; i < half; i++) {
    const phase = tau * i / period
    const c = Math.cos(phase)
    const sample = (x[base + i] ?? 0) * (1 - frac) + (x[base + i + 1] ?? 0) * frac
    residual[i + half] = sample
    const value = sample * (1 + Math.cos(phase / 2)) / period
    cosine += value * c
    sine += value * Math.sin(phase)
  }
  for (let i = 1 - half; i < half; i++) {
    const phase = tau * i / period
    const c = Math.cos(phase)
    const rest = residual[i + half]! - cosine * c - sine * Math.sin(phase)
    residual[i + half] = rest * (1 + Math.cos(phase / 2)) / 2
  }
  return { residual, half, period, cosine, sine }
}

function overlap(out: Float32Array, at: number, step: number, g: ReturnType<typeof grain>) {
  const center = Math.floor(at)
  const frac = at - center
  const gain = Math.sqrt(Math.min(1.6, step / g.period))
  const radius = Math.ceil(Math.max(step, g.half))
  for (let i = Math.max(0, center - radius); i < Math.min(out.length, center + radius + 1); i++) {
    const j = i - center + g.half
    let v = 0
    if (j > 0 && j < g.residual.length) {
      v = (g.residual[j]! * (1 - frac) + g.residual[j - 1]! * frac) * gain
    }
    if (Math.abs(i - at) < step) {
      const phase = tau * (i - at) / step
      const c = Math.cos(phase)
      v += (g.cosine * c + g.sine * Math.sin(phase)) * (1 + Math.cos(phase / 2)) / 2
    }
    out[i] = out[i]! + v
  }
}

function smooth(t: number) {
  const u = Math.min(1, Math.max(0, t))
  return u * u * (3 - 2 * u)
}

async function singNote(
  input: Awaited<ReturnType<typeof analyse>>, from: number, to: number, out: Float32Array,
  midi: number, previous: number | undefined, signal: AbortSignal,
) {
  const { samples, frames, voiced, floor } = input
  const first = voiced[from]!, last = voiced[to - 1]!
  const start = first * hop, end = (last + 1) * hop
  // 向前找到声母，跳过字间长停顿。咝声、爆破音以及句尾气声维持原速。
  let onset = first, release = last + 1
  for (let i = first - 1; i > (voiced[from - 1] ?? -1) && i >= first - 36; i--) {
    if (frames[i]!.level > floor * 0.6) onset = i
    if (onset - i > 5) break
  }
  if (to === voiced.length) {
    while (release < frames.length && release <= last + 20 && frames[release]!.level > floor) release++
  }
  const lead = Math.min(start - onset * hop, Math.floor(out.length * 0.34))
  const tail = Math.min(release * hop - end, Math.floor(out.length * 0.18))
  const vowel = out.subarray(lead, out.length - tail)
  const duration = vowel.length
  const span = (to - from) * hop
  const edge = Math.min(960, span * 0.2, duration * 0.2)
  const glide = previous === undefined ? -0.28 : Math.min(2, Math.max(-2, previous - midi))
  const scores = new Float32Array(128)
  let mark = start, frame = from, cycles = 0, advances = 0
  let cached: ReturnType<typeof grain> | undefined
  for (let t = 0; t < duration; ) {
    if (++cycles % 128 === 0) await checkpoint(signal)
    // 保留韵母两端过渡，中间稳定区承担延音。只在有效发声帧上推进。
    const pos = t < edge ? t : duration - t < edge ? span - (duration - t)
      : edge + (t - edge) * (span - 2 * edge) / (duration - 2 * edge)
    const source = voiced[from + Math.floor(pos / hop)]! * hop + pos % hop
    while (mark + frames[voiced[frame]!]!.period / 2 < source) {
      const period = frames[voiced[frame]!]!.period
      const next = mark + advance(samples, Math.round(mark), period, scores)
      if (next >= end) break
      mark = next
      while (frame < to - 1 && voiced[frame + 1]! * hop <= mark) frame++
      cached = undefined
      if (++advances % 128 === 0) await checkpoint(signal)
    }
    cached ??= grain(samples, mark, frames[voiced[frame]!]!.period)
    const seconds = t / rate
    const slide = glide * (1 - smooth(t / Math.min(1080, duration * 0.23)))
    const vibrato = 0.16 * smooth((seconds - 0.14) / 0.22) * Math.sin(tau * 5.2 * seconds)
    const step = rate / hz(midi + slide + vibrato)
    overlap(vowel, t, step, cached)
    t += step
  }

  const fade = Math.min(96, Math.floor(duration / 2))
  for (let i = 0; i < fade; i++) {
    const a = smooth(i / fade)
    vowel[i] = a * vowel[i]! + (lead ? (1 - a) * samples[start + i]! : 0)
    const j = duration - 1 - i
    vowel[j] = a * vowel[j]! + (tail ? (1 - a) * samples[end - 1 - i]! : 0)
  }
  for (let i = 0; i < lead; i++) out[i] = samples[start - lead + i]! * smooth(i / 36)
  for (let i = 0; i < tail; i++) out[out.length - tail + i] = samples[end + i]! * smooth((tail - 1 - i) / 36)
}

async function wave(out: Float32Array, signal: AbortSignal) {
  let peak = 0
  for (let i = 0; i < out.length; i++) {
    if (i % 131072 === 0) await checkpoint(signal)
    peak = Math.max(peak, Math.abs(out[i]!))
  }
  if (!Number.isFinite(peak) || peak < 1e-5) return
  const gain = 32767 * Math.min(1.25, 0.96 / peak)
  const wav = Buffer.alloc(44 + out.length * 2)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(rate, 24)
  wav.writeUInt32LE(rate * 2, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 0; i < out.length; i++) {
    if (i % 65536 === 0) await checkpoint(signal)
    wav.writeInt16LE(Math.round(out[i]! * gain), 44 + 2 * i)
  }
  return wav
}

/** 单行朗读转清唱。只在内存中处理，无法解码、发声不足、超限或取消时返回 undefined。 */
export async function renderSinging(
  audio: Buffer, notes: readonly Note[], bpm: number, signal: AbortSignal,
): Promise<Buffer | undefined> {
  if (signal.aborted || !Buffer.isBuffer(audio) || audio.length < 12 || audio.length > 12 * 1024 * 1024) return
  const plan = score(notes, bpm)
  if (!plan) return
  const stop = AbortSignal.any([signal, AbortSignal.timeout(15000)])
  try {
    const pcm = await decode(audio, stop)
    if (!pcm?.length || stop.aborted) return
    const input = await analyse(pcm, stop)
    const cuts = await boundaries(input, plan.length, stop)
    if (!cuts) return
    const out = new Float32Array(plan[plan.length - 1]!.end)
    let start = 0
    for (let i = 0; i < plan.length; i++) {
      await checkpoint(stop)
      const { midi, end } = plan[i]!
      await singNote(input, cuts[i]!, cuts[i + 1]!, out.subarray(start, end), midi, plan[i - 1]?.midi, stop)
      start = end
    }
    return await wave(out, stop)
  } catch (error) {
    if (!stop.aborted) throw error
  }
}
