import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire, registerHooks } from 'node:module'
import { test } from 'node:test'
import { transformSync } from 'esbuild'
import { CHUNK_CHARS, MAX_CHUNKS, OVERLAP_CHARS, estimateWork } from '../src/core/persona/novel-chunk.ts'

// 只转换教程组件，不启动面板或加载用户数据。
const require = createRequire(import.meta.url)
const { createElement } = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
const source = new URL('../client/components/PageGuideContent.tsx', import.meta.url)
const hooks = registerHooks({
  load(url, context, next) {
    if (url !== source.href) return next(url, context)
    const { code } = transformSync(readFileSync(source, 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'esm' })
    return { format: 'module', shortCircuit: true, source: code }
  },
})
const { PageGuideContent } = await import(source.href).finally(() => hooks.deregister())
const render = (page: string): string => renderToStaticMarkup(createElement(PageGuideContent, { page }))
const panel = readFileSync(new URL('../client/panel.tsx', import.meta.url), 'utf8')
const pages = [...panel.matchAll(/\bpages\s*:\s*\[([^\]]*)\]/g)]
  .flatMap(group => [...group[1]!.matchAll(/\bkey\s*:\s*['"]([^'"]+)['"]/g)].map(match => match[1]!))

test('每个导航页都有独立的教学图和操作步骤，内文不重复对话框控件', () => {
  assert.ok(pages.length >= 31)
  const drawings = new Set<string>()
  for (const page of pages) {
    const html = render(page)
    const svg = html.match(/<svg\b[^>]*>([\s\S]*?)<\/svg>/g)
    assert.equal(svg?.length, 1, page)
    assert.match(svg![0]!, /role="img"[^>]*aria-label="[^"]+"/, page)
    // 去掉替代文本和图中文字后，仍应有不同的图形。
    const shapes = svg![0]!.replace(/<svg[^>]*>|<text\b[^>]*>.*?<\/text>/g, '')
    assert.ok(!drawings.has(shapes), page)
    drawings.add(shapes)
    assert.ok((html.match(/<li\b/g) ?? []).length >= 2, page)
    assert.equal((html.match(/<button\b/g) ?? []).length, 1, page)
    assert.match(html, /<button type="button" class="dshc-guide-ai-box__btn">复制 AI 一键指令<\/button>/, page)
    assert.doesNotMatch(html, /<(?:dialog|h[1-6]|input|image|a)\b|(?:href|src)=/, page)
    assert.doesNotMatch(html.replace(/<[^>]+>/g, ''), /[：；:;]/, page)
  }
  assert.equal(render('unknown'), '')
  assert.equal(render('__proto__'), '')
})

