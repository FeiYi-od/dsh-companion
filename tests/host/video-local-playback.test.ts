import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describeClip, inspectPlayer, recordPlayerClip, readTimeline } from '../../src/host/dsh/continuous-video.ts'

// Opt in on a host with Chromium, ffmpeg and ffprobe. All requests are intercepted.
test('隔离播放器实际录制音视频，检查送入模型的 H.264、AAC 和静音片段', {
  skip: process.env['DSH_TEST_LOCAL_VIDEO'] !== '1', timeout: 90_000,
}, async t => {
  const { chromium } = await import('@playwright/test')
  const browser = await chromium.launch({ executablePath: process.env['CHROMIUM_PATH'] || chromium.executablePath(),
    headless: true, args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND'] })
  t.after(() => browser.close())
  const dir = await mkdtemp(join(tmpdir(), 'dsh-video-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'out.mp4')
  const run = (bin: string, args: string[]) => execFileSync(bin, args, { windowsHide: true, timeout: 15_000, maxBuffer: 4_000_000 })
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const path = '/video/123456789'
  let media: Buffer
  await context.route('**/*', route => {
    const url = route.request().url()
    if (url === 'https://fixture.invalid' + path) return route.fulfill({ contentType: 'text/html',
      body: '<title>Local test</title><div data-e2e="player-container"><video width="320" height="180" muted preload="auto" src="/test.webm"></video></div>' })
    if (url === 'https://fixture.invalid/test.webm') {
      const range=/^bytes=(\d+)-$/u.exec(route.request().headers()['range']??'')
      const start=Number(range?.[1]??0)
      return route.fulfill({ contentType: 'video/webm', body: media.subarray(start), status:range?206:200,
        headers:{'Accept-Ranges':'bytes',...(range?{'Content-Range':'bytes '+start+'-'+(media.length-1)+'/'+media.length}:{})} })
    }
    return route.abort()
  })
  const submitted: Buffer[] = []
  let retryData:string|undefined
  let requests=0
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body)).messages.at(-1).content[0].video_url.url
    if(++requests===1){
      retryData=data
      return Response.json({choices:[{message:{content:'截断草稿'},finish_reason:'length'}]})
    }
    if(requests===2)assert.equal(data,retryData)
    submitted.push(Buffer.from(data.split(',')[1], 'base64'))
    return Response.json({ choices: [{ message: { content: '测试画面中彩条在连续移动。',tool_calls:null }, finish_reason: 'stop' }] })
  })
  for (const audio of [true, false]) {
    const input=join(dir,'source.webm')
    run('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=24',
      ...(audio ? ['-f', 'lavfi', '-i', 'sine=frequency=800:sample_rate=48000', '-c:a', 'libopus'] : []),
      '-t', audio?'23':'3', '-c:v', 'libvpx', '-threads', '2', '-deadline', 'realtime', '-f', 'webm', input])
    media=await readFile(input)
    const page = await context.newPage()
    await page.goto('https://fixture.invalid' + path)
    const info = await page.evaluate(inspectPlayer,{site:'douyin',waitForVideo:true} as const)
    assert.equal(info.title,'Local test')
    const movie = await readTimeline({ path, page: 1, site: 'douyin' },
      async request => {
        const part=await page.evaluate(recordPlayerClip, request)
        if(!part)t.diagnostic(await page.evaluate(()=>{
          const v=document.querySelector('video')!
          return JSON.stringify({at:v.currentTime,duration:v.duration,seekable:v.seekable.length,ready:v.readyState})
        }))
        return part
      },
      (clip, signal) => describeClip({ baseUrl: 'https://model.invalid', model: 'fixture' }, clip, signal,
        r=>t.diagnostic(r),r=>t.diagnostic(r)),
      AbortSignal.timeout(55_000), () => {},{onFailure:r=>t.diagnostic(r),onRetry:r=>t.diagnostic(r)})
    assert.ok(movie)
    assert.equal(movie.audio, audio)
    assert.equal(submitted.length, audio?2:1)
    for (const expected of audio?[20,3.75]:[3]) {
      await writeFile(file, submitted.shift()!)
      const { streams } = JSON.parse(run('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,duration', '-of', 'json', file]).toString())
      t.diagnostic(JSON.stringify(streams))
      assert.deepEqual(streams.map((s: {codec_name: string}) => s.codec_name), audio ? ['h264', 'aac'] : ['h264'])
      for (const s of streams) assert.ok(Math.abs(Number(s.duration) - expected) < 0.5)
      if (audio) {
        const pcm = run('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:a', '-f', 's16le', 'pipe:1'])
        assert.ok(new Int16Array(pcm.buffer, pcm.byteOffset, pcm.byteLength / 2).some(n => Math.abs(n) > 100))
      }
    }
    for(const message of ['请先登录','安全验证','403 Forbidden']){
      await page.setContent('<div role="dialog" style="height:200px;width:320px">'+message+'</div>')
      assert.match((await page.evaluate(inspectPlayer,{site:'douyin'} as const)).blocked??'',/登录|验证|403/u)
    }
    await page.close()
  }
  assert.equal(requests,4)
})
