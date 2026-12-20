import assert from 'node:assert/strict'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import type { ToolDefinition, ToolRunContext } from '@deepseek-ai/dsh-tools'

import type { WorkspaceFileEntry } from '../../src/contracts/workspace-storage.ts'
import { createStoragePolicyStore } from '../../src/host/dsh/storage-policy.ts'
import { createWorkspaceFsGuard } from '../../src/host/dsh/workspace-fs-guard.ts'
import {
  COMPANION_TOOL_NAMES, COMPANION_TOOL_POLICY, installCompanionTools, type CompanionToolServices,
} from '../../src/host/dsh/tools.ts'

type WorkspaceFs = NonNullable<CompanionToolServices['workspaceFs']>
const name = COMPANION_TOOL_NAMES.workspaceFs
const modifiedAt = '2026-12-12T00:00:00.000Z'
const story: WorkspaceFileEntry = {
  root: 'work', kind: 'file', relativePath: 'creations/星河/第二章.md',
  purpose: 'workspace_temp', note: '  小说\n 修订稿  ', bytes: 9, modifiedAt,
}

function workspaceTool(t: TestContext, services: Partial<WorkspaceFs>, denyByPolicy = false) {
  const registered = new Map<string, ToolDefinition>()
  const ctx = { tools: { register(tool: ToolDefinition) {
    registered.set(tool.name, tool)
    return () => registered.delete(tool.name)
  } } } as unknown as Parameters<typeof installCompanionTools>[0]
  const unexpected = (): never => assert.fail('意外调用工作区服务')
  const handle = installCompanionTools(ctx, {
    policy: denyByPolicy ? { ...COMPANION_TOOL_POLICY, denied: [name] } : COMPANION_TOOL_POLICY,
    services: {
      callerContext: unexpected,
      memory: { recall: unexpected },
      life: { stateView: unexpected },
      workspaceFs: {
        list: unexpected, quota: unexpected, readText: unexpected, writeFile: unexpected,
        rename: unexpected, remove: unexpected, ...services,
      },
    },
  })
  t.after(() => handle.dispose())
  const tool = registered.get(name)
  assert.ok(tool)
  const exec = { signal: new AbortController().signal } as ToolRunContext
  return { tool, call: (args: object) => tool.execute(args, exec) }
}

test('跨区 find 保留 guard 的顺序和每项的 root，download 排在前面也不漏项', async (t) => {
  const { call } = workspaceTool(t, {
    find(query, limit) {
      assert.equal(query, '星河')
      assert.equal(limit, 30)
      return [
        { root: 'download', kind: 'file', relativePath: 'novels/星河.txt', purpose: 'share_asset', bytes: 31, modifiedAt },
        story,
      ]
    },
  })
  assert.deepStrictEqual(await call({ action: 'find', query: '  星河 ' }), {
    ok: true, count: 2,
    entries: [
      { root: 'download', path: 'novels/星河.txt', purpose: 'share_asset', bytes: 31, modifiedAt },
      { root: 'work', path: story.relativePath, purpose: story.purpose, note: '小说 修订稿', bytes: 9, modifiedAt },
    ],
  })
})

async function temporaryWorkspace(t: TestContext) {
  const dir = await mkdtempDisposable(join(tmpdir(), 'dsh-workspace-find-'))
  t.after(() => dir.remove())
  const policy = createStoragePolicyStore(dir.path).get()
  const guard = createWorkspaceFsGuard({ getPolicy: () => policy })
  guard.ensureRoots()
  const { call } = workspaceTool(t, { find: guard.find, readText: guard.readText, writeFile: guard.writeFile })
  return { policy, call }
}

test('真实 guard 下两区同名文件可分别 read，按 nextOffset 跨中文字符边界续读', async (t) => {
  const { policy, call } = await temporaryWorkspace(t)
  for (const [base, content] of [[policy.workDir, '星河夜'], [policy.downloadDir, '星河雨']] as const) {
    await mkdir(join(base, 'creations/星河'), { recursive: true })
    await writeFile(join(base, story.relativePath), content)
  }
  const result = await call({ action: 'find', query: '星河 第二章', limit: 2 }) as {
    entries: { root: string; path: string; purpose: string | null }[]
  }
  assert.deepStrictEqual(result.entries.map(entry => entry.root).sort(), ['download', 'work'])
  for (const { root, path, purpose } of result.entries) {
    assert.equal(path, story.relativePath)
    assert.equal(purpose, root === 'work' ? '自主创作' : null)
    const read = { action: 'read', root, path, maxBytes: 7 }
    const first = await call(read)
    assert.deepStrictEqual(first, { ok: true, root, path, content: '星河', bytes: 9, truncated: true, nextOffset: 6 })
    assert.deepStrictEqual(await call({ ...read, offsetBytes: first.nextOffset }), {
      ok: true, root, path, content: root === 'work' ? '夜' : '雨', bytes: 9, truncated: false,
    })
  }
  assert.partialDeepStrictEqual(await call({ action: 'find', query: '作品 星河' }), {
    count: 1, entries: [{ root: 'work', path: story.relativePath }],
  })
})

