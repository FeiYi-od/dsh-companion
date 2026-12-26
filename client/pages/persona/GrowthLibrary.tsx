import { useEffect, useMemo, useRef, useState } from 'react'
import type { GrowthAction, GrowthRef } from '../../api/growth.ts'
import { LIMITS } from '../../api/routes.ts'
import { Button, Field, Icon, Input, Panel } from '../../design-system/components/index.ts'
import { compressReference } from '../extensions/selfie-images.ts'
import { encode } from '../extensions/media-encode.ts'

type LibraryProps = {
  refs: GrowthRef[]
  busy: boolean
  send: (action: GrowthAction) => Promise<boolean>
}

// 预留表单字段、JSON 和 data URL 前缀的空间。
const jpegLimit = Math.floor((LIMITS.maxBodyBytes - 6 * 1024) / 4) * 3

const details = [
  ['features', '形象特征', '如蓝发、鳍耳', 299],
  ['relation', '关系', '如同伴', 100],
  ['author', '作者', '画师或创作者', 40],
  ['style', '画风', '如水彩、Q 版', 40],
] as const

function ReferenceForm({ busy, item, person, save, cancel }: {
  busy: boolean
  item?: GrowthRef
  person?: GrowthRef
  save: (action: Extract<GrowthAction, { action: 'addRef' | 'confirmRef' }>) => void
  cancel: () => void
}) {
  const input = useRef<HTMLInputElement | null>(null)
  const job = useRef<AbortController | null>(null)
  const [self, setSelf] = useState(item?.self ?? person?.self ?? true)
  const [name, setName] = useState(item?.name ?? person?.name ?? '')
  const [variant, setVariant] = useState(item?.variant ?? '')
  const [extra, setExtra] = useState({
    features: item?.features?.join('、') ?? '', relation: item?.relation ?? person?.relation ?? '',
    author: item?.author ?? '', style: item?.style ?? '',
  })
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

  const features = [...new Set(extra.features.split(/[、，,；;]/u).map(v => v.trim()).filter(Boolean))]
  const featureError = features.length > 12 || features.some(tag => tag.length > 24)
    ? '特征用顿号分隔，最多 12 个，每个最多 24 字。' : ''
  const ready = !busy && !preparing && !featureError && (!!item || !!image) && !!name.trim()
  const title = item ? '确认或纠正形象' : person ? '添加版本' : '添加形象'
  return <form className="dshc-growth-form" aria-label={title} onSubmit={event => {
    event.preventDefault()
    if (!ready) return
    // 既有值允许显式清空。仅提交可编辑字段，不回传候选来源、状态或原图。
    const fields = {
      self, name: name.trim(), variant: variant.trim(),
      ...(features.length || item?.features ? { features } : {}),
      ...(extra.relation.trim() || item?.relation ? { relation: extra.relation.trim() } : {}),
      ...(extra.author.trim() || item?.author ? { author: extra.author.trim() } : {}),
      ...(extra.style.trim() || item?.style ? { style: extra.style.trim() } : {}),
    }
    save(item ? { action: 'confirmRef', id: item.id, ...fields } : { action: 'addRef', image, ...fields })
  }}>
    {item ? <Thumbnail item={item}/> : <>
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
    </>}
    <Field label="形象归属">{({ inputId }) =>
      <select id={inputId} className="dshc-input" disabled={busy} value={self ? 'self' : 'friend'}
        onChange={event => setSelf(event.currentTarget.value === 'self')}>
        <option value="self">她自己</option>
        <option value="friend">其他角色</option>
      </select>}
    </Field>
    <Field label="名字" required>{({ inputId }) =>
      <Input id={inputId} required maxLength={30} value={name} disabled={busy}
        onChange={event => setName(event.currentTarget.value)}/>}
    </Field>
    <Field label="版本">{({ inputId }) =>
      <Input id={inputId} maxLength={30} placeholder="如便服或侧面" value={variant} disabled={busy}
        onChange={event => setVariant(event.currentTarget.value)}/>}
    </Field>
    {details.map(([key, label, placeholder, limit]) => <Field key={key} label={label}>{({ inputId }) =>
      <Input id={inputId} maxLength={limit} placeholder={placeholder} value={extra[key]}
        disabled={busy} onChange={event => setExtra({ ...extra, [key]: event.currentTarget.value })}/>}
    </Field>)}
    {(error || featureError) && <span className="dshc-field__error" role="alert">{error || featureError}</span>}
    <div className="dshc-growth-line">
      <Button size="sm" variant="ghost" disabled={busy} onClick={cancel}>取消</Button>
      <Button size="sm" type="submit" variant="primary" disabled={!ready}>{item ? '确认归属' : '保存形象'}</Button>
    </div>
  </form>
}

