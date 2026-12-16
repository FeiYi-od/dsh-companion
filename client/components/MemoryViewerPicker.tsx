import { useEffect, useMemo, useRef, useState } from 'react'
import type { MemoryPanelViewer, MemoryViewerRelationTier } from '../../src/contracts/providers/memory-panel.ts'
import type { MemoryApi } from '../api/memory.ts'
import { PanelApiError } from '../api/transport.ts'

export interface MemoryViewerSelection {
  readonly viewer: MemoryPanelViewer | undefined
  readonly setViewer: (viewer: MemoryPanelViewer | undefined) => void
}

export function useMemoryViewer(api: MemoryApi | undefined, selection: MemoryViewerSelection | undefined) {
  const [localViewer, setLocalViewer] = useState<MemoryPanelViewer | undefined>(undefined)
  const { viewer, setViewer } = selection ?? { viewer: localViewer, setViewer: setLocalViewer }
  const scopedApi = useMemo(
    () => viewer === undefined ? api : api?.forViewer?.(viewer),
    [api, viewer],
  )
  return { viewer, setViewer, scopedApi }
}

type RelationBucketKey = MemoryViewerRelationTier | 'group'

const BUCKET_ORDER: readonly RelationBucketKey[] = ['owner', 'friend', 'acquaintance', 'stranger', 'group', 'blocked']

const BUCKET_LABEL: Readonly<Record<RelationBucketKey, string>> = {
  owner: '主人',
  friend: '朋友',
  acquaintance: '熟人',
  stranger: '陌生人',
  group: '群聊',
  blocked: '已拉黑',
}

const viewerKey = ({ kind, id }: MemoryPanelViewer): string => `${kind}:${id}`

function bucketOf(item: MemoryPanelViewer): RelationBucketKey {
  if (item.kind === 'group') return 'group'
  if (item.id === 'p-owner' || item.relationTier === 'owner') return 'owner'
  return item.relationTier ?? 'stranger'
}

function isRawTechnicalLabel(label: string, id: string): boolean {
  const clean = label.trim()
  if (clean.length === 0) return true
  if (clean === id) return true
  return /^(?:p-|grp-|ct_|group:)?\d{5,}$/iu.test(clean)
}

function baseViewerLabel(item: MemoryPanelViewer): string {
  const bucket = bucketOf(item)
  if (bucket === 'owner') return '主人'
  if (item.label && !isRawTechnicalLabel(item.label, item.id)) return item.label.trim()
  const bare = item.id.replace(/^(?:p-|grp-|group:|contact:)/u, '')
  const tail = /^\d{5,}$/u.test(bare) ? `尾号 ${bare.slice(-4)}` : bare
  return bucket === 'group' ? `群 ${tail}` : tail
}

interface DisplayViewer {
  readonly viewer: MemoryPanelViewer
  readonly key: string
  readonly bucket: RelationBucketKey
  readonly label: string
  readonly tooltip: string
}

function buildDisplayViewers(rawItems: readonly MemoryPanelViewer[]): readonly DisplayViewer[] {
  const seen = new Set<string>()
  const unique: MemoryPanelViewer[] = []
  for (const item of rawItems) {
    const key = viewerKey(item)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(item)
  }
  const baseLabels = unique.map(baseViewerLabel)
  const totals = new Map<string, number>()
  unique.forEach((item, index) => {
    const scopeKey = `${bucketOf(item)}:${baseLabels[index]!}`
    totals.set(scopeKey, (totals.get(scopeKey) ?? 0) + 1)
  })
  const used = new Map<string, number>()
  return unique.map((item, index) => {
    const bucket = bucketOf(item)
    const base = baseLabels[index]!
    const scopeKey = `${bucket}:${base}`
    const dupes = totals.get(scopeKey) ?? 1
    const seq = used.get(scopeKey) ?? 0
    used.set(scopeKey, seq + 1)
    let label = base
    if (dupes > 1 && seq > 0) {
      label = !item.id.startsWith('p-') && item.kind === 'contact'
        ? `${base}（旧）`
        : `${base} #${seq + 1}`
    }
    const countText = item.count === undefined ? '' : ` · ${item.count} 条记忆`
    const tooltip = bucket === 'owner'
      ? `亲密关系：主人${countText}`
      : `亲密关系：${BUCKET_LABEL[bucket]} · ${label}（标识 ${item.id}${countText}）`
    return { viewer: item, key: viewerKey(item), bucket, label, tooltip }
  })
}

const INLINE_LIMIT = 6

/** 自动选中主人的判定：仅限 bucket==='owner' 且有记忆，绝不误选陌生人或群聊。 */
function pickAutoOwner(items: readonly MemoryPanelViewer[]): MemoryPanelViewer | undefined {
  return items.find((item) => bucketOf(item) === 'owner' && (item.count ?? 0) > 0)
}

