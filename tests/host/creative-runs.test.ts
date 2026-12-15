import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { diagnoseCreativeArtifact, validateCreativeArtifact } from '../../src/core/life/creative-artifacts.ts'
import { handlePanelRequest, PANEL_ROUTES, type PanelRouteDeps, type PanelRequest } from '../../src/host/dsh/client-routes.ts'
import { creativeCallCost } from '../../src/host/dsh/creative-writer.ts'
import { createCreativeRuns, type CreativeRunInput, type CreativeWriteRequest, type CreativeWriteResult } from '../../src/host/dsh/creative-runs.ts'

const instant = Date.parse('2026-12-03T09:00:00Z')
const input: CreativeRunInput = {
  identity: 'persona-a/world-a', dateKey: '2026-12-03', blockId: 'writing-1', nowMs: instant,
  project: {
    projectId: 'series-a', title: '旧房故事', format: '短篇连载', purpose: '围绕住户一起整理旧房的经历写作',
    outline: ['先整理门厅'], sessionsPerWeek: 2, sessionMinutes: 30,
  },
  character: '角色善于记物件的细节', world: '旧城，窗外能看到石桥',
}

const chapterBody = '她把钥匙放在窗台，又回到门厅，将两把平日没人认领的雨伞摆回架上。'

test('创作任务保留真实成稿，同一日程只写一次，同世界和项目按章续写', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const requests: CreativeWriteRequest[] = []
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write(request) {
      requests.push(request)
      return { ok: true, body: '# 门厅\n\n' + chapterBody, model: 'fixture-writer' }
    },
  })
  const first = await runs.run(input)
  assert.equal(first.state, 'written')
  assert.ok('work' in first)
  assert.deepEqual([first.work.title, first.work.body, first.work.model], ['门厅', chapterBody, 'fixture-writer'])
  assert.equal(first.work.artifactKind, 'fiction')
  assert.equal(first.work.filename, undefined)
  assert.equal(first.work.reservedTokens, 32_768)
  assert.equal(first.work.tokenBudget, 65_536)
  assert.deepEqual(await runs.run({ ...input, project: { ...input.project, projectId: 'unexpected' } }), {
    state: 'existing', work: first.work,
  })
  assert.equal(requests.length, 1)
  assert.deepEqual(requests[0]?.tools, [])
  assert.equal(JSON.parse(requests[0]?.user ?? '{}').chapterOutline, '先整理门厅')
  assert.equal(runs.get('persona-b/world-a', first.work.workId), undefined)
  assert.deepEqual(runs.get(input.identity, first.work.workId), first.work)

  const second = await runs.run({ ...input, blockId: 'writing-2' })
  assert.ok('work' in second)
  assert.equal(second.work.chapter, 2)
  const continuation = JSON.parse(requests[1]?.user ?? '{}')
  assert.equal(continuation.chapterOutline, undefined)
  assert.deepEqual(continuation.previous, { title: '门厅', body: chapterBody, chapter: 1 })
  assert.match(requests[1]?.system ?? '', /大纲写完后继续编号/u)
  await runs.run({ ...input, blockId: 'writing-3', project: { ...input.project, projectId: 'series-b' } })
  await runs.run({ ...input, identity: 'persona-a/world-b' })
  for (const request of requests.slice(2)) {
    const independent = JSON.parse(request.user)
    assert.equal(independent.chapter, 1)
    assert.equal(independent.previous, undefined)
  }
  assert.equal(runs.forDateRange(input.identity, input.dateKey, input.dateKey).length, 3)
})

test('创作失败和仅标题输出均不保存，重试有冷却且按时段限次', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = instant
  let calls = 0
  const runs = createCreativeRuns(db, {
    now: () => now, retryMs: 100,
    async write() { return ++calls === 1 ? { ok: false } : { ok: true, body: '# 只有标题' } },
  })
  assert.deepEqual(await runs.run(input), { state: 'failed' })
  assert.deepEqual(runs.recent(input.identity), [])
  assert.deepEqual(await runs.run(input), { state: 'deferred' })
  now += 100
  assert.deepEqual(await runs.run(input), { state: 'failed' })
  now += 100
  assert.deepEqual(await runs.run(input), { state: 'deferred' })
  assert.deepEqual(runs.recent(input.identity), [])
  assert.equal(calls, 2)
})

