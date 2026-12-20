import {GuideDetail} from '../../components/PageGuide.tsx'
import { useEffect, useRef, useState } from 'react'
import type { AnyTransport } from '../../api/transport.ts'
import { Button, Segmented, Textarea, useDshcId } from '../../design-system/components/index.ts'
import { useMediaEngine } from './MediaEngine.tsx'
import { maxReferences, prepareReferences } from './selfie-images.ts'
import { SelfieAlbum } from './selfie-album.tsx'
import { isQwenEditor } from '../../../src/contracts/media.ts'
import { SelfieDraft, downloadFile } from './selfie-draft.tsx'
import { WebArtPanel } from './WebArtPanel.tsx'

const formats = [
  { value: '1024x1024', label: '方形 1:1' },
  { value: '1024x1536', label: '竖版 2:3' },
  { value: '1536x1024', label: '横版 3:2' },
] as const
type Size = typeof formats[number]['value']
const purposes = ['自拍', '日常穿搭', '动态配图'] as const
type Purpose = typeof purposes[number]
const guidance = '如有参考图，优先保留第一张的角色外观和画风，其余图片仅作辅助。'
const templates: Record<Purpose, { prompt: string; size: Size }> = {
  自拍: { size: '1024x1024', prompt: '拍一张自然的近景自拍。角色靠在窗边，朝镜头轻轻一笑，午后的光落在脸颊上，背景柔和。' + guidance },
  日常穿搭: { size: '1024x1536', prompt: '画一张出门前的全身穿搭照。浅色外套搭配帆布包，在玄关的镜子前整理衣领，完整展示从头到脚的搭配和面料细节。' + guidance },
  动态配图: { size: '1536x1024', prompt: '为一条散步日常配图。雨后的小街映着晚霞，角色停在路边看一只猫，画面有生活气息，留出一些环境空间，不加文字。' + guidance },
}
const promptLimit = 3000
const editorOptions = { maxLength: promptLimit, rows: 5 }
const extensions = new Map([
  ['image/png', 'png'], ['image/jpeg', 'jpg'], ['image/webp', 'webp'], ['image/avif', 'avif'], ['image/gif', 'gif'],
])
type Reference = { id: number; blob: Blob }
type Result = { image: Blob; purpose: Purpose; size: Size; filename: string; web?:string }
type Task = { kind: 'prepare' | 'generate'; controller: AbortController; cancel?: () => void }

function useBlobUrl(blob?: Blob) {
  const [source, setSource] = useState<{ blob: Blob; url: string } | undefined>(undefined)
  useEffect(() => {
    if (!blob) return
    const next = URL.createObjectURL(blob)
    setSource({ blob, url: next })
    return () => URL.revokeObjectURL(next)
  }, [blob])
  return source && source.blob === blob ? source.url : ''
}

function Thumbnail({ image, index }: { image: Blob; index: number }) {
  const url = useBlobUrl(image)
  return <img src={url || undefined} alt={'参考图 ' + (index + 1)} width={54} height={54} />
}

function Preview({ result, size, route }: { result?: Result; size: Size; route: string }) {
  const url = useBlobUrl(result?.image)
  const [draft, setDraft] = useState<Result | undefined>(undefined)
  const draftUrl = useBlobUrl(draft?.image)
  const [failed, setFailed] = useState('')
  const displayed = result?.size ?? size
  return <section className="dshc-selfie-card dshc-selfie-preview" aria-label="生成预览">
    <div className="dshc-selfie-line">
      <h2>{result ? result.purpose + '预览' : '生成预览'}</h2>
      {result && <Button size="sm" disabled={!url} onClick={() => downloadFile(url, result.filename)}>下载图片</Button>}
    </div>
    <div className="dshc-selfie-frame" data-size={displayed}>
      {result && url ? failed === url
        ? <p role="alert">浏览器无法预览这张图，可以下载后查看。</p>
        : <img src={url} alt={'生成的' + result.purpose} onError={() => setFailed(url)} />
        : <div className="dshc-selfie-viewfinder">
          <svg aria-hidden="true" width="48" height="48" viewBox="0 0 48 48" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round">
            <path d="M6 17a4 4 0 0 1 4-4h5l3-5h12l3 5h5a4 4 0 0 1 4 4v18a4 4 0 0 1-4 4H10a4 4 0 0 1-4-4Z" />
            <circle cx="24" cy="25" r="8" /><path d="M34 18h4" />
          </svg>
          <span>生成后在这里预览</span>
        </div>}
    </div>
    <div className="dshc-selfie-line">
      <small>{result?.web?'网页成图 · 保留原比例':displayed.replace('x', ' × ')}</small>
      {route && <small>最近使用 · {route}</small>}
    </div>
    {result && <div className="dshc-selfie-line">
      {result !== draft && <Button size="sm" disabled={!url || failed === url} onClick={() => setDraft(result)}>
        {draft ? '替换草稿配图' : '制作动态草稿'}
      </Button>}
      <small>离开页面前，请下载想保留的图片。</small>
    </div>}
    {draft && <SelfieDraft url={draftUrl} filename={draft.filename} />}
  </section>
}

