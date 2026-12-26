import assert from 'node:assert/strict'
import test from 'node:test'
import {
  creativeArtifactByteLimit, creativeArtifactPrompt, creativeKindOf, diagnoseCreativeArtifact, validateCreativeArtifact,
} from '../../src/core/life/creative-artifacts.ts'
import { parseCreativePlan } from '../../src/core/life/creative-plan.ts'

const project = {
  projectId: 'sample', title: '测试作品', format: '小说', purpose: '记录意外的一天',
  outline: ['起笔', '转折'], sessionsPerWeek: 1, sessionMinutes: 30,
}

const fence = (language: string, body: string) => [
  String.fromCharCode(96).repeat(3) + language, body, String.fromCharCode(96).repeat(3),
].join('\n')
const game = (script: string, head = '', controls = '<button id="score">得分</button>') =>
  '<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>测试</title>' + head +
  '</head><body>' + controls + '<script>' + script + '</script></body></html>'

test('创作类型、Token 预算和产物字节上限保留旧配置并校验新配置', () => {
  assert.equal(creativeKindOf(project), 'fiction')
  assert.equal(creativeKindOf({ ...project, format: '仙侠小说' }), 'fiction')
  assert.equal(creativeKindOf({ ...project, format: '人物札记' }), 'essay')
  assert.equal(creativeKindOf({ ...project, format: 'JS 小游戏' }), 'game')
  assert.equal(creativeKindOf({ ...project, format: 'JS' }), 'script')
  assert.equal(creativeKindOf({ ...project, format: '原创功法设定' }), 'cultivation')
  assert.equal(creativeKindOf({ ...project, format: 'JS', artifactKind: 'essay' }), 'essay')
  const parsed = parseCreativePlan({ projects: [{
    ...project, artifactKind: 'game', tokenBudget: 1_000_000, maxArtifactBytes: 65_536,
  }] })
  assert.ok(parsed.ok)
  const configured = parsed.value.projects[0]
  assert.ok(configured)
  assert.equal(configured.tokenBudget, 1_000_000)
  assert.equal(configured.maxArtifactBytes, 32 * 1024)
  assert.equal(creativeArtifactByteLimit(project), 12 * 1024)
  assert.equal(creativeArtifactByteLimit({ ...project, artifactKind: 'script' }), 16 * 1024)
  for (const tokenBudget of [8191, 1_000_001, 12000.5, '8192']) {
    assert.equal(parseCreativePlan({ projects: [{ ...project, tokenBudget }] }).ok, false)
  }
  assert.equal(parseCreativePlan({ projects: [{ ...project, artifactKind: 'executable' }] }).ok, false)
  assert.equal(parseCreativePlan({ projects: [{ ...project, maxArtifactBytes: 0 }] }).ok, false)
})

test('功法提示要求原创虚构，文字类按 UTF-8 字节上限验收', () => {
  const prompt = creativeArtifactPrompt({ ...project, artifactKind: 'cultivation' })
  assert.match(prompt, /原创虚构功法/)
  assert.match(prompt, /不摘抄/)
  assert.deepEqual(validateCreativeArtifact('essay', '  水静人归。  ', 15), { body: '水静人归。' })
  assert.equal(validateCreativeArtifact('essay', '水静人归。', 14), undefined)
  assert.equal(validateCreativeArtifact('fiction', '<script>0</script>'), undefined)
})

test('JavaScript 脚本接受普通离线源代码和外层围栏，拒绝外部能力、转义与语法错误', () => {
  const code = "const result = { data: [2, 4] };\nconst i = 1;\nconsole.log(result.data[+i]);"
  const artifact = { body: code, filename: 'draft.mjs' }
  assert.deepEqual(validateCreativeArtifact('script', fence('mjs', code)), artifact)
  assert.deepEqual(validateCreativeArtifact('script', code), artifact)
  for (const invalid of [
    'await import("./extra.mjs")',
    'const loader = require("node:fs")',
    'fetch("https://test.invalid")',
    'console.log(process.version)',
    'const f = new Function("return 1")',
    'console.log("unicode：\\u0051")',
    'const answer =',
    '只有题目',
    'const x = [1]; const field = "name"; console.log(x[field]);',
  ]) assert.equal(validateCreativeArtifact('script', invalid), undefined, invalid)
})

