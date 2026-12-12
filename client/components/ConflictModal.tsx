/**
 * 409 冲突面板（真实使用 `Modal`，§10.8 要求"左草稿 / 右当前值 / 三选一"）
 *
 * 冲突的本质是**对比**："我改成了什么" vs "现在是什么"。所以这里左右并列，
 * 并且 **禁止自动合并**：不提供"合并两者"，也不预设哪个赢。
 *
 * 键盘：Esc = 取消（`Modal` 的 focus trap 已处理），进门焦点放在**取消**上——
 * 危险动作不能默认聚焦，否则一个回车就覆盖了。
 */

import { useEffect, useRef } from 'react'
import { Button, Modal } from '../design-system/components/index.ts'

export type ConflictAction = 'reload' | 'resubmit' | 'cancel'

export interface ConflictModalProps {
  readonly open: boolean
  /** 用户的草稿（要改成的值）。 */
  readonly draft: string
  /** 服务端当前值。 */
  readonly current: string
  /** 用户提交时依据的修订号。 */
  readonly yourRevision: number
  /** 服务端当前修订号。 */
  readonly currentRevision: number
  readonly busy?: boolean
  readonly onAction: (action: ConflictAction) => void
}

export function ConflictModal({ open, draft, current, yourRevision, currentRevision, busy, onAction }: ConflictModalProps) {
  const cancelRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    if (!open) return
    // 焦点先进"取消"：不让回车落到重提交上
    const handle = globalThis.setTimeout(() => cancelRef.current?.focus(), 30)
    return () => globalThis.clearTimeout(handle)
  }, [open])

  return (
    <Modal
      open={open}
      title="这条记忆已被改动"
      size="lg"
      onClose={() => onAction('cancel')}
      footer={
        <>
          <Button ref={cancelRef} variant="ghost" size="sm" onClick={() => onAction('cancel')} disabled={busy}>
            取消（保留草稿）
          </Button>
          <Button variant="secondary" size="sm" onClick={() => onAction('reload')} disabled={busy}>
            重载最新值（丢弃草稿）
          </Button>
          <Button variant="danger" size="sm" onClick={() => onAction('resubmit')} disabled={busy} loading={busy}>
            用 r{currentRevision} 重提交草稿
          </Button>
        </>
      }
    >
      <p className="dshc-read__meta">
        你基于 r{yourRevision} 提交，服务端已是 r{currentRevision}。**不会自动合并**，请自己判断保留哪一份。
      </p>
      <div className="dshc-conflict">
        <section className="dshc-conflict__side" aria-label="你的草稿">
          <h3 className="dshc-panel__title">你的草稿（r{yourRevision}）</h3>
          <p className="dshc-read__body dshc-clamp-2">{draft.length > 0 ? draft : '（空）'}</p>
        </section>
        <section className="dshc-conflict__side" aria-label="服务端当前值">
          <h3 className="dshc-panel__title">服务端当前值（r{currentRevision}）</h3>
          <p className="dshc-read__body dshc-clamp-2">{current.length > 0 ? current : '（空）'}</p>
        </section>
      </div>
      <p className="dshc-read__meta">Esc 取消 · 三个动作都不会自动合并两份内容</p>
    </Modal>
  )
}