export function SelfiePage({ transport, revision }: { transport: AnyTransport; revision: number }) {
  const engine = useMediaEngine(transport, revision, 'selfie')
  const [purpose, setPurpose] = useState<Purpose>('自拍')
  const [drafts, setDrafts] = useState(templates)
  const { prompt, size } = drafts[purpose]
  const [refs, setRefs] = useState<Reference[]>([])
  const [result, setResult] = useState<Result | undefined>(undefined)
  const [status, setStatus] = useState('')
  const [error, setError] = useState('')
  const [working, setWorking] = useState<Task['kind'] | undefined>(undefined)
  const task = useRef<Task | null>(null)
  const picker = useRef<HTMLInputElement | null>(null)
  const serial = useRef(0)
  const editor = useDshcId('selfie-prompt')
  const locked = !!working || engine.busy
  const qwenEdit = !!(engine.local?.enabled && engine.local.comfy && isQwenEditor(engine.local.model))
  const unsupportedRefs = !!(engine.local?.enabled && engine.local.comfy && (qwenEdit !== !!refs.length))
  const text = prompt.trim()
  const update = (change: Partial<typeof drafts[Purpose]>) => {
    setDrafts(old => ({ ...old, [purpose]: { ...old[purpose], ...change } }))
    setStatus('')
    setError('')
  }

  useEffect(() => {
    setWorking(undefined)
    return () => {
      const current = task.current
      task.current = null
      current?.controller.abort()
      current?.cancel?.()
    }
  }, [transport, revision])

  // 取消后，即使旧请求晚到也不能覆盖下一次生成或更新已卸载的页面。
  async function run(kind: Task['kind'], work: (signal: AbortSignal) => Promise<void>) {
    if (task.current || locked) return
    const current: Task = { kind, controller: new AbortController(), cancel: kind === 'generate' ? engine.cancel : undefined }
    task.current = current
    setWorking(kind)
    setStatus('')
    setError('')
    try {
      await work(current.controller.signal)
    } catch (cause) {
      if (task.current === current) setError(cause instanceof Error && cause.message ? cause.message : '操作失败，请重试。')
    } finally {
      if (task.current === current) {
        task.current = null
        setWorking(undefined)
      }
    }
  }

  function cancel() {
    const current = task.current
    if (!current) return
    task.current = null
    current.controller.abort()
    setWorking(undefined)
    setStatus(current.kind === 'prepare' ? '已取消添加参考图。' : '已取消生成。')
    current.cancel?.()
  }

  function add(files: File[]) {
    if (!files.length) return
    void run('prepare', async signal => {
      const images = await prepareReferences(files, refs.map(item => item.blob), signal)
      if (signal.aborted) return
      setRefs([...refs, ...images.map(blob => ({ id: ++serial.current, blob }))])
      setStatus('已在本地处理 ' + images.length + ' 张参考图。')
    })
  }

  function move(index: number, to: number | null) {
    const ordered = refs.slice()
    const [item] = ordered.splice(index, 1)
    if (!item) return
    if (to !== null) ordered.splice(to, 0, item)
    setRefs(ordered)
    setError('')
    setStatus(to === null ? '已移除参考图。' : '参考图已移至第 ' + (to + 1) + ' 位。')
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text)
      setStatus('已复制提示词，请自行粘贴到 Gemini 或 GPT 网页。')
    } catch {
      const input = document.getElementById(editor)
      if (input instanceof HTMLTextAreaElement) {
        input.focus()
        input.select()
      }
      setStatus('浏览器未允许复制，已选中提示词，请手动复制。')
    }
  }

  function insertScene() {
    void run('prepare',async signal=>{
      const detail=await engine.inspiration()
      if(signal.aborted)return
      const subject=purpose==='自拍'?'画一张自然的近景自拍。':purpose==='日常穿搭'?'根据时段、场景与天气设计一套合适的穿搭，画出完整的全身造型。':'为这段日常画一张自然的生活插图，不加文字。'
      const base=prompt===templates[purpose].prompt?subject+guidance:prompt.replace(/\n?【地图场景】[^\n]*/gu,'').trimEnd()
      const next=base+'\n【地图场景】'+detail+'。'
      if(next.length>promptLimit)throw new Error('提示词过长，请缩短后再加入场景。')
      update({prompt:next})
      setStatus('已填入地图场景。可修改，点生成后才会发给模型。')
    })
  }

  function generate() {
    if (!engine.ready || unsupportedRefs || !text || prompt.length > promptLimit) return
    void run('generate', async signal => {
      const image = await engine.image(text, refs.map(item => item.blob), size)
      if (signal.aborted) return
      const extension = extensions.get(image.type)
      if (!image.size || !extension) throw new Error('没有收到可用的图片，请检查模型设置。')
      setResult({ image, purpose, size, filename: purpose + '-' + Date.now() + '.' + extension })
      setStatus('已生成' + purpose + '，可在预览区下载。')
    })
  }

  return <div className="dshc-selfie">
    {engine.settings}
    <WebArtPanel key={revision} request={engine.webRequest} portable={engine.webDesktop} prompt={text}
      refs={refs.map(item=>item.blob)} disabled={locked} onImage={(image,web)=>{
        setResult({image,web,purpose,size,filename:purpose+'-'+Date.now()+'.'+(extensions.get(image.type)??'png')})
        setStatus('已从'+web+'导入图片，可预览、下载或制作动态草稿。')
        setError('')
      }}/>
    <div className="dshc-selfie-layout">
      <section className="dshc-selfie-card" aria-label="图片创作">
        <fieldset disabled={locked} className="dshc-selfie-editor">
          <Segmented label="图片用途" as="radiogroup" value={purpose}
            options={purposes.map(value => ({ value, label: value }))}
            onChange={value => { setPurpose(value as Purpose); setStatus(''); setError('') }} />
          <div className="dshc-selfie-prompt">
            <div className="dshc-selfie-line">
              <label htmlFor={editor}>提示词</label>
              {engine.map?<Button size="sm" variant="ghost" onClick={insertScene}>带入地图场景</Button>:null}
              <small>{prompt.length} / {promptLimit}</small>
            </div>
            <Textarea id={editor} {...editorOptions} value={prompt}
              placeholder="描述角色、动作、场景和画风…" onChange={e => update({ prompt: e.currentTarget.value })} />
          </div>
          <div className="dshc-selfie-line">
            <strong>画幅</strong>
            <Segmented label="画幅" as="radiogroup" size="sm" value={size} options={formats}
              onChange={value => update({ size: value as Size })} />
          </div>
          <div className="dshc-selfie-refs"
            onDragOver={e => e.preventDefault()}
            onDrop={e => { e.preventDefault(); add(Array.from(e.dataTransfer?.files ?? [])) }}>
            <div className="dshc-selfie-line">
              <strong>参考图 <small>{refs.length} / {maxReferences}</small></strong>
              <input hidden ref={picker} type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="选择参考图"
                onChange={e => { const files = Array.from(e.currentTarget.files ?? []); e.currentTarget.value = ''; add(files) }} />
              <Button size="sm" disabled={refs.length >= maxReferences} onClick={() => picker.current?.click()}>添加参考图</Button>
            </div>
            <GuideDetail title="参考图">首张优先。可拖入 JPEG、PNG 或 WebP，在本地转为 JPEG 并清除原图元数据。单张 ≤ 360 KiB，合计 ≤ 1 MiB。</GuideDetail>
            {refs.length > 0 && <ol>{refs.map(({ id, blob }, index) => <li key={id}>
              <Thumbnail image={blob} index={index} />
              <span>{index === 0 ? '主参考' : '参考 ' + (index + 1)}<small>{Math.ceil(blob.size / 1024)} KiB</small></span>
              <div className="dshc-selfie-move">
                <Button size="sm" aria-label={'前移参考图 ' + (index + 1)} disabled={!index} onClick={() => move(index, index - 1)}>前移</Button>
                <Button size="sm" aria-label={'后移参考图 ' + (index + 1)} disabled={index === refs.length - 1} onClick={() => move(index, index + 1)}>后移</Button>
                <Button size="sm" variant="ghost" aria-label={'移除参考图 ' + (index + 1)} onClick={() => move(index, null)}>移除</Button>
              </div>
            </li>)}</ol>}
          </div>
          {!engine.saving && <SelfieAlbum key={engine.version} transport={transport} revision={revision}
            local={engine.local} current={refs.map(item => item.blob)}
            onLoad={images => {
              setRefs(images.map(blob => ({ id: ++serial.current, blob })))
              setError('')
              setStatus('已载入 ' + images.length + ' 张常用参考，首张优先。')
            }} />}
        </fieldset>
        {qwenEdit ? <p className="dshc-selfie-warning">Qwen 2.1 需要 1 至 3 张参考图，优先第一张并保留原图比例。图片将暂存于本地 ComfyUI。</p> :
          unsupportedRefs && <p className="dshc-selfie-warning">当前模型只支持文生图。请移除本次参考图，或改用 Qwen 2.1 编辑或兼容接口。</p>}
        <div className="dshc-selfie-actions">
          {working ? <Button variant="primary" onClick={cancel}>{working === 'prepare' ? '取消处理' : '取消生成'}</Button>
            : <Button variant={engine.ready ? 'primary' : 'secondary'} disabled={locked || !engine.ready || unsupportedRefs || !text} onClick={generate}>生成图片</Button>}
          <Button variant={engine.ready || working ? 'secondary' : 'primary'} disabled={!text || !!working} onClick={copy}>复制提示词</Button>
        </div>
        {!engine.ready && !working && <p>可在上方配置模型、确认本次外发，或从「网页生图」登录 ChatGPT 或 Gemini。</p>}
        {error && <p role="alert">{error}</p>}
        <div role="status">{working === 'prepare' ? '正在本地处理参考图…' : working === 'generate' ? '正在生成图片…' : status}</div>
      </section>
      <Preview result={result} size={size} route={result?.web||engine.route} />
    </div>
  </div>
}