function Thumbnail({ item }: { item: GrowthRef }) {
  const [failed, setFailed] = useState(false)
  const dialog = useRef<HTMLDialogElement | null>(null)
  const [open, setOpen] = useState(false)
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
  // 只接受当前条目对应的私有图片接口或内嵌位图，不加载候选来源或任意面板路径。
  const local = item.image === '/dsh-companion/companion/portrait?id=' + encodeURIComponent(item.id)
    || /^data:image\/(jpeg|png|webp|gif);base64,[a-z0-9+/]+=*$/i.test(item.image)
  if (!local || failed) return <span className="dshc-growth-thumb" role="img" aria-label="暂无图片"><Icon name="persona"/></span>
  const title = [item.name, item.variant].join(' ').trim()
  return <>
    <button type="button" className="dshc-growth-thumb" aria-haspopup="dialog" aria-label={'查看形象 ' + title}
      onClick={() => setOpen(true)}>
      <img src={item.image} alt={title} loading="lazy" onError={() => setFailed(true)}/>
    </button>
    {open && <dialog className="dshc-growth-portrait" aria-label={title} ref={dialog}>
      <img src={item.image} alt={title}/>
      <div className="dshc-growth-line">
        <strong>{title}</strong>
        <Button size="sm" onClick={() => dialog.current?.close()}>关闭</Button>
      </div>
    </dialog>}
  </>
}

// 旧版手动录入和内置图都是已知形象。同名的本人和其他角色必须分开。
function groupReferences(refs: GrowthRef[]) {
  const people = new Map<string, { person: GrowthRef; versions: GrowthRef[] }>()
  const candidates: GrowthRef[] = []
  for (const item of refs) {
    if (!item.builtin && item.status !== undefined && item.status !== 'confirmed') {
      candidates.push(item)
      continue
    }
    const key = String(item.self) + ':' + item.name.trim()
    const group = people.get(key)
    if (group) group.versions.push(item)
    else people.set(key, { person: item, versions: [item] })
  }
  return { people, candidates }
}

type Editor = { mode: 'add'; group?: string } | { mode: 'edit' | 'remove'; id: string }

