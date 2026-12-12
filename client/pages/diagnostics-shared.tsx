import type { ReactNode } from 'react'
import type { ResourceState } from '../api/use-resource.ts'
import { Notice } from '../design-system/components/index.ts'

export function DiagnosticResult<T>({ state, emptyIllustration, children }: {
  readonly state: ResourceState<T>
  readonly emptyIllustration?: ReactNode
  readonly children: (data: T) => ReactNode
}) {
  if (state.kind === 'loading') return <p className="dshc-read__meta" role="status">正在读取…</p>
  if (state.kind === 'empty') return <div className="dshc-empty">{emptyIllustration}{state.reason}</div>
  if (state.kind === 'error') {
    const message = state.code === 'UNAUTHORIZED' || state.code === 'UNAUTHENTICATED'
      ? '请重新登录 DSH 后刷新。'
      : state.code === 'FORBIDDEN_SCOPE' || state.code === 'ROLE_TOO_LOW'
        ? '当前会话没有读取权限。'
        : state.code === 'UNSUPPORTED_CAPABILITY' || state.code === 'NOT_FOUND'
          ? '当前部署没有提供此查询。'
          : '暂时无法读取，稍后可重试。'
    return <Notice kind="warn" variant="inline" title="读取失败">{message}</Notice>
  }
  return <>{children(state.data)}</>
}

export function DiagnosticTime({ value }: { readonly value: string | undefined }) {
  return value === undefined ? <>未记录</> : <time dateTime={value}>{new Date(value).toLocaleString()}</time>
}
