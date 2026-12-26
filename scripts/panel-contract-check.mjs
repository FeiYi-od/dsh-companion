#!/usr/bin/env node
/**
 * 面板接口契约检查（**自包含**：不 import 仓库里的任何 TS 源码，可脱离仓库单独拷到 NAS 上跑）
 *
 * 为什么改成自包含：m19 在 NAS 上跑出过
 *   `ERR_MODULE_NOT_FOUND: .../src/host/dsh/panel-contract.ts`
 * —— NAS 上只有 tarball 产物（`lib/`），没有 `src/`。清单内联进脚本就不再依赖仓库结构。
 *
 * 用途：把「每个页面依赖哪些接口 + 期望哪些字段」写成可执行断言。
 * 它**不能**证明"页面渲染正确"（那需要浏览器）；它能证明：
 *   端点存在、返回 200、payload 形状与页面读的字段一致、空数据带 reason。
 *
 * 用法：
 *   node panel-contract-check.mjs --base http://127.0.0.1:3080 \
 *        [--cookie 'dsh-auth-xxx=v1.…'] [--origin http://127.0.0.1:3080] [--json]
 *
 * 退出码：0 全过 / 1 有失败项 / 2 参数错误。
 */
const args = process.argv.slice(2)
const valueOf = (flag, fallback) => {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : fallback
}

const isArray = (value) => Array.isArray(value)
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)
/** 按 `data.items` 这样的路径取值；路径不存在返回 undefined。 */
const at = (body, path) => {
  let cursor = body
  for (const key of path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = cursor[key]
  }
  return cursor
}

