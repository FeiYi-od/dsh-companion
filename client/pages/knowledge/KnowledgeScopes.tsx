import { useState, type JSX } from 'react'
import type { KnowledgeApi, KnowledgeDoc, KnowledgeScopeOption } from '../../api/knowledge.ts'
import { Button, Field, Notice, Panel } from '../../design-system/components/index.ts'

interface KnowledgeScopesProps {
  readonly choices: readonly KnowledgeScopeOption[]
  readonly docs: readonly KnowledgeDoc[]
  readonly save: NonNullable<KnowledgeApi['saveScope']>
  readonly onSaved: (rule: KnowledgeScopeOption) => void
  readonly loading: boolean
  readonly error: string | null
}

export function KnowledgeScopes({ choices, docs, save, onSaved, loading, error }: KnowledgeScopesProps): JSX.Element {
  const [scopeKey, setScopeKey] = useState('')
  const uniqueChoices = choices.filter((choice, index, all) =>
    all.findIndex((other) => other.scopeKey === choice.scopeKey) === index)
  const active = uniqueChoices.find((choice) => choice.scopeKey === scopeKey)
  return (
    <Panel title="会话范围" variant="glass">
      {error === null ? null : <Notice kind="danger">{error}</Notice>}
      {loading ? <p role="status">正在读取会话…</p> : null}
      {uniqueChoices.length === 0 && !loading && error === null ? <p>在 DSH 或接入平台发一条消息后，这里会列出该会话。</p> : null}
      {uniqueChoices.length === 0 ? null : (
        <Field label="会话">
          {({ inputId }) => (
            <select id={inputId} className="dshc-input" value={scopeKey} onChange={(event) => setScopeKey(event.target.value)}>
              <option value="">选择会话</option>
              {uniqueChoices.map((choice) => <option value={choice.scopeKey} key={choice.scopeKey}>{choice.label}</option>)}
            </select>
          )}
        </Field>
      )}
      {active === undefined ? null : <ScopeRuleForm key={active.scopeKey} {...{ active, docs, save, onSaved }} />}
    </Panel>
  )
}

function ScopeRuleForm({
  active, docs, save, onSaved,
}: Pick<KnowledgeScopesProps, 'docs' | 'save' | 'onSaved'> & { readonly active: KnowledgeScopeOption }): JSX.Element {
  const [mode, setMode] = useState(active.mode)
  const [docIds, setDocIds] = useState(active.docIds)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<{ kind: 'success' | 'danger'; text: string } | null>(null)
  const availableIds = docs.filter(({ docId }) => docIds.includes(docId)).map(({ docId }) => docId)
  const submit = async () => {
    setSaving(true)
    setNotice(null)
    const rule = { ...active, mode, docIds: mode === 'selected' ? availableIds : [] }
    try {
      await save({ scopeKey: rule.scopeKey, mode, docIds: rule.docIds })
      onSaved(rule)
      setDocIds(rule.docIds)
      setNotice({ kind: 'success', text: '会话范围已保存。' })
    } catch (cause) {
      setNotice({ kind: 'danger', text: cause instanceof Error ? cause.message : '保存失败，请重试。' })
    } finally {
      setSaving(false)
    }
  }
  return (
    <form className="dshc-kb-form" onSubmit={(event) => {
      event.preventDefault()
      if (!saving && (mode !== 'selected' || availableIds.length > 0)) void submit()
    }}>
      <Field label="检索范围" hint="只影响该会话后续检索。全局停用的资料不会参与检索。">
        {({ inputId, describedBy }) => (
          <select id={inputId} className="dshc-input" aria-describedby={describedBy} value={mode} disabled={saving}
            onChange={(event) => {
              const value = event.target.value
              if (value === 'all' || value === 'selected' || value === 'off') setMode(value)
              setNotice(null)
            }}>
            <option value="all">全部已启用资料</option>
            <option value="selected">仅选中的资料</option>
            <option value="off">关闭检索</option>
          </select>
        )}
      </Field>
      {mode !== 'selected' ? null : (
        <fieldset className="dshc-kb-form" disabled={saving}>
          <legend>参与检索的资料</legend>
          {availableIds.length !== docIds.length ? <Notice kind="warn">部分已选资料不存在，重新保存时会移除这些选项。</Notice> : null}
          {docs.length === 0 ? <p>请先导入资料。</p> : docs.map(({ docId, title, enabled }) => (
            <label key={docId}>
              <input type="checkbox" checked={docIds.includes(docId)} onChange={(event) => {
                const checked = event.target.checked
                setDocIds((ids) => checked ? (ids.includes(docId) ? ids : [...ids, docId]) : ids.filter((id) => id !== docId))
                setNotice(null)
              }} /> {title}{enabled ? '' : '（已全局停用）'}
            </label>
          ))}
        </fieldset>
      )}
      <div className="dshc-kb-form__foot">
        <Button variant="primary" type="submit" loading={saving} disabled={mode === 'selected' && availableIds.length === 0}>
          保存范围
        </Button>
      </div>
      {notice === null ? null : <Notice kind={notice.kind}>{notice.text}</Notice>}
    </form>
  )
}
