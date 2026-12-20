/**
 * 世界观编辑器 —— 人设页**右栏**。
 *
 * ## 为什么单独成文件
 *
 * `PersonaPage.tsx` 已经 700+ 行，再加世界观的 14 个字段会到 1500 行，
 * 而且这两块改动节奏完全不同（人设改字段，世界观改列表）。切开更好维护。
 *
 * ## 覆盖范围
 *
 * `worldbook.json` 的 14 个顶层字段全部可编辑：
 *
 * ```
 * meta              标题 / 忠实度 / 时间模型 / 地区 / 时区
 * epoch             时代 / 日期锚点 / 季节 / 科技水平 / 时代注记
 * places[]          地点（含 travelMinFromHome——通勤时长的唯一来源）
 * npcNetwork[]      身边的人（含 placeRefs / availability——"碰到谁"的来源）
 * careerTrack       事业线（含 milestones——工作块标题的来源）
 * rules[]           世界规则（防止她乱说）
 * timeline[]        已发生的大事（含 lastingEffect——改变后续日程密度）
 * livingSpace       居住空间
 * resourceEnv       钱与物
 * environment       气候与外部数据源
 * socialStructure   机构 / 规范 / 称呼习惯
 * ```
 *
 * ## 保存语义
 *
 * 世界观整体是一个 JSON 对象，`personaSave({ worldbook })` 直接整体提交
 * （后端白名单里 `worldbook` 是允许的字段）。不做字段级 diff ——
 * 世界观改一处往往牵动别处（改地点会影响通勤、改 NPC 会影响日程），
 * 整体提交比逐字段补丁更不容易留下半更新状态。
 */
import { useMemo, useState } from 'react'
import { Panel } from '../../design-system/components/index.ts'
import { GuideDetail } from '../../components/PageGuide.tsx'

/* ── 取值小工具（worldbook 是任意 JSON，防御性读取） ────────────────────── */

const asRecord = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {}

const asArray = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [])

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

const num = (value: unknown): string => (typeof value === 'number' && Number.isFinite(value) ? String(value) : '')

/** 数组里的原始文案（`["all-day"]` / `["fine-work","admin-paperwork"]`）。 */
const linesOf = (value: unknown): string =>
  asArray(value)
    .map((item) => (typeof item === 'string' ? item : ''))
    .filter((item) => item.length > 0)
    .join('\n')

/** 多行文本 → 字符串数组（空行丢掉）。 */
const toLines = (text: string): readonly string[] =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)

/** 一行输入。 */
function Row({
  label,
  value,
  onChange,
  placeholder,
  wide,
  mono,
}: {
  readonly label: string
  readonly value: string
  readonly onChange: (next: string) => void
  readonly placeholder?: string
  readonly wide?: boolean
  readonly mono?: boolean
}) {
  return (
    <label className={`dshc-wb-row${wide === true ? ' dshc-wb-row--wide' : ''}`}>
      <span className="dshc-wb-row__label">{label}</span>
      <input
        className={`dshc-input${mono === true ? ' dshc-input--mono' : ''}`}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value)
        }}
      />
    </label>
  )
}

/** 多行输入（数组型字段用它，一行一条）。 */
function Area({
  label,
  value,
  onChange,
  placeholder,
  rows = 3,
}: {
  readonly label: string
  readonly value: string
  readonly onChange: (next: string) => void
  readonly placeholder?: string
  readonly rows?: number
}) {
  return (
    <label className="dshc-wb-row dshc-wb-row--wide">
      <span className="dshc-wb-row__label">{label}</span>
      <textarea
        className="dshc-input dshc-wb-area"
        rows={rows}
        value={value}
        placeholder={placeholder}
        onChange={(event) => {
          onChange(event.target.value)
        }}
      />
    </label>
  )
}

/* ── 列表编辑器：places / npcNetwork / rules / timeline ──────────────────── */

