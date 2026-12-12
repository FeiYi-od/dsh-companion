import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createDiaryStore, rebuildIndex } from '../../src/host/dsh/diary-store.ts'

/** 临时目录。 */
async function withTemp<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'dshc-diary-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const entry = (date: string, dayNumber: number, body: string) => ({
  date,
  dayNumber,
  body,
  weather: '阴',
  generatedAt: `${date}T21:00:00.000Z`,
})

/* ── 写入与读取 ─────────────────────────────────────────────────────────── */

test('write → read：正文能原样读回来（含抬头）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-09', 1, '今天开始写日记。'))
    const text = await store.read('2026-11-09')
    assert.ok(text !== undefined)
    assert.ok(text.includes('2026年11月9日'))
    assert.ok(text.includes('第 1 天'))
    assert.ok(text.includes('今天开始写日记。'))
  })
})

test('落盘的是 .txt 文件（用户能直接打开）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-09', 1, '正文'))
    const raw = await readFile(join(dir, 'diary', '2026-11-09.txt'), 'utf8')
    assert.ok(raw.includes('正文'))
    assert.ok(raw.endsWith('\n'), 'txt 该以换行结尾')
  })
})

test('exclusive：已有的手写日记不被生成结果覆盖', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    const date = '2026-11-09'
    await store.write(entry(date, 1, '手写正文。'))
    const before = await store.read(date)
    await assert.rejects(store.write(entry(date, 1, '模型生成。'), { exclusive: true }), { code: 'EEXIST' })
    assert.equal(await store.read(date), before)
  })
})

test('read：不存在的日期返回 undefined', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    assert.equal(await store.read('2026-01-01'), undefined)
  })
})

test('read：坏日期格式返回 undefined（不抛）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    assert.equal(await store.read('乱写'), undefined)
  })
})

test('write：坏日期抛错', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await assert.rejects(() => store.write(entry('2026/11/09', 1, 'x')))
  })
})

test('write：超长正文被硬截断到 720 字', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    const written = await store.write(entry('2026-11-09', 1, '这是一句话。'.repeat(200)))
    assert.ok(written.body.length <= 720, `超了：${String(written.body.length)}`)
  })
})

/* ── 起始日 ─────────────────────────────────────────────────────────────── */

test('begin → startedAt 读回来', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.begin('2026-11-09')
    assert.equal(await store.startedAt(), '2026-11-09')
  })
})

test('begin：第二次调用不改（否则所有天数都会错位）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.begin('2026-11-09')
    await store.begin('2027-01-01')
    assert.equal(await store.startedAt(), '2026-11-09')
  })
})

test('begin：坏日期抛错', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await assert.rejects(() => store.begin('乱写'))
  })
})

/* ── 列表 ───────────────────────────────────────────────────────────────── */

test('list：新的在前', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-08', 1, 'a'))
    await store.write(entry('2026-11-10', 3, 'c'))
    await store.write(entry('2026-11-09', 2, 'b'))
    assert.deepEqual(await store.list(), ['2026-11-10', '2026-11-09', '2026-11-08'])
  })
})

test('list：空目录返回空数组', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    assert.deepEqual(await store.list(), [])
  })
})

test('listMonth：只列该月', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-30', 1, 'a'))
    await store.write(entry('2026-12-01', 2, 'b'))
    assert.deepEqual(await store.listMonth('2026-11'), ['2026-11-30'])
  })
})

/* ── 索引 ───────────────────────────────────────────────────────────────── */

test('index：写入后能读到天数与天气', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write({ ...entry('2026-11-09', 37, '正文'), weather: '小雨' })
    const index = await store.index()
    assert.equal(index.entries['2026-11-09']?.dayNumber, 37)
    assert.equal(index.entries['2026-11-09']?.weather, '小雨')
  })
})

test('index：第一篇文章自动把起始日定下来', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-09', 1, '第一天'))
    assert.equal(await store.startedAt(), '2026-11-09')
  })
})

test('rebuildIndex：索引丢了能从 txt 重建', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-09', 1, '第一篇'))
    await store.write(entry('2026-11-10', 2, '第二篇'))

    /* 删掉索引，模拟丢失 */
    await rm(join(dir, 'diary', 'index.json'))

    const rebuilt = await rebuildIndex(join(dir, 'diary'))
    assert.equal(rebuilt.entries['2026-11-09']?.dayNumber, 1)
    assert.equal(rebuilt.entries['2026-11-10']?.dayNumber, 2)
    assert.equal(rebuilt.startedAt, '2026-11-09')
  })
})

