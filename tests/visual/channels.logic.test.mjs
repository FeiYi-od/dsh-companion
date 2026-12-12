/**
 * 微信 / 小黑盒 / 知乎通道 API 与面板纯逻辑单测
 *
 * 跑法：node --experimental-strip-types --test tests/visual/channels.logic.test.mjs
 */

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  callWechat,
  formatWechatBackendLabel,
  isVerifiedWechatAlias,
  summarizeWechatContacts,
} from '../../client/api/wechat.ts'
import {
  callXiaoheihe,
  isXiaoheiheWriteCircuitOpen,
} from '../../client/api/xiaoheihe.ts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '../..')

test('callWechat：通过 wechat/proxy 透传 path/method/query/body 并解包成功响应', async () => {
  const calls = []
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async (routePath, payload) => {
      calls.push({ routePath, payload })
      if (payload.path === '/state') {
        return {
          data: {
            loggedIn: true,
            backend: 'wechatpadpro',
            connected: true,
            selfWxid: 'wxid_demo001',
            selfAlias: 'alias_demo01',
            selfNickname: '测试昵称',
            polling: true,
            delivered: 3,
            pending: 0,
            seq: 10,
            port: 6722,
            version: 1,
          },
        }
      }
      if (payload.path === '/config' && payload.method === 'POST') {
        return { data: { config: { backend: 'agent-wechat' }, reconnected: true } }
      }
      return { data: { ok: false, reason: '通道拒绝请求' } }
    },
  }

  const state = await callWechat(transport, '/state')
  assert.equal(state.loggedIn, true)
  assert.equal(state.backend, 'wechatpadpro')

  const saved = await callWechat(transport, '/config', {
    method: 'POST',
    query: { dryRun: '0' },
    body: { backend: 'agent-wechat', endpointUrl: 'http://127.0.0.1:8787' },
  })
  assert.equal(saved.reconnected, true)

  assert.equal(calls[0].routePath, 'wechat/proxy')
  assert.deepEqual(calls[0].payload, { path: '/state', method: 'GET' })
  assert.deepEqual(calls[1].payload, {
    path: '/config',
    method: 'POST',
    query: { dryRun: '0' },
    body: { backend: 'agent-wechat', endpointUrl: 'http://127.0.0.1:8787' },
  })

  await assert.rejects(
    () => callWechat(transport, '/contacts'),
    /通道拒绝请求/,
  )
})

test('callXiaoheihe：通过 xiaoheihe/proxy 透传参数并在 ok=false 时抛错', async () => {
  const calls = []
  const transport = {
    kind: 'ipc',
    nonce: () => 'test-nonce',
    invoke: async (routePath, payload) => {
      calls.push({ routePath, payload })
      if (payload.path === '/feed') {
        return { data: { items: [{ linkId: 'link-1', title: '只读预览', summary: '摘要', authorId: 'u1', authorName: '作者A', createdAt: '2026-12-04T00:00:00Z' }] } }
      }
      return { data: { ok: false, reason: '未登录小黑盒' } }
    },
  }

  const feed = await callXiaoheihe(transport, '/feed', { query: { limit: '5' } })
  assert.equal(feed.items.length, 1)
  assert.equal(calls[0].routePath, 'xiaoheihe/proxy')
  assert.deepEqual(calls[0].payload, { path: '/feed', method: 'GET', query: { limit: '5' } })

  await assert.rejects(
    () => callXiaoheihe(transport, '/profile'),
    /未登录小黑盒/,
  )
})

test('微信工具函数：严格区分真实 alias 与 wxid_* 占位并准确格式化后端标签', () => {
  assert.equal(isVerifiedWechatAlias('demo_alias_01'), true)
  assert.equal(isVerifiedWechatAlias('wxid_abc12345'), false)
  assert.equal(isVerifiedWechatAlias('room@chatroom'), false)
  assert.equal(isVerifiedWechatAlias(''), false)
  assert.equal(isVerifiedWechatAlias(undefined), false)

  const summary = summarizeWechatContacts([
    { wxid: 'wxid_001', alias: 'real_user_a', nickname: '甲' },
    { wxid: 'wxid_002', alias: 'wxid_002', nickname: '乙' },
    { wxid: 'wxid_003', nickname: '丙' },
  ])
  assert.deepEqual(summary, {
    total: 3,
    verifiedAliasCount: 1,
    pendingWxidCount: 2,
  })

  assert.equal(formatWechatBackendLabel('wechatpadpro'), 'WeChatPadPro Docker')
  assert.equal(formatWechatBackendLabel('agent-wechat'), 'agent-wechat Rust')
  assert.match(formatWechatBackendLabel('gewechat'), /预留槽位/)
  assert.match(formatWechatBackendLabel('onebot11-bridge'), /预留槽位/)
})

test('isXiaoheiheWriteCircuitOpen：同时兼容 writeCircuitOpen 与 signer.tripped', () => {
  assert.equal(isXiaoheiheWriteCircuitOpen(undefined), false)
  assert.equal(
    isXiaoheiheWriteCircuitOpen({
      loggedIn: true,
      polling: true,
      delivered: 0,
      pending: 0,
      port: 6741,
      writeCircuitOpen: true,
    }),
    true,
  )
  assert.equal(
    isXiaoheiheWriteCircuitOpen({
      loggedIn: true,
      polling: true,
      delivered: 0,
      pending: 0,
      port: 6741,
      signer: { tripped: true, reason: '签名校验失败' },
    }),
    true,
  )
  assert.equal(
    isXiaoheiheWriteCircuitOpen({
      loggedIn: true,
      polling: true,
      delivered: 0,
      pending: 0,
      port: 6741,
      writeCircuitOpen: false,
      signer: { tripped: false },
    }),
    false,
  )
})

test('面板接线与传输隔离检查：PlatformsPage 已接管 wechat/xiaoheihe 且面板无模块级可变 transport', () => {
  const platformsPage = readFileSync(path.join(ROOT, 'client/pages/platforms/PlatformsPage.tsx'), 'utf8')
  const wechatPanel = readFileSync(path.join(ROOT, 'client/pages/platforms/WechatPanel.tsx'), 'utf8')
  const xiaoheihePanel = readFileSync(path.join(ROOT, 'client/pages/platforms/XiaoheihePanel.tsx'), 'utf8')
  const zhihuPanel = readFileSync(path.join(ROOT, 'client/pages/platforms/ZhihuPanel.tsx'), 'utf8')

  assert.match(platformsPage, /PANEL_FOR[\s\S]*'wechat'[\s\S]*'xiaoheihe'/)
  assert.match(platformsPage, /<WechatPanel/)
  assert.match(platformsPage, /<XiaoheihePanel/)

  for (const [name, src] of [
    ['WechatPanel.tsx', wechatPanel],
    ['XiaoheihePanel.tsx', xiaoheihePanel],
    ['ZhihuPanel.tsx', zhihuPanel],
  ]) {
    assert.ok(!/\blet\s+\w*transport\w*/iu.test(src), `${name} 不得声明模块级可变 transport 变量`)
  }

  assert.match(zhihuPanel, /\/profile/, 'ZhihuPanel 应刷新 GET /profile')
})
