import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as settleEvents } from 'node:timers/promises'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, assembleContextFor, type Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm/brand'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import {
  installLocalHistoryTool, LOCAL_HISTORY_TOOL, OWNER_BROWSER_TOOL, OWNER_WORK_TOOL, OWNER_PLATFORM_TOOL, RUNTIME_DOCTOR_TOOL, NATIVE_TASKS_TOOL, type VerifiedOwnerClaim,
} from '../../src/host/dsh/local-history-host.ts'
import type { OwnerWorkTarget } from '../../src/host/dsh/owner-work.ts'
import { createRuntimeDoctor } from '../../src/host/dsh/runtime-doctor.ts'
import { createRuntimeLogStore } from '../../src/host/dsh/runtime-logs.ts'

test('本地对话工具只在主人通过宿主提交的非平台回合开放', async () => {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  const leave: (() => void)[] = []
  const observed: string[] = []
  const platformCalls: string[] = []
  const browserCalls: string[] = []
  const queued: { key: string; text: string; target: OwnerWorkTarget }[] = []
  const qqClaims = new Map<string, VerifiedOwnerClaim>()
  // Synthetic stand-in for the createOwnerWorkQueue return value wired in index.ts.
  const continuable = new Set(['native-existing'])
  const canContinueSession = async (id: string) => continuable.has(id)
  const queueOwnerWork = async (key: string, text: string, _signal?: AbortSignal, target?: OwnerWorkTarget) => {
    if (target !== undefined && !(target.authorized?.() ?? false)) return { ok: false, code: 'UNAUTHORIZED' }
    if (target?.sessionId !== undefined && !(await canContinueSession(target.sessionId))) return { ok: false, code: 'UNAUTHORIZED' }
    queued.push({ key, text, target: target ?? {} })
    return { ok: true, sessionId: target?.sessionId ?? 'native-owner-work-fixture', requestId: 'dshc-owner-fixture' }
  }
  const ownerQqId = 'qq-owner-fixture'
  const localHistoryTool = installLocalHistoryTool(ctx, {
    isExcluded: (sessionId) => sessionId === 'private-platform-fixture' || sessionId === ownerQqId,
    claimQqOwner: (sessionId, messageId) => {
      if (sessionId !== ownerQqId) return undefined
      const claim = qqClaims.get(messageId)
      qqClaims.delete(messageId)
      return claim
    },
    platform: {
      async access(_args, invocation) {
        assert.equal(invocation.authorized(), true)
        platformCalls.push(invocation.callerSessionId)
        return { ok: true, code: 'OK', qq: true, bilibili: true }
      },
    },
    queueOwnerWork,
    workspaceRegistry: () => ({ list: () => [{ id: 'ws-fixture', title: '工作区验收', path: '/workspace/fixture' }] }),
    browser: {
      async execute(sessionId) {
        browserCalls.push(sessionId)
        return { ok: true, page: { text: '隔离验收的公开网页' } }
      },
    },
    async nativeTasks() { return { ok: true, run: { state: 'completed', report: '原生运维验收报告' } } },
    runtimeDoctor: createRuntimeDoctor({ logs: createRuntimeLogStore() }),
    async lookup(sessionId, request, _signal, access) {
      assert.equal(access?.fullHost, true)
      assert.ok(request.scope === 'all' || request.scope === 'ordinary')
      observed.push(sessionId)
      return { ok: true, messages: [{ sessionId: 'fixture-previous', seq: 5, role: 'user', text: '授权历史验收内容' }] }
    },
  })

  try {
    const register = async (name: string, parent?: Agent) => {
      const id = SessionId(name)
      const agent = { id, session: { id, header: { id } }, options: {}, status: 'idle' } as unknown as Agent
      const scope = createScope(ctx, agent, parent === undefined ? undefined : { parent })
      Object.assign(agent, { ctx: scope.ctx })
      const detach = ctx.agents.enter(agent, parent)
      leave.push(detach)
      await ctx.agents.announce(agent, 'startup')
      return agent
    }
    const owner = await register('owner-native-fixture')
    const guest = await register('guest-native-fixture')
    const platform = await register('private-platform-fixture')
    const ownerQq = await register(ownerQqId)
    const child = await register('delegated-fixture', owner)
    const claim = async (agent: Agent, source: object, turn: number, id = 'fixture-message', prompt = '') => {
      const content = prompt === '' ? [] : [{ type: 'text', text: prompt }]
      ctx.emit(scopeTarget(agent, agent), 'agent/inbox/claimed', { agent, message: { id, content, source }, turn } as never)
      await settleEvents()
    }
    const canSee = async (agent: Agent, name = LOCAL_HISTORY_TOOL) =>
      (await ctx.systemPrompt.assemble(assembleContextFor(agent))).tools.some((tool) => tool.name === name)
    const invoke = async (agent: Agent, name = LOCAL_HISTORY_TOOL, args: object = { action: 'list' }) => ctx.tools.execute({
      agent, name, callId: ToolCallId('history-fixture'),
      arguments: args,
      signal: new AbortController().signal,
    }).then((result) => typeof result.value === 'string' ? result.value : JSON.stringify(result))
    const authenticated = { kind: 'user', rpcId: 'owner-request' }

    assert.equal(await canSee(owner), false)
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), false)
    await claim(owner, { kind: 'user' }, 1)
    assert.equal(await canSee(owner), false, '普通 user 类型不证明来自 DSH 登录入口')
    await claim(owner, authenticated, 2, 'owner-prompt', '/dsh 把灯盏方案整理成一份文档')
    assert.equal(await canSee(owner), true)
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), true, 'DSH 本地自然语言主人回合可直接调用工作工具')
    assert.equal(await canSee(owner, OWNER_PLATFORM_TOOL), true)
    assert.equal(await canSee(owner, RUNTIME_DOCTOR_TOOL), true)
    assert.match(await invoke(owner, RUNTIME_DOCTOR_TOOL, { action: 'logs' }), /"ok":true/)
    assert.deepEqual(JSON.parse(await invoke(owner, OWNER_PLATFORM_TOOL, { action: 'status' })), { ok: true, code: 'OK', qq: true, bilibili: true })
    assert.match(await invoke(owner), /授权历史验收内容/)
    // Native work: the queue signature is used as-is, keyed by the verified session and message ID.
    assert.match(await invoke(owner, OWNER_WORK_TOOL, { text: '模型自己拼的任务', operation: 'new' }), /native-owner-work-fixture/)
    const nativeWork = queued.at(-1)
    assert.equal(nativeWork?.key, 'owner-native-fixture\0owner-prompt')
    assert.equal(nativeWork?.text, '把灯盏方案整理成一份文档', '原始正文不由模型改写')
    assert.equal(typeof nativeWork?.target.authorized, 'function')
    assert.equal(nativeWork?.target.authorized?.(), true)
    assert.equal(nativeWork?.target.sessionId, undefined)
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'new' }), /native-owner-work-fixture/, '同一回合仅提交一次')
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), false, '提交后工作工具从后续组装中撤下')
    assert.match(await invoke(owner), /授权历史验收内容/)
    await claim(guest, { kind: 'user', rpcId: 'guest-request', principal: { kind: 'guest' } }, 2)
    await claim(platform, authenticated, 2)
    await claim(child, authenticated, 2)
    assert.equal(await canSee(guest), false)
    assert.equal(await canSee(platform), false)
    assert.equal(await canSee(child), false)
    assert.equal(await canSee(child, OWNER_WORK_TOOL), false)
    for (const untrusted of [guest, platform, child]) {
      assert.equal(await canSee(untrusted, OWNER_PLATFORM_TOOL), false)
      assert.doesNotMatch(await invoke(untrusted, OWNER_PLATFORM_TOOL, { action: 'status' }), /"qq":true/)
      assert.equal(await canSee(untrusted, RUNTIME_DOCTOR_TOOL), false)
      assert.equal(await canSee(untrusted, NATIVE_TASKS_TOOL), false)
      assert.doesNotMatch(await invoke(untrusted, NATIVE_TASKS_TOOL, { action: 'list' }), /原生运维验收报告/)
      assert.doesNotMatch(await invoke(untrusted, RUNTIME_DOCTOR_TOOL, { action: 'repair' }), /"ok":true/)
    }
    assert.doesNotMatch(await invoke(guest), /授权历史验收内容/)
    assert.doesNotMatch(await invoke(platform), /授权历史验收内容/)
    assert.doesNotMatch(await invoke(child), /授权历史验收内容/)
    assert.doesNotMatch(await invoke(platform, OWNER_WORK_TOOL, { operation: 'new' }), /native-owner-work-fixture/)
    assert.doesNotMatch(await invoke(child, OWNER_WORK_TOOL, { operation: 'new' }), /native-owner-work-fixture/)
    assert.equal(queued.length, 1)
    await claim(owner, { kind: 'user', rpcId: 'guest-next-step', principal: { kind: 'guest' } }, 2)
    assert.equal(await canSee(owner), false, '授权回合中混入其他身份后立即撤销')
    await claim(owner, authenticated, 2)
    assert.equal(await canSee(owner), false, '同一回合混入其他身份的消息后持续撤销授权')
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), false)

    // Native continuation: new rejects sessionId, continue needs another continuable chat.
    await claim(owner, authenticated, 3, 'owner-continue', '/dsh 续接 native-existing：接着上次的灯盏方案继续')
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), true)
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'continue' }), /"ok":true/, 'continue 缺少 sessionId')
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'new', sessionId: 'native-existing' }), /"ok":true/)
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'continue', sessionId: 'owner-native-fixture' }), /"ok":true/,
      '当前执行会话禁止把工作排回自己')
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'continue', sessionId: 'not-a-native-root' }), /"ok":true/)
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'bogus' }), /"ok":true/)
    assert.equal(queued.length, 1, '被拒绝的尝试不提交')
    assert.match(await invoke(owner, OWNER_WORK_TOOL, { operation: 'continue', sessionId: 'native-existing' }), /"sessionId":"native-existing"/)
    const nativeContinue = queued.at(-1)
    assert.equal(nativeContinue?.key, 'owner-native-fixture\0owner-continue')
    assert.equal(nativeContinue?.text, '接着上次的灯盏方案继续')
    assert.equal(nativeContinue?.target.sessionId, 'native-existing')
    assert.equal(nativeContinue?.target.authorized?.(), true)
    assert.doesNotMatch(await invoke(owner, OWNER_WORK_TOOL, { operation: 'new' }), /"ok":true/, '重复调用不会重提')
    assert.equal(queued.length, 2)
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), false)

    localHistoryTool.finishTurn(String(owner.session.id))
    assert.equal(await canSee(owner), false)
    assert.equal(await canSee(owner, OWNER_WORK_TOOL), false)
    assert.equal(await canSee(owner, RUNTIME_DOCTOR_TOOL), false)
    assert.doesNotMatch(await invoke(owner), /授权历史验收内容/)

    // Verified owner read-only turn can inspect history, with no authority to mutate.
    await claim(ownerQq, { kind: 'user' }, 3, 'platform-unverified')
    assert.equal(await canSee(ownerQq), false, '仅有保存的主人私聊会话不足以授权本轮')
    qqClaims.set('verified-chat', { messageId: 'trusted-chat', text: '看看之前的对话', valid: () => true })
    await claim(ownerQq, { kind: 'user' }, 4, 'verified-chat')
    assert.equal(await canSee(ownerQq), true)
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), true, '主人可只读列原生工作区')
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'workspaces' }), /工作区验收/)
    assert.equal(await canSee(ownerQq, OWNER_PLATFORM_TOOL), true)
    assert.equal(await canSee(ownerQq, RUNTIME_DOCTOR_TOOL), true)
    assert.equal(await canSee(ownerQq, OWNER_BROWSER_TOOL), false)
    assert.match(await invoke(ownerQq, NATIVE_TASKS_TOOL, { action: 'latest', taskId: 'fixture' }), /原生运维验收报告/)
    assert.match(await invoke(ownerQq, RUNTIME_DOCTOR_TOOL, { action: 'check' }), /"ok":true/)
    assert.match(await invoke(ownerQq, OWNER_PLATFORM_TOOL, { action: 'status' }), /"qq":true/)
    assert.match(await invoke(ownerQq), /授权历史验收内容/)
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /OWNER_INTENT_REQUIRED/)
    assert.match(await invoke(ownerQq, OWNER_PLATFORM_TOOL, { action: 'send', platform: 'qq', kind: 'group',
      target: '10000108', text: '隔离验收' }), /OWNER_INTENT_REQUIRED/)
    assert.match(await invoke(ownerQq, RUNTIME_DOCTOR_TOOL, { action: 'repair' }), /OWNER_INTENT_REQUIRED/)
    assert.equal(localHistoryTool.permitsMedia(String(ownerQq.id), 'sendFile', 'fixture.txt'), false)
    assert.equal(queued.length, 2)

    let verified = true
    const work = (messageId: string, text: string) =>
      qqClaims.set(messageId, { messageId: `trusted-${messageId}`, text, valid: () => verified })
    work('prefixed', '/dsh 核对工作区里的测试文档')
    await claim(ownerQq, { kind: 'user' }, 5, 'prefixed')
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), true)
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { text: '模型自己拼的任务', operation: 'new' }), /native-owner-work-fixture/)
    assert.deepEqual(queued.at(-1), {
      key: 'trusted-prefixed', text: '核对工作区里的测试文档', target: { authorized: queued.at(-1)?.target.authorized },
    })
    assert.equal(queued.at(-1)?.target.authorized?.(), true)
    assert.doesNotMatch(await invoke(ownerQq, OWNER_WORK_TOOL), /native-owner-work-fixture/, '同一证明仅提交一次')
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), false)

    work('chinese', 'DSH工作：续接 native-existing：续接上次的灯盏方案')
    await claim(ownerQq, { kind: 'user' }, 6, 'chinese')
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'continue', sessionId: 'native-existing' }), /native-existing/)
    assert.deepEqual(queued.at(-1), {
      key: 'trusted-chinese', text: '续接上次的灯盏方案',
      target: { sessionId: 'native-existing', authorized: queued.at(-1)?.target.authorized },
    })
    assert.equal(queued.at(-1)?.target.authorized?.(), true, 'QQ 续接把 authorized 回调带到后端')

    work('bare', '/dsh')
    await claim(ownerQq, { kind: 'user' }, 7, 'bare')
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /OWNER_INTENT_REQUIRED/)
    work('bare-chinese', 'DSH工作：')
    await claim(ownerQq, { kind: 'user' }, 8, 'bare-chinese')
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /OWNER_INTENT_REQUIRED/)

    const submitted = queued.length
    work('repeat', 'DSH工作：核对工作区里的测试文档')
    await claim(ownerQq, { kind: 'user' }, 9, 'repeat')
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), true)
    verified = false
    assert.doesNotMatch(await invoke(ownerQq, NATIVE_TASKS_TOOL, { action: 'latest', taskId: 'fixture' }), /原生运维验收报告/)
    assert.doesNotMatch(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'workspaces' }), /工作区验收/)
    assert.doesNotMatch(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /native-owner-work-fixture/,
      '凭证失效后持久撤销')
    assert.equal(queued.length, submitted, '撤权后不再提交')
    assert.doesNotMatch(await invoke(ownerQq), /授权历史验收内容/)
    assert.equal(queued.length, submitted)
    assert.equal(await canSee(ownerQq, OWNER_PLATFORM_TOOL), false)
    assert.doesNotMatch(await invoke(ownerQq, OWNER_PLATFORM_TOOL, { action: 'status' }), /"qq":true/)
    assert.deepEqual(platformCalls, [String(owner.id), ownerQqId])
    assert.deepEqual(observed, [String(owner.id), String(owner.id), ownerQqId])

    verified = true
    const send = { action: 'send', platform: 'qq', kind: 'group', target: '10000108', text: '仅发送这句话' }
    work('send', '发送 QQ群 10000108：仅发送这句话')
    await claim(ownerQq, { kind: 'user' }, 10, 'send')
    assert.match(await invoke(ownerQq, OWNER_PLATFORM_TOOL, { ...send, target: '10000109' }), /OWNER_INTENT_REQUIRED/)
    assert.match(await invoke(ownerQq, OWNER_PLATFORM_TOOL, { ...send, text: '改写的内容' }), /OWNER_INTENT_REQUIRED/)
    assert.equal(platformCalls.length, 2)
    assert.match(await invoke(ownerQq, OWNER_PLATFORM_TOOL, send), /"ok":true/)
    assert.equal(platformCalls.length, 3)
    await claim(ownerQq, { kind: 'automation' }, 10)
    assert.equal(localHistoryTool.isAuthorized(String(ownerQq.id)), false)

    work('repair', '修复生活时钟')
    await claim(ownerQq, { kind: 'user' }, 11, 'repair')
    assert.match(await invoke(ownerQq, RUNTIME_DOCTOR_TOOL, { action: 'repair', target: 'snapshot' }), /OWNER_INTENT_REQUIRED/)
    assert.match(await invoke(ownerQq, RUNTIME_DOCTOR_TOOL, { action: 'repair', target: 'clock' }), /"ok":true/)
    work('media', '/发送文件 C:\\workspace\\报告.txt')
    await claim(ownerQq, { kind: 'user' }, 12, 'media')
    assert.equal(localHistoryTool.permitsMedia(String(ownerQq.id), 'sendFile', 'C:\\workspace\\报告.txt'), true)
    assert.equal(localHistoryTool.permitsMedia(String(ownerQq.id), 'sendImage', 'C:\\workspace\\报告.txt'), false)
    assert.equal(localHistoryTool.permitsMedia(String(ownerQq.id), 'sendFile', 'C:\\workspace\\其他.txt'), false)

    await claim(guest, { kind: 'user', rpcId: 'guest-browser', principal: { kind: 'guest' } },
      13, 'guest-browser', '用浏览器查看示例网页')
    await claim(ownerQq, { kind: 'user' }, 13, 'unverified-browser', '/browser 查看公开网页')
    assert.equal(await canSee(guest, OWNER_BROWSER_TOOL), false)
    assert.equal(await canSee(ownerQq, OWNER_BROWSER_TOOL), false)
    assert.doesNotMatch(await invoke(guest, OWNER_BROWSER_TOOL, { action: 'open', url: 'https://example.com/' }), /隔离验收/u)

    work('browser', '请帮我用内置浏览器查公开网页')
    await claim(ownerQq, { kind: 'user' }, 14, 'browser')
    assert.equal(await canSee(ownerQq, OWNER_BROWSER_TOOL), true)
    const result = JSON.parse(await invoke(ownerQq, OWNER_BROWSER_TOOL, { action: 'snapshot' }))
    assert.equal(result.source, 'untrusted-web-content')
    assert.equal(result.result.page.text, '隔离验收的公开网页')
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /OWNER_INTENT_REQUIRED/)
    assert.match(await invoke(ownerQq, RUNTIME_DOCTOR_TOOL, { action: 'repair' }), /OWNER_INTENT_REQUIRED/)
    await claim(ownerQq, { kind: 'automation' }, 14)
    assert.equal(await canSee(ownerQq, OWNER_BROWSER_TOOL), false)

    await claim(owner, authenticated, 14, 'native-browser', '/browser 查阅公开网页')
    assert.equal(await canSee(owner, OWNER_BROWSER_TOOL), true)
    assert.match(await invoke(owner, OWNER_BROWSER_TOOL, { action: 'status' }), /隔离验收的公开网页/)
    localHistoryTool.finishTurn(String(owner.id))
    assert.equal(await canSee(owner, OWNER_BROWSER_TOOL), false)
    assert.deepEqual(browserCalls, [ownerQqId, String(owner.id)])

    /*
     * m110：主人用自然口气派活。
     *
     * 生产里的原话是「你把每天的NAS日报在QQ推送给我吧」—— 解析出来原来是 `{}`，
     * 于是她只能让主人自己去面板改。现在这句话必须整段交给宿主原生代理。
     */
    verified = true
    work('natural-nas', '你把每天的NAS日报在QQ推送给我吧')
    await claim(ownerQq, { kind: 'user' }, 15, 'natural-nas')
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), true)
    // 模型传不传 `text` 都一样：宿主只认主人当前消息的原文。
    assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new', text: '模型自己拼的任务' }), /native-owner-work-fixture/)
    assert.deepEqual(queued.at(-1), {
      key: 'trusted-natural-nas', text: '你把每天的NAS日报在QQ推送给我吧',
      target: { authorized: queued.at(-1)?.target.authorized },
    })
    assert.equal(await canSee(ownerQq, OWNER_WORK_TOOL), false, '同一证明仅提交一次')

    // 闲聊 / 只读查询仍然不算派活：宿主必须 fail-closed，不能顺手改配置。
    const chatCases = [['natural-chat', '今天吃什么', 16], ['natural-read', '看看之前的对话', 17]] as const
    for (const [messageId, text, turn] of chatCases) {
      work(messageId, text)
      await claim(ownerQq, { kind: 'user' }, turn, messageId)
      assert.match(await invoke(ownerQq, OWNER_WORK_TOOL, { operation: 'new' }), /OWNER_INTENT_REQUIRED/)
      assert.equal(queued.length, submitted + 1, `「${text}」不应提交任何宿主操作`)
    }
  } finally {
    localHistoryTool.dispose()
    for (const detach of leave) detach()
  }
})
