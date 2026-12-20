/**
 * 设定提炼（2026-11-09）。
 *
 * ## 它和知识库是两回事
 *
 * ```
 * 知识库   「她读过什么」  → 挂文档、切段、检索、注入
 * 设定提炼 「从小说里长出一个角色」 → 读长文、提人设、提世界观、写回去
 * ```
 *
 * 原来它叫「小说提取」，塞在知识库的第四个 tab 里。名字和位置都不对：
 * 用户要的是独立一栏，叫「设定提炼」。
 *
 * ## 为什么不能一次喂完
 *
 * 一本网络小说几百万字。主流模型 128K 上下文 ≈ 10 万汉字，
 * 而且 99% 的正文里没有这个角色的信息 —— 一次全喂进去既装不下也浪费钱。
 *
 * 所以流程是：
 * ```
 * ① 分片      6 万字符一片，相邻片重叠 1500 字符（防边界断句）
 * ② 逐片分析  只让模型回答「这一片里有没有关于 XX 的内容」
 * ③ 合并去重  同一件事在多个片里出现，合并成一条
 * ④ 人工确认  结果先给用户看，确认后才写进人设
 * ```
 *
 * ## 世界观默认提炼
 *
 * 用户原话：「世界观是默认提炼」。因为世界观不需要指定角色 ——
 * 任何一段正文都在交代时代、地点、规矩。所以人设要填角色名，
 * 世界观不用，勾一下就开跑。
 */

import { useCallback, useMemo, useRef, useState, type JSX } from 'react'

import { PageShell } from '../PageShell.tsx'
import { Button, Field, Input, Notice, Panel, Segmented, Textarea } from '../../design-system/components/index.ts'
import { estimateWork, splitNovel } from '../../../src/core/persona/novel-chunk.ts'

/** 提炼目标。 */
type Target = 'persona' | 'worldbook'

/** 一个字数的可读显示。 */
function humanChars(count: number): string {
  if (count >= 10_000) return `${(count / 10_000).toFixed(1)} 万字`
  return `${String(count)} 字`
}

/** 预计时长。 */
function humanDuration(ms: number): string {
  const seconds = Math.round(ms / 1000)
  if (seconds < 60) return `${String(seconds)} 秒`
  return `${String(Math.round(seconds / 60))} 分钟`
}

export interface NovelPageProps {
  /** 确认后写回人设（和「人设」页共用同一个保存通道）。 */
  readonly onSavePersona?: (patch: Record<string, unknown>) => Promise<void>
}

export function NovelPage(_props: NovelPageProps): JSX.Element {
  const [novel, setNovel] = useState('')
  const fileInput = useRef<HTMLInputElement | null>(null)
  const readId = useRef(0)
  const [preview, setPreview] = useState<string[]>([])
  const [sourceName, setSourceName] = useState('')
  const [target, setTarget] = useState<Target>('worldbook')
  /** 要提取的角色名。人设模式必填，世界观模式忽略。 */
  const [characterName, setCharacterName] = useState('')
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)

  /** 分片统计：随正文变化实时算（切 6 万字很快，不用防抖）。 */
  const stat = useMemo(() => estimateWork(novel), [novel])

  /** 从文件读入。支持纯文本与 docx 之外的一切纯文本格式。 */
  const onPickFile = useCallback(async (file: File | undefined): Promise<void> => {
    if (file === undefined) return
    const id = ++readId.current
    setPreview([])
    try {
      setNotice({ kind: 'info', text: `正在读取 ${file.name}……` })
      const text = await file.text()
      if (id !== readId.current) return
      setNovel(text)
      setSourceName(file.name)
      setNotice(null)
    } catch (error) {
      if (id !== readId.current) return
      setNotice({ kind: 'error', text: error instanceof Error ? error.message : '读文件失败' })
    }
  }, [])

  const needName = target === 'persona' && characterName.trim().length === 0
  const canRun = novel.trim().length > 0 && !needName

  return (
    <PageShell
      title="设定提炼"
      purpose="从长篇故事里提炼她的性格与世界脉络。"
      dataSource="本地分片 + 模型分析（不落盘原文）"
      ready
    >

      <div className="dshc-novel-workspace">
      <Panel title="小说正文" actions={<>
        <input hidden ref={fileInput} type="file" aria-label="上传小说文件"
          accept=".txt,.md,.markdown,.json,text/plain,text/markdown,application/json"
          onChange={event => {
            void onPickFile(event.target.files?.[0])
            event.target.value = ''
          }} />
        <Button size="sm" onClick={() => fileInput.current?.click()}>
          <svg width="16" height="16" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
            <path d="M12 16V3m-5 5 5-5 5 5M4 14v6h16v-6"/>
          </svg>上传文件
        </Button>
      </>}>
        <div className="dshc-kb-form">
          <Field label={sourceName || '粘贴正文'}>
            {({ inputId, describedBy }) => (
              <Textarea
                id={inputId}
                aria-describedby={describedBy}
                value={novel}
                rows={10}
                placeholder="输入正文，或上传 TXT、MD、JSON 文件"
                onChange={(event) => {
                  readId.current++
                  setSourceName('')
                  setPreview([])
                  setNotice(null)
                  setNovel(event.target.value)
                }}
              />
            )}
          </Field>

          <div className="dshc-novel-summary"><span>{humanChars(novel.length)}</span><span>原文不保存</span></div>
          {stat.truncated && <Notice kind="warn">已达 80 片上限，超出部分请分批导入。</Notice>}
          {notice && <Notice kind={notice.kind === 'error' ? 'danger' : 'info'}>{notice.text}</Notice>}
        </div>
      </Panel>
      <div className="dshc-stack">
      <Panel title="提炼目标">
        <div className="dshc-kb-form">
          <Segmented
            label="提炼目标"
            options={[
              { value: 'worldbook', label: '世界观' },
              { value: 'persona', label: '人设' },
            ]}
            value={target}
            onChange={value => { setTarget(value === 'persona' ? 'persona' : 'worldbook'); setPreview([]) }}
          />

          {target === 'persona' ? (
            <Field
              label="要提取的角色名"
            >
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  value={characterName}
                  placeholder="例如：示例角色"
                  onChange={event => { setCharacterName(event.target.value); setPreview([]) }}
                />
              )}
            </Field>
          ) : null}
        </div>
      </Panel>

      <Panel title="提炼预览">
        <div className="dshc-novel-stats">
          <span>正文分片<strong>{stat.chunks} 片</strong></span>
          <span>预计分析用时<strong>{stat.chunks ? humanDuration(stat.estimateMs) : '—'}</strong></span>
        </div>
        <Button variant="primary" disabled={!canRun} onClick={() => {
          const name = characterName.trim()
          setPreview(splitNovel(novel).map(chunk =>
            '第 ' + chunk.index + ' 片 · ' + humanChars(chunk.text.length) +
            (target === 'persona' ? (chunk.text.includes(name) ? ' · 含角色名' : ' · 未见角色名') : '')))
        }}>检查分片</Button>
        {preview.length > 0 && <div role="status" className="dshc-novel-results">
          <strong>已检查 {preview.length} 片</strong>
          {preview.map(line => <span key={line}>{line}</span>)}
        </div>}
      </Panel>
      </div>
      </div>
    </PageShell>
  )
}
