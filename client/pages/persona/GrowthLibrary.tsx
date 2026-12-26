import { useEffect, useRef, useState } from 'react'
import type { GrowthAction, GrowthRef } from '../../api/growth.ts'
import { apiBase, LIMITS } from '../../api/routes.ts'
import { Button, Field, Icon, Input, Panel } from '../../design-system/components/index.ts'
import { compressReference } from '../extensions/selfie-images.ts'
import { encode } from '../extensions/media-encode.ts'

type LibraryProps = {
  refs: GrowthRef[]
  busy: boolean
  send: (action: GrowthAction) => Promise<boolean>
}

// Base64 占原字节的约 4/3，另留 4 KiB 给 JSON、名字和版本。
const jpegLimit = Math.floor((LIMITS.maxBodyBytes - 4096) / 4) * 3

function AddReference({ busy, save }: {
  busy: boolean
  save: (action: Extract<GrowthAction, { action: 'addRef' }>) => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const job = useRef<AbortController | null>(null)
  const [self, setSelf] = useState(true)
  const [name, setName] = useState('')
  const [variant, setVariant] = useState('')
  const [image, setImage] = useState('')
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState('')
  useEffect(() => () => job.current?.abort(), [])

  async function prepare(file: File) {
    job.current?.abort()
    const controller = new AbortController()
    job.current = controller
    setImage('')
    setError('')
    setPreparing(true)
    try {
      const jpeg = await compressReference(file, jpegLimit, controller.signal)
      const base64 = await encode(jpeg)
      if (!controller.signal.aborted) setImage('data:image/jpeg;base64,' + base64)
    } catch (err) {
      if (!controller.signal.aborted) setError(err instanceof Error ? err.message : '无法处理这张图片，请重新选择。')
    } finally {
      if (!controller.signal.aborted) setPreparing(false)
    }
  }

  const ready = !busy && !preparing && !!image && !!name.trim()
  return <form className="dshc-growth-form" aria-label="添加形象" onSubmit={event => {
    event.preventDefault()
    if (ready) save({ action: 'addRef', self, name: name.trim(), variant: variant.trim(), image })
  }}>
    <input hidden ref={input} type="file" accept="image/jpeg,image/png,image/webp" disabled={busy}
      onChange={event => {
        const file = event.currentTarget.files?.[0]
        event.currentTarget.value = ''
        if (file) void prepare(file)
      }}/>
    <Button className="dshc-growth-pick" disabled={busy} onClick={() => input.current?.click()}>
      {image ? <img src={image} alt=""/> : <Icon name="camera"/>}
      {preparing ? '压缩中…' : image ? '更换图片' : '选择图片'}
    </Button>
    <Field label="形象归属">{({ inputId }) =>
      <select id={inputId} className="dshc-input" disabled={busy} value={self ? 'self' : 'friend'}
        onChange={event => setSelf(event.currentTarget.value === 'self')}>
        <option value="self">她自己</option>
        <option value="friend">熟人 AI 娘</option>
      </select>}
    </Field>
    <Field label="名字" required>{({ inputId }) =>
      <Input id={inputId} required maxLength={80} value={name} disabled={busy}
        onChange={event => setName(event.currentTarget.value)}/>}
    </Field>
    <Field label="版本">{({ inputId }) =>
      <Input id={inputId} maxLength={80} placeholder="选填" value={variant} disabled={busy}
        onChange={event => setVariant(event.currentTarget.value)}/>}
    </Field>
    <Button type="submit" variant="primary" disabled={!ready}>保存形象</Button>
    {error && <span className="dshc-field__error" role="alert">{error}</span>}
  </form>
}

function Thumbnail({ item }: { item: GrowthRef }) {
  const [failed, setFailed] = useState(false)
  // 只显示内嵌位图和本面板资源，避免展示形象时访问外站。
  const local = /^data:image\/(jpeg|png|webp|gif);base64,/i.test(item.image) || item.image.startsWith(apiBase() + '/')
  return local && !failed
    ? <img className="dshc-growth-thumb" src={item.image} alt={item.name} loading="lazy" onError={() => setFailed(true)}/>
    : <span className="dshc-growth-thumb" role="img" aria-label="暂无图片"><Icon name="persona"/></span>
}

export function GrowthLibrary({ refs, busy, send }: LibraryProps) {
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<string | undefined>(undefined)
  return <Panel variant="glass" title="形象库" icon={<Icon name="identities"/>} subtitle={refs.length + ' 张'} flush
    actions={<Button variant={adding ? 'ghost' : 'primary'} size="sm" disabled={busy} aria-expanded={adding}
      onClick={() => { setAdding(!adding); setRemoving(undefined) }}>{adding ? '取消添加' : '添加形象'}</Button>}>
    {adding && <AddReference busy={busy} save={async action => {
      if (await send(action)) setAdding(false)
    }}/>}
    {!refs.length && !adding && <p className="dshc-growth-empty">还没有形象。可以添加她自己的不同造型，或熟人 AI 娘的图片。</p>}
    {refs.length > 0 && <ul className="dshc-growth-refs">
      {refs.map(item => <li key={item.id}>
        <Thumbnail item={item}/>
        <div className="dshc-grow">
          <strong>{item.name}</strong>
          {item.variant && <div>{item.variant}</div>}
          <small>{item.self ? '她自己' : '熟人 AI 娘'}{item.builtin && ' · 内置'}</small>
        </div>
        {!item.builtin && (removing === item.id
          ? <div className="dshc-growth-confirm">
              <Button size="sm" variant="danger" disabled={busy} onClick={async () => {
                if (await send({ action: 'removeRef', id: item.id })) setRemoving(undefined)
              }}>确认移除</Button>
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setRemoving(undefined)}>取消</Button>
            </div>
          : <Button size="sm" variant="ghost" disabled={busy} aria-label={['移除', item.name, item.variant].join(' ').trim()}
              onClick={() => setRemoving(item.id)}>移除</Button>)}
      </li>)}
    </ul>}
  </Panel>
}