test('用户手改 txt 之后，读到的就是改后的内容', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write(entry('2026-11-09', 1, '模型生成的'))

    /* 用户拿记事本改了 */
    const path = join(dir, 'diary', '2026-11-09.txt')
    const text = await readFile(path, 'utf8')
    await writeFile(path, text.replace('模型生成的', '我自己改的'), 'utf8')

    const after = await store.read('2026-11-09')
    assert.ok(after !== undefined && after.includes('我自己改的'), '用户手改的内容被覆盖了')
  })
})

/* ── 写作时间 writtenAt ─────────────────────────────────────────────────── */

test('write：writtenAt 落到抬头与索引里', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    const written = await store.write({ ...entry('2026-12-06', 37, '正文'), weather: '小雨', writtenAt: '22:18' })
    assert.equal(written.writtenAt, '22:18')
    const head = ((await store.read('2026-12-06')) ?? '').split('\n')[0]
    assert.equal(head, '2026年12月6日  周日  22:18  小雨  第 37 天')
    const index = await store.index()
    assert.deepEqual(index.entries['2026-12-06'], { dayNumber: 37, weather: '小雨', writtenAt: '22:18' })
    const raw = JSON.parse(await readFile(join(dir, 'diary', 'index.json'), 'utf8')) as {
      entries: Record<string, Record<string, unknown>>
    }
    assert.equal(raw.entries['2026-12-06']?.['writtenAt'], '22:18')
  })
})

test('write：没有 writtenAt 时索引项与旧格式完全一致（不加键）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write({ ...entry('2026-11-09', 1, '正文'), weather: '阴' })
    const index = await store.index()
    assert.deepEqual(index.entries['2026-11-09'], { dayNumber: 1, weather: '阴' })
    assert.deepEqual(Object.keys(index.entries['2026-11-09'] ?? {}), ['dayNumber', 'weather'])
    const raw = JSON.parse(await readFile(join(dir, 'diary', 'index.json'), 'utf8')) as {
      entries: Record<string, Record<string, unknown>>
    }
    assert.ok(!('writtenAt' in (raw.entries['2026-11-09'] ?? {})), '索引里凭空多了 writtenAt')
  })
})

test('write：非法 writtenAt 被忽略（当作旧格式）', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write({ ...entry('2026-11-09', 1, '正文'), writtenAt: '25:99' })
    assert.equal(((await store.read('2026-11-09')) ?? '').split('\n')[0], '2026年11月9日  周一  阴  第 1 天')
    assert.deepEqual((await store.index()).entries['2026-11-09'], { dayNumber: 1, weather: '阴' })
  })
})

test('index：旧 index.json（无 writtenAt）照常可读', async () => {
  await withTemp(async (dir) => {
    await mkdir(join(dir, 'diary'), { recursive: true })
    await writeFile(
      join(dir, 'diary', 'index.json'),
      JSON.stringify({ startedAt: '2026-11-09', entries: { '2026-11-09': { dayNumber: 37, weather: '晴' } } }),
      'utf8',
    )
    const index = await createDiaryStore(dir).index()
    assert.equal(index.startedAt, '2026-11-09')
    assert.deepEqual(index.entries['2026-11-09'], { dayNumber: 37, weather: '晴' })
  })
})

test('rebuildIndex：新旧两种 txt 共存时都能重建，旧的不凭空补 writtenAt', async () => {
  await withTemp(async (dir) => {
    const store = createDiaryStore(dir)
    await store.write({ ...entry('2026-11-09', 1, '旧格式') })
    await store.write({ ...entry('2026-12-06', 2, '新格式'), weather: '小雨', writtenAt: '22:18' })

    /* 删掉索引，模拟丢失 */
    await rm(join(dir, 'diary', 'index.json'))

    const rebuilt = await rebuildIndex(join(dir, 'diary'))
    assert.equal(rebuilt.startedAt, '2026-11-09')
    assert.deepEqual(rebuilt.entries['2026-11-09'], { dayNumber: 1, weather: '阴' })
    assert.deepEqual(rebuilt.entries['2026-12-06'], { dayNumber: 2, weather: '小雨', writtenAt: '22:18' })
  })
})

test('rebuildIndex：用户手写的 txt 抬头决定元数据', async () => {
  await withTemp(async (dir) => {
    await mkdir(join(dir, 'diary'), { recursive: true })
    await writeFile(join(dir, 'diary', '2026-11-09.txt'), '2026年11月9日  周一  晴  第 37 天\n\n手写的。\n', 'utf8')
    const rebuilt = await rebuildIndex(join(dir, 'diary'))
    assert.deepEqual(rebuilt.entries['2026-11-09'], { dayNumber: 37, weather: '晴' })
  })
})