test('教程样式仅作用于面板内，所用设计变量均已定义', () => {
  const css = readFileSync(new URL('../client/components/page-guide-content.css', import.meta.url), 'utf8')
  const tokens = readFileSync(new URL('../client/design-system/tokens/tokens.css', import.meta.url), 'utf8')
  for (const rule of css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{/g)) {
    const selector = rule[1]!.trim()
    if (selector.startsWith('@media')) continue
    for (const part of selector.split(',')) assert.match(part.trim(), /^\.dshc-root \.dshc-guide-content(?:__|\s|$)/)
  }
  for (const [, name] of (css + readFileSync(source, 'utf8')).matchAll(/var\((--dshc-[\w-]+)/g)) {
    assert.ok(tokens.includes(name + ':'), name)
  }
})

test('自适应分享和视觉档案的说明与操作、反馈证据和图片边界一致', () => {
  const text = (page: string) => render(page).replace(/<[^>]+>/g, '')
  const settings = text('capabilities')
  const history = text('sharing-history')
  for (const term of ['主动消息', '自适应分享', '分享意愿', '变化原因', '近期常聊', '试算，不发送', '次数仅供观察']) {
    assert.ok(settings.includes(term), term)
  }
  for (const term of ['已送达', '已接话', '已搁置', '未记录反馈']) assert.ok(history.includes(term), term)
  assert.doesNotMatch(settings + history, /每日额度|每日上限|最多两条|间隔|主动分享频次|24 小时|48 小时/)
  const growth = text('growth')
  for (const term of ['视觉档案', '添加版本', '作者', '画风', '较可能', '待确认', '确认或纠错', '确认归属',
    '确认移除', '内置形象仅供查看', '不向搜索引擎发送图片或聊天记录']) assert.ok(growth.includes(term), term)
})

test('成长说明区分交流和事项，用实例讲清六层记忆及跨渠道筛选', () => {
  const html = render('growth')
  const text = html.replace(/<[^>]+>/g, '')
  const layers = [...html.matchAll(/<dt>([^<]+)<\/dt><dd>([^<]+)<\/dd>/gu)]
  assert.deepEqual(layers.map(row => row[1]), ['即时上下文', '短期记忆', '情节记忆', '长期记忆', '自传记忆', '前瞻记忆'])
  for (const term of ['最近交流与分享', '未完成的话题与承诺', '不算待办', 'QQ 和微信', '来源', '本机时区',
    '关键词', '清除筛选', '主动分享', '书名', '承诺']) assert.ok(text.includes(term), term)
  assert.doesNotMatch(render('sharing-history'), /六层记忆/)
})

test('未完对话说明区分话题记录、对话中续聊和主动发起', () => {
  const growth = render('growth').replace(/<[^>]+>/g, '')
  const settings = render('capabilities').replace(/<[^>]+>/g, '')
  assert.match(growth, /开启话题跟进.*模型.*已验证的主人私聊.*还没聊完.*何时.*未完对话/)
  assert.match(growth, /对话中.*开启主动消息.*主动发消息.*忙.*拒绝/)
  assert.match(growth, /关闭话题跟进会停止记录未完对话/)
  assert.match(settings, /关闭主动消息.*仍可以在对话中/)
  assert.doesNotMatch(settings, /早安|饭点|晚安/)
})

test('连接守护解释独立实测、后台恢复边界、历史和人工登录', () => {
  const text = render('connection-alerts').replace(/<[^>]+>/g, '')
  for (const term of ['平台健康矩阵', '登录、接收、发送、回执和浏览', '未知', '本机时区', '模型和沙箱',
    '操作历史', '复发次数', '历史遗留单独统计', '只控制后台恢复', '低风险操作', '手动登录', '实际发送']) {
    assert.ok(text.includes(term), term)
  }
})

test('成长说明区分任务执行与反馈、操作范围及两个开关', () => {
  const text = render('growth').replace(/<[^>]+>/g, '')
  for (const term of ['个人待办与承诺', '任务时区', '执行时间', '反馈时间', '反馈回执', '前置条件', '完成依据',
    '定时刷新', '延期', '重试', '进行中的任务只可取消', '已完成和已取消', '原有授权和确认']) assert.ok(text.includes(term), term)
  assert.match(text, /关闭自动执行只暂停自动处理.*关闭话题跟进会隐藏个人待办与承诺/)
  assert.match(text, /等待条件.*还没有结果.*单条 B站或抖音视频链接.*回执未确认.*只能取消任务/)
  assert.match(text, /原已核验的主人私聊.*本地会话.*本地送达凭据.*不跨端发送/)
  assert.match(text, /手动任务由主人自行处理并核实.*插件不代执行.*等待条件.*已自行处理.*确认已处理.*主人手动确认已处理.*不会发送反馈或生成送达回执/)
})

test('成长说明介绍按日分层召回、当前调整和单项撤销', () => {
  const text = render('growth').replace(/<[^>]+>/g, '')
  for (const term of ['长期记忆概览', '7 个有记录的活动日', '脱敏摘要', '行为调整', '不随复盘日期切换',
    '观察中', '试行中', '已保留', '已减弱', '已撤销', '确认撤销', '取消']) assert.ok(text.includes(term), term)
  assert.match(text, /先查每日摘要索引.*按需读取匹配日期的相关片段.*不会把全部历史放进对话/)
})

test('小说说明对应本地分片与当前预览控件', () => {
  const html = render('novel')
  const text = html.replace(/<[^>]+>/g, '')
  for (const term of ['小说正文', '上传文件', '提炼目标', '提炼预览', '检查分片', '含角色名', '未见角色名', '尚未接入提炼模型',
    CHUNK_CHARS / 10000 + ' 万字符', OVERLAP_CHARS + ' 字符', MAX_CHUNKS + ' 片',
    estimateWork('正文').estimateMs / 1000 + ' 秒', '跳过']) {
    assert.ok(text.includes(term), term)
  }
  assert.doesNotMatch(text, /开始提炼|一键写入/)
})

test('地图区分自动匹配、住宅互动和放大视图，翻页与星图键位各自独立', () => {
  const map = render('life-map')
  assert.match(map, /自动匹配，不能手动选图/)
  assert.doesNotMatch(map, /生成布局|选择底图|切换底图/)
  for (const key of ['Enter', 'H', 'K', 'F', '+', '−', 'Home', '0', 'Esc']) {
    assert.ok(map.includes('<kbd>' + key + '</kbd>'), key)
  }
  assert.match(map, /回放足迹/)
  assert.match(map, /带她走走/)
  assert.match(render('diary'), /↑.*→.*较新.*↓.*←.*较早/)
  assert.match(render('memory-graph'), /Home.*回正.*Esc.*取消选中/)
})
