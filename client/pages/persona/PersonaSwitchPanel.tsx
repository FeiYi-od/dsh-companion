/**
 * 人设切换 / 数据导出面板（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「更换人设和世界观时，对记忆和日程等进行初始化，初始化前要弹出询问
 * 要不要保存数据，支持记忆导出」
 *
 * ## 这里做的是「切换教练」
 *
 * 插件不能替用户决定"要不要保存"——那是他的数据。但它可以做三件事：
 * ```
 * ① 让他看见现在有什么   记忆 N 条、日记 M 篇、生活快照在不在
 * ② 把"保存"变成一次点击   不用他去翻 data/ 目录
 * ③ 把"危险操作"讲清楚    哪些会清、哪些不会
 * ```
 *
 * 所以面板不是"一键换人设"，而是**一步一步、每步都说清楚**。
 */

import { useCallback, useEffect, useState, type JSX } from 'react'

import { Button, Notice, Panel } from '../../design-system/components/index.ts'
import { call } from '../../api/transport.ts'

const transport = { kind: 'http' as const }

interface Inventory {
  readonly personaId: string
  readonly worldId: string
  readonly memoryCount: number
  readonly diaryCount: number
  readonly hasLifeSnapshot: boolean
  readonly worthAsking: boolean
}

interface ExportResult {
  readonly dir: string
  readonly files: readonly string[]
  readonly bytes: number
}

type Phase = 'idle' | 'confirm' | 'exporting' | 'exported' | 'resetting' | 'done'