test('单文件模块保留默认、具名及别名导出，拒绝转出、重名、缺失绑定及外部能力', () => {
  for (const body of [
    'export default 5',
    'export default async function () { return 5 }',
    'const a = 2, b = 3; export { a, b as second }; export default a + b',
    'export const add = (a, b) => a + b; export { add as sum }; export default await Promise.resolve(add(2, 3))',
    'export { twice as default, twice }; function twice(n) { return n * 2 }',
    'const message = "</script>"; console.log(message); export default { message }',
  ]) assert.deepEqual(validateCreativeArtifact('script', body), { body, filename: 'draft.mjs' })
  for (const body of [
    'export * from "./other.mjs"', 'export { x } from "./other.mjs"', 'export { missing }',
    'export default 1; export default 2;', 'export const n = 2; export { n }',
    'export const a = 1, b = 2; export { b }',
    'export default ;', 'const x = ; export { x }', 'export default await import("./other.mjs")',
    'export default fetch("network")', 'importScripts("other.js")', 'new BroadcastChannel("test")',
    'function run(){ export const hidden = 2 }', 'return await Promise.resolve(3)',
  ]) assert.equal(validateCreativeArtifact('script', body), undefined, body)
})

test('Worker 禁止 DOM，原有危险 API 的诊断优先，游戏保留离线 DOM 能力', () => {
  const lookup = 'const el = document.getElementById("score");'
  assert.match(diagnoseCreativeArtifact('script', lookup) ?? '', /^restricted-api:.*Worker/u)
  assert.match(diagnoseCreativeArtifact('script', lookup + 'el.innerHTML = "0";') ?? '', /^restricted-api:.*innerHTML/u)
  assert.ok(validateCreativeArtifact('game', game(lookup + 'el.textContent = "0";')))
  assert.equal(validateCreativeArtifact('game', game('export default 1;')), undefined)
})

test('单页小游戏保存时添加离线策略，重复校验字节和正文不变', () => {
  const code = "let score = 0; const button = document.getElementById('score');" +
    "button.addEventListener('click', () => { button.textContent = String(++score); });"
  const html = game(code, '<style>button { padding: 1rem; color: navy; }</style>')
  const artifact = validateCreativeArtifact('game', fence('html', html))
  assert.ok(artifact)
  assert.equal(artifact.filename, 'game.html')
  assert.match(artifact.body, /<head><meta http-equiv="Content-Security-Policy"/)
  assert.match(artifact.body, /connect-src 'none'/)
  assert.deepEqual(validateCreativeArtifact('game', artifact.body), artifact)
  assert.equal(validateCreativeArtifact('game', artifact.body, Buffer.byteLength(artifact.body) - 1), undefined)
})

test('小游戏不接受外部或相对资源、自动跳转、非预期脚本、标签或逃逸语法', () => {
  const script = 'let n = 1; console.log(n);'
  for (const invalid of [
    game(script, '<script src="external.js"></script>'),
    game(script, '<link rel="stylesheet" href="external.css">'),
    game(script, '<meta http-equiv="refresh" content="1;url=external.html">'),
    game(script, '<style>@import "external.css";</style>'),
    game(script, '<style>main { background: image-set("external.png"); }</style>'),
    game(script, '<style>main { background: u\\72l("external.png"); }</style>'),
    game(script, '', '<button onclick="alert(1)">点击</button>'),
    game(script, '', '<iframe srcdoc="anything"></iframe>'),
    game('window.open("other.html");'),
    game('const sample = "</script extra><b>坏标签</b>";'),
    game(script).replace('<head>', '非空白<head>'),
  ]) assert.equal(validateCreativeArtifact('game', invalid), undefined, invalid)
})