export function MemoryViewerPicker({ api, viewer, onChange, autoSelectOwner = false }: {
  readonly api: MemoryApi | undefined
  readonly viewer: MemoryPanelViewer | undefined
  readonly onChange: (viewer: MemoryPanelViewer | undefined) => void
  /**
   * m152：主人打开「记忆列表」时默认落到主人自己的记忆范围。
   *
   * 不这么做的话默认是「公共记忆」—— 而主人自己的 257 条记忆全挂在 `owner`
   * 分桶下，列表看起来就是"0 条、空荡荡"。只自动选**一次**（`useRef`），
   * 用户之后手动点回「公共记忆」不会被再拉回来。
   */
  readonly autoSelectOwner?: boolean
}) {
  const listViewers = api?.viewers
  const [result, setResult] = useState<{
    readonly items: readonly MemoryPanelViewer[]
    readonly message?: string
  } | undefined>(undefined)
  const autoSelectedRef = useRef(false)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const viewerRef = useRef(viewer)
  viewerRef.current = viewer

  useEffect(() => {
    if (listViewers === undefined) return
    let cancelled = false
    void listViewers().then(({ items }) => {
      if (!cancelled) setResult({ items })
    }).catch((cause: unknown) => {
      if (!cancelled) setResult({
        items: [],
        message: cause instanceof PanelApiError && cause.code === 'FORBIDDEN_SCOPE'
          ? '请在已登录的 DSH 面板中选择私有记忆范围。'
          : '记忆范围暂时无法加载。',
      })
    })
    return () => { cancelled = true }
  }, [listViewers])

  // 只跑一次：拉回列表后若还没选过范围，自动落到主人（或第一个有记忆的）分桶。
  useEffect(() => {
    if (!autoSelectOwner || autoSelectedRef.current) return
    const items = result?.items
    if (items === undefined || items.length === 0) return
    if (viewerRef.current !== undefined) {
      autoSelectedRef.current = true
      return
    }
    const picked = pickAutoOwner(items)
    if (picked !== undefined) {
      autoSelectedRef.current = true
      onChangeRef.current(picked)
    }
  }, [autoSelectOwner, result?.items])

  const displayItems = useMemo(() => {
    const raw = result?.items ?? []
    const withSelected =
      viewer !== undefined && !raw.some((item) => viewerKey(item) === viewerKey(viewer))
        ? [viewer, ...raw]
        : raw
    return buildDisplayViewers(withSelected)
  }, [result?.items, viewer])

  const selectedKey = viewer === undefined ? '' : viewerKey(viewer)
  const inlineItems = displayItems.slice(0, INLINE_LIMIT)
  const overflowItems = displayItems.slice(INLINE_LIMIT)
  const overflowSelected = overflowItems.some((item) => item.key === selectedKey) ? selectedKey : ''

  const inlineGroups = useMemo(
    () => BUCKET_ORDER
      .map((bucket) => ({
        bucket,
        title: BUCKET_LABEL[bucket],
        items: inlineItems.filter((item) => item.bucket === bucket),
      }))
      .filter((group) => group.items.length > 0),
    [inlineItems],
  )

  const overflowGroups = useMemo(
    () => BUCKET_ORDER
      .map((bucket) => ({
        bucket,
        title: BUCKET_LABEL[bucket],
        items: overflowItems.filter((item) => item.bucket === bucket),
      }))
      .filter((group) => group.items.length > 0),
    [overflowItems],
  )

  return (
    <div className="dshc-viewer-bar">
      <span className="dshc-viewer-bar__label">按亲密关系查看</span>
      <div className="dshc-viewer-bar__pills" role="radiogroup" aria-label="记忆查看范围">
        <button
          type="button"
          role="radio"
          aria-checked={selectedKey === ''}
          className="dshc-viewer-pill"
          onClick={() => onChange(undefined)}
        >
          <span>公共记忆</span>
        </button>
        {inlineGroups.map((group) => (
          <div key={group.bucket} className="dshc-viewer-group" data-tier={group.bucket}>
            {group.bucket === 'owner' ? null : (
              <span className="dshc-viewer-group__tag">{group.title}</span>
            )}
            {group.items.map((entry) => (
              <button
                key={entry.key}
                type="button"
                role="radio"
                aria-checked={selectedKey === entry.key}
                className="dshc-viewer-pill"
                title={entry.tooltip}
                onClick={() => onChange(entry.viewer)}
              >
                <span>{entry.label}</span>
                {entry.viewer.count !== undefined && entry.viewer.count > 0 ? (
                  <span className="dshc-viewer-pill__count">{entry.viewer.count}</span>
                ) : null}
              </button>
            ))}
          </div>
        ))}
        {overflowItems.length > 0 ? (
          <select
            className="dshc-input dshc-viewer-bar__more"
            aria-label="更多记忆范围"
            value={overflowSelected}
            onChange={(event) => {
              const key = event.currentTarget.value
              if (!key) return
              const match = overflowItems.find((entry) => entry.key === key)
              if (match) onChange(match.viewer)
            }}
          >
            <option value="">更多范围（{overflowItems.length}）</option>
            {overflowGroups.map((group) => (
              <optgroup key={group.bucket} label={group.title}>
                {group.items.map((entry) => (
                  <option key={entry.key} value={entry.key}>
                    {entry.label}{entry.viewer.count ? ` · ${entry.viewer.count} 条` : ''}
                  </option>
                ))}
              </optgroup>
            ))}
          </select>
        ) : null}
      </div>
      {result?.message ? <span className="dshc-viewer-bar__note" role="status">{result.message}</span> : null}
    </div>
  )
}