test('持久租约序列化同一作品时段，过期的模型结果不能覆盖后来保存的章节', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = instant
  let release = (_result: CreativeWriteResult) => {}
  const old = createCreativeRuns(db, {
    now: () => now, timeoutMs: 60_000,
    async write() { return await new Promise<CreativeWriteResult>((resolve) => { release = resolve }) },
  })
  const current = createCreativeRuns(db, {
    now: () => now,
    async write() { return { ok: true, title: '本次有效稿', body: chapterBody } },
  })
  const started = old.run(input)
  assert.deepEqual(await current.run(input), { state: 'deferred' })
  assert.deepEqual(await current.run({ ...input, blockId: 'writing-2' }), { state: 'deferred' })
  now += 75_000
  assert.deepEqual(await current.run(input).then(({ state }) => state), 'written')
  release({ ok: true, title: '超时后的旧稿', body: '这篇不应覆盖新稿。' })
  assert.deepEqual(await started, { state: 'failed' })
  assert.deepEqual(current.recent(input.identity).map(({ title, chapter }) => [title, chapter]), [['本次有效稿', 1]])
})

test('卸载时取消正在执行的创作，已经开始的模型不能把结果写入成稿', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let signal: AbortSignal | undefined
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write(request) {
      signal = request.signal
      return await new Promise<CreativeWriteResult>(() => {})
    },
  })
  const pending = runs.run(input)
  await Promise.resolve()
  runs.dispose()
  assert.deepEqual(await pending, { state: 'failed' })
  assert.equal(signal?.aborted, true)
  assert.deepEqual(runs.recent(input.identity), [])
})

test('旧版 SQLite 成稿升级后保留正文与作品 ID，显示为小说并可继续编号', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`CREATE TABLE companion_creative_run (
    identity TEXT NOT NULL, day TEXT NOT NULL, block_id TEXT NOT NULL,
    project_id TEXT NOT NULL, project_title TEXT NOT NULL,
    work_id TEXT NOT NULL UNIQUE, attempts INTEGER NOT NULL,
    lease_token TEXT, lease_until INTEGER NOT NULL, retry_at INTEGER NOT NULL,
    chapter INTEGER, title TEXT, body TEXT, created_at TEXT, model TEXT,
    PRIMARY KEY (identity, day, block_id), UNIQUE (identity, project_id, chapter)
  ) WITHOUT ROWID`)
  db.prepare('INSERT INTO companion_creative_run VALUES (?, ?, ?, ?, ?, ?, 1, NULL, 0, 0, 1, ?, ?, ?, ?)')
    .run(input.identity, '2026-12-02', 'writing-prior', input.project.projectId, input.project.title,
      'legacy-1', '老门厅', chapterBody, '2026-12-02T09:00:00Z', 'legacy-model')
  let prompt: Record<string, unknown> | undefined
  const deps = {
    now: () => instant,
    async write({ user }: CreativeWriteRequest): Promise<CreativeWriteResult> {
      prompt = JSON.parse(user)
      return { ok: true, body: chapterBody }
    },
  }
  createCreativeRuns(db, deps)
  const upgraded = createCreativeRuns(db, deps)
  const old = upgraded.get(input.identity, 'legacy-1')
  assert.ok(old)
  assert.deepEqual([old.artifactKind, old.body, old.filename, old.tokenBudget, old.reservedTokens],
    ['fiction', chapterBody, undefined, undefined, undefined])
  assert.equal(upgraded.get('other-persona', 'legacy-1'), undefined)
  assert.equal((await upgraded.run(input)).state, 'written')
  assert.equal(prompt?.chapter, 2)
  assert.deepEqual(prompt?.previous, { chapter: 1, title: '老门厅', body: chapterBody })
})

test('脚本只保存经过校验的单文件，接续修订读取同类型上一稿，预算横跨两次尝试', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = instant
  const requests: CreativeWriteRequest[] = []
  const code = 'const names = ["杏", "梅"];\nconsole.log(names.join("、"));'
  const runs = createCreativeRuns(db, {
    now: () => now, retryMs: 100,
    async write(request) {
      requests.push(request)
      return { ok: true, body: requests.length === 1 ? '这是一段说明，没有脚本。' : code }
    },
  })
  const project = { ...input.project, artifactKind: 'script' as const, tokenBudget: 10_001, maxArtifactBytes: 4096 }
  assert.deepEqual(await runs.run({ ...input, project }), { state: 'failed' })
  assert.deepEqual(runs.recent(input.identity), [])
  now += 100
  const first = await runs.run({ ...input, project: { ...project, tokenBudget: 9000 } })
  assert.equal(first.state, 'written')
  assert.ok('work' in first)
  assert.deepEqual([first.work.artifactKind, first.work.filename, first.work.reservedTokens, first.work.tokenBudget],
    ['script', 'draft.mjs', 9000, 9000])
  assert.deepEqual(requests.map(({ artifactKind, attemptTokenBudget, maxArtifactBytes, tools }) =>
    [artifactKind, attemptTokenBudget, maxArtifactBytes, tools]), [
    ['script', 5000, 4096, []], ['script', 4000, 4096, []],
  ])
  assert.ok(requests.every((request) => request.maxTokens <= request.attemptTokenBudget))
  assert.match(requests[0]?.system ?? '', /不执行代码/u)
  const next = await runs.run({ ...input, blockId: 'writing-2', project })
  assert.equal(next.state, 'written')
  const previous = JSON.parse(requests[2]?.user ?? '{}').previous
  assert.deepEqual(previous, { chapter: 1, title: '修订 1', filename: 'draft.mjs', body: code })
})

