import { Script } from 'node:vm'
import {
  MAX_CREATIVE_ARTIFACT_BYTES,
  type CreativeArtifactKind,
  type CreativeProject,
} from './creative-plan.ts'

const DEFAULT_BYTES: Readonly<Record<CreativeArtifactKind, number>> = {
  fiction: 12 * 1024,
  essay: 12 * 1024,
  cultivation: 12 * 1024,
  script: 16 * 1024,
  game: 32 * 1024,
}

export function creativeKindOf(project: CreativeProject): CreativeArtifactKind {
  if (project.artifactKind !== undefined) return project.artifactKind
  const format = project.format.trim()
  if (/小游戏|网页游戏|\b(?:html\s*)?game\b/iu.test(format)) return 'game'
  if (/功法|心法|武学设定|秘笈|秘谱|\bcultivation\b/iu.test(format)) return 'cultivation'
  if (/脚本|小程序|\b(?:javascript|js|mjs|node\.js)\b/iu.test(format)) return 'script'
  if (/散文|随笔|随记|札记|笔记|\b(?:essay|notes)\b/iu.test(format)) return 'essay'
  return 'fiction'
}

function byteLimit(kind: CreativeArtifactKind, requested?: number): number {
  return requested !== undefined && Number.isSafeInteger(requested) && requested > 0
    ? Math.min(requested, MAX_CREATIVE_ARTIFACT_BYTES) : DEFAULT_BYTES[kind]
}

export function creativeArtifactByteLimit(project: CreativeProject): number {
  return byteLimit(creativeKindOf(project), project.maxArtifactBytes)
}

const PROMPTS: Readonly<Record<CreativeArtifactKind, string>> = {
  fiction: '只写本轮原创小说正文，接着已有角色、世界和情节，挑一件眼前的冲突往深里写。让人物靠干的事和说的话露馅，别由旁白替他们解释心情；对话像活人说话，别互相念台词或讲大道理。严禁「不是……而是……」「嘴角勾起一抹弧度」「眼底闪过一丝」「空气仿佛凝固」「某种难以言喻的」这类套话，别凑三段排比，章末停在事还没完的地方，别硬拔高收尾。不复述提纲，不照搬现有作品。',
  essay: '写角色自己的原创随笔、札记或观察记录。盯住一个具体切口往里聊——一件东西、一个场面或一件让人琢磨的小反差，带着她自己的脾气和偏见，别写成四平八稳的公文。推测和记实分开说。别用「不是……而是……」「说白了」「归根结底」这类辩证套话，别排比，结尾自然停住，别灌鸡汤。',
  cultivation: '写原创虚构功法设定，用古雅但好懂的笔法交代来历、境界、练法、代价与隐患，把行气路线、器物、招式和反噬写实，别堆空话。名称与术语须原创，忌现代爽文套词和空洞排比，不摘抄现实典籍或现有仙侠作品。保持虚构属性，不写现实可实践的危险指引。',
  script: '输出一份自包含的 JavaScript .mjs 源码，使用内存中的示例数据、纯计算和 console 输出。不得导入模块、访问文件、启动进程、访问网络或动态执行代码。',
  game: '输出完整的单文件 HTML 小游戏，写明操作可在页面中直接游玩。把样式和 JavaScript 都内联，只使用普通 HTML、CSS、画布与事件监听。不得使用联网、跳转、外部资源、动态加载或动态插入 HTML。',
}

export function creativeArtifactPrompt(project: CreativeProject): string {
  const kind = creativeKindOf(project)
  const jsRules = kind === 'script' || kind === 'game'
    ? '请使用直白的 JavaScript。字符串用单引号或双引号，避免转义和反引号。索引用数值或 [+i]，也可以用 .at()、.splice()。'
    : ''
  return [PROMPTS[kind], jsRules, `正文按 UTF-8 不超过 ${creativeArtifactByteLimit(project)} 字节。`].filter(Boolean).join('\n')
}

