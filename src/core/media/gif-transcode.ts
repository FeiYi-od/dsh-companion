/**
 * 表情包 webm → gif 转码（2026-11-10）。
 *
 * ## 为什么需要转码
 *
 * 实测（SnowLuma 2.4.0）：
 *
 * ```text
 * video 段 + webm  →  media-stage 写入 EACCES（协议端 bug）
 * image 段 + webm  →  highway upload error_code=921（QQ 服务器拒绝）
 * image 段 + gif   →  ✅ 成功（message_id 返回）
 * ```
 *
 * 结论：**QQ 的图片通道只认 jpg/png/gif**，webm 走不通。所以表情包要发出去，
 * 必须先转成 gif。
 *
 * ## 为什么用 ffmpeg 而不是纯 JS
 *
 * 纯 JS 的 webm 解码（`webm-wasm` 之类）要额外依赖，而且质量不如 ffmpeg。
 * SnowLuma 容器里自带 ffmpeg（`/usr/bin/ffmpeg`），宿主上一般也有。
 * 找不到 ffmpeg 时**如实返回失败**，不假装转成功。
 *
 * ## 缓存
 *
 * 转好的 gif 存 `<mediaRoot>/cache/stickers/<id>.gif`。
 * 100 段动画全转约 50 MB，但只转用到的 —— 第一次发某段时转，之后直接读缓存。
 * 缓存键包含参数（fps/宽度），改参数会重新转。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

/** 转码参数。 */
export interface GifOptions {
  /** 帧率，默认 12。 */
  readonly fps?: number
  /** 宽度（高度按比例），默认 320。 */
  readonly width?: number
}

/** 转码结果。 */
export interface GifResult {
  readonly ok: boolean
  /** 转好的 gif 绝对路径（`ok: true` 时一定有）。 */
  readonly path?: string
  readonly bytes?: number
  /** 是否来自缓存（`true` 表示没重新转）。 */
  readonly cached?: boolean
  readonly reason?: string
}

/** 默认参数：12 fps / 320 宽 —— 约 500 KB，QQ 发送流畅。 */
export const DEFAULT_GIF_OPTIONS: Required<GifOptions> = { fps: 12, width: 320 }

/**
 * 把 webm 转成 gif（带缓存）。
 *
 * 失败语义：**不抛**。找不到 ffmpeg、源文件不存在、转码超时都返回 `{ ok: false, reason }`。
 */
export async function webmToGif(
  input: {
    readonly webmPath: string
    readonly stickerId: string
    readonly cacheDir: string
    readonly options?: GifOptions
    readonly timeoutMs?: number
  },
): Promise<GifResult> {
  const fps = input.options?.fps ?? DEFAULT_GIF_OPTIONS.fps
  const width = input.options?.width ?? DEFAULT_GIF_OPTIONS.width

  if (!existsSync(input.webmPath)) {
    return { ok: false, reason: `源文件不存在：${input.webmPath}` }
  }

  /*
   * 缓存文件名含参数：改 fps/宽度会得到不同文件。
   * 用 `-` 分隔而不是路径分隔符，避免在不同平台上产生子目录。
   */
  const cacheName = `${input.stickerId}-${String(fps)}fps-${String(width)}w.gif`
  const cachePath = path.join(input.cacheDir, cacheName)

  if (existsSync(cachePath)) {
    try {
      const bytes = statSync(cachePath).size
      if (bytes > 0) return { ok: true, path: cachePath, bytes, cached: true }
    } catch {
      /* 读不到就当没缓存，继续转 */
    }
  }

  try {
    mkdirSync(input.cacheDir, { recursive: true })
  } catch {
    return { ok: false, reason: `建不了缓存目录：${input.cacheDir}` }
  }

  /*
   * 滤镜说明：
   *   fps=12                降帧（webm 常见 30fps，gif 30fps 体积爆炸）
   *   scale=320:-1          宽度 320，高度按比例（-1 保持宽高比）
   *   flags=lanczos         缩放算法，比默认 bilinear 清晰
   *   split[a][b]...        标准的两遍调色板法：先算调色板再应用，颜色比单遍准得多
   */
  const filter =
    `fps=${String(fps)},scale=${String(width)}:-1:flags=lanczos,split[a][b];` +
    `[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`

  try {
    await execFileAsync(
      'ffmpeg',
      ['-y', '-loglevel', 'error', '-i', input.webmPath, '-vf', filter, '-loop', '0', cachePath],
      { timeout: input.timeoutMs ?? 60_000 },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    /* ffmpeg 不存在时给出可操作的提示，而不是一句 ENOENT */
    if (message.includes('ENOENT')) {
      return { ok: false, reason: '找不到 ffmpeg —— 转码需要它（apt install ffmpeg 或 brew install ffmpeg）' }
    }
    return { ok: false, reason: `转码失败：${message.slice(0, 200)}` }
  }

  if (!existsSync(cachePath)) {
    return { ok: false, reason: 'ffmpeg 跑完了但没产出文件' }
  }
  try {
    const bytes = statSync(cachePath).size
    if (bytes === 0) return { ok: false, reason: '转出来的 gif 是空的' }
    return { ok: true, path: cachePath, bytes }
  } catch (error) {
    return { ok: false, reason: `读不了转码结果：${String((error as Error)?.message ?? error)}` }
  }
}

/** ffmpeg 在不在（用于启动时提前告知，而不是等第一次发表情才失败）。 */
export async function hasFfmpeg(): Promise<boolean> {
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 5000 })
    return true
  } catch {
    return false
  }
}