test('超出作品字节上限的稿件即使模型成功也不写入数据库', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write() { return { ok: true, title: '太长的正文', body: chapterBody.repeat(5) } },
  })
  const project = { ...input.project, artifactKind: 'essay' as const, maxArtifactBytes: 140 }
  assert.deepEqual(await runs.run({ ...input, project }), { state: 'failed' })
  assert.equal(runs.recent(input.identity).length, 0)
})

test('已校验的单页游戏保存后保留同一份离线策略与文件名', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const html = '<!doctype html><html><head><title>数杏子</title></head><body><button id="count">摘一个</button>'
    + '<script>const button = document.getElementById("count"); let total = 0; '
    + 'button.addEventListener("click", () => { total += 1; button.textContent = total; });</script></body></html>'
  const artifact = validateCreativeArtifact('game', html, 4096)
  assert.ok(artifact)
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write() { return { ok: true, body: artifact.body } },
  })
  const project = { ...input.project, artifactKind: 'game' as const, maxArtifactBytes: 4096 }
  const result = await runs.run({ ...input, project })
  assert.equal(result.state, 'written')
  assert.ok('work' in result)
  assert.equal(result.work.filename, 'game.html')
  assert.equal(result.work.body, artifact.body)
  assert.equal(result.work.body.match(/Content-Security-Policy/gu)?.length, 1)
})


test('后台任务在调用模型前可查询，同项目去重并持久化阶段、用量和失败原因', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = instant
  let calls = 0
  let release!: (result: CreativeWriteResult) => void
  let calling!: () => void
  const called = new Promise<void>((resolve) => { calling = resolve })
  const runs = createCreativeRuns(db, {
    now: () => now,
    async write(request) {
      calls++
      assert.equal(request.attemptTokenBudget, 4000)
      assert.ok(creativeCallCost(request, 256) <= request.attemptTokenBudget)
      request.onProgress?.({ stage: 'calling-model', model: 'fixture/actual', tokensUsed: 123 })
      calling()
      return await new Promise<CreativeWriteResult>((resolve) => { release = resolve })
    },
  })
  assert.equal(runs.settings().perRunTokenLimit, 64_000)
  assert.equal(runs.saveSettings(4000).perRunTokenLimit, 4000)
  assert.throws(() => runs.saveSettings(3999), /4000/u)
  assert.throws(() => runs.saveSettings(256001), /256000/u)
  const started = runs.start(input, { model: 'fixture/configured' })
  assert.equal(started.state, 'running')
  assert.ok(started.completion)
  assert.equal(calls, 0)
  assert.deepEqual(runs.jobs(input.identity).activeJobs, [started.job])
  assert.deepEqual(runs.jobs('other-persona'), { activeJobs: [], recentJobs: [] })
  assert.equal(started.job.stage, 'preparing')
  assert.equal(started.job.startedAt, new Date(now).toISOString())
  const duplicate = runs.start({ ...input, blockId: 'another-slot' }, { mode: 'continue', perRunTokenLimit: 8000 })
  assert.equal(duplicate.state, 'running')
  assert.equal(duplicate.job.jobId, started.job.jobId)
  assert.equal(duplicate.completion, started.completion)
  assert.deepEqual(await runs.run({ ...input, blockId: 'legacy-slot' }), { state: 'deferred' })

  await called
  now += 1500
  const [active] = runs.jobs(input.identity).activeJobs
  assert.equal(active?.stage, 'calling-model')
  assert.equal(active?.model, 'fixture/actual')
  assert.equal(active?.tokensUsed, 123)
  assert.equal(active?.elapsedMs, 1500)
  release({ ok: false, reason: '模型返回截断（达到输出 Token 上限）' })
  const finished = await started.completion
  assert.equal(finished.status, 'failed')
  assert.equal(finished.stage, 'failed')
  assert.equal(finished.errorReason, '模型返回截断（达到输出 Token 上限）')
  assert.equal(finished.finishedAt, new Date(now).toISOString())
  assert.deepEqual(runs.jobs(input.identity), { activeJobs: [], recentJobs: [finished] })
  assert.equal(calls, 1)
})

