import {createContext, useContext, useEffect, useId, useRef, useState, type ReactNode} from 'react'
import {Button} from '../design-system/components/index.ts'
import {VoiceSetupGuide} from '../pages/extensions/VoiceSetupGuide.tsx'
import {PageGuideContent} from './PageGuideContent.tsx'

type Detail = {title: string; text: string}
const Details = createContext<Map<string, Detail> | null>(null)

// 说明随组件装卸注册。只在打开说明时取快照，不扫描页面或复制任何表单值。
export function GuideScope({children}: {children: ReactNode}) {
  const [registry] = useState(() => new Map<string, Detail>())
  return <Details.Provider value={registry}>{children}</Details.Provider>
}

export function GuideDetail({title, children}: {title: string; children: string}) {
  const registry = useContext(Details)
  const id = useId()
  useEffect(() => {
    registry?.set(id, {title, text: children})
    return () => { registry?.delete(id) }
  }, [registry, id, title, children])
  return !registry ? <p className="dshc-field__hint">{children}</p> : null
}

export function PageGuide({page, title}: {page: string; title: string}) {
  const registry = useContext(Details)
  const id = useId()
  const dialog = useRef<HTMLDialogElement | null>(null)
  const [details, setDetails] = useState<Detail[] | null>(null)
  useEffect(() => {
    const node = dialog.current
    if (!node || !details) return
    const clear = () => { if (!node.open) setDetails(null) }
    node.addEventListener('close', clear)
    node.showModal()
    return () => {
      node.removeEventListener('close', clear)
      if (node.open) node.close()
    }
  }, [details])
  return <>
    <Button size="sm" variant="ghost" className="dshc-guide-trigger" aria-haspopup="dialog"
      onClick={() => setDetails(Array.from(registry?.values() ?? []))}>
      <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <circle cx="12" cy="12" r="9.3"/><path d="M9.2 9a2.9 2.9 0 1 1 4.6 2.45Q12 12.5 12 14M12 17h.01"/>
      </svg>说明
    </Button>
    {details && <dialog ref={dialog} aria-labelledby={id} className="dshc-page-guide"
      onClick={event => { if (event.target === event.currentTarget) dialog.current?.close() }}>
      <div className="dshc-guide-inner">
        <div className="dshc-guide-heading">
          <h2 id={id}>{title} · 使用说明</h2>
          <Button size="sm" variant="ghost" onClick={() => dialog.current?.close()}>关闭</Button>
        </div>
        <div className="dshc-guide-scroll" tabIndex={0}>
          <PageGuideContent page={page}/>
          {page==='life-voice'&&<VoiceSetupGuide/>}
          {details.length > 0 && <dl className="dshc-guide-details">{details.map(({title: label, text}, index) =>
            <div key={index}><dt>{label}</dt><dd>{text}</dd></div>
          )}</dl>}
        </div>
      </div>
    </dialog>}
  </>
}
