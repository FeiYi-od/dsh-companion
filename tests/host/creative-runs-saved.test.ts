import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createCreativeRuns, type CreativeRunInput, type DatedCreativeWork } from '../../src/host/dsh/creative-runs.ts'

const input: CreativeRunInput = {
  identity: 'persona-a/world-a', dateKey: '2026-12-03', blockId: 'draft', nowMs: Date.parse('2026-12-03T09:00:00Z'),
  project: {
    projectId: 'series', title: '船坞', format: '短篇', purpose: '记录修船的故事',
    outline: [], sessionsPerWeek: 2, sessionMinutes: 30,
  },
}
const writer = {
  now: () => input.nowMs,
  async write() { return { ok: true as const, body: '# 木船\n\n小船靠岸了，木匠收起刨子。', model: 'fixture' } },
}

test('直接创作、后台新章和修订都在提交后通知一次，副本失败不影响成果', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const saved: { identity: string; work: DatedCreativeWork; inTransaction: boolean }[] = []
  const runs = createCreativeRuns(db, {
    ...writer,
    onSaved(identity, work) {
      saved.push({ identity, work, inTransaction: db.isTransaction })
      if (work.revision !== undefined) return Promise.reject(new Error('异步副本失败'))
      throw new Error('同步副本失败')
    },
  })
  const first = await runs.run(input)
  assert.equal(first.state, 'written')
  assert.equal((await runs.run(input)).state, 'existing')
  assert.equal(runs.start(input).state, 'existing')
  const ids = [first.work.workId]
  for (const mode of ['next', 'continue'] as const) {
    const started = runs.start({ ...input, blockId: mode }, { mode })
    assert.equal(started.state, 'running')
    const job = await started.completion
    assert.equal(job?.status, 'succeeded')
    assert.ok(job.workId)
    ids.push(job.workId)
  }
  assert.deepEqual(saved, ids.map((id) => ({
    identity: input.identity, work: runs.get(input.identity, id), inTransaction: false,
  })))
  assert.deepEqual(saved.map(({ work }) => [work.blockId, work.chapter, work.revision]), [
    ['draft', 1, undefined], ['next', 2, undefined], ['continue', 2, 2],
  ])
})

test('SQLite 在 COMMIT 才发现约束冲突时不通知，也不归档回滚的作品', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const saved: DatedCreativeWork[] = []
  const runs = createCreativeRuns(db, { ...writer, onSaved: (_, work) => saved.push(work) })
  db.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_commit AFTER UPDATE OF chapter ON companion_creative_run
    BEGIN INSERT INTO child VALUES (1); END;`)
  await assert.rejects(runs.run(input), /FOREIGN KEY constraint failed/u)
  assert.equal(db.isTransaction, false)
  assert.deepEqual(saved, [])
  assert.deepEqual([...runs.archiveWorks(input.identity)], [])
})

test('归档逐条返回同一身份的全部原稿和修订，排除失败时段并越过两个分页上限', async (t) => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const saved: DatedCreativeWork[] = []
  let fail = false
  const runs = createCreativeRuns(db, {
    ...writer,
    async write() { return fail ? { ok: false } : writer.write() },
    onSaved(identity, work) { if (identity === input.identity) saved.push(work) },
  })
  for (let i = 0; i < 241; i++) {
    assert.equal((await runs.run({ ...input, blockId: String(i) })).state, 'written')
  }
  const other = { ...input, identity: 'persona-a/world-b' }
  assert.equal((await runs.run(other)).state, 'written')
  for (const request of [input, input, other]) {
    const started = runs.start(request, { mode: 'continue' })
    assert.equal(started.state, 'running')
    assert.equal((await started.completion)?.status, 'succeeded')
  }
  fail = true
  assert.equal((await runs.run(input)).state, 'failed')
  assert.equal((await runs.run(input)).state, 'deferred')
  assert.equal(saved.length, 243)
  assert.equal(runs.recent(input.identity, 500).length, 100)
  assert.equal(runs.forDateRange(input.identity, input.dateKey, input.dateKey).length, 240)
  runs.dispose()
  const reopened = createCreativeRuns(db, writer)
  const archived = [...reopened.archiveWorks(input.identity)]
  assert.equal(archived.length, saved.length)
  const byId = (works: DatedCreativeWork[]) => new Map(works.map((work) => [work.workId, work]))
  assert.deepEqual(byId(archived), byId(saved))
  assert.equal([...reopened.archiveWorks(other.identity)].length, 2)
})
