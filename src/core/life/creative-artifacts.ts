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
  script: 32 * 1024,
  game: 64 * 1024,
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
  const bytes = requested !== undefined && Number.isSafeInteger(requested) && requested > 0 ? requested : DEFAULT_BYTES[kind]
  return Math.min(bytes, MAX_CREATIVE_ARTIFACT_BYTES)
}

/** Keep the plan reader's historical defaults. New drafts and their validation use the larger generation limits. */
export function creativeArtifactByteLimit(project: CreativeProject, use: 'plan' | 'generation' = 'plan'): number {
  const kind = creativeKindOf(project)
  if (use === 'plan' && project.maxArtifactBytes === undefined) {
    if (kind === 'script') return 16 * 1024
    if (kind === 'game') return 32 * 1024
  }
  return byteLimit(kind, project.maxArtifactBytes)
}

const PROMPTS: Readonly<Record<CreativeArtifactKind, string>> = {
  fiction: '只写本轮原创小说正文，接着已有角色、世界和情节，挑一件眼前的冲突往深里写。让人物靠干的事和说的话露馅，别由旁白替他们解释心情；对话像活人说话，别互相念台词或讲大道理。严禁「不是……而是……」「嘴角勾起一抹弧度」「眼底闪过一丝」「空气仿佛凝固」「某种难以言喻的」这类套话，别凑三段排比，章末停在事还没完的地方，别硬拔高收尾。不复述提纲，不照搬现有作品。',
  essay: '写角色自己的原创随笔、札记或观察记录。盯住一个具体切口往里聊——一件东西、一个场面或一件让人琢磨的小反差，带着她自己的脾气和偏见，别写成四平八稳的公文。推测和记实分开说。别用「不是……而是……」「说白了」「归根结底」这类辩证套话，别排比，结尾自然停住，别灌鸡汤。',
  cultivation: '写原创虚构功法设定，用古雅但好懂的笔法交代来历、境界、练法、代价与隐患，把行气路线、器物、招式和反噬写实，别堆空话。名称与术语须原创，忌现代爽文套词和空洞排比，不摘抄现实典籍或现有仙侠作品。保持虚构属性，不写现实可实践的危险指引。',
  script: '输出一份自包含的 JavaScript .mjs 源码，使用内存中的示例数据、纯计算和 console 输出。不得导入模块、访问文件、启动进程、访问网络或动态执行代码。小程序在独立 Worker 内运行，不能使用 window 或 document。可导出函数，请在顶层调用示例并用 console.log 展示结果。',
  game: '输出完整的单文件 HTML 小游戏，写明操作可在页面中直接游玩。把样式和 JavaScript 都内联，只使用普通 HTML、CSS、画布与事件监听。不得使用联网、跳转、外部资源、动态加载或动态插入 HTML。',
}

export function creativeArtifactPrompt(project: CreativeProject): string {
  const kind = creativeKindOf(project)
  const jsRules = kind === 'script' || kind === 'game'
    ? '请使用直白的 JavaScript。先做完整可运行的小版本，优先一个明确玩法或工具功能，避免堆叠功能导致结尾截断。数据只保存在内存中。使用普通函数、简单字符串、静态字段和数组方法，尽量避免动态下标、复杂转义、嵌套模板和正则。变量和属性不要命名为 action、location、self、src、constructor。不要读写浏览器存储、访问全局对象的动态属性、修改原型或执行字符串。'
      + (kind === 'game' ? '用 textContent 更新文字，用 addEventListener 绑定事件，不要写入 HTML、设置资源地址或跳转页面。' : '')
    : ''
  return [PROMPTS[kind], jsRules, `正文按 UTF-8 不超过 ${creativeArtifactByteLimit(project, 'generation')} 字节。`].filter(Boolean).join('\n')
}