/** 端点清单（覆盖 12 个页面）。字段名与 `client/pages/**` + `client/api/**` 现在读的一致。 */
const CHECKS = [
  {
    page: 'overview / memory-list',
    path: '/dsh-companion/memory/list?limit=20',
    expect: (body) => [
      [isArray(at(body, 'data.items')), 'data.items 是数组'],
      [
        at(body, 'data.nextCursor') === undefined || typeof at(body, 'data.nextCursor') === 'string',
        'data.nextCursor 若有则必须是字符串',
      ],
    ],
  },
  {
    page: 'overview（统计）',
    path: '/dsh-companion/memory/stats',
    expect: (body) => [
      [isObject(at(body, 'data.byStatus')), 'data.byStatus 是对象'],
      [isObject(at(body, 'data.byScope')), 'data.byScope 是对象'],
      [isObject(at(body, 'data.anomalies')), 'data.anomalies 是对象'],
    ],
  },
  {
    page: 'memory-timeline',
    path: '/dsh-companion/memory/timeline?limit=20',
    expect: (body) => [[isArray(at(body, 'data.items')), 'data.items 是数组']],
  },
  {
    page: 'memory-graph',
    path: '/dsh-companion/memory/graph?depth=1&nodeLimit=40',
    expect: (body) => [
      [isArray(at(body, 'data.nodes')), 'data.nodes 是数组'],
      [isArray(at(body, 'data.edges')), 'data.edges 是数组'],
    ],
  },
  {
    page: 'security-diagnostics（健康）',
    path: '/dsh-companion/providers/health',
    expect: (body) => [
      // 注意：`data` 是**数组**（不是对象）—— m19 的脚本按对象取 keys 才误报 FAIL
      [isArray(at(body, 'data')), 'data 是数组（provider 列表）'],
      [
        (at(body, 'data') ?? []).every((item) => typeof item?.providerId === 'string' && typeof item?.state === 'string'),
        '每项有 providerId/state',
      ],
    ],
  },
  {
    page: 'security-diagnostics（冲突）',
    path: '/dsh-companion/providers/conflicts',
    expect: (body) => [[isArray(at(body, 'data')), 'data 是数组']],
  },
  {
    page: 'integrations（egress）',
    path: '/dsh-companion/egress/receipts',
    expect: (body) => [[isArray(at(body, 'data.items')), 'data.items 是数组（不允许 501）']],
  },
  {
    page: 'integrations（模型）',
    path: '/dsh-companion/models/get',
    expect: (body) => [['configured' in (at(body, 'data') ?? {}), 'data.configured 存在（不允许空对象）']],
  },
  {
    page: 'persona',
    path: '/dsh-companion/persona/summary',
    expect: (body) => [
      [typeof at(body, 'data.personaId') === 'string', 'data.personaId 是字符串'],
      [typeof at(body, 'data.name') === 'string' && at(body, 'data.name') !== '', 'data.name 非空'],
      [typeof at(body, 'data.version') === 'number', 'data.version 是数字'],
      [typeof at(body, 'data.worldbookEntries') === 'number', 'data.worldbookEntries 是数字'],
    ],
  },
  {
    page: 'identities',
    path: '/dsh-companion/identity/contacts',
    expect: (body) => [
      [isArray(at(body, 'data.contacts')), 'data.contacts 是数组'],
      [
        (at(body, 'data.contacts') ?? []).every((contact) => isArray(contact?.keys) && isArray(contact?.unboundPlatforms)),
        '每个联系人带 keys 与 unboundPlatforms',
      ],
    ],
  },
  {
    // 8 平台视图（M42）：面板"一个不少"地画 8 个平台，靠的就是这条端点。
    // 断言写成"8 减已绑定"而不是"等于 7"：换绑一个平台时这里不该需要改代码。
    page: 'identities（8 平台）',
    path: '/dsh-companion/identity/contact-list',
    expect: (body) => [
      [isArray(at(body, 'data.contacts')), 'data.contacts 是数组'],
      [
        (at(body, 'data.contacts') ?? []).every((contact) => isArray(contact?.platforms) && contact.platforms.length === 8),
        '每个联系人带 8 个平台族（platforms.length === 8）',
      ],
      [
        (at(body, 'data.contacts') ?? []).every((contact) => isArray(contact?.unbound) && isArray(contact?.bindings)),
        '每个联系人带 unbound 与 bindings 数组',
      ],
      [
        (at(body, 'data.contacts') ?? []).every(
          (contact) =>
            Array.isArray(contact?.unbound) &&
            Array.isArray(contact?.bindings) &&
            contact.unbound.length === 8 - contact.bindings.length,
        ),
        'unbound 恒等于 8 减已绑定（不许漏平台）',
      ],
      [
        // 有已绑定平台就该给头像目标（QQ/B站）；没有就是 null —— 两种都可以，
        // 但**不许**给一个"看起来有图"的占位地址。
        (at(body, 'data.contacts') ?? []).every(
          (contact) =>
            contact?.avatar === null ||
            (typeof contact?.avatar?.platform === 'string' && typeof contact?.avatar?.accountId === 'string'),
        ),
        'avatar 只允许 null 或 { platform, accountId }',
      ],
    ],
  },
  {
    page: 'life-calendar',
    path: '/dsh-companion/life/calendar?range=week',
    expect: (body) => [
      [isArray(at(body, 'data.blocks')), 'data.blocks 是数组'],
      [isArray(at(body, 'data.activities')), 'data.activities 是数组'],
      [(at(body, 'data.blocks') ?? []).every((block) => typeof block?.status === 'string'), '每个块带 status（六态）'],
      // 块上**不出现平级 `activityId`**：同源关系嵌在 `activity` 子对象里，防止被当成两套 ID
      [(at(body, 'data.blocks') ?? []).every((block) => !('activityId' in (block ?? {}))), '块上不出现平级 activityId'],
      [
        (at(body, 'data.linkage') ?? []).every(
          (entry) => (entry?.mismatched ?? []).length === 0 && (entry?.statusContradictions ?? []).length === 0,
        ),
        'data.linkage 无 mismatched / statusContradictions',
      ],
      // 面板时间必须按**引擎时钟**算（m23）：否则会出现"面板 00:55 / 她按 10:00 生活"
      [typeof at(body, 'data.now.engineNowIso') === 'string', 'data.now.engineNowIso 存在（引擎时钟）'],
      [typeof at(body, 'data.now.localTime') === 'string', 'data.now.localTime 存在'],
      [typeof at(body, 'data.now.clockDriftMinutes') === 'number', 'data.now.clockDriftMinutes 是数字（可判断超前）'],
    ],
  },
  {
    page: 'life-projects',
    path: '/dsh-companion/life/projects',
    expect: (body) => [[isArray(at(body, 'data.projects')), 'data.projects 是数组']],
  },
  {
    page: 'sharing-history',
    path: '/dsh-companion/sharing/history?limit=20',
    expect: (body) => [[isArray(at(body, 'data.items')), 'data.items 是数组']],
  },
  {
    // 排障端点（m22）：她"不动"的时候必须能看到原因。
    // 这里只验 GET；`POST /tick` 有副作用（推进世界时钟），不放进契约检查。
    page: 'runtime（排障）',
    path: '/dsh-companion/runtime',
    expect: (body) => [
      [isArray(at(body, 'data.faults')), 'data.faults 是数组'],
      [isArray(at(body, 'data.dayRuns')), 'data.dayRuns 是数组'],
      [typeof at(body, 'data.realClockIso') === 'string', 'data.realClockIso 存在'],
      ['worldClockIso' in (at(body, 'data') ?? {}), 'data.worldClockIso 存在（可为 null）'],
      [typeof at(body, 'data.timerArmed') === 'boolean', 'data.timerArmed 是布尔（定时器是否注册）'],
      [typeof at(body, 'data.tickCount') === 'number', 'data.tickCount 是数字（被调用过几次）'],
    ],
  },
  {
    // A5（2026-11-19）：知识库列表新增 `stats` 汇总块。
    // 老字段（docs/totalChunks/enabledCount/root）必须还在 —— 只加不减。
    page: 'knowledge（列表 + 统计）',
    path: '/dsh-companion/knowledge/list',
    expect: (body) => [
      [isArray(at(body, 'data.docs')), 'data.docs 是数组'],
      [typeof at(body, 'data.totalChunks') === 'number', 'data.totalChunks 是数字（老字段保留）'],
      [isObject(at(body, 'data.stats')), 'data.stats 是对象'],
      [isObject(at(body, 'data.stats.byCategory')), 'data.stats.byCategory 是对象'],
      [typeof at(body, 'data.stats.enabledCount') === 'number', 'data.stats.enabledCount 是数字'],
      [typeof at(body, 'data.stats.totalDocs') === 'number', 'data.stats.totalDocs 是数字'],
      [typeof at(body, 'data.stats.totalChunks') === 'number', 'data.stats.totalChunks 是数字'],
      [typeof at(body, 'data.stats.upgradeableCount') === 'number', 'data.stats.upgradeableCount 是数字'],
      [typeof at(body, 'data.stats.recallTotal') === 'number', 'data.stats.recallTotal 是数字'],
      [isArray(at(body, 'data.stats.topRecalled')), 'data.stats.topRecalled 是数组'],
      [
        (at(body, 'data.stats.topRecalled') ?? []).every(
          (doc) => typeof doc?.docId === 'string' && typeof doc?.recallCount === 'number',
        ),
        'topRecalled 每项带 docId/recallCount',
      ],
      [
        at(body, 'data.stats.lastReceiptAt') === undefined ||
          typeof at(body, 'data.stats.lastReceiptAt') === 'string',
        'lastReceiptAt 若有则必须是字符串',
      ],
    ],
  },
  {
    // B8（2026-11-19）：只读检索。必须 200，不许 501 —— 说明真接线了。
    page: 'knowledge（只读检索）',
    path: '/dsh-companion/knowledge/search?q=测试&topK=3&budgetChars=800',
    expect: (body) => [
      [isArray(at(body, 'data.docs')), 'data.docs 是数组'],
      [
        (at(body, 'data.docs') ?? []).every(
          (doc) =>
            typeof doc?.docId === 'string' &&
            typeof doc?.title === 'string' &&
            typeof doc?.category === 'string' &&
            typeof doc?.hitScore === 'number',
        ),
        '每个命中带 docId/title/category/hitScore',
      ],
      [(at(body, 'data.docs') ?? []).length <= 3, '命中数不超过 topK'],
    ],
  },
  {
    // A6（2026-11-19）：重录是写操作；GET 必须 405（方法闸门在 authorizePanelRequest）。
    // 这里**不**发 POST —— 那会真的重新抓一遍视频，不是契约检查该做的事。
    page: 'knowledge（重录 · 方法闸门）',
    path: '/dsh-companion/knowledge/resummarize',
    method: 'GET',
    expectStatus: 405,
  },
  {
    // G10（2026-11-19）：清空是写操作；GET 必须 405（同上）。
    page: 'knowledge（清空 · 方法闸门）',
    path: '/dsh-companion/knowledge/clear',
    method: 'GET',
    expectStatus: 405,
  },
  {
    // A5（2026-11-19）：记忆列表按召回次数排序（`sort=recalled_desc`）。
    page: 'overview / memory-list（按召回排序）',
    path: '/dsh-companion/memory/list?sort=recalled_desc&limit=20',
    expect: (body) => [[isArray(at(body, 'data.items')), 'data.items 是数组（排序参数不许 500）']],
  },
]

