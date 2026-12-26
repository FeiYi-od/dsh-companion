/**
 * 生活项目页（只保留对 Agent 实际运行有意义的活项目：自主活动脉冲 + 自主创作进度 + 在读书架 + 自主学习记录）
 */
import { useState } from 'react'
import { Button, Notice, Panel } from '../../design-system/components/index.ts'
import { EmptyArt } from '../../design-system/components/EmptyArt.tsx'
import { PageShell } from '../PageShell.tsx'
import { GuideDetail } from '../../components/PageGuide.tsx'
import { LifePulseStrip } from '../life-creative/CreativeWorksPage.tsx'
import type { LifeProjectsOverview, PanelApi } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'
import { loadNovelPace, novelProgress } from './novel-progress.ts'

export interface LifeProjectsPageProps {
  readonly api?: PanelApi
  readonly onOpenCreative?: () => void
}

const dateTimeFmt = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })

function fmtTime(iso?: string): string {
  if (!iso) return ''
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? dateTimeFmt.format(ms) : iso
}

function sourceDomain(raw: string): string {
  try {
    return new URL(raw).hostname.replace(/^www\./u, '')
  } catch {
    return raw
  }
}

const percentNum = (value: number | undefined): number =>
  value === undefined ? 0 : Math.min(100, Math.max(0, Math.round(value * 100)))

