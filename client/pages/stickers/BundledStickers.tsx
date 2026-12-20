import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { BundledStickerItem, StickersPanelApi } from '../../api/stickers.ts'
import { Button, Panel, SearchField } from '../../design-system/components/index.ts'

const pageSize = 12
type ReadImage = StickersPanelApi['legacyRead']
type Preview = { still: string; gif: string }
type Receipt = { message: string; error: boolean }
type ImportSticker = (item: BundledStickerItem, fileName: string, gif: string, signal: AbortSignal) => Promise<Receipt>

// 同一分组最多同时读取三张。翻页、筛选或收起时，移除还没发出的请求。
function previewQueue(readImage: ReadImage) {
  const waiting = new Set<() => Promise<void>>()
  let active = 0
  function pump() {
    while (active < 3 && waiting.size) {
      const next = waiting.values().next().value!
      waiting.delete(next)
      active++
      void next().finally(() => {
        active--
        pump()
      })
    }
  }
  return (id: string, receive: (result: Preview | null) => void) => {
    let live = true
    async function load() {
      try {
        const raw = await readImage(id)
        if (!live) return
        if (!raw.ok || !raw.dataBase64?.startsWith('R0lGOD')) throw new Error()
        const gif = 'data:image/gif;base64,' + raw.dataBase64
        // 离屏解码，网格仅挂载缩小的静帧。原图只在查看详情时播放。
        const image = new Image()
        image.src = gif
        await image.decode()
        if (!live) return
        const canvas = document.createElement('canvas')
        const scale = Math.min(1, 224 / Math.max(image.naturalWidth, image.naturalHeight))
        canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
        canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
        const context = canvas.getContext('2d')
        if (!context) throw new Error()
        context.drawImage(image, 0, 0, canvas.width, canvas.height)
        receive({ still: canvas.toDataURL(), gif })
      } catch {
        if (live) receive(null)
      }
    }
    waiting.add(load)
    pump()
    return () => {
      live = false
      waiting.delete(load)
    }
  }
}