test('重启标记中断任务，释放时段租约并阻止旧稿落库，持久化设置可恢复', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let release!: (result: CreativeWriteResult) => void
  let calling!: () => void
  const called = new Promise<void>((resolve) => { calling = resolve })
  const old = createCreativeRuns(db, {
    now: () => instant,
    async write() {
      calling()
      return await new Promise<CreativeWriteResult>((resolve) => { release = resolve })
    },
  })
  old.saveSettings(128_000)
  const interrupted = old.start(input)
  assert.equal(interrupted.state, 'running')
  await called
  const restarted = createCreativeRuns(db, {
    now: () => instant + 3000,
    async write() { return { ok: true, body: chapterBody } },
  })
  assert.equal(restarted.settings().perRunTokenLimit, 128_000)
  const [failed] = restarted.jobs(input.identity).recentJobs
  assert.equal(failed?.jobId, interrupted.job.jobId)
  assert.equal(failed?.errorReason, '服务重启中断')
  assert.equal(failed?.status, 'failed')
  assert.equal(failed?.elapsedMs, 3000)
  assert.deepEqual(restarted.jobs(input.identity).activeJobs, [])
  release({ ok: true, body: '旧任务回传的稿件' })
  assert.equal((await interrupted.completion)?.status, 'failed')
  const retry = restarted.start(input)
  assert.equal(retry.state, 'running')
  assert.equal((await retry.completion)?.status, 'succeeded')
  assert.deepEqual(restarted.recent(input.identity).map(({ body }) => body), [chapterBody])
})

test('多周续写保留旧版本并传入最近的修订，新一期继续编号且每次独立分配预算', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let now = instant
  const requests: CreativeWriteRequest[] = []
  const runs = createCreativeRuns(db, {
    now: () => now,
    async write(request) {
      requests.push(request)
      return { ok: true, body: chapterBody + ' 稿件 ' + requests.length }
    },
  })
  assert.deepEqual(runs.start(input, { mode: 'continue' }), { state: 'failed', reason: '当前项目暂无同类型稿件可续写' })
  const start = async (dateKey: string, mode: 'next' | 'continue', limit?: number) => {
    now = Date.parse(dateKey)
    const started = runs.start({ ...input, dateKey, nowMs: now }, { mode, perRunTokenLimit: limit })
    assert.equal(started.state, 'running')
    const job = await started.completion
    assert.equal(job?.status, 'succeeded')
    assert.equal(job.stage, 'done')
    assert.ok(job.workId)
    const work = runs.get(input.identity, job.workId)
    assert.ok(work)
    return work
  }
  const original = await start('2026-12-03', 'next')
  const revision = await start('2026-12-10', 'continue', 4000)
  const revisedAgain = await start('2026-12-17', 'continue', 128_000)
  const next = await start('2027-01-07', 'next')
  assert.equal(original.chapter, 1)
  assert.deepEqual([revision.chapter, revision.revision, revisedAgain.chapter, revisedAgain.revision], [1, 2, 1, 3])
  assert.equal(next.chapter, 2)
  assert.deepEqual(runs.get(input.identity, original.workId), original)
  assert.deepEqual(runs.forDateRange(input.identity, '2026-12-10', '2026-12-10'), [revision])
  assert.equal(JSON.parse(requests[1]!.user).previous.body, original.body)
  assert.equal(JSON.parse(requests[2]!.user).previous.body, revision.body)
  assert.equal(JSON.parse(requests[3]!.user).previous.body, revisedAgain.body)
  assert.deepEqual(requests.map(({ attemptTokenBudget }) => attemptTokenBudget), [64_000, 4000, 128_000, 64_000])
  assert.equal(runs.settings().perRunTokenLimit, 64_000)
  assert.equal(runs.progress(input.identity).get(input.project.projectId), 2)
})

test('超时的后台创作保留具体原因并按最近 12 条返回', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const runs = createCreativeRuns(db, {
    now: () => instant, timeoutMs: 10,
    async write() { return await new Promise<CreativeWriteResult>(() => {}) },
  })
  for (let index = 0; index < 13; index++) {
    const started = runs.start({ ...input, blockId: 'manual-' + index })
    assert.equal(started.state, 'running')
    assert.equal((await started.completion)?.errorReason, '创作运行超时')
  }
  assert.equal(runs.jobs(input.identity).recentJobs.length, 12)
  assert.equal(runs.recent(input.identity).length, 0)
})