/**
 * 一张卡片 = 一条列表项。
 *
 * **为什么用 JSON 文本框而不是逐字段控件**：这四类列表每类有 6-9 个属性，
 * 逐个做控件会让这一页变成几十个输入框（用户已经嫌乱了）。给一个带 schema 提示的
 * JSON 文本框 + 实时校验，既能表达全部字段，又不炸版面。
 *
 * 将来要细化时，把某个 `kind` 分支换成分字段控件即可，不用改结构。
 */
function ListEditor({
  items,
  onChange,
  idKey,
  titleKey,
  template,
  addLabel,
  renderSummary,
}: {
  readonly items: readonly unknown[]
  readonly onChange: (next: readonly unknown[]) => void
  readonly idKey: string
  readonly titleKey: string
  readonly template: Record<string, unknown>
  readonly addLabel: string
  readonly renderSummary: (item: Record<string, unknown>) => string
}) {
  const [drafts, setDrafts] = useState<Record<number, string>>({})
  const [errors, setErrors] = useState<Record<number, string>>({})

  const update = (index: number, text: string): void => {
    setDrafts((current) => ({ ...current, [index]: text }))
    try {
      const parsed: unknown = JSON.parse(text)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        setErrors((current) => ({ ...current, [index]: '必须是一个对象（{ … }）' }))
        return
      }
      setErrors((current) => {
        const next = { ...current }
        delete next[index]
        return next
      })
      const next = [...items]
      next[index] = parsed
      onChange(next)
    } catch (error) {
      setErrors((current) => ({
        ...current,
        [index]: error instanceof Error ? error.message : '不是合法 JSON',
      }))
    }
  }

  const remove = (index: number): void => {
    setDrafts({})
    setErrors({})
    onChange(items.filter((_, i) => i !== index))
  }

  const add = (): void => {
    setDrafts({})
    setErrors({})
    onChange([...items, { ...template }])
  }

  return (
    <div className="dshc-wb-list">
      {items.map((item, index) => {
        const record = asRecord(item)
        const id = str(record[idKey])
        const title = str(record[titleKey])
        const text = drafts[index] ?? JSON.stringify(item, null, 2)
        return (
          <details key={`${id || 'item'}-${String(index)}`} className="dshc-wb-item">
            <summary>
              <span className="dshc-wb-item__title">{title || id || `第 ${String(index + 1)} 条`}</span>
              <span className="dshc-wb-item__meta">{renderSummary(record)}</span>
            </summary>
            <textarea
              className="dshc-input dshc-wb-area dshc-wb-area--json"
              rows={Math.min(16, Math.max(6, text.split('\n').length + 1))}
              value={text}
              spellCheck={false}
              onChange={(event) => {
                update(index, event.target.value)
              }}
            />
            {errors[index] === undefined ? null : <p className="dshc-wb-item__error">{errors[index]}</p>}
            <button type="button" className="dshc-btn dshc-btn--ghost dshc-btn--sm" onClick={() => { remove(index) }}>
              删除这条
            </button>
          </details>
        )
      })}
      <button type="button" className="dshc-btn dshc-btn--ghost dshc-btn--sm" onClick={add}>
        {addLabel}
      </button>
    </div>
  )
}

/* ── 主组件 ─────────────────────────────────────────────────────────────── */

export interface WorldbookEditorProps {
  /** 完整 worldbook 原对象。`undefined` 说明后端还是老版本，只读展示。 */
  readonly value: Record<string, unknown> | undefined
  /** 有改动时回调（整体替换 worldbook）。 */
  readonly onChange: (next: Record<string, unknown>) => void
  /** 是否只读（没有 worldbook 权限 / 旧后端）。 */
  readonly readOnly?: boolean
}

