import { useEffect, useRef, useState } from 'react'
import type { ExtensionReply } from '../../../src/contracts/extensions.ts'
import type { MediaReply, MediaTarget } from '../../../src/contracts/media.ts'
import { isQwenEditor } from '../../../src/contracts/media.ts'
import { call, type AnyTransport } from '../../api/transport.ts'
import { Button, useDshcId } from '../../design-system/components/index.ts'
import { maxReferenceBytes, maxReferences, totalReferenceBytes } from './selfie-images.ts'

type Album = Extract<MediaReply, { status: 'album' }>
type Change = 'save' | 'clear' | 'qq' | 'wechat'

function encode(image: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '')
    reader.onerror = () => reject(new Error('参考图读取失败'))
    reader.readAsDataURL(image)
  })
}

// 保留已压缩 JPEG 的字节与顺序。限制解码前后的长度，不接收 URL、路径或其他图片类型。
function decode(refs: string[]) {
  if (!Array.isArray(refs) || refs.length > maxReferences) throw new Error('参考图数量异常')
  let total = 0
  return refs.map(ref => {
    if (typeof ref !== 'string' || ref.length > Math.ceil(maxReferenceBytes / 3) * 4) throw new Error('参考图过大')
    const raw = atob(ref)
    total += raw.length
    if (raw.length > maxReferenceBytes || total > totalReferenceBytes || raw.length < 5 ||
        !raw.startsWith('\xff\xd8') || !raw.endsWith('\xff\xd9') || btoa(raw) !== ref) throw new Error('参考图格式异常')
    return new Blob([Uint8Array.from(raw, c => c.charCodeAt(0))], { type: 'image/jpeg' })
  })
}

export function SelfieAlbum({ transport, revision, current, onLoad, local }: {
  transport: AnyTransport
  revision: number
  current: Blob[]
  local?: MediaTarget
  onLoad: (images: Blob[]) => void
}) {
  const [saved, setSaved] = useState<{ album: Album; images: Blob[] } | undefined>(undefined)
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [clearing, setClearing] = useState(false)
  const active = useRef<symbol | null>(null)
  const help = useDshcId('selfie-chat')
  const album = saved?.album
  const count = album?.refs.length ?? 0
  const localReady = !!(local?.enabled && local.model.trim())
  const qwen = localReady && local?.comfy && isQwenEditor(local.model)
  const textOnly = localReady && local?.comfy && !qwen
  const incompatible = textOnly && (album?.qq || album?.wechat)

  async function request(change?: Change) {
    if (active.current || (change && !album)) return
    const token = Symbol()
    active.current = token
    setBusy(true)
    setClearing(false)
    setNotice('')
    try {
      const base = { id: 'selfie', revision }
      // 开关只更新已保存的相册，不携带当前编辑的参考图。
      const payload = change && album ? {
        ...base, action: 'media-album-save', version: album.version,
        refs: change === 'save' ? await Promise.all(current.map(encode)) : change === 'clear' ? [] : album.refs,
        qq: change === 'qq' ? !album.qq : album.qq,
        wechat: change === 'wechat' ? !album.wechat : album.wechat,
      } : { ...base, action: 'media-album' }
      if (active.current !== token) return
      const r = await call<ExtensionReply>(transport, 'extensions', payload)
      if (active.current !== token) return
      if (!r.ok) {
        setSaved(undefined)
        setNotice(change ? r.reason + ' 请重新读取后核对。' : '常用参考与私聊设置暂不可用。')
        return
      }
      const next = r.media
      if (next?.status !== 'album' || typeof next.version !== 'string' ||
          typeof next.qq !== 'boolean' || typeof next.wechat !== 'boolean') throw new Error('相册不可用')
      setSaved({ album: next, images: decode(next.refs) })
      if (change) {
        setNotice(change === 'save' ? '已按当前顺序保存常用参考。' : change === 'clear' ?
          '已清除常用参考，当前编辑的图片已保留。' : '已保存私聊设置。')
      }
    } catch {
      if (active.current !== token) return
      setSaved(undefined)
      setNotice(change ? '无法确认是否保存成功，请重新读取后核对。' : '常用参考与私聊设置暂不可用。')
    } finally {
      if (active.current === token) {
        active.current = null
        setBusy(false)
      }
    }
  }

  useEffect(() => {
    setSaved(undefined)
    void request()
    return () => { active.current = null }
  }, [transport, revision])

  return <section className="dshc-selfie-album" aria-label="角色常用参考与私聊">
    <div className="dshc-selfie-line">
      <strong>角色常用参考 {album && <small>{count} 张</small>}</strong>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void request()}>刷新常用参考</Button>
    </div>
    {saved && album && <>
      {count > 0 && <div className="dshc-selfie-saved">
        {album.refs.map((ref, i) => <img key={i} src={'data:image/jpeg;base64,' + ref}
          alt={i === 0 ? '常用主参考' : '常用参考 ' + (i + 1)} width={48} height={48} />)}
        <small>首张优先，载入会替换本次参考图。</small>
      </div>}
      <div className="dshc-selfie-line dshc-selfie-tools">
        <Button size="sm" disabled={busy || !current.length || incompatible} onClick={() => void request('save')}>保存为常用参考</Button>
        <Button size="sm" disabled={busy || !count} onClick={() => {
          setClearing(false)
          setNotice('')
          onLoad(saved.images)
        }}>载入</Button>
        {clearing ? <>
          <Button size="sm" variant="danger" disabled={busy} onClick={() => void request('clear')}>确认清除</Button>
          <Button size="sm" variant="ghost" onClick={() => setClearing(false)}>取消</Button>
        </> : <Button size="sm" variant="ghost" disabled={busy || !count} onClick={() => setClearing(true)}>清除</Button>}
      </div>
      {clearing && <small>只清除角色的常用参考，保留当前图片和私聊开关。</small>}
      <div className="dshc-selfie-line">
        <strong>主人私聊请求自拍</strong>
        <div className="dshc-selfie-switches">
          {(['qq', 'wechat'] as const).map(platform => <label key={platform}>
            <input type="checkbox" role="switch" aria-describedby={help} checked={album[platform]}
              disabled={busy || (!album[platform] && (!localReady || !!textOnly && count > 0 || !!qwen && count === 0))} onChange={() => void request(platform)} />
            {platform === 'qq' ? 'QQ' : '微信'}
          </label>)}
        </div>
      </div>
      <small id={help}>
        {localReady ? '开关即时保存。' : '开启前请先启用并保存本地模型。'}
        私聊只用本地模型，可说「发张自拍」「看看今天的穿搭」。{count ? '使用已保存的常用参考。' : '未保存参考图时仅按文字生成。'}
      </small>
      {qwen && <small>Qwen 2.1 编辑需先保存参考图。清除前请关闭两个私聊开关。</small>}
      {textOnly && <small className="dshc-selfie-warning">当前 ComfyUI 原生接口仅支持文生图。{count ?
        '开启私聊前请清除常用参考，或切换到支持参考图的本地接口。' : incompatible ?
          '如需保存常用参考，请先关闭私聊开关。' : '开启私聊后将按文字生成。'}</small>}
    </>}
    <div role="status">{busy ? '正在同步常用参考与私聊设置…' : notice}</div>
  </section>
}