export function LifeProjectsPage({ api, onOpenCreative }: LifeProjectsPageProps) {
  const [revision, setRevision] = useState(0)

  const loader = api?.lifeProjectsOverview
    ? () => api.lifeProjectsOverview!()
    : api
      ? async (): Promise<LifeProjectsOverview> => ({ projects: await api.lifeProjects() })
      : undefined

  const state = useResource<LifeProjectsOverview>(
    loader,
    (data) =>
      data.projects.length === 0 && (data.novelShelf?.length ?? 0) === 0 && (data.recentStudy?.length ?? 0) === 0 && data.pulse === undefined
        ? (data.reason ?? '暂无正在运行的创作项目、书架追更或学习记录。')
        : undefined,
    `projects:${revision}`,
  )

  const data = state.kind === 'ready' ? state.data : undefined
  const creativeProjects = (data?.projects ?? []).filter((p) => p.source === 'creative' || p.kind === 'creative')
  const novelShelf = data?.novelShelf ?? []
  const hasReading = novelShelf.some(book => book.status === 'reading')
  const pace = useResource(api && hasReading ? () => loadNovelPace(api) : undefined,
    () => undefined, `novel-pace:${revision}:${hasReading}`)
  const recentStudy = data?.recentStudy ?? []
  const pulse = data?.pulse

  const doneOutline = creativeProjects.reduce((sum, p) => sum + p.milestones.filter((m) => m.done).length, 0)
  const totalOutline = creativeProjects.reduce((sum, p) => sum + p.milestones.length, 0)

  return (
    <PageShell
      title="生活项目"
      purpose="只追踪真正产生实际成果与进度的运行项目：自主活动实况、创作计划、在读书架与学习沉淀。"
      dataSource="life/projects"
      dataState={api ? state.kind : 'unconfigured'}
      actions={
        <div className="dshc-row" style={{ flexWrap: 'wrap' }}>
          {onOpenCreative ? (
            <Button variant="primary" size="sm" onClick={onOpenCreative}>
              进入自主创作
            </Button>
          ) : null}
          <Button variant="ghost" size="sm" loading={state.kind === 'loading'} onClick={() => setRevision((r) => r + 1)}>
            刷新
          </Button>
        </div>
      }
    >
      <div className="dshc-life-hub">
        <GuideDetail title="追更与寻书规则">
          书架收录本地 TXT 和公开小说正文。没有可续读的书时，允许联网才会寻书。连载读到当前末章后等待更新。进度估算采用日历设置和本周阅读时段，假设每次都读这本书。新设置从明天起生效。
        </GuideDetail>
        {state.kind === 'loading' ? (
          <Panel title="生活项目" variant="plain" state="loading">
            <div className="dshc-skeleton" data-dshc-size="block" />
          </Panel>
        ) : null}

        {state.kind === 'error' ? (
          <Notice kind="danger" variant="inline" title={`读取失败（${state.code}）`}>
            {state.message}
            <div className="dshc-read__meta">{state.hint}</div>
          </Notice>
        ) : null}

        {state.kind === 'empty' ? (
          <Panel title="生活项目" variant="read">
            <div className="dshc-empty"><EmptyArt id="life-calendar" />{state.reason}</div>
          </Panel>
        ) : null}

        {data ? (
          <>
            <div className="dshc-hub-kpis">
              {onOpenCreative?<div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">进行中创作计划</span>
                <strong className="dshc-hub-kpi__value">{creativeProjects.length} 项</strong>
                <span className="dshc-hub-kpi__sub">已完成大纲 {doneOutline} / {totalOutline} 期</span>
              </div>:null}
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">在读书架</span>
                <strong className="dshc-hub-kpi__value">{novelShelf.length} 本</strong>
                <span className="dshc-hub-kpi__sub">
                  {novelShelf[0] ? `当前：${novelShelf[0].title.slice(0, 18)}` : '暂无在读小说'}
                </span>
              </div>
              <div className="dshc-hub-kpi">
                <span className="dshc-hub-kpi__label">累计自主学习</span>
                <strong className="dshc-hub-kpi__value">{recentStudy.length} 篇</strong>
                <span className="dshc-hub-kpi__sub">已存入知识库，可在对话中召回</span>
              </div>
            </div>

            {pulse ? <LifePulseStrip pulse={pulse} /> : null}

            {creativeProjects.length > 0 ? (
              <section className="dshc-stack" aria-label="自主创作推进">
                <div className="dshc-hub-pulse__head">
                  <h3>自主创作计划（{creativeProjects.length}）</h3>
                  {onOpenCreative ? (
                    <Button variant="ghost" size="sm" onClick={onOpenCreative}>查看作品与立即试写 →</Button>
                  ) : null}
                </div>
                <div className="dshc-proj-grid">
                  {creativeProjects.map((project) => {
                    const pct = percentNum(project.progress)
                    return (
                      <article key={project.projectId} className="dshc-proj-card">
                        <div className="dshc-proj-card__head">
                          <div className="dshc-proj-card__tags">
                            <span className="dshc-proj-tag" data-tone="creative">自主创作</span>
                            {project.format ? <span className="dshc-proj-tag">{project.format}</span> : null}
                          </div>
                          {onOpenCreative ? (
                            <Button variant="ghost" size="sm" onClick={onOpenCreative}>查看作品</Button>
                          ) : null}
                        </div>

                        <h3 className="dshc-proj-card__title">{project.title}</h3>

                        <div className="dshc-proj-progress">
                          <div className="dshc-proj-progress__row">
                            <span>{project.nextScheduledAt ? `下次排期 · ${fmtTime(project.nextScheduledAt)}` : '按周排期推进'}</span>
                            <strong>{pct}%</strong>
                          </div>
                          <div className="dshc-proj-progress__track">
                            <div className="dshc-proj-progress__fill" style={{ inlineSize: `${pct}%` }} />
                          </div>
                        </div>

                        {project.milestones.length > 0 ? (
                          <ul className="dshc-proj-milestones">
                            {project.milestones.map((milestone) => (
                              <li key={milestone.id} data-done={milestone.done ? 'true' : 'false'}>
                                <span className="dshc-proj-dot" aria-hidden="true" />
                                <span>{milestone.title}</span>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                      </article>
                    )
                  })}
                </div>
              </section>
            ) : null}

            {novelShelf.length > 0 ? (
              <section className="dshc-stack" aria-label="在读书架进度">
                <div className="dshc-hub-pulse__head">
                  <h3>在读书架与追更进度（{novelShelf.length}）</h3>
                  <span className="dshc-read__meta">速度按生活日历中明日起生效的设置估算</span>
                </div>
                <div className="dshc-proj-grid">
                  {novelShelf.map((book) => {
                    const { read, total, percent: pct, summary } = novelProgress(book, pace.kind === 'ready' ? pace.data : undefined)
                    return (
                      <article key={book.bookId} className="dshc-proj-card">
                        <div className="dshc-proj-card__head">
                          <div className="dshc-proj-card__tags">
                            <span className="dshc-proj-tag" data-tone={book.status === 'finished' ? 'done' : 'creative'}>
                              {book.status === 'finished' ? '已读完' : book.status === 'waiting' ? '等待更新' : '追更中'}
                            </span>
                            <span className="dshc-proj-tag">{book.sourceLabel}</span>
                          </div>
                          <span className="dshc-read__meta">{fmtTime(book.updatedAt)}</span>
                        </div>
                        <h3 className="dshc-proj-card__title">{book.title}</h3>
                        <div className="dshc-proj-progress">
                          <div className="dshc-proj-progress__row">
                            <span>
                              已读 {read} / 共 {total} 章
                              {summary ? ` · ${summary}` : ''}
                            </span>
                            <strong>{pct}%</strong>
                          </div>
                          <div className="dshc-proj-progress__track">
                            <div className="dshc-proj-progress__fill" style={{ inlineSize: `${pct}%` }} />
                          </div>
                        </div>
                      </article>
                    )
                  })}
                </div>
              </section>
            ) : null}

            {recentStudy.length > 0 ? (
              <section className="dshc-share-feed" aria-label="近期自主学习记录">
                <div className="dshc-hub-pulse__head">
                  <h3>近期自主学习沉淀（{recentStudy.length}）</h3>
                </div>
                <ul className="dshc-share-list">
                  {recentStudy.map((note) => (
                    <li key={`${note.dateKey}-${note.title}`} className="dshc-share-item">
                      <div className="dshc-share-item__time">
                        <strong>{note.dateKey}</strong>
                        <span>{fmtTime(note.atIso)}</span>
                      </div>
                      <div className="dshc-share-item__body">
                        <p className="dshc-share-item__preview">{note.title}</p>
                        <div className="dshc-share-item__meta">
                          <span className="dshc-proj-tag">自主学习</span>
                          <span>来源：{sourceDomain(note.sourceLabel)}</span>
                        </div>
                      </div>
                      <div className="dshc-share-item__status">
                        <span className="dshc-badge dshc-badge--ready">已入知识库</span>
                      </div>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
          </>
        ) : null}
      </div>
    </PageShell>
  )
}