const BYTE_CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u
const REMOTE_RESOURCE = /(?:\b(?:https?|file|wss?|ftp):\s*\/|\bdata:(?:[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+[;,]|;base64,|,)|\b(?:javascript|blob):|\/\/[A-Za-z0-9-]+\.|(?:\burl|\bimage-set)\s*\(|@import\b)/iu
const JS_RESTRICTED = new Set([
  'import', 'require', 'module', 'process', 'fs', 'child_process', 'global', 'globalthis', 'this', 'self', 'opener',
  'constructor', '__proto__', 'prototype', 'getprototypeof', 'setprototypeof', 'reflect', 'proxy', 'eval',
  'getownpropertydescriptor', 'getownpropertydescriptors', 'getownpropertynames', 'getownpropertysymbols',
  'defineproperty', 'defineproperties', '__definegetter__', '__definesetter__', '__lookupgetter__', '__lookupsetter__',
  'fetch', 'xmlhttprequest', 'websocket', 'eventsource', 'worker', 'sharedworker', 'serviceworker', 'navigator',
  'importscripts', 'broadcastchannel', 'websocketstream',
  'postmessage', 'caches', 'indexeddb', 'localstorage', 'sessionstorage', 'cookie',
  'opendatabase', 'webtransport', 'rtcpeerconnection', 'sendbeacon', 'filereader', 'deno', 'bun', 'webassembly',
  'defaultview', 'contentwindow', 'contentdocument', 'ownerdocument', 'createelementns',
  'createcontextualfragment', 'parsefromstring', 'domparser', 'innerhtml', 'outerhtml', 'insertadjacenthtml',
  'setattribute', 'setattributens', 'insertrule', 'replacesync', 'sethtmlunsafe', 'execcommand',
  'iframe', 'embed', 'srcdoc', 'atob', 'btoa', 'fromcharcode', 'fromcodepoint', 'pushstate', 'replacestate',
])
const SAFE_WINDOW_MEMBERS = new Set([
  'addEventListener', 'removeEventListener', 'requestAnimationFrame', 'cancelAnimationFrame',
  'devicePixelRatio', 'innerWidth', 'innerHeight',
  'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'matchMedia',
])
const SAFE_DOCUMENT_MEMBERS = new Set([
  'getElementById', 'querySelector', 'querySelectorAll', 'getElementsByTagName', 'getElementsByClassName',
  'body', 'head', 'title', 'documentElement', 'activeElement', 'addEventListener', 'removeEventListener',
  'readyState', 'createElement', 'createTextNode', 'createDocumentFragment', 'hidden', 'visibilityState',
  'fonts', 'hasFocus',
])
const RESOURCE_PROPERTIES = new Set(['src', 'href', 'srcset', 'action', 'formaction'])
const HOST_GLOBALS = new Set(['open', 'location', 'history', 'top', 'parent', 'frames'])
const EXPRESSION_PREFIX = new Set([
  'return', 'throw', 'yield', 'case', 'void', 'typeof', 'delete', 'in', 'new', 'instanceof', 'else', 'do', 'await',
  'const', 'let', 'var',
])
const IDENTIFIER = /^[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*$/u
const TOKEN = /[$_\p{ID_Start}][$\u200c\u200d\p{ID_Continue}]*|(?:0[xob][\da-f_]+|[\d_]+(?:\.[\d_]*)?(?:e[+-]?[\d_]+)?)n?|\?\.|\+\+|--|=>|={2,3}|!==?|[<>]=|(?:\?\?|&&|\|\||\*\*|[-+*/%&^|])=|[^\s]/iuy
const ASSIGNMENT = /^(?:=|(?:\?\?|&&|\|\||\*\*|[-+*/%&^|])=|\+\+|--)$/u
const isDot = (token?: string) => token === '.' || token === '?.'

function canEndExpression(tokens: readonly string[], end: number): boolean {
  const last = tokens[end] ?? ''
  return /^[\d"'`]/u.test(last) || [')', ']', '}', '++', '--'].includes(last) || last.startsWith('/') && last.length > 1 && last !== '/=' ||
    IDENTIFIER.test(last) && (!EXPRESSION_PREFIX.has(last) || isDot(tokens[end - 1]))
}

// The strict Script parser checks the pattern and flags. Only scan its boundaries here.
function regexpEnd(code: string, start: number): number | undefined {
  let inClass = false
  for (let i = start + 1; i < code.length; i++) {
    const c = code[i]!
    if (/[\n\r\u2028\u2029]/u.test(c)) return undefined
    if (c === '\\') i++
    else if (c === '[') inClass = true
    else if (c === ']') inClass = false
    else if (c === '/' && !inClass) {
      while (/[a-z]/iu.test(code[i + 1] ?? '')) i++
      return i + 1
    }
  }
  return undefined
}

// Normalize escapes for property checks only. Never evaluate the model's text.
function literalValue(raw: string): string | undefined {
  let valid = true
  const text = raw.replace(/\\(u\{[\da-f]+\}|u[\da-f]{4}|x[\da-f]{2}|[\s\S])/giu, (_, escape: string) => {
    if (escape.startsWith('u') || escape.startsWith('x')) {
      const point = Number.parseInt(escape.slice(1).replace(/[{}]/gu, ''), 16)
      // Preserve the existing rejection of Unicode-obfuscated ASCII identifiers.
      if (!Number.isInteger(point) || point > 0x10ffff || escape.startsWith('u') && point < 128) {
        valid = false
        return ''
      }
      return String.fromCodePoint(point)
    }
    if (/[\n\r\u2028\u2029]/u.test(escape)) return ''
    return /[nrtbfv0]/u.test(escape) ? '\\' + escape : escape
  })
  return valid ? text : undefined
}

function javascriptTokens(code: string): { tokens: string[]; positions: number[] } | undefined {
  const positions: number[] = []
  const tokens: string[] = []
  const substitutions: number[] = []
  const controlParens: boolean[] = []
  let afterControl = false
  let cursor = 0
  while (cursor < code.length) {
    const start = cursor
    const c = code[cursor]!
    if (/\s/u.test(c)) {
      cursor++
      continue
    }
    if (code.startsWith('//', cursor)) {
      while (cursor < code.length && !/[\n\r\u2028\u2029]/u.test(code[cursor]!)) cursor++
      continue
    }
    if (code.startsWith('/*', cursor)) {
      const end = code.indexOf('*/', cursor + 2)
      if (end < 0) return undefined
      cursor = end + 2
      continue
    }

    const resumeTemplate = c === '}' && substitutions.at(-1) === 0
    let token: string
    if (c === '"' || c === "'" || c === '`' || resumeTemplate) {
      const quote = resumeTemplate ? '`' : c
      if (resumeTemplate) {
        substitutions.pop()
        tokens.push('}')
        positions.push(start)
      }
      cursor++
      while (cursor < code.length && code[cursor] !== quote && !(quote === '`' && code.startsWith('${', cursor))) {
        if (code[cursor] === '\\') cursor++
        cursor++
      }
      if (cursor >= code.length) return undefined
      const value = literalValue(code.slice(start + 1, cursor))
      if (value === undefined) return undefined
      token = '"' + value + '"'
      if (code[cursor] === '$') {
        tokens.push(token)
        positions.push(start)
        token = '${'
        substitutions.push(0)
        cursor += 2
      } else {
        cursor++
      }
    } else if (c === '/' && (afterControl || !canEndExpression(tokens, tokens.length - 1))) {
      const end = regexpEnd(code, cursor)
      if (end === undefined) return undefined
      token = code.slice(cursor, end)
      cursor = end
    } else {
      TOKEN.lastIndex = cursor
      const match = TOKEN.exec(code)
      if (match === null || c === '\\') return undefined
      token = match[0]
      cursor = TOKEN.lastIndex
      const depth = substitutions.at(-1)
      if (depth !== undefined && (c === '{' || c === '}')) substitutions[substitutions.length - 1] = depth + (c === '{' ? 1 : -1)
    }
    if (token === '(') controlParens.push(!isDot(tokens.at(-2)) && /^(?:if|while|for|with)$/u.test(tokens.at(-1) ?? ''))
    afterControl = token === ')' && controlParens.pop() === true
    tokens.push(token)
    positions.push(start)
  }
  return substitutions.length === 0 ? { tokens, positions } : undefined
}

function restricted(name: string): boolean {
  return JS_RESTRICTED.has(name.toLowerCase()) ||
    /^(?:Function|AsyncFunction|GeneratorFunction|AsyncGeneratorFunction)$/u.test(name)
}

function stringValue(token?: string): string | undefined {
  return token?.startsWith('"') ? token.slice(1, -1) : undefined
}

function diagnoseJavaScript(code: string, allowExports = false): string | undefined {
  if (code.trim() === '') return 'empty: JavaScript 正文为空'
  if (REMOTE_RESOURCE.test(code)) return 'remote-resource: JavaScript 包含外部资源地址'
  const tokenized = javascriptTokens(code)
  if (tokenized === undefined) return 'javascript-token: JavaScript 含不完整的字面量或受限转义'
  const { tokens, positions } = tokenized
  const bracketStarts: number[] = []
  const bracketEnds = new Map<number, number>()
  const arrayEnds = new Set<number>()
  const arrays = new Set<string>()
  for (const [index, token] of tokens.entries()) {
    if (token === '[') bracketStarts.push(index)
    if (token === ']') {
      const start = bracketStarts.pop()
      if (start === undefined) continue
      bracketEnds.set(start, index)
      if (!canEndExpression(tokens, start - 1) && tokens[start - 1] !== '?.') {
        arrayEnds.add(index)
        if (tokens[start - 1] === '=' && tokens[index + 1] !== '[') arrays.add(tokens[start - 2] ?? '')
      }
    }
  }

  const hostBindings: Set<string>[] = [new Set()]
  const strings = new Map<string, string>()
  for (const [index, token] of tokens.entries()) {
    const prev = tokens[index - 1]
    const next = tokens[index + 1] ?? ''
    if (token === '{' || token === '${') hostBindings.push(new Set())
    if (token === '}' && hostBindings.length > 1) hostBindings.pop()
    const member = isDot(prev)
    const declaration = prev === 'const' || prev === 'let' || prev === 'var'
    const literal = stringValue(token)
    if (literal !== undefined && REMOTE_RESOURCE.test(literal)) return 'remote-resource: JavaScript 包含外部资源地址'
    if (restricted(token) || literal !== undefined && next === ':' && restricted(literal)) {
      return 'restricted-api: JavaScript 含受限名称 ' + token
    }
    if (token === 'window' || token === 'document') {
      const allowed = token === 'window' ? SAFE_WINDOW_MEMBERS : SAFE_DOCUMENT_MEMBERS
      if (!isDot(next) || !allowed.has(tokens[index + 2] ?? '') || ASSIGNMENT.test(tokens[index + 3] ?? '')) {
        return 'restricted-api: ' + token + ' 仅允许直接访问离线成员'
      }
    }
    if (HOST_GLOBALS.has(token) && !member) {
      if (declaration) hostBindings.at(-1)!.add(token)
      const field = next === ':' && (prev === '{' || prev === ',')
      if (!field && !hostBindings.some((names) => names.has(token))) {
        return 'restricted-api: 禁止访问宿主全局 ' + token
      }
    }
    if (member && RESOURCE_PROPERTIES.has(token.toLowerCase()) && ASSIGNMENT.test(next)) {
      return 'restricted-api: 禁止写入资源或导航属性 ' + token
    }
    if (token === 'createElement') {
      const tag = stringValue(tokens[index + 2]) ?? ''
      if (tokens[index - 2] !== 'document' || !member || next !== '(' ||
        !ALLOWED_TAGS.has(tag) || ['html', 'head', 'body', 'meta', 'style', 'script'].includes(tag) ||
        tokens[index + 3] !== ')') return 'restricted-api: createElement 仅允许创建安全的静态标签'
    }
    if (declaration && next === '=') {
      const value = stringValue(tokens[index + 2])
      if (value !== undefined) strings.set(token, value)
    }
    if ((token === 'setTimeout' || token === 'setInterval') &&
      (next !== '(' || stringValue(tokens[index + 2]) !== undefined || strings.has(tokens[index + 2] ?? ''))) {
      return 'restricted-api: 定时器必须使用函数'
    }

    if (token !== '[') continue
    const end = bracketEnds.get(index)
    if (end === undefined) continue // Script reports unbalanced brackets.
    if (arrayEnds.has(end)) {
      // Computed destructuring keys can capture a forbidden capability.
      if ((prev === '{' || prev === ',') && [':', '('].includes(tokens[end + 1] ?? '')) {
        return 'computed-member: 禁止动态解构或对象属性'
      }
      continue
    }
    const key = stringValue(next) ?? strings.get(next)
    if (end === index + 2) {
      if (key !== undefined && (restricted(key) || key === 'createElement' ||
        RESOURCE_PROPERTIES.has(key.toLowerCase()) && ASSIGNMENT.test(tokens[end + 1] ?? ''))) {
        return 'computed-member: 禁止访问受限属性 ' + key
      }
      // An array indexed with a known non-index string is a property lookup, not a dictionary.
      if (arrays.has(prev ?? '') && key !== undefined && !/^\d+$/u.test(key) ||
        arrayEnds.has(index - 1) && IDENTIFIER.test(next)) {
        return 'computed-member: 数组字面量的下标不明确'
      }
    } else {
      // Keep arithmetic and nested lookups. Don't accept dynamically constructed names.
      for (let i = index + 1; i < end; i++) {
        if (tokens[i] === '[') {
          i = bracketEnds.get(i) ?? i
        } else if (stringValue(tokens[i]) !== undefined || tokens[i] === '${' || strings.has(tokens[i] ?? '')) {
          return 'computed-member: 禁止拼接受限属性名'
        }
      }
    }
  }
  if (allowExports && (tokens.includes('window') || tokens.includes('document'))) {
    return 'restricted-api: 小程序在独立 Worker 内运行，不能使用 window 或 document'
  }
  if (!tokens.some((token) => token === '=' || token === '(' || token === '=>' || token === 'export')) {
    return 'javascript-content: 未找到可保存的 JavaScript 代码'
  }
  return diagnoseSyntax(code, tokens, positions, allowExports)
}

// vm.Script parses without running model output. It has no module grammar, so
// check local exports separately and adapt only the throwaway parser input.
function diagnoseSyntax(code: string, tokens: string[], positions: number[], module: boolean): string | undefined {
  const badExport = 'javascript-export: 仅支持顶层声明、默认导出及本地具名导出，禁止重复导出和从其他模块转出'
  const syntaxError = 'javascript-syntax: JavaScript 语法错误'
  const variables = new Set(['const', 'let', 'var'])
  const declarations = new Set([...variables, 'function', 'class'])
  const bindings = new Set<string>()
  const exports = new Set<string>()
  const references = new Set<string>()
  const newlineBefore = (index: number) => /[\n\u2028\u2029]/u.test(
    code.slice(positions[index - 1]! + tokens[index - 1]!.length, positions[index]))
  let source = ''
  let start = 0
  let depth = 0
  let variableList: 'local' | 'exported' | undefined
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index]!
    if (['{', '[', '(', '${'].includes(token)) depth++
    if (['}', ']', ')'].includes(token)) depth--
    const next = tokens[index + 1] ?? ''
    const previous = tokens[index - 1]
    if (module && depth === 0) {
      if (token === 'return' && !isDot(previous)) return syntaxError
      if (token === ';' || token === 'export') variableList = undefined
      if (variables.has(token)) variableList = previous === 'export' ? 'exported' : 'local'
      if (declarations.has(token) || token === ',' && variableList) {
        const name = token === 'function' && next === '*' ? tokens[index + 2] ?? '' : next
        if (IDENTIFIER.test(name)) {
          bindings.add(name)
          if (token === ',' && variableList === 'exported') {
            if (exports.has(name)) return badExport
            exports.add(name)
          }
        }
      }
    }
    if (token !== 'export') continue
    if (!module || depth !== 0 || index > 0 && previous !== ';' && previous !== '}' && !newlineBefore(index)) {
      return badExport
    }
    source += code.slice(start, positions[index])
    start = positions[index]! + token.length
    if (next === '{') {
      let cursor = index + 2
      if (tokens[cursor] === '}') return badExport
      while (tokens[cursor] !== '}') {
        const local = tokens[cursor++] ?? ''
        if (!IDENTIFIER.test(local)) return badExport
        references.add(local)
        const alias = tokens[cursor] === 'as'
        if (alias) cursor++
        const name = alias ? tokens[cursor++] ?? '' : local
        if (!IDENTIFIER.test(name) || exports.has(name)) return badExport
        exports.add(name)
        if (tokens[cursor] === ',') cursor++
        else if (tokens[cursor] !== '}') return badExport
      }
      const after = tokens[cursor + 1]
      if (after === 'from' || after !== undefined && after !== ';' && !newlineBefore(cursor + 1)) return badExport
      source += ';'
      start = positions[cursor]! + 1
      index = cursor
    } else if (next === 'default') {
      if (exports.has('default')) return badExport
      exports.add('default')
      start = positions[index + 1]! + next.length
      const at = index + (tokens[index + 2] === 'async' ? 3 : 2)
      const named = (tokens[at] === 'function' || tokens[at] === 'class') && IDENTIFIER.test(tokens[at + 1] ?? '')
      if (!named) source += 'const {} = '
    } else {
      const asyncFn = next === 'async' && tokens[index + 2] === 'function' && !newlineBefore(index + 2)
      if (!declarations.has(next) && !asyncFn) return badExport
      const name = tokens[index + (asyncFn ? 3 : 2)] ?? ''
      if (exports.has(name)) return badExport
      if (IDENTIFIER.test(name)) exports.add(name)
    }
  }
  for (const name of references) if (!bindings.has(name)) return badExport
  source += code.slice(start)
  try {
    if (module && tokens.includes('await')) source = '(async () => {\n' + source + '\n})'
    new Script('"use strict";\n' + source)
    return undefined
  } catch {
    return syntaxError
  }
}

const CSP_META = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; connect-src \'none\'; base-uri \'none\'; form-action \'none\'; frame-src \'none\'; worker-src \'none\'">'
const ALLOWED_TAGS = new Set([
  'html', 'head', 'title', 'meta', 'style', 'body', 'script', 'main', 'section', 'article', 'header', 'footer',
  'aside', 'nav', 'div', 'span', 'p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'button', 'canvas', 'small', 'strong',
  'em', 'b', 'i', 'kbd', 'mark', 'sub', 'sup', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'thead', 'tbody', 'tr',
  'td', 'th', 'label', 'input', 'select', 'option', 'output', 'meter', 'progress', 'details', 'summary', 'br', 'hr',
  'svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon', 'text',
])
const VOID_TAGS = new Set(['br', 'hr', 'input', 'meta'])
const ALLOWED_ATTRIBUTES = new Set([
  'id', 'class', 'style', 'role', 'title', 'lang', 'dir', 'tabindex', 'type', 'width', 'height', 'value', 'name',
  'disabled', 'checked', 'selected', 'min', 'max', 'step', 'for', 'placeholder', 'hidden', 'rows', 'cols',
  'colspan', 'rowspan', 'open', 'content', 'charset', 'autocomplete', 'spellcheck', 'autofocus', 'maxlength',
  'viewbox', 'xmlns', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'points', 'fill',
  'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'opacity', 'transform', 'text-anchor',
  'font-size', 'font-weight',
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

const SAFE_META_NAMES = new Set(['viewport', 'description', 'theme-color', 'color-scheme', 'author'])

function validGameMarkup(source: string, report: (reason: string) => void): string | undefined {
  const cleaned = source.replace(/^(?:\s|<!--[\s\S]*?-->)*/u, '')
  const doctype = /^<!doctype\s+html\s*>/iu.exec(cleaned)
  if (doctype === null || REMOTE_RESOURCE.test(cleaned)) return undefined
  source = cleaned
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
    const selfClosingSvg = new Set(['path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon'])
    const attr = attributesOf(markup.slice(tag.length + 1, markup.endsWith('/>') ? -2 : -1), report)
    if (attr === undefined || (markup.endsWith('/>') && !VOID_TAGS.has(tag) && !selfClosingSvg.has(tag))) return undefined
    if (tag === 'meta' && (enclosing !== 'head' ||
      !(attr.get('charset')?.toLowerCase() === 'utf-8' && attr.size === 1 ||
        SAFE_META_NAMES.has((attr.get('name') ?? '').toLowerCase()) && attr.has('content') && attr.size === 2))) return undefined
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
      } else if (content.includes('\\') || REMOTE_RESOURCE.test(content) || /\bexpression\s*\(/iu.test(content)) {
        report('html-style: 样式包含受限资源、转义或表达式')
        return undefined
      }
      cursor = close.index + end[0].length
    } else if (!VOID_TAGS.has(tag) && !(markup.endsWith('/>') && selfClosingSvg.has(tag))) {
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
