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

import { useCallback, useMemo, useState, type JSX } from 'react'

import { PageShell } from '../PageShell.tsx'
import { Button, Field, Input, Notice, Panel, Segmented, Textarea } from '../../design-system/components/index.ts'
import { estimateWork } from '../../../src/core/persona/novel-chunk.ts'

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
    try {
      setNotice({ kind: 'info', text: `正在读取 ${file.name}……` })
      const text = await file.text()
      setNovel(text)
      setSourceName(file.name)
      const est = estimateWork(text)
      setNotice({
        kind: 'ok',
        text: `已读入 ${file.name}：${humanChars(text.length)}，将切成 ${String(est.chunks)} 片分析（预计 ${humanDuration(est.estimateMs)}）${est.truncated ? '。⚠ 超出单片上限，后面的内容会被跳过' : ''}`,
      })
    } catch (error) {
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
      <Notice kind="info" variant="inline" title="长文本怎么处理">
        一本几百万字的小说装不进任何模型的上下文。所以正文会被**切成每片 6 万字符**
        （约 3-4 万字），相邻片之间重叠 1500 字符防止把句子切在中间。
        每片单独分析，结果最后合并去重。原文只在内存里，不写盘。
      </Notice>

      {/* ── ① 喂料 ─────────────────────────────────────────────────── */}
      <Panel
        title="① 上传小说"
        subtitle={novel.length === 0 ? '支持 .txt / .md / .json 纯文本，或直接粘贴' : `${humanChars(novel.length)} · ${String(stat.chunks)} 片`}
        actions={<span className="dshc-read__meta">不写盘</span>}
      >
        <div className="dshc-kb-form">
          <Field label="从文件读入" hint="几百万字也行，但会被截断成最多 80 片。">
            {({ inputId, describedBy }) => (
              <input
                id={inputId}
                aria-describedby={describedBy}
                className="dshc-input"
                type="file"
                accept=".txt,.md,.markdown,.json,text/plain,text/markdown,application/json"
                onChange={(event) => {
                  void onPickFile(event.target.files?.[0])
                }}
              />
            )}
          </Field>

          <Field
            label="or 直接粘贴"
            hint={`已读入 ${sourceName.length > 0 ? sourceName : '（还没选文件）'}；这里粘贴会覆盖上面的内容。`}
          >
            {({ inputId, describedBy }) => (
              <Textarea
                id={inputId}
                aria-describedby={describedBy}
                value={novel}
                rows={6}
                placeholder="把小说正文粘进来……"
                onChange={(event) => setNovel(event.target.value)}
              />
            )}
          </Field>

          {stat.chunks > 0 ? (
            <p className="dshc-field__hint">
              将切成 <strong>{String(stat.chunks)}</strong> 片，每片约 6 万字符；
              预计 <strong>{humanDuration(stat.estimateMs)}</strong>。
              {stat.truncated ? ' ⚠ 超出 80 片上限，后面的正文会被跳过 —— 建议先手工删掉无关章节。' : ''}
            </p>
          ) : null}
        </div>
      </Panel>

      {/* ── ② 提炼目标 ─────────────────────────────────────────────── */}
      <Panel
        title="② 提炼什么"
        subtitle="世界观默认提炼；人设需要填角色名"
        actions={<span className="dshc-read__meta">不写盘</span>}
      >
        <div className="dshc-kb-form">
          <Segmented
            label="提炼目标"
            options={[
              { value: 'worldbook', label: '世界观（默认）' },
              { value: 'persona', label: '人设' },
            ]}
            value={target}
            onChange={(value) => setTarget(value === 'persona' ? 'persona' : 'worldbook')}
          />

          {target === 'persona' ? (
            <Field
              label="要提取的角色名"
              hint="小说里怎么称呼就怎么写。会拿这个名字在所有片里搜索出场段落。"
            >
              {({ inputId, describedBy }) => (
                <Input
                  id={inputId}
                  aria-describedby={describedBy}
                  value={characterName}
                  placeholder="例如：林栖"
                  onChange={(event) => setCharacterName(event.target.value)}
                />
              )}
            </Field>
          ) : (
            <p className="dshc-field__hint">
              世界观不需要指定角色 —— 任何一段正文都在交代时代、地点、规矩。
              提炼的是「这个世界怎么运转」：年代、地理、社会结构、职业、日常器物。
            </p>
          )}
        </div>
      </Panel>

      {/* ── ③ 开跑 ─────────────────────────────────────────────────── */}
      <Panel title="③ 开始提炼" subtitle={canRun ? '会逐片调用模型' : '先把上面的内容补齐'} actions={<span className="dshc-read__meta">写操作：确认后才写人设</span>}>
        <div className="dshc-toolbar">
          <Button variant="primary" disabled={!canRun} onClick={() => setNotice({ kind: 'info', text: '分片已就绪；模型调用接线正在做。' })}>
            开始提炼
          </Button>
          {needName ? <span className="dshc-field__hint">人设模式要填角色名。</span> : null}
          {novel.trim().length === 0 ? <span className="dshc-field__hint">还没有正文。</span> : null}
        </div>
        {notice === null ? null : (
          <Notice kind={notice.kind === 'ok' ? 'success' : notice.kind === 'error' ? 'danger' : 'info'}>
            {notice.text}
          </Notice>
        )}
      </Panel>
    </PageShell>
  )
}