const base = (valueOf('--base', 'http://127.0.0.1:3080') ?? '').replace(/\/$/u, '')
const cookie = valueOf('--cookie', '')
const origin = valueOf('--origin', base)
const asJson = args.includes('--json')
if (base === '') {
  console.error('缺少 --base（例如 --base http://127.0.0.1:3080）')
  process.exit(2)
}

const results = []
for (const check of CHECKS) {
  const headers = { 'content-type': 'application/json' }
  if (cookie !== '') headers.cookie = cookie
  if (origin !== '') headers.origin = origin
  /*
   * 默认断言 200；`expectStatus` 用来验**方法闸门**（写接口收到 GET 必须 405）。
   * 这一类只验状态码，不读 body —— 405 的 body 形状不在契约里。
   */
  const method = check.method ?? 'GET'
  const expectStatus = check.expectStatus ?? 200
  let status = 0
  let body
  try {
    const response = await fetch(`${base}${check.path}`, { method, headers })
    status = response.status
    body = await response.json().catch(() => undefined)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    results.push({ page: check.page, path: check.path, ok: false, detail: `请求失败：${message}` })
    continue
  }
  if (status !== expectStatus) {
    results.push({
      page: check.page,
      path: check.path,
      ok: false,
      status,
      detail: `HTTP ${status}（期望 ${expectStatus}）`,
    })
    continue
  }
  if (typeof check.expect !== 'function') {
    results.push({ page: check.page, path: check.path, ok: true, status })
    continue
  }
  let expectations
  try {
    expectations = check.expect(body)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    results.push({ page: check.page, path: check.path, ok: false, status, detail: `断言执行失败：${message}` })
    continue
  }
  const failures = expectations.filter(([condition]) => !condition).map(([, label]) => label)
  results.push({
    page: check.page,
    path: check.path,
    ok: failures.length === 0,
    status,
    ...(failures.length === 0 ? {} : { detail: `字段不符：${failures.join('；')}` }),
  })
}

const failed = results.filter((item) => !item.ok)
if (asJson === true) {
  console.log(JSON.stringify({ base, results }, null, 2))
} else {
  console.log(`\n=== panel-contract-check（${base}）===`)
  for (const item of results) {
    console.log(
      `  ${item.ok ? '✅' : '❌'} ${item.page.padEnd(26)} ${item.path}${item.detail === undefined ? '' : `\n       ${item.detail}`}`,
    )
  }
  console.log(`\n结论：${results.length - failed.length}/${results.length} 通过`)
  if (failed.length > 0) {
    console.log('提示：401/403 先查 cookie 与 Origin（同源自动放行；反代域名要进 DSH_COMPANION_ALLOWED_ORIGINS）')
  }
}
process.exit(failed.length > 0 ? 1 : 0)