test('脚本围栏提取和离线语法验收保留安全限制并提供具体诊断', () => {
  const marker = '```'
  const source = [
    'export const values = [2, 4];',
    'for (let i = 0; i < values.length; i++) {',
    '  const heading = "潮汐\\n尺寸\\t\\\"大\\\"";',
    "  const subheading = '它\\'s';",
    '  console.log(`${heading}：${values[i]}`, subheading);',
    '}',
  ].join('\n')
  const response = ['这里是离线工具。', marker + 'txt', '说明', marker, '', marker + 'js', source, marker, '可以直接保存。'].join('\n')
  assert.deepEqual(validateCreativeArtifact('script', response), { body: source, filename: 'draft.mjs' })
  assert.equal(diagnoseCreativeArtifact('script', response), undefined)
  assert.ok(validateCreativeArtifact('script', 'const a = [1]\nconst i = 0\nconsole.log(a[i])'))
  assert.match(diagnoseCreativeArtifact('script', response, 20) ?? '', /^artifact-size:/u)

  const html = (code: string) => '<!doctype html><html><head><title>画布</title></head><body>'
    + '<script>' + code + '</script></body></html>'
  const canvas = html('window.addEventListener("load", () => { const canvas = document.createElement("canvas");'
    + 'document.body.append(canvas); const ctx = canvas.getContext("2d"); ctx.fillRect(0, 0, 5, 5); });')
  const game = validateCreativeArtifact('game', '一个小游戏。\n' + marker + 'html\n' + canvas + '\n' + marker)
  assert.ok(game)
  assert.match(game.body, /connect-src 'none'/u)
  assert.deepEqual(validateCreativeArtifact('game', game.body), game)
  for (const [body, code] of [
    ['const layout =', 'javascript-syntax'],
    ['const api = \\u0066etch;', 'javascript-token'],
    ['const value = `${fetch("example")}`;', 'restricted-api'],
    ['const value = `${1 + eval("2")}`;', 'restricted-api'],
    ['const name = "property"; const values = [1]; console.log(values[name]);', 'computed-member'],
    ['const i = 0; function run(i) { console.log([1][i]); }', 'computed-member'],
    ['const value = "https://example.invalid";', 'remote-resource'],
  ]) {
    assert.equal(diagnoseCreativeArtifact('script', body)?.split(':')[0], code, body)
  }
  for (const name of ['iframe', 'object', 'embed', 'script']) {
    assert.match(diagnoseCreativeArtifact('game', html('document.createElement("' + name + '");')) ?? '', /^restricted-api:/u)
  }
  assert.match(diagnoseCreativeArtifact('game', html('window.open("other.html");')) ?? '', /^restricted-api:/u)
  assert.match(diagnoseCreativeArtifact('game', html('document.write("text");')) ?? '', /^restricted-api:/u)
})

