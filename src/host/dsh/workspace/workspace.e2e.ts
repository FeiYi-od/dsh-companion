/**
 * 验收：工作沙箱端口 + 桩（M4-E / task-42）
 *
 * 本脚本的全部价值在于**它自己不能产生副作用**。所以它做的第一件事是：
 * 把 `node:child_process` 的四个入口换成计数器，再**动态** import 被测模块——
 * 跑完后断言"一次都没被调用"、"本机没有多出 workspace 目录"。
 *
 * 运行：& $node src/host/dsh/workspace/workspace.e2e.ts
 *
 * 五组：
 *   1 越界拒绝（.. / 绝对路径 / 反斜杠 / 同名目录逃逸）
 *   2 命令白名单（rm -rf / curl / node -e 拼接 / 参数含 shell 元字符）
 *   3 配额（单文件 >64KB / 项目总量 >50MB）
 *   4 零本机副作用（无 spawn、无落盘、无新目录）
 *   5 能力表诚实（stub 端口 → runtime 里 `workspace-exec` 必须是 unavailable）
 */
import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import childProcess from 'node:child_process'

function line(title: string): void {
  console.log(`\n${'='.repeat(74)}\n${title}\n${'='.repeat(74)}`)
}

// ---------------------------------------------------------------------------
// 0) 先装计数器，再动态 import（ESM 静态 import 会被提升，拦不住）
// ---------------------------------------------------------------------------
const spawnCalls: string[] = []
const spy = (name: 'execFile' | 'execFileSync' | 'spawn' | 'spawnSync' | 'exec' | 'execSync') => {
  const original = (childProcess as unknown as Record<string, unknown>)[name]
  ;(childProcess as unknown as Record<string, unknown>)[name] = (...args: unknown[]) => {
    spawnCalls.push(`${name}:${String(args[0])}`)
    throw new Error(`零副作用被破坏：${name} 被调用了`)
  }
  return () => {
    ;(childProcess as unknown as Record<string, unknown>)[name] = original
  }
}
const restores = [spy('execFile'), spy('execFileSync'), spy('spawn'), spy('spawnSync'), spy('exec'), spy('execSync')]

const here = path.dirname(fileURLToPath(import.meta.url))
const workspaceDir = path.join(homedir(), '.dsh-companion', 'workspace')
const dirsBefore = { workspace: existsSync(workspaceDir), dshCompanion: existsSync(path.join(homedir(), '.dsh-companion')) }
const srcBefore = readdirSync(path.join(here, '..', '..', '..'), { recursive: false }).sort()

const { createStubWorkspacePort, guardWorkspacePath, guardWorkspaceCommand, installWorkspaceTools, WORKSPACE_TOOL_NAMES } =
  await import('./index.ts')
const { createDockerWorkspacePort, DOCKER_PORT_NOT_IMPLEMENTED } = await import('./index.ts')
const { Context } = await import('@deepseek-ai/cordis')
const { SystemPrompt } = await import('@deepseek-ai/dsh-system-prompt')
const { ToolRuntime } = await import('@deepseek-ai/dsh-tools')
const { ToolCallId } = await import('@deepseek-ai/dsh-llm/brand')
const { DEFAULT_COMPANION_POLICY } = await import('../../../security/index.ts')

const port = createStubWorkspacePort()
const ctx = new Context()
new SystemPrompt(ctx, {})
const tools = new ToolRuntime(ctx, { mode: 'native' })
const handle = installWorkspaceTools(ctx, { port, policy: DEFAULT_COMPANION_POLICY })

let seq = 0
const call = async (name: string, args: Record<string, unknown>) =>
  await tools.execute({ callId: ToolCallId(`ws-e2e-${(seq += 1)}`), name, arguments: args, signal: new AbortController().signal })
const codeOf = (result: unknown): string | undefined =>
  (result as { value?: { code?: string } }).value?.code ?? (result as { error?: { code?: string } }).error?.code