function StickerTile({ item, enqueue, receipt, submit, busy }: {
  item: BundledStickerItem
  enqueue: ReturnType<typeof previewQueue>
  receipt: Receipt | undefined
  submit: ((item: BundledStickerItem, fileName: string, gif: string) => void) | undefined
  busy: boolean
}) {
  const cell = useRef<HTMLButtonElement | null>(null)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const titleId = useId()
  const [visible, setVisible] = useState(false)
  const [preview, setPreview] = useState<Preview | null | undefined>(undefined)
  const [attempt, setAttempt] = useState(0)
  const [open, setOpen] = useState(false)
  const [still, setStill] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const name = item.literal || item.stickerId
  const fileName = /^[a-z0-9_-]+\.gif$/i.test(item.filename) ? item.filename : 'sticker.gif'

  useEffect(() => {
    const node = cell.current
    if (!node || visible) return
    if (typeof IntersectionObserver === 'undefined') {
      setVisible(true)
      return
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setVisible(true)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [visible])

  useEffect(() => {
    if (!visible) return
    setPreview(undefined)
    return enqueue(item.stickerId, setPreview)
  }, [visible, enqueue, item.stickerId, attempt])

  useEffect(() => {
    const node = dialog.current
    if (!open || !node) return
    const close = () => setOpen(false)
    node.addEventListener('close', close)
    node.showModal()
    return () => {
      node.removeEventListener('close', close)
      node.close()
    }
  }, [open])

  return <>
    <button type="button" className="dshc-bundled-tile" ref={cell} aria-haspopup="dialog"
      aria-label={'查看表情 ' + name} title={name} onClick={() => {
        setVisible(true)
        setConfirming(false)
        setStill(window.matchMedia('(prefers-reduced-motion: reduce)').matches)
        setOpen(true)
      }}>
      <span className="dshc-sticker__cell">
        {preview ? <img className="dshc-sticker__img" alt="" src={preview.still}/>
          : <span className="dshc-sticker__loading">{preview === null ? '未加载 · 查看' : '…'}</span>}
      </span>
      <span className="dshc-bundled-name">{name}</span>
    </button>
    {open && <dialog ref={dialog} className="dshc-bundled-detail" aria-labelledby={titleId}
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      <div className="dshc-bundled-body">
        <div className="dshc-stickers__row-head">
          <strong>{item.category}</strong>
          <Button size="sm" variant="ghost" onClick={() => dialog.current?.close()}>关闭</Button>
        </div>
        {preview ? <>
          <img className="dshc-bundled-full" alt={name} src={still ? preview.still : preview.gif}/>
          <div className="dshc-bundled-actions">
            <Button size="sm" onClick={() => setStill(!still)}>{still ? '播放动图' : '显示静帧'}</Button>
            <a href={preview.gif} download={fileName}>另存 GIF</a>
            {submit && !receipt && !confirming && <Button size="sm" variant="primary" disabled={busy}
              onClick={() => setConfirming(true)}>导入原生表情</Button>}
          </div>
          {receipt ? <span role={receipt.error ? 'alert' : 'status'}>{receipt.message}</span>
            : !submit ? <small>未确认 QQ 和微信双端联动。可另存这张 GIF，手动添加到微信收藏。</small>
            : confirming && <div role="group" aria-label="确认导入原生表情" className="dshc-stickers__preview">
              <span>将仅上传「{name}」这张 GIF 到 QQ 收藏表情和微信自定义表情。离线平台将待同步。仅想添加到微信时，请另存 GIF。</span>
              <div className="dshc-bundled-actions">
                <Button size="sm" onClick={() => setConfirming(false)}>取消</Button>
                <Button size="sm" variant="primary" disabled={busy} onClick={() => {
                  setConfirming(false)
                  submit(item, fileName, preview.gif)
                }}>确认导入</Button>
              </div>
            </div>}
        </> : preview === null ? <div className="dshc-stickers__actions">
          <span role="alert">图片加载失败</span>
          <Button size="sm" onClick={() => setAttempt(attempt + 1)}>重试</Button>
        </div> : <span role="status">正在读取表情…</span>}
        <h3 id={titleId}>{name}</h3>
        <div>适用场景 · {item.scenes.join('、') || '暂无标注'}</div>
        <small className="dshc-read__meta">攻击性标注 · {item.aggression}　文件 · {fileName}</small>
      </div>
    </dialog>}
  </>
}

export function BundledStickers({ items, readImage, onImport }: {
  readonly items: readonly BundledStickerItem[]
  readonly readImage: ReadImage
  readonly onImport?: ImportSticker
}) {
  const [expanded, setExpanded] = useState(false)
  const [query, setQuery] = useState('')
  const [category, setCategory] = useState('')
  const [page, setPage] = useState(0)
  const enqueue = useMemo(() => previewQueue(readImage), [readImage])
  const [receipts, setReceipts] = useState(new Map<string, Receipt>())
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [readImage])
  // 同一张图在本页只提交一次。关闭详情、翻页再打开也保留实际回执。
  async function submit(item: BundledStickerItem, fileName: string, gif: string) {
    if (!onImport || active.current || receipts.has(item.stickerId)) return
    const job = new AbortController()
    active.current = job
    const show = (value: Receipt) => setReceipts(prev => new Map(prev).set(item.stickerId, value))
    show({ message: '正在核对同步设置并导入…', error: false })
    try {
      const result = await onImport(item, fileName, gif, job.signal)
      if (!job.signal.aborted) show(result)
    } catch {
      if (!job.signal.aborted) show({ message: '未能确认导入结果，请先核对原生表情库，避免重复提交。', error: true })
    } finally {
      if (active.current === job) active.current = null
    }
  }
  const categories = useMemo(() => {
    const counts = new Map<string, number>()
    for (const item of items) counts.set(item.category, (counts.get(item.category) ?? 0) + 1)
    return counts
  }, [items])
  const words = query.trim().toLowerCase().split(/\s+/)
  const matches = items.filter(item => {
    if (category && item.category !== category) return false
    const text = [item.literal, item.category, ...item.scenes, item.filename, item.stickerId].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  })
  const pages = Math.ceil(matches.length / pageSize)
  const current = Math.max(0, Math.min(page, pages - 1))
  const start = current * pageSize
  return <Panel title="人设自带" variant="glass" subtitle={items.length + ' 张'} flush={!expanded && items.length > 0}
    actions={items.length > 0 && <Button variant="secondary" size="sm" aria-expanded={expanded}
      onClick={() => setExpanded(!expanded)}>{expanded ? '收起表情' : '查看表情'}</Button>}>
    {!items.length ? <span className="dshc-read__meta">当前人设没有自带表情。</span> : expanded && (
      <div className="dshc-stickers__section-body dshc-bundled">
        <div className="dshc-bundled-tools">
          <SearchField label="搜索人设自带表情" placeholder="搜索表情、场景或编号" value={query}
            onChange={value => { setQuery(value); setPage(0) }}/>
          <select className="dshc-input" aria-label="表情分类" value={category}
            onChange={event => { setCategory(event.currentTarget.value); setPage(0) }}>
            <option value="">全部分类（{items.length}）</option>
            {Array.from(categories, ([name, count]) => <option key={name} value={name}>{name}（{count}）</option>)}
          </select>
        </div>
        {matches.length ? <>
          <div className="dshc-bundled-grid">
            {matches.slice(start, start + pageSize).map(item =>
              <StickerTile key={item.stickerId} item={item} enqueue={enqueue}
                receipt={receipts.get(item.stickerId)} busy={!!active.current} submit={onImport ? submit : undefined}/>)}
          </div>
          <div className="dshc-stickers__row-head">
            <span className="dshc-read__meta" role="status">共 {matches.length} 张 · 第 {current + 1} / {pages} 页</span>
            {pages > 1 && <div className="dshc-stickers__actions">
              <Button size="sm" disabled={current === 0} onClick={() => setPage(current - 1)}>上一页</Button>
              <Button size="sm" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>下一页</Button>
            </div>}
          </div>
        </> : <div className="dshc-stickers__actions">
          <span role="status">没有匹配的表情</span>
          <Button size="sm" onClick={() => { setQuery(''); setCategory(''); setPage(0) }}>清空筛选</Button>
        </div>}
        <div className="dshc-bundled-credit dshc-read__meta">
          素材来自 <a href="https://github.com/diwer/ai-biaoqingbao" target="_blank" rel="noopener noreferrer">diwer/ai-biaoqingbao</a>
          {' · 上善无形、ZipZipPipe、ming。仅限非商业使用，须署名并以相同方式共享，第三方权利另计。'}
        </div>
      </div>
    )}
  </Panel>
}
