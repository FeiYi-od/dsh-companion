/**
 * 亲密关系栏（2026-11-09）。
 *
 * ## 用户的要求
 *
 * 「后台标记那个命名为亲密关系栏，并在总览处有简况」
 *
 * ## 这一栏要回答什么
 *
 * ```
 * 谁是主人？           一个，唯一
 * 别人都是什么关系？    朋友 / 熟人 / 陌生人 / 拉黑
 * 好感度多少？         条 + 上限标注（不然不知道为什么停在 80）
 * 这些人是同一个吗？    平台标签（qq / wechat / bilibili）
 * ```
 *
 * ## 为什么好感度要画成条并标上限
 *
 * 因为**上限是关系等级的约束，不是数字的约束**。用户看到"78/80"
 * 会立刻明白「再高也上不去了，要升级关系」；只显示"78"会以为还能涨。
 *
 * 这是这个面板最重要的一句话，所以做成视觉而不是文案。
 */

import { useCallback, useEffect, useState, type JSX } from 'react'

import { Button, Notice, Panel } from '../../design-system/components/index.ts'
import { call } from '../../api/transport.ts'

const transport = { kind: 'http' as const }

interface RelationItem {
  readonly contactId: string
  readonly displayName: string
  readonly tier: string
  readonly tierLabel: string
  readonly favorability: number
  readonly ceiling: number
  readonly platforms: readonly string[]
  readonly revoked: boolean
  /** 隐式主人（库里没设，但只有一个活跃联系人时按主人对待）。 */
  readonly implied?: boolean
}

interface RelationList {
  readonly owner: string | undefined
  readonly items: readonly RelationItem[]
}

/** 可选的等级（顺序即从亲到疏）。 */
const TIERS: readonly { key: string; label: string; hint: string }[] = [
  { key: 'owner', label: '主人', hint: '只能有一个。好感度上限 100' },
  { key: 'friend', label: '朋友', hint: '上限 80' },
  { key: 'acquaintance', label: '熟人', hint: '上限 55' },
  { key: 'stranger', label: '陌生人', hint: '上限 30' },
  { key: 'blocked', label: '拉黑', hint: '好感归零，不再主动找她' },
]

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  qq: 'QQ',
  wechat: '微信',
  bilibili: 'B站',
}

function platformLabel(kind: string): string {
  return PLATFORM_LABELS[kind] ?? kind
}

export function RelationPage(): JSX.Element {
  const [data, setData] = useState<RelationList | undefined>(undefined)
  const [message, setMessage] = useState<{ kind: 'ok' | 'error' | 'info' | 'warn'; text: string } | null>(null)
  const [busy, setBusy] = useState(false)

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setData(await call<RelationList>(transport, 'relationList'))
    } catch (error) {
      setMessage({ kind: 'error', text: error instanceof Error ? error.message : '读不到关系列表' })
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const setTier = useCallback(
    async (contactId: string, tier: string): Promise<void> => {
      setBusy(true)
      setMessage({ kind: 'info', text: '正在保存……' })
      try {
        const result = await call<{ ok: boolean; reason?: string }>(transport, 'relationSetTier', { contactId, tier })
        if (result.ok) {
          setMessage({ kind: 'ok', text: '改好了。改等级会重新夹好感度上限。' })
          await refresh()
        } else {
          setMessage({ kind: 'error', text: result.reason ?? '保存失败' })
        }
      } catch (error) {
        setMessage({ kind: 'error', text: error instanceof Error ? error.message : '保存失败' })
      } finally {
        setBusy(false)
      }
    },
    [refresh],
  )

  /* 主人排最前，其余按好感度降序 */
  const items = [...(data?.items ?? [])].sort((a, b) => {
    const rank = (item: RelationItem): number => (item.tier === 'owner' ? 0 : 1)
    if (rank(a) !== rank(b)) return rank(a) - rank(b)
    return b.favorability - a.favorability
  })

  const owner = items.find((item) => item.tier === 'owner')

  return (
    <div className="dshc-page">
      <Panel
        title="亲密关系"
        subtitle={
          data === undefined
            ? '读取中……'
            : owner === undefined
              ? '还没有设主人'
              : `主人：${owner.displayName}${owner.implied === true ? '（未显式设置，按唯一联系人对待）' : ''}`
        }
        actions={<span className="dshc-read__meta">一个主人 · 其余最高朋友</span>}
      >
        <Notice kind="info" variant="inline" title="这里的规则">
          <strong>主人只能有一个</strong>，好感度上限 100。
          <br />
          其他人最高只能到<strong>朋友（80）</strong>，最低<strong>拉黑（0）</strong>。
          <br />
          同一个人挂在多个平台时（QQ / 微信 / B站），好感度和记忆是<strong>共享的</strong>。
        </Notice>

        {items.length === 0 ? (
          <Notice kind="warn">还没有任何联系人。等她收到第一条消息后这里会长出来。</Notice>
        ) : (
          <ul className="dshc-relation__list">
            {items.map((item) => {
              const ratio = item.ceiling === 0 ? 0 : Math.min(100, Math.round((item.favorability / item.ceiling) * 100))
              const atCeiling = item.favorability >= item.ceiling && item.ceiling > 0
              return (
                <li
                  key={item.contactId}
                  className="dshc-relation__row"
                  data-tier={item.tier}
                  data-revoked={item.revoked ? 'true' : 'false'}
                >
                  <div className="dshc-relation__head">
                    <span className="dshc-relation__name">{item.displayName}</span>
                    {/* 等级标签加前缀：昵称可能就叫「主人」，不加前缀会变成「主人 主人」 */}
                    <span className="dshc-relation__tier">关系：{item.tierLabel}</span>
                    {item.platforms.map((kind) => (
                      <span key={kind} className="dshc-relation__platform">
                        {platformLabel(kind)}
                      </span>
                    ))}
                    {item.revoked ? <span className="dshc-relation__revoked">已解绑</span> : null}
                  </div>

                  {/* 好感度条：分母是**该等级的上限**，不是 100 —— 一眼看出"卡住了" */}
                  <div className="dshc-relation__favor">
                    <div className="dshc-relation__bar" aria-hidden="true">
                      <div className="dshc-relation__fill" style={{ width: `${String(ratio)}%` }} />
                    </div>
                    <span className="dshc-relation__num">
                      {item.favorability} / {item.ceiling}
                    </span>
                    {atCeiling && item.tier !== 'owner' ? (
                      <span className="dshc-relation__capped" title="已经到该等级上限，想再高要先升级关系">
                        到顶
                      </span>
                    ) : null}
                  </div>

                  <div className="dshc-relation__actions">
                    {TIERS.map((tier) => (
                      <Button
                        key={tier.key}
                        variant={tier.key === item.tier ? 'primary' : 'ghost'}
                        disabled={busy || tier.key === item.tier}
                        title={tier.hint}
                        onClick={() => void setTier(item.contactId, tier.key)}
                      >
                        {tier.label}
                      </Button>
                    ))}
                  </div>
                </li>
              )
            })}
          </ul>
        )}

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
    </div>
  )
}