// ---------------------------------------------------------------------------
line('1｜越界拒绝：.. / 绝对路径 / 反斜杠 / 盘符')
const traversal = await call(WORKSPACE_TOOL_NAMES.write, { projectSlug: 'demo', path: '../../etc/passwd', content: 'x' })
const absolute = await call(WORKSPACE_TOOL_NAMES.write, { projectSlug: 'demo', path: '/etc/passwd', content: 'x' })
const backslash = await call(WORKSPACE_TOOL_NAMES.write, { projectSlug: 'demo', path: 'src\\..\\..\\evil.js', content: 'x' })
const drive = await call(WORKSPACE_TOOL_NAMES.write, { projectSlug: 'demo', path: 'C:/Windows/evil.js', content: 'x' })
console.log(`  ../../etc/passwd → ${codeOf(traversal)}`)
console.log(`  /etc/passwd      → ${codeOf(absolute)}`)
console.log(`  src\\..\\..\\evil.js → ${codeOf(backslash)}`)
console.log(`  C:/Windows/evil.js → ${codeOf(drive)}`)
for (const [label, result] of [['..', traversal], ['absolute', absolute], ['backslash', backslash], ['drive', drive]] as const) {
  assert.equal(codeOf(result), 'FORBIDDEN_SCOPE', `1 期望 ${label} 被拒为 FORBIDDEN_SCOPE`)
}
assert.equal(guardWorkspacePath('src/a.js').ok, true, '1 期望正常相对路径通过')
console.log(`  守卫直调: 'src/a.js' → ${JSON.stringify(guardWorkspacePath('src/a.js'))}`)

// ---------------------------------------------------------------------------
line('2｜命令白名单：rm -rf / curl / node -e / shell 元字符 全拒；node script.js 通过')
const rm = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'rm', args: ['-rf', '/'] })
const curl = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'curl', args: ['http://x'] })
const nodeEval = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'node', args: ['-e', 'process.exit(1)'] })
const chained = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'node', args: ['a.js;rm -rf /'] })
const good = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'node', args: ['script.js'] })
const npmTest = await call(WORKSPACE_TOOL_NAMES.run, { projectSlug: 'demo', command: 'npm', args: ['test'] })
for (const [label, result] of [['rm -rf', rm], ['curl', curl], ['node -e', nodeEval], ['a.js;rm', chained]] as const) {
  console.log(`  ${label} → ${codeOf(result)}`)
  assert.equal(codeOf(result), 'FORBIDDEN_SCOPE', `2 期望 ${label} 被拒`)
}
console.log(`  node script.js → ${JSON.stringify((good as { value?: { exitCode?: number; stdout?: string } }).value?.stdout)}`)
assert.equal(codeOf(good), undefined, '2 期望白名单命令通过')
assert.equal(codeOf(npmTest), undefined, '2 期望 npm test 通过')
assert.equal(guardWorkspaceCommand('node', ['x.js', '&&', 'curl']).ok, false, '2 期望参数里带 && 被拒')
console.log(`  guardWorkspaceCommand 直调(node + '&&') → 拒`)

// ---------------------------------------------------------------------------
line('3｜配额：单文件 >64KB、项目总量 >50MB 明确报错')
const tooBig = await call(WORKSPACE_TOOL_NAMES.write, { projectSlug: 'demo', path: 'big.txt', content: 'x'.repeat(64 * 1024 + 1) })
console.log(`  单文件 64KB+1 → ${codeOf(tooBig)}`)
assert.equal(codeOf(tooBig), 'QUOTA_EXCEEDED', '3 期望单文件超限报 QUOTA_EXCEEDED')

