import type { EmojiPolicy } from '../../contracts/native-sticker.ts'

const SOCIAL_PLATFORMS = new Set(['qq', 'qq-napcat', 'qq-snowluma', 'bilibili', 'wechat'])

// restrained 档：剥离句尾高频 AI 味装饰性 emoji（微笑/爱心/星星/眨眼/挥手/庆贺/抱抱/害羞等），保留功能性手势（👍/👌/🙏）
const RESTRAINED_DECORATIVE_EMOJI =
  /(?:(?:[\u{1F600}-\u{1F644}\u{1F917}\u{1F929}\u{1F92A}\u{1F92D}\u{1F970}\u{1F973}\u{1F979}\u{1F97A}\u{1FAE0}-\u{1FAE4}\u{1FAF6}\u2764\u{1FA77}\u{1F9E1}\u{1F49B}\u{1F49A}\u{1F499}\u{1FA75}\u{1F49C}\u{1F5A4}\u{1FA76}\u{1F90D}\u{1F90E}\u{1F494}\u2763\u{1F495}\u{1F49E}\u{1F493}\u{1F497}\u{1F496}\u{1F498}\u{1F49D}\u{1F49F}\u2728\u{1F31F}\u2B50\u{1F4AB}\u{1F320}\u{1F389}\u{1F38A}\u{1F388}\u{1F381}\u{1F44F}\u{1F64C}\u{1F942}\u{1F37B}\u{1F44B}\u{1FAC2}\u{1F40B}\u{1F433}\u{1F338}\u{1F33A}\u{1F33B}\u{1F337}\u{1F339}\u{1F340}\u{1F308}\u2600\u{1F319}\u{1F525}\u{1F3B5}\u{1F3B6}\u{1F43E}\u263A])(?:\uFE0F|[\u{1F3FB}-\u{1F3FF}])?[ \t]*)+$/u

const STRICT_EMOJI_RE =
  /(?<!\u200D)(?![\u{1F3FB}-\u{1F3FF}])\p{Extended_Pictographic}(?:[\uFE0F\u{1F3FB}-\u{1F3FF}]|\u200D\p{Extended_Pictographic})*/gu

const STRUCTURED_LINE = /^\s*(?:[#>|*~:：]|[-+]\s|\d+[.)、]\s| {4}|\t)/
const CODE_OR_REFERENCE = /[`]|\b\w+:\/\/|(?:^|\s)(?:www\.|[./~]\/|[A-Z]:\\|\\\\)|\/[\w.-]+\b|\b[\w-]+\.[\w.-]*[\w-]\b/iu

/** Lightly edit generated chat prose, leaving quotations and reference text usable. */
export function normalizeSocialReply(
  text: string,
  platform: string,
  options?: { readonly emojiPolicy?: EmojiPolicy }
): string {
  if (!SOCIAL_PLATFORMS.has(platform)) return text
  const emojiPolicy: EmojiPolicy = options?.emojiPolicy ?? 'restrained'
  let fence: string | undefined
  return text.split(/(\r?\n)/).map((line) => {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker !== undefined) {
      if (fence === undefined) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined
      return line
    }
    if (fence !== undefined || STRUCTURED_LINE.test(line) || CODE_OR_REFERENCE.test(line)) return line

    const end = line.trimEnd()
    let unadorned: string
    if (emojiPolicy === 'strict') {
      const leading = /^[ \t]*/.exec(end)?.[0] ?? ''
      const stripped = end.slice(leading.length).replace(STRICT_EMOJI_RE, '').replace(/[ \t]{2,}/g, ' ').trim()
      if (!/\p{L}/u.test(stripped)) return line
      unadorned = leading + stripped
    } else if (emojiPolicy === 'restrained') {
      unadorned = end.replace(RESTRAINED_DECORATIVE_EMOJI, '').trimEnd()
      if (!/\p{L}/u.test(unadorned)) return line
    } else {
      unadorned = end
      if (!/\p{L}/u.test(unadorned)) return line
    }

    const body = unadorned.replace(/(?<=[\p{L}\p{N}）)」』”])(?:。|\.)$/u, '')
    return body + line.slice(end.length)
  }).join('')
}
