/**
 * 向量检索配置块（2026-11-09）。
 *
 * ## 为什么放在知识库页而不是「模型选择」页
 *
 * 它服务的唯一对象是知识库检索 —— 放在「模型选择」会让人以为它影响聊天。
 * 而这里用户正在看书架，旁边就能配「她怎么翻这些书」，位置是对的。
 *
 * ## 只走 Ollama
 *
 * 用户拍板：「bge-m3 都预设好，只走 Ollama 减少工作量」。
 * 所以只有两个输入框（地址、模型名），且都预填好了 —— 什么都不改也能存。
 *
 * ## 为什么显示维度
 *
 * 768 维和 1024 维的向量**不能混**。切换模型后旧向量必须全部作废重算，
 * 所以把维度显示出来，用户换模型时能意识到"这不是小事"。
 */

import { useCallback, useEffect, useState, type JSX } from 'react'

import { Button, Field, Input, Notice, Panel } from '../../design-system/components/index.ts'
import { call } from '../../api/transport.ts'

const transport = { kind: 'http' as const }

export interface VectorConfig {
  readonly enabled: boolean
  readonly baseUrl: string
  readonly model: string
  readonly timeoutMs?: number
}

/** 预设值 —— 和后端 `vector-config.ts` 保持一致。 */
const PRESET_BASE_URL = 'http://127.0.0.1:11434'
const PRESET_MODEL = 'bge-m3'

export function VectorSettings(): JSX.Element {
  const [config, setConfig] = useState<VectorConfig>({
    enabled: true,
    baseUrl: PRESET_BASE_URL,
    model: PRESET_MODEL,
  })
  const [loaded, setLoaded] = useState(false)
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info'; text: string } | null>(null)
  const [probe, setProbe] = useState<{ ok: boolean; dimensions?: number; reason?: string } | null>(null)

  useEffect(() => {
    let alive = true
    call<VectorConfig>(transport, 'vectorGet')
      .then((result) => {
        if (!alive) return
        setConfig({
          enabled: result.enabled !== false,
          baseUrl: result.baseUrl.length > 0 ? result.baseUrl : PRESET_BASE_URL,
          model: result.model.length > 0 ? result.model : PRESET_MODEL,
        })
        setLoaded(true)
      })
      .catch(() => {
        if (alive) setLoaded(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const save = useCallback(async (): Promise<void> => {
    setSaving(true)
    setMessage(null)
    try {
      setConfig(await call<VectorConfig>(transport, 'vectorSave', config))
      setMessage({ kind: 'ok', text: '已保存向量服务配置。' })
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '保存失败' })
    } finally {
      setSaving(false)
    }
  }, [config])

  const runProbe = useCallback(async (): Promise<void> => {
    setProbe(null)
    setMessage({ kind: 'info', text: '正在探测 Ollama……' })
    try {
      const result = await call<{ ok: boolean; dimensions?: number; reason?: string }>(
        transport,
        'vectorProbe',
        undefined,
        { baseUrl: config.baseUrl, model: config.model },
      )
      setProbe(result)
      setMessage(
        result.ok
          ? { kind: 'ok', text: `连上了，${String(result.dimensions)} 维。` }
          : { kind: 'error', text: result.reason ?? '探测失败' },
      )
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '探测失败' })
    }
  }, [config])

  return (
    <Panel
      title="记忆向量服务"
      subtitle={!loaded ? '读取中…' : config.enabled ? '配置为启用' : '配置为关闭'}
    >
      <Notice kind="info" variant="inline">
        这里配置本地 Ollama 向量服务。知识库当前使用标题与关键词检索。
      </Notice>

      <div className="dshc-form-grid dshc-field--bounded">
        <Field label="Ollama 地址" hint={`默认 ${PRESET_BASE_URL}`}>
          {({ inputId }) => (
            <Input
              id={inputId}
              value={config.baseUrl}
              placeholder={PRESET_BASE_URL}
              onChange={(event) => setConfig((c) => ({ ...c, baseUrl: event.target.value }))}
            />
          )}
        </Field>

        <Field label="模型名" hint={`预设 ${PRESET_MODEL}（1024 维）。换模型会让旧向量全部作废。`}>
          {({ inputId }) => (
            <Input
              id={inputId}
              value={config.model}
              placeholder={PRESET_MODEL}
              onChange={(event) => setConfig((c) => ({ ...c, model: event.target.value }))}
            />
          )}
        </Field>
      </div>

      <div className="dshc-toolbar">
        <Button variant="secondary" disabled={!loaded} onClick={() => void runProbe()}>
          测试连接
        </Button>
        <Button variant="primary" disabled={!loaded || saving} loading={saving} onClick={() => void save()}>
          保存
        </Button>
        <Button
          variant="ghost"
          disabled={!loaded}
          onClick={() => setConfig((c) => ({ ...c, enabled: !c.enabled }))}
        >
          {config.enabled ? '关掉向量检索' : '开启向量检索'}
        </Button>
        {probe?.ok === true ? (
          <span className="dshc-field__hint">维度 {String(probe.dimensions ?? '?')}</span>
        ) : null}
      </div>

      {message === null ? null : (
        <Notice kind={message.kind === 'ok' ? 'success' : message.kind === 'error' ? 'danger' : 'info'}>
          {message.text}
        </Notice>
      )}
    </Panel>
  )
}