const BYTE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const REMOTE_RESOURCE = /(?:\b(?:https?|file|wss?|ftp):\s*\/|\bdata:(?:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+[;,]|;base64,|,)|\b(?:javascript|blob):|\/\/[A-Za-z0-9-]+\.|(?:\burl|\bimage-set)\s*\(|@import\b)/iu
const JS_RESTRICTED = new Set([
  'import', 'require', 'module', 'process', 'fs', 'child_process', 'global', 'globalthis', 'this', 'self', 'opener',
  'constructor', '__proto__', 'prototype', 'getprototypeof', 'setprototypeof', 'reflect', 'proxy', 'eval',
  'getownpropertydescriptor', 'getownpropertydescriptors', 'getownpropertynames', 'getownpropertysymbols',
  'defineproperty', 'defineproperties', '__definegetter__', '__definesetter__', '__lookupgetter__', '__lookupsetter__',
  'fetch', 'xmlhttprequest', 'websocket', 'eventsource', 'worker', 'sharedworker', 'serviceworker', 'navigator',
  'location', 'history', 'postmessage', 'caches', 'indexeddb', 'localstorage', 'sessionstorage', 'cookie',
  'opendatabase', 'webtransport', 'rtcpeerconnection', 'sendbeacon', 'request', 'open', 'filereader', 'deno', 'bun', 'webassembly',
  'defaultview', 'contentwindow', 'contentdocument', 'ownerdocument', 'createelementns',
  'createcontextualfragment', 'parsefromstring', 'domparser', 'innerhtml', 'outerhtml', 'insertadjacenthtml',
  'setattribute', 'setattributens', 'write', 'writeln', 'insertrule', 'replacesync',
  'iframe', 'embed', 'href', 'src', 'srcset', 'srcdoc', 'action', 'formaction', 'atob', 'btoa', 'fromcharcode', 'fromcodepoint',
])
const NON_EXPRESSION_WORDS = new Set([
  'return', 'throw', 'yield', 'case', 'void', 'typeof', 'delete', 'in', 'of', 'new', 'let', 'const', 'var',
])
const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}]*$/u
const SAFE_STRING_ESCAPES = /\\[nrtbfv'"`\\$]/gu
const JS_TOKEN = /\/\/[^\n\u2028\u2029]*|\/\*[\s\S]*?\*\/|"(?:\\[^\n]|[^"\\\n])*"|'(?:\\[^\n]|[^'\\\n])*'|[$_\p{ID_Start}][$\p{ID_Continue}]*|\d+(?:\.\d+)?|\?\.|\+\+|--|<=|>=|=>|[^\s]/guy
const TEMPLATE_TEXT = /(?:\\[^\n]|[^\\`$]|\$(?!\{))*/guy
const NUMERIC_LITERAL = /^\d+(?:\.\d+)?$/u
const SAFE_WINDOW_MEMBERS = new Set([
  'addEventListener', 'removeEventListener', 'requestAnimationFrame', 'cancelAnimationFrame',
  'devicePixelRatio', 'innerWidth', 'innerHeight',
])

function javascriptTokens(code: string): { tokens: string[]; positions: number[] } | undefined {
  const positions: number[] = []
  const tokens: string[] = []
  const substitutions: number[] = []
  let cursor = 0
  let template = false
  while (cursor < code.length) {
    if (template) {
      TEMPLATE_TEXT.lastIndex = cursor
      const text = TEMPLATE_TEXT.exec(code)?.[0] ?? ''
      if (text.replace(SAFE_STRING_ESCAPES, '').includes('\\')) return undefined
      cursor += text.length
      if (code[cursor] === '`') {
        tokens.push('`')
        positions.push(cursor)
        cursor++
      } else if (code.startsWith('${', cursor)) {
        tokens.push('${')
        positions.push(cursor)
        substitutions.push(0)
        cursor += 2
      } else {
        return undefined
      }
      template = false
      continue
    }
    if (/\s/u.test(code[cursor] ?? '')) {
      cursor++
      continue
    }
    const start = cursor
    JS_TOKEN.lastIndex = start
    const token = JS_TOKEN.exec(code)?.[0]
    if (token === undefined) return undefined
    cursor += token.length
    if (token.startsWith('//') || token.startsWith('/*')) continue
    if (token.startsWith('"') || token.startsWith("'")) {
      if (token.replace(SAFE_STRING_ESCAPES, '').includes('\\')) return undefined
    } else if (token === '\\') {
      return undefined
    } else if (token === '/') {
      // At an ambiguous slash, fail closed so a regular expression cannot hide structural tokens.
      const previous = tokens.at(-1) ?? ''
      const previousEnd = (positions.at(-1) ?? 0) + previous.length
      if (/[\n\u2028\u2029]/u.test(code.slice(previousEnd, start)) ||
        !(NUMERIC_LITERAL.test(previous) || previous === ']' || previous === '`' ||
        previous.startsWith('"') || previous.startsWith("'") ||
        IDENTIFIER.test(previous) && !NON_EXPRESSION_WORDS.has(previous) &&
        !['else', 'do', 'instanceof', 'await'].includes(previous))) return undefined
    }
    tokens.push(token)
    positions.push(start)
    if (token === '`') template = true
    const depth = substitutions.at(-1)
    if (depth !== undefined && token === '{') substitutions[substitutions.length - 1] = depth + 1
    if (depth !== undefined && token === '}') {
      if (depth === 0) {
        substitutions.pop()
        template = true
      } else {
        substitutions[substitutions.length - 1] = depth - 1
      }
    }
  }
  return template || substitutions.length > 0 ? undefined : { tokens, positions }
}