test('NAS 真实边界回归：业务属性、正则、多行模板与字典下标通过，危险调用返回中文诊断', () => {
  const safeScript = [
    'const TIME_RE = /^\\d{2}:\\d{2}$/;',
    'const CODE_RE = /[a-z]+\\/[0-9]+/gi;',
    'const row = { action: "assign", shift: "早班" };',
    'const item = { open: true };',
    'const entry = { src: "值班表-A" };',
    'const obj = { href: "#dock-2" };',
    'const cfg = { write: (line) => line.trim() };',
    'const req = { history: ["08:00"] };',
    'const groups = {};',
    'const counts = {};',
    'const arr = ["08:00", "12:00", "16:00"];',
    'const key = "早班";',
    'const lamp = "east";',
    'item.open = false;',
    'req.history.push(arr[0]);',
    'groups[key] = (groups[key] ?? 0) + 1;',
    'counts[lamp] = (counts[lamp] ?? 0) + 1;',
    'for (const [key, total] of Object.entries(groups)) {',
    '  console.log(key, total);',
    '}',
    'for (let i = 0; i < arr.length - 1; i++) {',
    '  if (TIME_RE.test(arr[i]) && CODE_RE.test("dock/12")) {',
    '    const nextSlot = arr[i + 1];',
    '    const note = cfg.write(`动作：${row.action} 来源：${entry.src} 锚点：${obj.href}\\n下一班：${nextSlot}\\n累计：${groups[key]}/${counts[lamp]}`);',
    '    console.log(note, item.open, req.history.length);',
    '  }',
    '}',
  ].join('\n')
  assert.equal(diagnoseCreativeArtifact('script', safeScript), undefined)
  assert.deepEqual(validateCreativeArtifact('script', safeScript), { body: safeScript, filename: 'draft.mjs' })

  const safeHtml = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head><meta charset="utf-8"><title>潮汐灯阵</title></head>',
    '<body>',
    '  <canvas id="board" width="250" height="250"></canvas>',
    '  <div id="hud"></div>',
    '  <script>',
    '    const canvas = document.getElementById("board");',
    '    const ctx = canvas.getContext("2d");',
    '    const hud = document.getElementById("hud");',
    '    const btn = document.createElement("button");',
    '    const grid = [[1, 0], [0, 1]];',
    '    const counts = { north: 1 };',
    '    const lamp = "north";',
    '    let cursor = 0;',
    '    btn.textContent = `点亮：${grid[0][0] + counts[lamp]}`;',
    '    hud.append(btn);',
    '    window.addEventListener("keydown", (event) => {',
    '      if (event.key === "ArrowRight") cursor = (cursor + 1) % 2;',
    '      ctx.fillRect(cursor * 50, 0, 40, 40);',
    '      btn.textContent = `坐标：${cursor}\n灯数：${grid[0][cursor]}`;',
    '    });',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n')
  const game = validateCreativeArtifact('game', safeHtml)
  assert.ok(game)
  assert.equal(game.filename, 'game.html')
  assert.match(game.body, /<meta http-equiv="Content-Security-Policy"[^>]*connect-src 'none'/u)
  assert.deepEqual(validateCreativeArtifact('game', game.body), game)

  const dangerousCases: readonly [string, RegExp][] = [
    ['fetch("/api/list");', /^restricted-api:.*fetch/u],
    ['eval("1 + 1");', /^restricted-api:.*eval/u],
    ['const fn = Function("return 1"); console.log(fn());', /^restricted-api:.*Function/u],
    ['window.open("other.html");', /^restricted-api:.*window/u],
    ['const el = document.getElementById("hud"); el.innerHTML = "<b>hi</b>";', /^restricted-api:.*innerHTML/u],
    ['document.write("<p>hi</p>");', /^restricted-api:.*document/u],
    ['const obj = {}; console.log(obj["__proto__"]);', /^computed-member:.*__proto__/u],
    ['const k = "location"; console.log(window[k]);', /^restricted-api:.*window/u],
    ['import mod from "node:path"; console.log(mod);', /^restricted-api:.*import/u],
    ['const mod = require("node:path"); console.log(mod);', /^restricted-api:.*require/u],
  ]
  for (const [snippet, expected] of dangerousCases) {
    assert.equal(validateCreativeArtifact('script', snippet), undefined, snippet)
    const reason = diagnoseCreativeArtifact('script', snippet)
    assert.ok(reason, snippet)
    assert.match(reason, expected, snippet)
    assert.match(reason, /[\u4e00-\u9fff]/u, snippet)
  }

  const wrapGame = (snippet: string) =>
    '<!doctype html><html><head><title>测试</title></head><body><div id="hud"></div><script>' + snippet + '</script></body></html>'
  for (const [snippet, expected] of dangerousCases.slice(0, 8)) {
    const html = wrapGame(snippet)
    assert.equal(validateCreativeArtifact('game', html), undefined, snippet)
    const reason = diagnoseCreativeArtifact('game', html)
    assert.ok(reason, snippet)
    assert.match(reason, expected, snippet)
    assert.match(reason, /[\u4e00-\u9fff]/u, snippet)
  }
})

test('harbor-toolbox 真实风格班表脚本可通过运行期校验并保存，含危险调用时拒存', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const harborScript = [
    'const SHIFT_TIME = /^\\d{2}:\\d{2}$/;',
    'const BERTH_CODE = /[a-z]+\\/[0-9]+/gi;',
    '',
    'export function buildHarborRoster(rows, cfg, req) {',
    '  const groups = {};',
    '  const counts = {};',
    '  const slots = [];',
    '  for (const row of rows) {',
    '    if (row.action === "skip" || !row.item.open) continue;',
    '    if (!SHIFT_TIME.test(row.time) || !BERTH_CODE.test(row.code)) continue;',
    '    const key = row.shift;',
    '    const lamp = row.lamp;',
    '    groups[key] = (groups[key] ?? 0) + 1;',
    '    counts[lamp] = (counts[lamp] ?? 0) + 1;',
    '    slots.push({ time: row.time, src: row.entry.src, href: row.obj.href });',
    '  }',
    '  const transitions = [];',
    '  for (let i = 0; i < slots.length - 1; i++) {',
    '    transitions.push(`${slots[i].time}->${slots[i + 1].time}`);',
    '  }',
    '  const report = `港湾班表汇总（${cfg.write ? "可归档" : "只读"}）',
    '历史班次：${req.history.length}',
    '衔接片段：${transitions.join(" / ") || "无"}',
    '锚点：${slots[0]?.href ?? "#none"} | 来源：${slots[0]?.src ?? "默认值班"}`;',
    '  return { report, groups, counts };',
    '}',
    '',
    'const sample = buildHarborRoster([',
    '  { action: "duty", shift: "早潮", lamp: "red", time: "06:30", code: "berth/01", item: { open: true }, entry: { src: "东码头" }, obj: { href: "#b1" } },',
    '  { action: "duty", shift: "午潮", lamp: "amber", time: "12:15", code: "berth/02", item: { open: true }, entry: { src: "西码头" }, obj: { href: "#b2" } },',
    '], { write: true }, { history: ["05:00"] });',
    'console.log(sample.report);',
  ].join('\n')
  const marker = '```'
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write() {
      return { ok: true, title: '港湾班表工具', body: `${marker}mjs\n${harborScript}\n${marker}`, model: 'fixture-writer' }
    },
  })
  const project = { ...input.project, projectId: 'harbor-toolbox', title: '港湾工具箱', artifactKind: 'script' as const, maxArtifactBytes: 16_384 }
  const saved = await runs.run({ ...input, project })
  assert.equal(saved.state, 'written')
  assert.ok('work' in saved)
  assert.equal(saved.work.artifactKind, 'script')
  assert.equal(saved.work.filename, 'draft.mjs')
  assert.equal(saved.work.body, harborScript)

  const unsafeRuns = createCreativeRuns(db, {
    now: () => instant,
    async write() {
      return { ok: true, body: harborScript + '\nfetch("local.json");' }
    },
  })
  const rejected = await unsafeRuns.run({ ...input, blockId: 'writing-unsafe', project })
  assert.deepEqual(rejected, { state: 'failed' })
  assert.equal(unsafeRuns.recent(input.identity).length, 1)
})