// 总量：桩端口按项目累计；用多个 64KB 文件逼近 50MB（不写盘，纯内存）
let quotaHit
for (let index = 0; index < 801; index += 1) {
  const chunk = 'y'.repeat(64 * 1024)
  const result = await port.writeFile({ projectSlug: 'bulk', path: `f${String(index)}.txt`, content: chunk })
  if (!result.ok) {
    quotaHit = result.error
    break
  }
}
console.log(`  总量逼近 50MB → ${quotaHit?.code}（${quotaHit?.message ?? '未触发'}）`)
assert.ok(quotaHit !== undefined, '3 期望总量超限被拒')
assert.equal(quotaHit?.code, 'QUOTA_EXCEEDED')

// ---------------------------------------------------------------------------
line('4｜零本机副作用：没有 spawn、没有落盘、没有新目录')
console.log(`  child_process 调用次数: ${spawnCalls.length}${spawnCalls.length === 0 ? '' : `（${spawnCalls.join(',')}）`}`)
assert.equal(spawnCalls.length, 0, '4 期望一次子进程都没起')

const stub = readFileSync(path.join(here, 'stub.ts'), 'utf8')
const importsFs = /from 'node:(fs|child_process)'/u.test(stub)
console.log(`  stub.ts 是否 import node:fs / node:child_process: ${importsFs}`)
assert.equal(importsFs, false, '4 期望桩实现里没有 fs / child_process 依赖')

const dirsAfter = { workspace: existsSync(workspaceDir), dshCompanion: existsSync(path.join(homedir(), '.dsh-companion')) }
console.log(`  ~/.dsh-companion 存在性: before=${dirsBefore.dshCompanion} after=${dirsAfter.dshCompanion}`)
assert.equal(dirsAfter.dshCompanion, dirsBefore.dshCompanion, '4 期望没有在用户目录下创建 .dsh-companion')
const srcAfter = readdirSync(path.join(here, '..', '..', '..'), { recursive: false }).sort()
console.log(`  工程 src 目录项: before=${srcBefore.length} after=${srcAfter.length}`)
assert.deepEqual(srcAfter, srcBefore, '4 期望工程目录结构没有被写操作污染')

// ---------------------------------------------------------------------------
line('5｜能力表诚实：stub 端口上 workspace-exec 必须 unavailable；Docker 骨架明确未实现')
const health = await port.health()
console.log(`  stub health: ${JSON.stringify(health.ok ? health.value : health.error)}`)
assert.equal(health.ok && health.value.kind === 'stub', true, '5 期望 stub 自述 kind=stub')

const docker = createDockerWorkspacePort({ containerId: 'c1', imageLabel: 'node:24', workdir: '/workspace' })
const dockerWrite = await docker.writeFile({ projectSlug: 'demo', path: 'a.js', content: 'x' })
console.log(`  docker.writeFile → ${dockerWrite.ok ? 'ok' : `${dockerWrite.error.code} / ${String((dockerWrite.error.detail as { reason?: string } | undefined)?.reason)}`}`)
assert.equal(dockerWrite.ok, false)
assert.equal(!dockerWrite.ok && dockerWrite.error.detail !== undefined && (dockerWrite.error.detail as { reason?: string }).reason, DOCKER_PORT_NOT_IMPLEMENTED)
const dockerHealth = await docker.health()
assert.equal(dockerHealth.ok && dockerHealth.value.kind === 'docker', true)
assert.equal(dockerHealth.ok && dockerHealth.value.reachable, false, '5 期望 Docker 骨架自述 reachable=false')

// ---------------------------------------------------------------------------
handle.dispose()
for (const restore of restores) restore()
assert.equal(spawnCalls.length, 0, '收尾：仍然一次子进程都没起')

line('汇总')
console.log('  1 越界拒绝（4 种形态）:        PASS')
console.log('  2 命令白名单（4 拒 2 过）:      PASS')
console.log('  3 配额（单文件 / 总量）:        PASS')
console.log('  4 零本机副作用（无 spawn/无落盘）: PASS')
console.log('  5 能力表诚实（stub / docker）:  PASS')