export function WorldbookEditor({ value, onChange, readOnly }: WorldbookEditorProps) {
  const book = useMemo(() => value ?? {}, [value])
  const meta = asRecord(book['meta'])
  const epoch = asRecord(book['epoch'])
  const career = asRecord(book['careerTrack'])
  const living = asRecord(book['livingSpace'])
  const resource = asRecord(book['resourceEnv'])
  const environment = asRecord(book['environment'])
  const social = asRecord(book['socialStructure'])

  /** 改顶层某个键（保持其余不变）。 */
  const setTop = (key: string, next: unknown): void => {
    onChange({ ...book, [key]: next })
  }

  /** 改嵌套对象里的某个键。 */
  const setIn = (parent: string, key: string, next: unknown): void => {
    const base = asRecord(book[parent])
    onChange({ ...book, [parent]: { ...base, [key]: next } })
  }

  if (readOnly === true) {
    return (
      <Panel title="世界观" subtitle="当前后端不支持编辑，下面是只读内容" variant="plain">
        <pre className="dshc-wb-raw">{JSON.stringify(value ?? {}, null, 2)}</pre>
      </Panel>
    )
  }

  return (
    <div className="dshc-wb">
      {/* ── 1 这个世界的底色 ───────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">🌍</span>} title="这个世界的底色" variant="read">
        <GuideDetail title="时代与时区">时区用于换算日程时间，时代和科技水平影响她能使用的工具与说话方式。</GuideDetail>
        <div className="dshc-wb-grid">
          <Row label="标题" value={str(meta['title'])} onChange={(next) => { setIn('meta', 'title', next) }} placeholder="水乡旧城" />
          <Row label="地区" value={str(meta['locale'])} onChange={(next) => { setIn('meta', 'locale', next) }} placeholder="zh-CN" />
          <Row label="时区" value={str(meta['timezone'])} onChange={(next) => { setIn('meta', 'timezone', next) }} placeholder="Asia/Shanghai" mono />
          <Row label="忠实度" value={str(meta['fidelity'])} onChange={(next) => { setIn('meta', 'fidelity', next) }} placeholder="synthetic / realistic" mono />
          <Row label="时间模型" value={str(meta['timeModel'])} onChange={(next) => { setIn('meta', 'timeModel', next) }} placeholder="calendar" mono />
          <Row label="时代" value={str(epoch['label'])} onChange={(next) => { setIn('epoch', 'label', next) }} placeholder="当代" />
          <Row label="日期锚点" value={str(epoch['currentDateAnchor'])} onChange={(next) => { setIn('epoch', 'currentDateAnchor', next) }} placeholder="2026-11-09" mono />
          <Row label="季节" value={str(epoch['season'])} onChange={(next) => { setIn('epoch', 'season', next) }} placeholder="late-autumn" mono />
          <Row label="科技水平" value={str(epoch['techLevel'])} onChange={(next) => { setIn('epoch', 'techLevel', next) }} placeholder="contemporary" mono />
        </div>
        <Area label="时代注记" value={str(epoch['eraNotes'])} onChange={(next) => { setIn('epoch', 'eraNotes', next) }} placeholder="这个世界有什么跟现实不一样的地方" />
      </Panel>

      {/* ── 2 地点 ────────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">📍</span>} title={`地点（${String(asArray(book['places']).length)} 个）`} variant="plain">
        <GuideDetail title="地点与通勤">地点决定出行和通勤时间，室内外属性影响天气下的活动。没有地点时只安排居家活动。每条需包含 placeId、name、category、indoor、travelMinFromHome、openingHours 和 description。</GuideDetail>
        <ListEditor
          items={asArray(book['places'])}
          onChange={(next) => { setTop('places', next) }}
          idKey="placeId"
          titleKey="name"
          addLabel="+ 添加地点"
          template={{ placeId: '', name: '', category: 'other', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'], description: '' }}
          renderSummary={(item) =>
            [
              str(item['category']),
              str(item['travelMinFromHome']) === '' ? '' : `距家 ${str(item['travelMinFromHome'])} 分钟`,
              item['indoor'] === true ? '室内' : '室外',
            ]
              .filter((part) => part.length > 0)
              .join(' · ')}
        />
      </Panel>

      {/* ── 3 NPC ─────────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">👥</span>} title={`身边的人（${String(asArray(book['npcNetwork']).length)} 位）`} variant="plain">
        <GuideDetail title="人物与相遇">地点和可用时段决定她会遇见谁，关系影响交谈语气。每条需包含 npcId、name、relation、ageRange、placeRefs、availability、obligations、closeness 和 tension。</GuideDetail>
        <ListEditor
          items={asArray(book['npcNetwork'])}
          onChange={(next) => { setTop('npcNetwork', next) }}
          idKey="npcId"
          titleKey="name"
          addLabel="+ 添加身边的人"
          template={{ npcId: '', name: '', relation: 'colleague', ageRange: '', placeRefs: [], availability: '', obligations: [], closeness: 2, tension: 2, trend: 'stable' }}
          renderSummary={(item) =>
            [str(item['relation']), str(item['availability'])].filter((part) => part.length > 0).join(' · ')}
        />
      </Panel>

      {/* ── 4 事业线 ──────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">📋</span>} title="事业线" variant="plain">
        <GuideDetail title="事业里程碑">距期限 21 天内，工作日程会显示交付物名称。没有里程碑时只显示岗位。每条需包含 milestoneId、label、deliverable、dueAtMs 和 riskLevel。</GuideDetail>
        <div className="dshc-wb-grid">
          <Row label="岗位" value={str(career['title'])} onChange={(next) => { setIn('careerTrack', 'title', next) }} placeholder="修复室 助理修复师" />
          <Row label="单位" value={str(career['organization'])} onChange={(next) => { setIn('careerTrack', 'organization', next) }} placeholder="水乡市博物馆" />
          <Row label="每周投入" value={str(career['weeklyCommitment'])} onChange={(next) => { setIn('careerTrack', 'weeklyCommitment', next) }} placeholder="每周三天在修复室" />
        </div>
        <ListEditor
          items={asArray(career['milestones'])}
          onChange={(next) => { setIn('careerTrack', 'milestones', next) }}
          idKey="milestoneId"
          titleKey="label"
          addLabel="+ 添加里程碑"
          template={{ milestoneId: '', label: '', deliverable: '', dueAtMs: Date.now() + 14 * 86400000, riskLevel: 3 }}
          renderSummary={(item) => {
            const due = Number(item['dueAtMs'])
            const days = Number.isFinite(due) ? Math.max(0, Math.round((due - Date.now()) / 86400000)) : undefined
            return [str(item['deliverable']), days === undefined ? '' : `${String(days)} 天后`].filter((part) => part.length > 0).join(' · ')
          }}
        />
      </Panel>

      {/* ── 5 世界规则 ────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">⚖</span>} title={`世界规则（${String(asArray(book['rules']).length)} 条）`} variant="plain">
        <GuideDetail title="世界规则">生成内容前会检查这些限制，例如禁止把虚构内容当作真实经历。每条需包含 ruleId、statement、appliesTo 和 enforcement。</GuideDetail>
        <ListEditor
          items={asArray(book['rules'])}
          onChange={(next) => { setTop('rules', next) }}
          idKey="ruleId"
          titleKey="statement"
          addLabel="+ 添加规则"
          template={{ ruleId: '', statement: '', appliesTo: 'chat', enforcement: 'prompt-check' }}
          renderSummary={(item) => str(item['appliesTo'])}
        />
      </Panel>

      {/* ── 6 时间线 ──────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">🗓</span>} title={`时间线（${String(asArray(book['timeline']).length)} 件）`} variant="plain">
        <GuideDetail title="事件的持续影响">lastingEffect 会影响后续日程密度，例如每周多安排两天去档案室。每条需包含 eventId、date、kind、summary 和 lastingEffect。</GuideDetail>
        <ListEditor
          items={asArray(book['timeline'])}
          onChange={(next) => { setTop('timeline', next) }}
          idKey="eventId"
          titleKey="summary"
          addLabel="+ 添加事件"
          template={{ eventId: '', date: new Date().toISOString().slice(0, 10), kind: 'incident', summary: '', lastingEffect: '' }}
          renderSummary={(item) => [str(item['date']), str(item['kind'])].filter((part) => part.length > 0).join(' · ')}
        />
      </Panel>

      {/* ── 7 居住空间 ────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">🏠</span>} title="居住空间" variant="plain">
        <GuideDetail title="居家活动">房间和物品决定她能在家做什么，例如有工作台才能在家修东西。</GuideDetail>
        <div className="dshc-wb-grid">
          <Row label="住址 ID" value={str(living['residencePlaceId'])} onChange={(next) => { setIn('livingSpace', 'residencePlaceId', next) }} placeholder="home-home-example-2f" mono />
          <Row label="当前状态" value={str(living['environmentState'])} onChange={(next) => { setIn('livingSpace', 'environmentState', next) }} placeholder="整洁 / 乱 / 在修东西" />
        </div>
        <Area label="房间（一行一个）" value={linesOf(living['rooms'])} onChange={(next) => { setIn('livingSpace', 'rooms', toLines(next)) }} placeholder={'主卧\n小客厅\n阳台'} />
        <Area label="屋里的东西（一行一个）" value={linesOf(living['inventory'])} onChange={(next) => { setIn('livingSpace', 'inventory', toLines(next)) }} placeholder={'补纸用的石板\n台灯\n一个旧木箱'} />
      </Panel>

      {/* ── 8 资源与环境 ──────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">💰</span>} title="钱与天气" variant="plain">
        <GuideDetail title="预算与天气">预算限制需要花钱的活动，留空时不设限。未配置天气来源时，天气视为未接通。</GuideDetail>
        <div className="dshc-wb-grid">
          <Row label="预算" value={num(resource['budget'])} onChange={(next) => { setIn('resourceEnv', 'budget', next === '' ? undefined : Number(next)) }} placeholder="3000" mono />
          <Row label="预算周期（天）" value={num(resource['budgetWindowDays'])} onChange={(next) => { setIn('resourceEnv', 'budgetWindowDays', next === '' ? undefined : Number(next)) }} placeholder="30" mono />
          <Row label="气候" value={str(environment['climate'])} onChange={(next) => { setIn('environment', 'climate', next) }} placeholder="亚热带季风" />
        </div>
        <Area label="季节规则（一行一条）" value={linesOf(environment['seasonRules'])} onChange={(next) => { setIn('environment', 'seasonRules', toLines(next)) }} placeholder={'梅雨季墙面返潮\n冬天手上裂口'} />
        <Area label="已接通的外部数据源（一行一条）" value={linesOf(environment['externalFeeds'])} onChange={(next) => { setIn('environment', 'externalFeeds', toLines(next)) }} placeholder="weather" />
        <Area label="未接通的源（一行一条，不得编造数据）" value={linesOf(environment['missingFeeds'])} onChange={(next) => { setIn('environment', 'missingFeeds', toLines(next)) }} placeholder={'weather\nholiday\nhealth'} />
      </Panel>

      {/* ── 9 社会结构 ────────────────────────────────────────────────── */}
      <Panel icon={<span aria-hidden="true">🏛</span>} title="社会结构" variant="plain">
        <GuideDetail title="社会习惯">机构、规矩和称呼习惯会影响她如何称呼你、如何与陌生人相处。留空时使用默认中文称呼。</GuideDetail>
        <Area label="机构（一行一个）" value={linesOf(social['institutions'])} onChange={(next) => { setIn('socialStructure', 'institutions', toLines(next)) }} placeholder={'水乡市博物馆\n市文物保护中心'} />
        <Area label="不成文规矩（一行一条）" value={linesOf(social['norms'])} onChange={(next) => { setIn('socialStructure', 'norms', toLines(next)) }} placeholder={'不打听同事家里的事'} />
        <Area label="称呼习惯（一行一条）" value={linesOf(social['addressConventions'])} onChange={(next) => { setIn('socialStructure', 'addressConventions', toLines(next)) }} placeholder={'对师父叫「何老师」'} />
      </Panel>
    </div>
  )
}
