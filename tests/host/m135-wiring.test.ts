import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry } from '@deepseek-ai/dsh-agent'
import { SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolRuntime } from '@deepseek-ai/dsh-tools'

import { PANEL_ROUTES } from '../../src/host/dsh/client-routes.ts'
import { composeCompanion } from '../../src/index.ts'
import { createFixturePersona } from './synthetic-persona.ts'

function createPanelHost() {
  const ctx = new Context()
  new SystemPrompt(ctx, {})
  new ToolRuntime(ctx, { mode: 'native' })
  new AgentRegistry(ctx)
  type Handle = (request: IncomingMessage, response: ServerResponse) => Promise<void>
  let handler: Handle | undefined
  ctx.provide('webServer', {
    register(route: { handler: Handle }) {
      handler = route.handler
      return () => { handler = undefined }
    },
  })
  ctx.provide('connection', { requestRejection: () => undefined })

  async function request<T>(path: string, body?: unknown): Promise<{ status: number; body: { data?: T; error?: { code: string; message: string } } }> {
    assert.ok(handler)
    const req = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      url: path,
      method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'localhost', cookie: 'dsh_panel_csrf=csrf-m135', 'x-dsh-csrf': 'csrf-m135' },
    })
    let raw = ''
    const res = {
      statusCode: 0,
      setHeader() {},
      end(payload: string) { raw = payload },
    }
    await handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
    return { status: res.statusCode, body: JSON.parse(raw) as { data?: T; error?: { code: string; message: string } } }
  }

  return { ctx, request }
}

test('0.1.0-m135 面板待看队列接入、动态排入日程与 life.calendar 阶段字段透传', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'dsh-m135-wiring-'))
  const personaDir = join(dataDir, 'persona')
  createFixturePersona(personaDir)
  const date = '2026-12-07'
  let clock = Date.parse(`${date}T08:00:00+08:00`)
  const host = createPanelHost()
  const run = await composeCompanion(host.ctx, {
    dataDir,
    personaDir,
    ownerUin: '110033',
    now: () => clock,
    nowIso: new Date(clock).toISOString(),
    timezoneOffset: '+08:00',
    browseNews: async () => [],
    browseZhihu: async () => [],
    browseXiaoheihe: async () => [],
    browseStudy: async () => [],
    enableOutbound: false,
  })
  try {

  // 1) 初始待看清单为空且返回 stats
  const initialQueue = await host.request<{ items: readonly unknown[]; stats: Record<string, number> }>(
    PANEL_ROUTES.sharingWatchQueue,
  )
  assert.equal(initialQueue.status, 200)
  assert.equal(initialQueue.body.data?.items.length, 0)
  assert.deepEqual(initialQueue.body.data?.stats, { queued: 0, scheduled: 0, watching: 0, watched: 0, failed: 0 })

  // 2) 非法链接（私网/无链接）返回 400 INVALID_ARGUMENT
  const invalidAdd = await host.request(PANEL_ROUTES.sharingWatchQueueAdd, {
    text: '看看这个 http://127.0.0.1:8080/secret',
  })
  assert.equal(invalidAdd.status, 400)
  assert.equal(invalidAdd.body.error?.code, 'INVALID_ARGUMENT')
  assert.match(invalidAdd.body.error?.message ?? '', /未识别到有效的/)

  // 3) 晨间 08:00 日历视图：未来块仅展示 plannedTitle 与 phase='planned'，不剧透 actualSummary
  const morningCal = await host.request<{
    blocks: readonly {
      blockId: string
      phase?: string
      plannedTitle?: string
      actualSummary?: string
      replanReason?: string
      replanTrigger?: string
      startIso?: string
      kind: string
    }[]
  }>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
  assert.equal(morningCal.status, 200)
  const morningBlocks = morningCal.body.data?.blocks ?? []
  assert.ok(morningBlocks.length > 0)
  const futureMorning = morningBlocks.filter((b) => Date.parse(b.startIso ?? '') > clock)
  assert.ok(futureMorning.length > 0)
  for (const blk of futureMorning) {
    assert.ok(blk.phase === 'planned' || blk.phase === 'replanned', `unexpected phase=${blk.phase}`)
    assert.ok(blk.plannedTitle && blk.plannedTitle.length > 0)
    assert.equal(blk.actualSummary, undefined)
  }

  // 4) 面板拖入一条 B 站分享文案：入队并调用 replanRemainingDay('shared-link') 排入当天未来空档
  const added = await host.request<{
    items: readonly { queueId: string; platform: string; status: string; scheduledBlockId?: string }[]
    stats: { scheduled: number; queued: number }
  }>(PANEL_ROUTES.sharingWatchQueueAdd, {
    text: '【古籍纸张修补实录】 https://www.bilibili.com/video/BV1xx411c7mD?spm_id_from=333',
    note: '下午有空帮我看看',
  })
  assert.equal(added.status, 200)
  const addedItem = added.body.data?.items[0]
  assert.ok(addedItem)
  assert.equal(addedItem.platform, 'bilibili')
  assert.ok(addedItem.status === 'scheduled' || addedItem.status === 'queued')

  const afterAddCal = await host.request<{
    blocks: readonly {
      blockId: string
      kind: string
      phase?: string
      plannedTitle?: string
      replanReason?: string
      replanTrigger?: string
    }[]
  }>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
  assert.equal(afterAddCal.status, 200)
  const watchBlock = afterAddCal.body.data?.blocks.find((b) => b.kind === 'watch-shared-link')
  if (addedItem.status === 'scheduled') {
    assert.ok(watchBlock, 'scheduled watch item should appear on life.calendar')
    assert.equal(watchBlock.phase, 'replanned')
    assert.equal(watchBlock.replanTrigger, 'shared-link')
    assert.ok(watchBlock.replanReason && watchBlock.replanReason.includes('B 站'))
  }

  // 5) 推进时间到 14:00 触发 proactiveTick：已完成块出现 actualSummary 与 phase='completed'
  clock = Date.parse(`${date}T14:00:00+08:00`)
  run.proactiveTick({ nowMs: clock })
  const afternoonCal = await host.request<{
    blocks: readonly {
      blockId: string
      phase?: string
      actualSummary?: string
      status: string
    }[]
  }>(`${PANEL_ROUTES.lifeCalendar}?range=day&date=${date}`)
  assert.equal(afternoonCal.status, 200)
  const completed = (afternoonCal.body.data?.blocks ?? []).filter((b) => b.phase === 'completed')
  assert.ok(completed.length > 0, 'afternoon calendar should contain completed blocks')
  for (const blk of completed) {
    assert.ok(typeof blk.actualSummary === 'string' && blk.actualSummary.length >= 10)
    assert.equal(/\d/.test(blk.actualSummary), false, `actualSummary 不应含数字指标: ${blk.actualSummary}`)
  }

  // 6) 从待看清单移除条目
  const removed = await host.request<{ items: readonly unknown[]; stats: Record<string, number> }>(
    PANEL_ROUTES.sharingWatchQueueRemove,
    { queueId: addedItem.queueId },
  )
  assert.equal(removed.status, 200)
  assert.equal(removed.body.data?.items.length, 0)
  } finally {
    run.dispose()
    await host.ctx.stop?.()
    rmSync(dataDir, { recursive: true, force: true })
  }
})