export function PersonaSwitchPanel(): JSX.Element {
  const [inventory, setInventory] = useState<Inventory | undefined>(undefined)
  const [phase, setPhase] = useState<Phase>('idle')
  const [exported, setExported] = useState<ExportResult | undefined>(undefined)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info' | 'warn'; text: string } | null>(null)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setInventory(await call<Inventory>(transport, 'switchInventory'))
    } catch {
      /* 读不到就当没有 —— 不因为盘点失败就挡住整个页面 */
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const doExport = useCallback(async (): Promise<boolean> => {
    setPhase('exporting')
    setMessage({ kind: 'info', text: '正在导出……' })
    try {
      const result = await call<ExportResult>(transport, 'switchExport', {})
      setExported(result)
      setPhase('exported')
      setMessage({
        kind: 'ok',
        text: `导出完成：${String(result.files.length)} 个文件、${(result.bytes / 1024).toFixed(1)} KB`,
      })
      return true
    } catch (error) {
      setPhase('confirm')
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '导出失败' })
      /* 导出失败**不继续** —— 宁可让用户重试，也不要出现"数据没了备份也没成" */
      return false
    }
  }, [])

  const doReset = useCallback(async (): Promise<void> => {
    setPhase('resetting')
    setMessage({ kind: 'info', text: '正在初始化……' })
    try {
      const result = await call<{ clearedMemories: number; resetLife: boolean }>(transport, 'switchReset', {})
      setPhase('done')
      setMessage({
        kind: 'ok',
        text: `已初始化：归档 ${String(result.clearedMemories)} 条记忆${result.resetLife ? '，生活状态重置' : ''}。重启 DSH 后生效。`,
      })
      await refresh()
    } catch (error) {
      setPhase('exported')
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '初始化失败' })
    }
  }, [refresh])

  const hasData = inventory?.worthAsking === true

  return (
    <Panel
      title="换人设 / 换世界观"
      subtitle={
        inventory === undefined
          ? '读取中……'
          : `当前：${inventory.personaId} · ${inventory.worldId}`
      }
      actions={<span className="dshc-read__meta">先备份再初始化</span>}
    >
      {/* ── 现状盘点 ─────────────────────────────────────────────────── */}
      <div className="dshc-switch__stats">
        <div className="dshc-switch__stat">
          <span className="dshc-switch__num">{inventory?.memoryCount ?? '—'}</span>
          <span className="dshc-switch__label">条记忆</span>
        </div>
        <div className="dshc-switch__stat">
          <span className="dshc-switch__num">{inventory?.diaryCount ?? '—'}</span>
          <span className="dshc-switch__label">篇日记</span>
        </div>
        <div className="dshc-switch__stat">
          <span className="dshc-switch__num">{inventory?.hasLifeSnapshot === true ? '有' : '无'}</span>
          <span className="dshc-switch__label">生活快照</span>
        </div>
      </div>

      <Notice kind="info" variant="inline" title="换人设会清掉什么">
        会清：<strong>记忆</strong>（归档，不物理删除）和<strong>生活快照</strong>（日程、体力、事业线）。
        <br />
        不会动：<strong>日记</strong>（按人设分目录存着，换回去还能读）、<strong>知识库</strong>、
        <strong>平台绑定</strong>（QQ 不掉线）、外观与 API 配置。
      </Notice>

      {/* ── 操作区 ───────────────────────────────────────────────────── */}
      {phase === 'idle' ? (
        <div className="dshc-toolbar">
          <Button
            variant={hasData ? 'primary' : 'secondary'}
            disabled={inventory === undefined}
            onClick={() => {
              setPhase('confirm')
              setMessage(
                hasData
                  ? { kind: 'warn', text: '先看一眼上面的数字 —— 这些是要清掉的。建议先导出。' }
                  : { kind: 'info', text: '现在没有记忆和日记，可以直接初始化，不用备份。' },
              )
            }}
          >
            {hasData ? '开始换人设' : '直接初始化'}
          </Button>
        </div>
      ) : null}

      {phase === 'confirm' ? (
        <div className="dshc-switch__confirm">
          <p className="dshc-switch__ask">
            <strong>要先把现在的数据保存下来吗？</strong>
            {hasData ? '（推荐保存 —— 换回去还能接着用）' : '（目前没有需要保存的东西）'}
          </p>
          <div className="dshc-toolbar">
            {hasData ? (
              <Button variant="primary" onClick={() => void doExport()}>
                保存并继续
              </Button>
            ) : null}
            <Button
              variant={hasData ? 'secondary' : 'primary'}
              onClick={() => void doReset()}
            >
              {hasData ? '不保存，直接初始化' : '初始化'}
            </Button>
            <Button variant="ghost" onClick={() => { setPhase('idle'); setMessage(null) }}>
              取消
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'exporting' || phase === 'resetting' ? (
        <Notice kind="info">{phase === 'exporting' ? '正在导出……' : '正在初始化……'}</Notice>
      ) : null}

      {phase === 'exported' && exported !== undefined ? (
        <div className="dshc-switch__confirm">
          <p className="dshc-switch__ask">
            <strong>导出好了。</strong>现在可以初始化 —— 或者先去看看导出的文件。
          </p>
          <p className="dshc-switch__path">{exported.dir}</p>
          <div className="dshc-toolbar">
            <Button variant="primary" onClick={() => void doReset()}>
              继续初始化
            </Button>
            <Button variant="ghost" onClick={() => { setPhase('idle'); setMessage(null) }}>
              先停在这里
            </Button>
          </div>
        </div>
      ) : null}

      {phase === 'done' ? (
        <Notice kind="success" title="已经初始化了">
          记忆已归档、生活快照已重置。**换好人设文件后重启 DSH** 才会真正生效。
          <div className="dshc-toolbar">
            <Button variant="ghost" onClick={() => { setPhase('idle'); setMessage(null) }}>
              知道了
            </Button>
          </div>
        </Notice>
      ) : null}

      {message === null ? null : (
        <Notice
          kind={
            message.kind === 'ok'
              ? 'success'
              : message.kind === 'error'
                ? 'danger'
                : message.kind === 'warn'
                  ? 'warn'
                  : 'info'
          }
        >
          {message.text}
        </Notice>
      )}
    </Panel>
  )
}