test('creations/ 和 diaries/ 只读，可用 write 在 work 下的独立目录另存并找回副本', async (t) => {
  const { call } = await temporaryWorkspace(t)
  const write = { action: 'write', root: 'work', content: '副本', reason: '修改建议' }
  for (const path of ['creations/星河.md', 'diaries/2026-12-12.md']) {
    const denied = await call({ ...write, path }) as { message: string }
    assert.match(denied.message, /只读/u)
  }
  const path = 'drafts/星河.md'
  assert.partialDeepStrictEqual(await call({ ...write, path }), { ok: true, relativePath: path })
  assert.partialDeepStrictEqual(await call({ action: 'find', query: '修改建议' }), {
    count: 1, entries: [{ root: 'work', path, purpose: 'workspace_temp', note: '修改建议' }],
  })
})

test('find 限制返回条数和备注长度，剔除目录、越界路径及多余字段', async (t) => {
  const diary = {
    root: 'work', kind: 'file', relativePath: 'diaries/2026-12-12.md', modifiedAt, bytes: 42,
    note: '🌙'.repeat(150), fullPath: 'hidden', content: 'hidden',
  } as const
  const { call } = workspaceTool(t, {
    find(query, limit) {
      assert.equal(query, 'diaries/')
      assert.equal(limit, 1)
      return [
        { ...diary, kind: 'dir' },
        ...['../out', 'diaries/../x', '/abs', 'C:/abs', '..\\out'].map(relativePath => ({ ...diary, relativePath })),
        diary, story,
      ]
    },
  })
  assert.deepStrictEqual(await call({ action: 'find', root: 'work', query: 'diaries/', limit: 0 }), {
    ok: true, count: 1,
    entries: [{ root: 'work', path: diary.relativePath, purpose: '日记', note: '🌙'.repeat(120), bytes: 42, modifiedAt }],
  })
})

test('find 有上限，空结果和缺少搜索服务分别处理，不降级扫描目录', async (t) => {
  const { call } = workspaceTool(t, {
    find(query, limit) {
      assert.equal(query, '未命中')
      assert.equal(limit, 200)
      return []
    },
  })
  assert.deepStrictEqual(await call({ action: 'find', query: '未命中', limit: 999 }), {
    ok: true, count: 0, entries: [],
  })
  const legacy = workspaceTool(t, {
    readText: () => ({ ok: true, content: 'a', bytes: 1, truncated: false }),
  })
  assert.partialDeepStrictEqual(await legacy.call({ action: 'find', query: '星河' }), { code: 'UNSUPPORTED_CAPABILITY' })
  assert.partialDeepStrictEqual(await legacy.call({ action: 'read', root: 'download', path: 'documents/a.txt' }), { content: 'a' })
})

test('find 与分段 read 必须先通过工具策略及工作区权限检查', async (t) => {
  for (const denyByPolicy of [true, false]) {
    const { call } = workspaceTool(t, {
      canAccess(exec) {
        assert.equal(denyByPolicy, false)
        assert.equal(exec.signal.aborted, false)
        return false
      },
      find: () => assert.fail('权限被拒后不应搜索'),
    }, denyByPolicy)
    assert.partialDeepStrictEqual(await call({ action: 'find', query: '日记' }), { code: 'FORBIDDEN_SCOPE' })
    assert.partialDeepStrictEqual(await call({
      action: 'read', root: 'work', path: story.relativePath, offsetBytes: 6,
    }), { code: 'FORBIDDEN_SCOPE' })
  }
})

test('read 在调用 guard 前拒绝无效字节范围', async (t) => {
  const { call } = workspaceTool(t, {})
  for (const range of [
    { maxBytes: 0 }, { maxBytes: 1.5 }, { maxBytes: 256 * 1024 + 1 },
    { offsetBytes: -1 }, { offsetBytes: 0.5 }, { offsetBytes: Number.MAX_SAFE_INTEGER + 1 },
  ]) {
    assert.partialDeepStrictEqual(await call({
      action: 'read', root: 'work', path: story.relativePath, ...range,
    }), { code: 'INVALID_ARGUMENT' })
  }
})

test('工作区工具描述交代创作和日记目录、续读、内置表情及安全边界', (t) => {
  const { tool } = workspaceTool(t, {})
  assert.match(tool.description, /work 下的 creations\/ 和 diaries\/ 均为只读归档/u)
  assert.match(tool.description, /另存.*action=write.*root=work.*独立目录.*drafts\//u)
  for (const term of ['find', '小说', '文章', '脚本', '游戏', '修订',
    'nextOffset', 'offsetBytes', 'companion_sticker', '不得执行代码或主动传文件']) {
    assert.ok(tool.description.includes(term), term)
  }
})