export function GrowthLibrary({ refs, busy, send }: LibraryProps) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const { people, candidates } = useMemo(() => groupReferences(refs), [refs])
  // 刷新后候选可能已过期，不能让已消失的表单继续锁住其他操作。
  useEffect(() => {
    if (!editor) return
    if (editor.mode === 'add') {
      if (editor.group && !people.has(editor.group)) setEditor(null)
    } else if (!refs.some(item => item.id === editor.id)) setEditor(null)
  }, [refs, editor, people])
  const cancel = () => setEditor(null)
  const save = async (action: GrowthAction) => {
    if (await send(action)) cancel()
  }
  const disabled = busy || !!editor

  function version(item: GrowthRef, candidate = false) {
    const label = [item.name, item.variant].join(' ').trim()
    const status = candidate ? item.status === 'likely' ? '较可能' : '待确认' : '已确认'
    const source = item.source && !/(?:\/\/|data:|javascript:|blob:)/i.test(item.source) ? item.source : item.builtin ? '内置' : ''
    const credits = [item.author && '作者 ' + item.author, item.style && '画风 ' + item.style].filter(Boolean)
    const editing = editor?.mode === 'edit' && editor.id === item.id
    const removing = editor?.mode === 'remove' && editor.id === item.id
    return <li key={item.id} data-editing={editing}>
      {editing ? <ReferenceForm busy={busy} item={item} save={save} cancel={cancel}/> : <>
        <div className="dshc-growth-profile">
          <Thumbnail item={item}/>
          <div>
            <div className="dshc-growth-line">
              <strong>{candidate ? label || '未知角色' : item.variant || '默认'}</strong>
              <span className="dshc-growth-status" data-candidate={candidate}>{status}</span>
            </div>
            <small>{[item.self ? '她自己' : '其他角色', source, item.relation].filter(Boolean).join(' · ')}</small>
            {credits.length > 0 && <small>{credits.join(' · ')}</small>}
          </div>
        </div>
        {!!item.features?.length && <div className="dshc-growth-features">
          {item.features.map((feature, i) => <span key={i}>{feature}</span>)}
        </div>}
        {!item.builtin && <div className="dshc-growth-line dshc-growth-actions">
          {removing ? <>
            <small>仅移除此形象并撤回关联。</small>
            <Button variant="ghost" size="sm" disabled={busy} onClick={cancel}>取消</Button>
            <Button size="sm" variant="danger" disabled={busy}
              onClick={() => void save({ action: 'removeRef', id: item.id })}>确认移除</Button>
          </> : <>
            <Button variant="ghost" size="sm" disabled={disabled} aria-label={'移除 ' + label}
              onClick={() => setEditor({ mode: 'remove', id: item.id })}>移除</Button>
            <Button size="sm" disabled={disabled} aria-label={(candidate ? '确认或纠错 ' : '纠错 ') + label}
              onClick={() => setEditor({ mode: 'edit', id: item.id })}>{candidate ? '确认或纠错' : '纠错'}</Button>
          </>}
        </div>}
      </>}
    </li>
  }

  return <Panel variant="glass" title="视觉档案" icon={<Icon name="identities"/>} subtitle={people.size + ' 人'} flush
    actions={<Button variant="primary" size="sm" disabled={disabled}
      onClick={() => setEditor({ mode: 'add' })}>添加形象</Button>}>
    <div className="dshc-growth-library">
      {editor?.mode === 'add' && !editor.group && <ReferenceForm busy={busy} save={save} cancel={cancel}/>}
      {!refs.length && !editor && <p className="dshc-growth-empty">还没有形象。可以添加她自己的不同造型，或其他角色的图片。</p>}
      {candidates.length > 0 && <section aria-label="形象候选">
        <div className="dshc-growth-line">
          <h3>形象候选 · {candidates.length}</h3>
          <small>确认后才会归入人物档案</small>
        </div>
        <ul className="dshc-growth-refs">{candidates.map(item => version(item, true))}</ul>
      </section>}
      {[...people].map(([key, { person, versions }]) => <section key={key}
        aria-label={person.name + '的形象' + (person.self ? '（她自己）' : '（其他角色）')}>
        <div className="dshc-growth-line">
          <h3>{person.name} <small>{person.self ? '她自己' : '其他角色'} · {versions.length} 个版本</small></h3>
          <Button size="sm" variant="ghost" disabled={disabled} aria-label={'为 ' + person.name + ' 添加版本'}
            onClick={() => setEditor({ mode: 'add', group: key })}>添加版本</Button>
        </div>
        {editor?.mode === 'add' && editor.group === key &&
          <ReferenceForm busy={busy} person={person} save={save} cancel={cancel}/>}
        <ul className="dshc-growth-refs">{versions.map(item => version(item))}</ul>
      </section>)}
    </div>
  </Panel>
}
