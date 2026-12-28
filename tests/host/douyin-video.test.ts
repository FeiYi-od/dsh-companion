import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { douyinVideoTarget, findDouyinShare, validateSamples } from '../../src/host/dsh/douyin-video.ts'
import { createSharedLinkInbox } from '../../src/host/dsh/shared-link-inbox.ts'
import { createVideoUnderstanding } from '../../src/host/dsh/video-understanding.ts'

const url = 'https://www.douyin.com/video/123456789'
test('抖音单条链接只接受官方 HTTPS 跳转目标，移除分享参数并拒绝编号冲突', () => {
  assert.equal(douyinVideoTarget('https://v.douyin.com/abc-d/?share=1'), 'https://v.douyin.com/abc-d/')
  assert.equal(douyinVideoTarget('https://www.iesdouyin.com/share/video/123456789/'), url)
  assert.equal(douyinVideoTarget('https://www.douyin.com/?modal_id=123456789'), url)
  for (const invalid of [url + '?modal_id=987654321', url.replace('https', 'http'), url.replace('.com', '.com.example'),
    url.replace('www', 'other@www'), url.replace('.com', '.com:8000'), 'https://v.douyin.com/ab/cd', 'https://douyin.com/']) {
    assert.equal(douyinVideoTarget(invalid), undefined)
  }
})

test('按身份找回失败分享，标题歧义不猜测，重启中断可重试且不改动其他平台', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const inbox = createSharedLinkInbox(db)
    const add = (identity: string, url: string, nowMs: number) =>
      inbox.enqueue({ identity, url, source: 'chat', senderNote: '海浪 拍摄', nowMs })!
    const first = add('a', url, 1)
    const other = add('b', url, 2)
    const page = add('a', 'https://example.org/sea', 3)
    inbox.markFailed(first.queueId, '旧错误')
    assert.equal(findDouyinShare(inbox.recentDouyin('a'), '海浪')?.queueId, first.queueId)
    assert.equal(inbox.markWatching(first.queueId)?.errorReason, undefined)
    inbox.markWatching(page.queueId)
    inbox.recoverInterruptedDouyin()
    assert.equal(inbox.get(first.queueId)?.status, 'failed')
    assert.equal(inbox.get(page.queueId)?.status, 'watching')
    assert.equal(inbox.get(other.queueId)?.status, 'queued')
    const second = add('a', 'https://v.douyin.com/new-sea/', 4)
    assert.equal(findDouyinShare(inbox.recentDouyin('a'), '海浪'), undefined)
    assert.equal(findDouyinShare(inbox.recentDouyin('a'), '最近')?.queueId, second.queueId)
    inbox.markWatching(first.queueId)
    inbox.markWatched(first.queueId, { title: '浪花', summary: '抽帧分析' })
    assert.equal(findDouyinShare(inbox.recentDouyin('a'), '浪花')?.summary, '抽帧分析')
  } finally { db.close() }
})

// Minimal SOF/SOS marker fixture for the parser. No external media or model calls.
const jpeg = Buffer.from([255,216,255,192,0,11,8,1,0,1,0,1,1,17,0,255,218,0,8,1,1,0,0,63,0,...Array(120).fill(1),255,217])
const samples = { title: '海上日出', seconds: 60, times: [10,30,50], jpeg: 'data:image/jpeg;base64,' + jpeg.toString('base64') }

test('拒绝缺失、倒序、越界或无效的抽帧数据', () => {
  assert.equal(validateSamples(url, undefined), undefined)
  for (const times of [[1], [1,2,2], [3,2,4], [0,1,61], [1,2,NaN]]) {
    assert.equal(validateSamples(url, { ...samples, times }), undefined)
  }
  assert.equal(validateSamples(url, { ...samples, jpeg: 'data:image/jpeg;base64,AAAA' }), undefined)
  assert.equal(validateSamples('https://v.douyin.com/test/', samples), undefined)
})

test('仅有效视频模型结果标记抽帧分析，不将标题、取消或空结果视为已观看', async () => {
  const frames = validateSamples(url, samples)!
  const signal = new AbortController().signal
  let calls = 0
  let answer = frames.title
  const reader = createVideoUnderstanding({ describeImage: async ({ bytes, prompt }) => {
    calls++
    assert.deepEqual(bytes, jpeg)
    assert.match(prompt, /没有音频或完整字幕/u)
    return answer
  } })
  assert.equal(await reader.understandDouyinFrames(frames, AbortSignal.abort()), undefined)
  assert.equal(await reader.understandDouyinFrames({ ...frames, bytes: jpeg.subarray(0, 10) }, signal), undefined)
  assert.equal(calls, 0)
  assert.equal(await reader.understandDouyinFrames(frames, signal), undefined)
  answer = '画面中有起伏的海浪，水平线上方出现了一束光。远处有几只小船，最后一帧里小船出现在了画面中央。'
  const result = await reader.understandDouyinFrames(frames, signal)
  assert.equal(result?.summary, answer)
  assert.equal(result?.recordedToHistory, false)
  assert.match(result!.modeLabel, /单条视频抽帧分析 · 3 帧/u)
  assert.equal(calls, 2)
})

test('日程浏览只做短速记，明确要求看视频仍使用完整提示', async () => {
  const frames = validateSamples(url, samples)!
  const seen: boolean[] = []
  const reader = createVideoUnderstanding({ describeImage: async ({prompt, preview}) => {
    seen.push(Boolean(preview) && prompt.includes('中文速记') && !prompt.includes('120–400'))
    return 'UNREADABLE'
  } })
  const signal = new AbortController().signal
  assert.equal(await reader.understandDouyinFrames(frames,signal,undefined,true),undefined)
  assert.equal(await reader.understandDouyinFrames(frames,signal),undefined)
  assert.deepEqual(seen,[true,false])
})