test('tide-game-corner 真实风格 5x5 HTML 小游戏过审落库并自动注入 CSP_META', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const gameHtml = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '  <meta charset="utf-8">',
    '  <title>潮汐灯阵 5×5</title>',
    '  <style>',
    '    body { font-family: sans-serif; margin: 16px; background: #0f172a; color: #e2e8f0; }',
    '    canvas { border: 2px solid #38bdf8; display: block; margin-bottom: 12px; }',
    '  </style>',
    '</head>',
    '<body>',
    '  <main>',
    '    <h1>潮汐灯阵 5×5</h1>',
    '    <canvas id="tide-canvas" width="250" height="250"></canvas>',
    '    <div id="toolbar"></div>',
    '    <p id="status"></p>',
    '  </main>',
    '  <script>',
    '    const SIZE = 5;',
    '    const canvas = document.getElementById("tide-canvas");',
    '    const ctx = canvas.getContext("2d");',
    '    const statusEl = document.getElementById("status");',
    '    const toolbar = document.getElementById("toolbar");',
    '    const resetBtn = document.createElement("button");',
    '    resetBtn.type = "button";',
    '    resetBtn.textContent = "重新布灯";',
    '    toolbar.append(resetBtn);',
    '    const grid = Array.from({ length: SIZE }, (_, r) => Array.from({ length: SIZE }, (_, c) => (r + c) % 2));',
    '    const counts = { lit: 0, dark: 0 };',
    '    const cells = [{ row: 0, col: 0 }];',
    '    let cursorRow = 0;',
    '    let cursorCol = 0;',
    '    let moves = 0;',
    '    function toggle(r, c) {',
    '      const dirs = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]];',
    '      for (const d of dirs) {',
    '        const nr = r + d[0];',
    '        const nc = c + d[1];',
    '        if (nr >= 0 && nr < SIZE && nc >= 0 && nc < SIZE) grid[nr][nc] = grid[nr][nc] ? 0 : 1;',
    '      }',
    '      moves += 1;',
    '      draw();',
    '    }',
    '    function draw() {',
    '      counts.lit = 0;',
    '      counts.dark = 0;',
    '      ctx.clearRect(0, 0, 250, 250);',
    '      for (let r = 0; r < SIZE; r++) {',
    '        for (let c = 0; c < SIZE; c++) {',
    '          const key = grid[r][c] ? "lit" : "dark";',
    '          counts[key] += 1;',
    '          ctx.fillStyle = grid[r][c] ? "#facc15" : "#1e293b";',
    '          ctx.fillRect(c * 50 + 4, r * 50 + 4, 42, 42);',
    '          if (r === cursorRow && c === cursorCol) {',
    '            ctx.strokeStyle = "#38bdf8";',
    '            ctx.strokeRect(c * 50 + 2, r * 50 + 2, 46, 46);',
    '          }',
    '        }',
    '      }',
    '      const anchor = cells[0].row;',
    '      statusEl.textContent = `步数：${moves} | 亮灯：${counts["lit"]}\\n暗灯：${counts["dark"]} | 起点行：${anchor}`;',
    '    }',
    '    window.addEventListener("keydown", (event) => {',
    '      if (event.key === "ArrowUp") cursorRow = (cursorRow + SIZE - 1) % SIZE;',
    '      else if (event.key === "ArrowDown") cursorRow = (cursorRow + 1) % SIZE;',
    '      else if (event.key === "ArrowLeft") cursorCol = (cursorCol + SIZE - 1) % SIZE;',
    '      else if (event.key === "ArrowRight") cursorCol = (cursorCol + 1) % SIZE;',
    '      else if (event.key === "Enter" || event.key === " ") toggle(cursorRow, cursorCol);',
    '      draw();',
    '    });',
    '    resetBtn.addEventListener("click", () => { moves = 0; draw(); });',
    '    draw();',
    '  </script>',
    '</body>',
    '</html>',
  ].join('\n')
  const runs = createCreativeRuns(db, {
    now: () => instant,
    async write() {
      return { ok: true, title: '潮汐灯阵 5×5', body: gameHtml, model: 'fixture-writer' }
    },
  })
  const project = { ...input.project, projectId: 'tide-game-corner', title: '潮汐游戏角', artifactKind: 'game' as const, maxArtifactBytes: 16_384 }
  const saved = await runs.run({ ...input, project })
  assert.equal(saved.state, 'written')
  assert.ok('work' in saved)
  assert.equal(saved.work.artifactKind, 'game')
  assert.equal(saved.work.filename, 'game.html')
  assert.equal(saved.work.body.match(/Content-Security-Policy/gu)?.length, 1)
  assert.match(saved.work.body, /<head><meta http-equiv="Content-Security-Policy" content="default-src 'none';/u)
  assert.deepEqual(validateCreativeArtifact('game', saved.work.body, 16_384), {
    body: saved.work.body,
    filename: 'game.html',
  })
})

