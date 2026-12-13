import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import type { Agent, AgentFactory } from '@deepseek-ai/dsh-agent'
import { createScope, scopeOf } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime, defineTool } from '@deepseek-ai/dsh-tools'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { composeCompanion } from '../../index.ts'
import { createPlatformSessionMap } from '../../core/turn/platform-session-map.ts'

const ctx = new Context()
new SystemPrompt(ctx, {})
new ToolRuntime(ctx, { mode: 'native' })
new AgentRegistry(ctx)
const factory: AgentFactory = {
  async createAgent(ownerCtx, options) {
    const id = String(options.sessionId)
    const agent = { id, session: { id }, status: 'idle', options: {},
      followup() {}, steer() {}, cancel() {}, async whenIdle() {}, send() {}, inject() {},
    } as unknown as Agent
    const scope = createScope(ownerCtx, agent)
    Object.assign(agent, { ctx: scope.ctx })
    const detach = ctx.agents.enter(agent, undefined)
    await ctx.agents.announce(agent, 'startup')
    return { agent, dispose: async () => detach() }
  },
  async resume(ownerCtx, options) { return factory.createAgent(ownerCtx, { sessionId: options.resumeSessionId }) },
}
ctx.agents.setFactory(factory)
let writes = 0
const unreg = ctx.tools.register(defineTool({
  name: 'write', description: '宿主原有写工具', parameters: {},
  output: { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] },
  async execute() { writes += 1; return { ok: true } },
}))
const dataDir = join(tmpdir(), `dsh-isolation-${process.pid}-${Date.now()}`)
const runtime = await composeCompanion(ctx, { dataDir, personaDir: join(dataDir, 'persona'), enableProactive: false })
try {
  // 平台入站先建立映射，之后才创建 agent、安装会话限制和绑定联系人。
  const db = new DatabaseSync(runtime.dbPath)
  try {
    for (const platform of ['wechat', 'qq']) {
      const mappings = createPlatformSessionMap(db, { newSessionId: () => 'owner-' + platform })
      assert.ok(mappings.ensure({
        conversation: platform === 'qq' ? 'snowluma:private:owner' : 'wechat:dm:owner',
        endpointId: platform, platform, kind: 'private',
      }).ok)
    }
    for (const sessionId of ['isolated-a', 'isolated-b']) {
      const mappings = createPlatformSessionMap(db, { newSessionId: () => sessionId })
      assert.ok(mappings.ensure({
        conversation: 'snowluma:private:' + sessionId, platform: 'qq', endpointId: 'snowluma', kind: 'private',
      }).ok)
    }
  } finally {
    db.close()
  }
  const a = await ctx.agents.create({ sessionId: SessionId('isolated-a') })
  const b = await ctx.agents.create({ sessionId: SessionId('isolated-b') })
  const ordinary = await ctx.agents.create({ sessionId: SessionId('ordinary') })
  runtime.bindSession('isolated-a', 'contact-a')
  runtime.bindSession('isolated-b', 'contact-b')
  assert.throws(() => runtime.bindSession('ordinary', 'contact-a'), /门禁未安装/)
  assert.equal(runtime.resolveContactId('ordinary'), '')
  runtime.settleTurn('小林喜欢乌龙茶', { sessionId: 'isolated-a', turn: 1 })
  runtime.settleTurn('小周喜欢茉莉花茶', { sessionId: 'isolated-b', turn: 1 })
  assert.throws(() => runtime.settleTurn('伪造写入', { sessionId: 'ordinary', turn: 1 }), /可信联系人绑定/)
  assert.equal(runtime.recall('乌龙茶', ['contact_private'], 'contact-b').hits.length, 0)
  assert.equal(runtime.recall('茉莉花茶', ['contact_private'], 'contact-a').hits.length, 0)
  const invoke = async (agent: Agent, name: string, args: object) => ctx.tools.execute({
    agent, name, arguments: args, callId: ToolCallId(`test-${Math.random()}`), signal: new AbortController().signal,
  })
  const resultA = await invoke(a.agent, 'companion_recall', { query: '乌龙茶' })
  const resultB = await invoke(b.agent, 'companion_recall', { query: '乌龙茶' })
  assert.match(JSON.stringify(resultA), /乌龙茶/)
  assert.doesNotMatch(JSON.stringify(resultB), /小林喜欢乌龙茶/)
  const rejected = await invoke(ordinary.agent, 'companion_recall', { query: '乌龙茶' })
  assert.match(JSON.stringify(rejected), /UNAUTHORIZED/)
  const normalWrite = await invoke(ordinary.agent, 'write', {})
  assert.equal(normalWrite.isError, false)
  assert.equal(writes, 1)
  const blockedWrite = await invoke(a.agent, 'write', {})
  assert.equal(blockedWrite.isError, true)
  const visible = async (agent: Agent) => JSON.stringify(await ctx.systemPrompt.assemble({ scope: scopeOf(agent.ctx) }))
  assert.match(await visible(a.agent), /乌龙茶/)
  assert.match(await visible(b.agent), /茉莉花茶/)
  assert.doesNotMatch(await visible(ordinary.agent), /小林喜欢乌龙茶|小周喜欢茉莉花茶|口癖/)
  assert.doesNotMatch(await visible(b.agent), /小林喜欢乌龙茶/)
  const qq = await ctx.agents.create({ sessionId: SessionId('owner-qq') })
  const wx = await ctx.agents.create({ sessionId: SessionId('owner-wechat') })
  runtime.bindSession('owner-qq', 'p-owner')
  runtime.bindSession('owner-wechat', 'p-owner')
  runtime.settleTurn('我喜欢喝桂花乌龙茶', { sessionId: 'owner-wechat', turn: 1 })
  assert.match(await visible(qq.agent), /主人跨平台私聊/u)
  assert.match(await visible(qq.agent), /桂花乌龙茶/u)
  runtime.settleTurn('我喜欢吃樱桃派', { sessionId: 'owner-qq', turn: 1 })
  assert.match(await visible(wx.agent), /樱桃派/u)
  assert.doesNotMatch(await visible(a.agent), /主人跨平台私聊|桂花乌龙茶|樱桃派/u)
  assert.doesNotMatch(await visible(ordinary.agent), /主人跨平台私聊|桂花乌龙茶|樱桃派/u)
  await Promise.all([qq.dispose(), wx.dispose()])
  console.log('主人微信和 QQ 私聊双向召回通过，其他会话无权读取')
  console.log('会话隔离：绑定读写隔离、未绑定拒绝、普通 Agent 不受限及 prompt 不泄露均通过')
  await Promise.all([a.dispose(), b.dispose(), ordinary.dispose()])
} finally {
  runtime.dispose()
  unreg()
  rmSync(dataDir, { recursive: true, force: true })
}