function memberIndex(tokens: readonly string[], index: number): boolean {
  const previous = tokens[index - 1]
  return previous !== undefined && !NON_EXPRESSION_WORDS.has(previous) &&
    /^(?:[$_\p{ID_Start}\d'"`]|[)\]]|\?\.)/u.test(previous)
}

function numericIndexName(code: string, { tokens, positions }: NonNullable<ReturnType<typeof javascriptTokens>>, name: string): boolean {
  let declaration = false
  for (const [index, token] of tokens.entries()) {
    if (token !== name) continue
    const previous = tokens[index - 1] ?? ''
    const next = tokens[index + 1] ?? ''
    if (['let', 'const', 'var'].includes(previous) && next === '=') {
      const initialValue = tokens[index + 2] ?? ''
      const afterInitializer = tokens[index + 3]
      const valueEnd = (positions[index + 2] ?? 0) + initialValue.length
      const nextStart = positions[index + 3] ?? code.length
      const endsAtLineBreak = afterInitializer !== undefined && IDENTIFIER.test(afterInitializer) &&
        !['in', 'instanceof'].includes(afterInitializer) && /[\n\u2028\u2029]/u.test(code.slice(valueEnd, nextStart))
      if (declaration || !NUMERIC_LITERAL.test(initialValue) ||
        !(afterInitializer === undefined || [';', ',', '}'].includes(afterInitializer) || endsAtLineBreak)) return false
      declaration = true
    } else if (previous === '[' && next === ']' && memberIndex(tokens, index - 1)) {
      continue
    } else if (['++', '--'].includes(previous) || ['++', '--'].includes(next) ||
      ['<', '<=', '>', '>='].includes(next) || previous === '${' && next === '}') {
      continue
    } else {
      return false
    }
  }
  return declaration
}

function diagnoseJavaScript(code: string, allowExports = false): string | undefined {
  if (code.trim() === '') return 'empty: JavaScript 正文为空'
  if (REMOTE_RESOURCE.test(code)) return 'remote-resource: JavaScript 包含外部资源地址'
  for (const match of code.matchAll(/[$_\p{ID_Start}][$\p{ID_Continue}]*/gu)) {
    const name = match[0]
    if (JS_RESTRICTED.has(name.toLowerCase()) ||
      /^(?:Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction)$/u.test(name)) {
      return 'restricted-api: JavaScript 含受限名称 ' + name
    }
  }
  const tokenized = javascriptTokens(code)
  if (tokenized === undefined) return 'javascript-token: JavaScript 字符串、转义或斜杠写法不受支持'
  const { tokens, positions } = tokenized
  const numericNames = new Map<string, boolean>()
  const bracketStarts: number[] = []
  const bracketEnds = new Map<number, number>()
  for (const [index, token] of tokens.entries()) {
    if (token === '[') bracketStarts.push(index)
    if (token === ']') {
      const start = bracketStarts.pop()
      if (start !== undefined) bracketEnds.set(start, index)
    }
  }
  for (const [index, token] of tokens.entries()) {
    if (token === 'window' && (tokens[index + 1] !== '.' || !SAFE_WINDOW_MEMBERS.has(tokens[index + 2] ?? ''))) {
      return 'restricted-api: window 仅允许离线事件和画布相关成员'
    }
    if (token === 'createElement') {
      const tag = tokens[index + 2] ?? ''
      if (tokens[index - 2] !== 'document' || tokens[index - 1] !== '.' || tokens[index + 1] !== '(' ||
        !/^(['"])[a-z][a-z0-9]*\1$/u.test(tag) || !ALLOWED_TAGS.has(tag.slice(1, -1)) ||
        ['html', 'head', 'body', 'meta', 'style', 'script'].includes(tag.slice(1, -1)) ||
        tokens[index + 3] !== ')') return 'restricted-api: createElement 仅允许创建安全的静态标签'
    }
    if (token !== '[') continue
    const next = tokens[index + 1] ?? ''
    if (!memberIndex(tokens, index)) {
      // Computed object keys can be used to recover a forbidden capability through destructuring.
      if (['{', ','].includes(tokens[index - 1] ?? '') && [':', '('].includes(tokens[(bracketEnds.get(index) ?? index) + 1] ?? '')) {
        return 'computed-member: 禁止动态对象属性'
      }
      continue
    }
    if (NUMERIC_LITERAL.test(next) && tokens[index + 2] === ']') continue
    if (next === '+' && IDENTIFIER.test(tokens[index + 2] ?? '') && tokens[index + 3] === ']') continue
    if (IDENTIFIER.test(next) && tokens[index + 2] === ']') {
      if (!numericNames.has(next)) numericNames.set(next, numericIndexName(code, tokenized, next))
      if (numericNames.get(next)) continue
    }
    return 'computed-member: 下标必须为可确认的数值'
  }
  if (!tokens.some((token) => token === '=' || token === '(' || token === '=>')) return 'javascript-content: 未找到可保存的 JavaScript 代码'
  try {
    // Remove supported declaration export prefixes for the classic-script parser.
    // The saved module retains its exports.
    const declarationExports = new Set(['const', 'let', 'var', 'function', 'class'])
    let source = ''
    let start = 0
    let depth = 0
    for (const [index, token] of tokens.entries()) {
      if (['{', '[', '(', '${'].includes(token)) depth++
      if (['}', ']', ')'].includes(token)) depth--
      if (token !== 'export') continue
      const next = tokens[index + 1] ?? ''
      const position = positions[index]!
      const previous = tokens[index - 1]
      if (!allowExports || depth !== 0 ||
        previous !== undefined && previous !== ';' && previous !== '}' &&
          !/[\n\u2028\u2029]/u.test(code.slice(positions[index - 1]! + previous.length, position)) ||
        !declarationExports.has(next) && !(next === 'async' && tokens[index + 2] === 'function')) {
        return 'javascript-export: 仅支持脚本顶层的独立声明导出'
      }
      source += code.slice(start, position)
      start = position + token.length
    }
    source += code.slice(start)
    new Script('"use strict";\n' + source)
    return undefined
  } catch {
    return 'javascript-syntax: JavaScript 语法错误'
  }
}

const CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'; worker-src \'none\'">'
const ALLOWED_TAGS = new Set([
  'html', 'head', 'title', 'meta', 'style', 'body', 'script', 'main', 'section', 'article', 'header', 'footer',
  'aside', 'nav', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'canvas', 'small', 'strong',
  'em', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr', 'td', 'th', 'label', 'input',
  'select', 'option', 'output', 'meter', 'progress', 'details', 'summary', 'br', 'hr',
])
const VOID_TAGS = new Set(['br', 'hr', 'input', 'meta'])
const ALLOWED_ATTRIBUTES = new Set([
  'id', 'class', 'style', 'role', 'title', 'lang', 'dir', 'tabindex', 'type', 'width', 'height', 'value', 'name',
  'disabled', 'checked', 'selected', 'min', 'max', 'step', 'for', 'placeholder', 'hidden', 'rows', 'cols',
  'colspan', 'rowspan', 'open', 'content', 'charset',
])
const HTML_TAG = /<\/?([a-z][a-z0-9-]*)(?:[^"'<>]|"[^"]*"|'[^']*')*>/iy
const HTML_ATTR = /([a-z][a-z0-9-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+)))?/iy

function attributesOf(raw: string, report: (reason: string) => void): Map<string, string> | undefined {
  const values = new Map<string, string>()
  let cursor = 0
  while (cursor < raw.length) {
    const rest = raw.slice(cursor)
    if (rest.trim() === '') break
    const whitespace = /^\s+/u.exec(rest)
    if (whitespace === null) return undefined
    HTML_ATTR.lastIndex = cursor + whitespace[0].length
    const match = HTML_ATTR.exec(raw)
    if (match === null) return undefined
    const key = (match[1] ?? '').toLowerCase()
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    if (values.has(key) || (!ALLOWED_ATTRIBUTES.has(key) && !/^(?:aria|data)-[a-z0-9-]+$/u.test(key))) {
      report('html-attribute: HTML 属性受限或重复（' + key + '）')
      return undefined
    }
    if (REMOTE_RESOURCE.test(value) || (key === 'style' && /[\\&]/u.test(value))) {
      report('html-attribute: HTML 属性值含受限资源或转义（' + key + '）')
      return undefined
    }
    values.set(key, value)
    cursor = HTML_ATTR.lastIndex
  }
  return values
}

function validGameMarkup(source: string, report: (reason: string) => void): string | undefined {
  const doctype = /^<!doctype\s+html\s*>/iu.exec(source)
  if (doctype === null || REMOTE_RESOURCE.test(source)) return undefined
  const stack: string[] = []
  let cursor = doctype[0].length
  let headEnd: number | undefined
  let seenHtml = false
  let seenBody = false
  let hasScript = false
  let hasPolicy = false
  while (cursor < source.length) {
    const next = source.indexOf('<', cursor)
    if (next < 0) break
    if (!stack.includes('body') && stack.at(-1) !== 'title' && source.slice(cursor, next).trim() !== '') return undefined
    if (source.startsWith('<!--', next)) {
      const end = source.indexOf('-->', next + 4)
      if (end < 0 || source.slice(next + 4, end).includes('<')) return undefined
      cursor = end + 3
      continue
    }
    HTML_TAG.lastIndex = next
    const match = HTML_TAG.exec(source)
    if (match === null) return undefined
    const markup = match[0]
    const tag = (match[1] ?? '').toLowerCase()
    cursor = HTML_TAG.lastIndex
    if (!ALLOWED_TAGS.has(tag)) {
      report('html-tag: HTML 含受限标签 ' + tag)
      return undefined
    }
    if (markup.startsWith('</')) {
      if (stack.pop() !== tag || markup.slice(tag.length + 2, -1).trim() !== '') return undefined
      continue
    }
    const enclosing = stack.at(-1)
    if (tag === 'html') {
      if (seenHtml || enclosing !== undefined) return undefined
      seenHtml = true
    } else if (tag === 'head') {
      if (enclosing !== 'html' || headEnd !== undefined || seenBody) return undefined
      headEnd = cursor
    } else if (tag === 'body') {
      if (enclosing !== 'html' || headEnd === undefined || seenBody) return undefined
      seenBody = true
    } else if (enclosing === undefined || enclosing === 'html') {
      return undefined
    }

    if (markup === CSP_META) {
      if (enclosing !== 'head' || hasPolicy || next !== headEnd) return undefined
      hasPolicy = true
      continue
    }
    const attr = attributesOf(markup.slice(tag.length + 1, markup.endsWith('/>') ? -2 : -1), report)
    if (attr === undefined || (markup.endsWith('/>') && !VOID_TAGS.has(tag))) return undefined
    if (tag === 'meta' && (enclosing !== 'head' ||
      !(attr.get('charset')?.toLowerCase() === 'utf-8' && attr.size === 1 || attr.get('name') === 'viewport' &&
        attr.has('content') && attr.size === 2))) return undefined
    if (tag === 'script' || tag === 'style') {
      const types = tag === 'script' ? ['text/javascript', 'module'] : ['text/css']
      if (attr.size > 0 && (attr.size !== 1 || !types.includes(attr.get('type') ?? ''))) return undefined
      const closing = new RegExp(`</${tag}(?=[\\s/>])`, 'ig')
      closing.lastIndex = cursor
      const close = closing.exec(source)
      if (close === null) return undefined
      const end = new RegExp(`^</${tag}\\s*>`, 'i').exec(source.slice(close.index))
      if (end === null) return undefined
      const content = source.slice(cursor, close.index)
      if (tag === 'script') {
        const reason = diagnoseJavaScript(content)
        if (reason !== undefined) {
          report(reason)
          return undefined
        }
        hasScript = true
      } else if (content.includes('\\')) {
        return undefined
      }
      cursor = close.index + end[0].length
    } else if (!VOID_TAGS.has(tag)) {
      stack.push(tag)
    }
  }
  if (!seenHtml || headEnd === undefined || !seenBody || !hasScript || stack.length !== 0 ||
    !/<\/html>\s*$/iu.test(source)) return undefined
  return hasPolicy ? source : source.slice(0, headEnd) + CSP_META + source.slice(headEnd)
}

function unwrapSource(body: string, language: RegExp): string {
  const fenceLine = /^ {0,3}(`{3,})[ \t]*([^`\n]*)$/gmu
  let opening: { length: number; matching: boolean; bodyStart: number } | undefined
  for (const fence of body.matchAll(fenceLine)) {
    const length = fence[1]?.length ?? 0
    const info = fence[2]?.trim() ?? ''
    if (opening === undefined) {
      opening = { length, matching: language.test(info.split(/\s+/u)[0] ?? ''), bodyStart: fence.index + fence[0].length + 1 }
    } else if (length >= opening.length && info === '') {
      if (opening.matching) return body.slice(opening.bodyStart, fence.index).trim()
      opening = undefined
    }
  }
  return body
}

export interface CreativeArtifact {
  readonly body: string
  readonly filename?: string
}

function inspectArtifact(kind: CreativeArtifactKind, body: string, maxBytes?: number): CreativeArtifact | string {
  const limit = byteLimit(kind, maxBytes)
  const tooLarge = 'artifact-size: 产物超过 ' + String(limit) + ' UTF-8 字节'
  const source = body.replace(/^\ufeff/u, '').replace(/\r\n?/gu, '\n').trim()
  if (source === '') return 'empty: 模型未返回正文'
  if (BYTE_CONTROL.test(source)) return 'control-character: 正文含不支持的控制字符'
  if (Buffer.byteLength(source, 'utf8') > limit + 2048) return tooLarge
  if (kind === 'script' || kind === 'game') {
    const code = unwrapSource(source, kind === 'script' ? /^(?:javascript|js|mjs)?$/iu : /^(?:html)?$/iu)
    if (Buffer.byteLength(code, 'utf8') > limit) return tooLarge
    if (kind === 'script') return diagnoseJavaScript(code, true) ?? { body: code, filename: 'draft.mjs' }

    if (REMOTE_RESOURCE.test(code)) return 'remote-resource: HTML 包含外部资源地址'
    let reason = 'html-markup: 需要含内联脚本的完整离线 HTML，且标签与属性须符合限制'
    const html = validGameMarkup(code, (detail) => { reason = detail })
    if (html === undefined) return reason
    return Buffer.byteLength(html, 'utf8') > limit ? tooLarge : { body: html, filename: 'game.html' }
  }
  if (Buffer.byteLength(source, 'utf8') > limit) return tooLarge
  if (/<\s*\/?\s*(?:script|iframe|object|embed|svg|math)\b/iu.test(source)) return 'html-tag: 正文含受限 HTML 标签'
  return { body: source }
}

/** Returns a stable reason code and a user-facing detail when validation fails. */
export function diagnoseCreativeArtifact(kind: CreativeArtifactKind, body: string, maxBytes?: number): string | undefined {
  const result = inspectArtifact(kind, body, maxBytes)
  return typeof result === 'string' ? result : undefined
}

export function validateCreativeArtifact(kind: CreativeArtifactKind, body: string, maxBytes?: number): CreativeArtifact | undefined {
  const result = inspectArtifact(kind, body, maxBytes)
  return typeof result === 'string' ? undefined : result
}