test('创作路由校验请求参数，设置写入要求已验证的主人会话与 CSRF', async () => {
  const deps: PanelRouteDeps = {
    auth: { allowedOrigins: [], roleOfSession: (id) => id === 'owner' ? 'owner' : 'guest' },
    api: {
      memory: {} as PanelRouteDeps['api']['memory'],
      life: {
        calendar: () => ({}), projects: () => ({}),
        async creativeRun(input) { return input },
        creativeSettings: (limit) => ({ ok: true, perRunTokenLimit: limit }),
        creativeJobs: () => ({ activeJobs: [{ stage: 'validating' }], recentJobs: [] }),
        creativeWorks: () => ({ activeJobs: [], recentJobs: [], settings: { perRunTokenLimit: 24_000 } }),
      },
    },
  }
  const request: PanelRequest = {
    channel: 'http', method: 'POST', path: PANEL_ROUTES.lifeCreativeSettings, headers: {},
    sessionSource: 'host-verified', sessionId: 'owner', csrfCookie: 'fixture', csrfHeader: 'fixture',
    body: { perRunTokenLimit: 4000 },
  }
  const send = (change: Partial<PanelRequest>) => handlePanelRequest({ ...request, ...change }, deps)
  assert.equal((await send({ method: 'GET' })).status, 405)
  assert.equal((await send({ method: 'PUT' })).status, 405)
  assert.equal((await send({ csrfHeader: undefined })).status, 403)
  assert.equal((await send({ sessionId: 'guest' })).status, 403)
  assert.equal((await send({ sessionSource: 'session-cookie' })).status, 403)
  assert.equal((await send({ body: { perRunTokenLimit: 3999 } })).status, 400)
  assert.deepEqual((await send({})).body, { data: { ok: true, perRunTokenLimit: 4000 } })
  assert.equal((await send({ path: PANEL_ROUTES.lifeCreativeRun, body: { mode: 'unknown' } })).status, 400)
  assert.equal((await send({ path: PANEL_ROUTES.lifeCreativeRun, body: { async: 'false' } })).status, 400)
  const run = await send({ path: PANEL_ROUTES.lifeCreativeRun,
    body: { projectId: ' series-a ', mode: 'continue', async: false, perRunTokenLimit: 128_000 } })
  assert.deepEqual(run.body, { data: { projectId: 'series-a', mode: 'continue', async: false, perRunTokenLimit: 128_000 } })
  const overview = await send({ path: '/dsh-companion/life/creative/works', method: 'GET' })
  const poll = { path: PANEL_ROUTES.lifeCreativeWorks, method: 'GET' as const, query: { view: 'jobs' } }
  assert.deepEqual((await send(poll)).body, { data: { activeJobs: [{ stage: 'validating' }], recentJobs: [] } })
  assert.equal((await send({ ...poll, sessionId: 'guest' })).status, 403)
  assert.equal(overview.status, 200)
  assert.deepEqual(overview.body, { data: { activeJobs: [], recentJobs: [], settings: { perRunTokenLimit: 24_000 } } })
})
