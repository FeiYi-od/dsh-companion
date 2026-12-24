/**
 * 0.1.0-m190：平台掉线检测、优先自重连、Agent 跨在线平台求助（含未完话头记忆收口）与方糖推送单测。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'

import {
  createConnectionAlertService,
  detectWebhookProvider,
  normalizeBarkUrl,
  normalizePushPlusToken,
  normalizeServerChanKey,
  normalizeWebhookUrl,
} from '../../src/host/dsh/connection-alert.ts'

function tempDir(): string {
  return mkdtempSync(path.join(tmpdir(), 'dsh-conn-alert-'))
}

test('从未连上过的平台保持离线时绝不触发任何提醒', async () => {
  const dir = tempDir()
  try {
    let agentCalls = 0
    const svc = createConnectionAlertService({
      dataDir: dir,
      notifyViaAgent: async () => {
        agentCalls += 1
        return { ok: true, viaPlatform: 'wechat', detail: 'sent' }
      },
    })
    for (let i = 0; i < 4; i += 1) {
      await svc.evaluate([
        { id: 'qq', state: { kind: 'disconnected', reason: '未登录' } },
        { id: 'xiaohongshu', state: { kind: 'not-implemented', reason: '未接入' } },
      ])
    }
    assert.equal(agentCalls, 0)
    assert.equal(svc.snapshot().events.length, 0)
    assert.equal(svc.snapshot().platforms.find((p) => p.platform === 'qq')?.everConnected, false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('已连上过的平台掉线时优先尝试自动重连，自愈成功则不打扰主人', async () => {
  const dir = tempDir()
  try {
    let reconnectCalls = 0
    let agentCalls = 0
    const svc = createConnectionAlertService({
      dataDir: dir,
      attemptReconnect: async (p) => {
        reconnectCalls += 1
        return p === 'qq'
      },
      notifyViaAgent: async () => {
        agentCalls += 1
        return { ok: true, viaPlatform: 'wechat', detail: 'sent' }
      },
    })
    // 先确认连上过
    await svc.evaluate([{ id: 'qq', state: { kind: 'connected', account: '12345' } }])
    // 发现掉线立刻优先尝试自动重连
    await svc.evaluate([{ id: 'qq', state: { kind: 'disconnected', reason: 'WS 断开' } }])
    assert.equal(reconnectCalls, 1)
    assert.equal(agentCalls, 0, '自重连成功不应打扰主人')
    assert.equal(svc.snapshot().events[0]?.kind, 'reconnected')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('自重连失败后通过其他在线平台由 Agent 联系主人、写入未完话头、推方糖，恢复后自动收口', async () => {
  const dir = tempDir()
  try {
    let clock = Date.parse('2026-12-24T04:00:00Z')
    const agentNotifies: Array<{ droppedPlatform: string; onlinePlatforms: readonly string[] }> = []
    const resolvedThreads: string[] = []
    const serverChanPayloads: Array<{ url: string; body: string }> = []

    const svc = createConnectionAlertService({
      dataDir: dir,
      now: () => clock,
      attemptReconnect: async () => false,
      notifyViaAgent: async (input) => {
        agentNotifies.push({ droppedPlatform: input.droppedPlatform, onlinePlatforms: input.onlinePlatforms })
        return { ok: true, viaPlatform: 'wechat', memoryId: 'mem_open_qq_1', detail: '主人，我的QQ掉了' }
      },
      resolveOpenThread: async (memoryId) => {
        resolvedThreads.push(memoryId)
      },
      fetchImpl: (async (url: string | URL, init?: RequestInit) => {
        serverChanPayloads.push({ url: String(url), body: String(init?.body ?? '') })
        return new Response(JSON.stringify({ code: 0, message: 'success' }), { status: 200 })
      }) as typeof fetch,
    })

    const pub = svc.updateConfig({
      notifyViaServerChan: true,
      serverChanKey: 'SCT1234567890ABCDEF',
    })
    assert.equal(pub.serverChanConfigured, true)
    assert.equal(pub.serverChanKeyMask, 'SCT1****CDEF')
    assert.equal('serverChanKey' in pub, false, '对外配置不得泄露明文 SendKey')

    // 1. QQ 和微信均先连上过
    await svc.evaluate([
      { id: 'qq', state: { kind: 'connected' } },
      { id: 'wechat', state: { kind: 'connected' } },
    ])

    // 2. QQ 掉线、微信在线、自重连失败 → 发现掉线立刻触发 Agent 跨平台求助 + 方糖推送
    clock += 60_000
    await svc.evaluate([
      { id: 'qq', state: { kind: 'disconnected', reason: '被踢下线' } },
      { id: 'wechat', state: { kind: 'connected' } },
    ])

    assert.equal(agentNotifies.length, 1)
    assert.equal(agentNotifies[0]?.droppedPlatform, 'qq')
    assert.deepEqual(agentNotifies[0]?.onlinePlatforms, ['wechat'])
    assert.equal(serverChanPayloads.length, 1)
    assert.ok(serverChanPayloads[0]?.url.includes('sctapi.ftqq.com/SCT1234567890ABCDEF.send'))
    const decodedBody = decodeURIComponent(serverChanPayloads[0]?.body ?? '')
    assert.ok(decodedBody.includes('【掉线提醒】QQ'), '标题应直观标明掉线平台')
    assert.ok(decodedBody.includes('被踢下线'), '正文应包含掉线原因')

    // 3. 同一轮持续掉线不重复刷屏
    clock += 60_000
    await svc.evaluate([
      { id: 'qq', state: { kind: 'disconnected', reason: '被踢下线' } },
      { id: 'wechat', state: { kind: 'connected' } },
    ])
    assert.equal(agentNotifies.length, 1)
    assert.equal(serverChanPayloads.length, 1)

    // 4. QQ 恢复在线后自动收口未完话头记忆
    clock += 60_000
    await svc.evaluate([
      { id: 'qq', state: { kind: 'connected' } },
      { id: 'wechat', state: { kind: 'connected' } },
    ])
    assert.deepEqual(resolvedThreads, ['mem_open_qq_1'])
    assert.equal(svc.snapshot().events[0]?.kind, 'recovered')

    // 5. 关闭外部「掉线提醒」后再次掉线：不再推方糖，但 Agent 依然立即跨在线平台联系主人（无冷却阻塞）
    svc.updateConfig({ enabled: false })
    clock += 30_000
    await svc.evaluate([
      { id: 'qq', state: { kind: 'disconnected', reason: '登录过期' } },
      { id: 'wechat', state: { kind: 'connected' } },
    ])
    assert.equal(agentNotifies.length, 2, '即使关闭外部掉线提醒，Agent 仍应通过其他在线平台联系主人')
    assert.equal(serverChanPayloads.length, 1, '关闭外部掉线提醒后不应再触发方糖推送')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('多渠道智能粘贴归一化、SSRF 防护与 PushPlus/Bark/Webhook/Telegram 并行兜底推送', async () => {
  assert.equal(normalizeServerChanKey('https://sctapi.ftqq.com/SCT9988776655AA.send'), 'SCT9988776655AA')
  assert.equal(normalizePushPlusToken('https://www.pushplus.plus/send?token=abc1234567890xyz'), 'abc1234567890xyz')
  assert.equal(normalizeBarkUrl('MyBarkDeviceKey12345'), 'https://api.day.app/MyBarkDeviceKey12345')
  assert.equal(detectWebhookProvider('https://oapi.dingtalk.com/robot/send?access_token=abc'), 'dingtalk')
  assert.equal(detectWebhookProvider('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=abc'), 'wecom')
  assert.equal(detectWebhookProvider('https://open.feishu.cn/open-apis/bot/v2/hook/abc'), 'feishu')
  assert.throws(() => normalizeWebhookUrl('http://127.0.0.1:8080/hook'), /HTTPS/)
  assert.throws(() => normalizeWebhookUrl('https://192.168.1.10/hook'), /内网/)

  const dir = tempDir()
  try {
    const calledUrls: string[] = []
    const svc = createConnectionAlertService({
      dataDir: dir,
      attemptReconnect: async () => false,
      fetchImpl: (async (url: string | URL) => {
        calledUrls.push(String(url))
        return new Response(JSON.stringify({ code: 200, errcode: 0, ok: true }), { status: 200 })
      }) as typeof fetch,
    })

    const pub = svc.updateConfig({
      notifyViaPushPlus: true,
      pushPlusToken: 'pp_token_1234567890',
      notifyViaBark: true,
      barkUrl: 'MyBarkDeviceKey12345',
      notifyViaWebhook: true,
      webhookUrl: 'https://open.feishu.cn/open-apis/bot/v2/hook/test123456',
      notifyViaTelegram: true,
      telegramBotToken: '123456789:ABCDEFghijklmnopQRSTUVwxyz',
      telegramChatId: '987654321',
    })
    assert.equal(pub.pushPlusConfigured, true)
    assert.equal(pub.barkConfigured, true)
    assert.equal(pub.webhookProvider, 'feishu')
    assert.equal(pub.telegramConfigured, true)
    assert.equal('pushPlusToken' in pub, false)
    assert.equal('telegramBotToken' in pub, false)

    await svc.evaluate([{ id: 'wechat', state: { kind: 'connected' } }])
    await svc.evaluate([{ id: 'wechat', state: { kind: 'disconnected', reason: '登录过期' } }])

    assert.ok(calledUrls.some((u) => u.includes('pushplus.plus/send')))
    assert.ok(calledUrls.some((u) => u.includes('api.day.app/MyBarkDeviceKey12345')))
    assert.ok(calledUrls.some((u) => u.includes('open.feishu.cn/open-apis/bot/v2/hook/test123456')))
    assert.ok(calledUrls.some((u) => u.includes('api.telegram.org/bot')))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
