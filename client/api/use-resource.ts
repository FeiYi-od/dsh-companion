/**
 * 三态取数 Hook（loading / empty / error 严格区分）
 *
 * 为什么单独抽出来：这五页都是"取一次、渲染三态"，如果每页各写一遍 useEffect，
 * `empty` 与 `loading` 迟早会混淆（我们已经在总览页踩过一次："API 未就绪却显示加载中"）。
 *
 * 判定规则（唯一来源）：
 *   - 请求未完成 → `loading`（哪怕已有旧数据也不叫 empty）
 *   - 请求成功但**数据为空** → `empty`，且必须带后端 `reason`
 *   - 请求失败 → `error`，带错误码与可操作建议
 */

import { useEffect, useRef, useState } from 'react'
import { PanelApiError } from './transport.ts'

export type ResourceState<T> =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly data: T }
  | { readonly kind: 'empty'; readonly reason: string }
  | { readonly kind: 'error'; readonly code: string; readonly message: string; readonly hint: string }

/** 判定"这份数据算不算空"：由调用方给一个判空函数，避免每页自己写 `len === 0`。 */
export type EmptyCheck<T> = (data: T) => string | undefined

const hintFor = (code: string): string => {
  switch (code) {
    case 'UNAUTHORIZED':
      return '面板鉴权失效：请刷新页面重新建立会话。'
    case 'FORBIDDEN_SCOPE':
      return '当前账号角色不足：写操作需要 owner 或 panel_admin。'
    case 'NOT_FOUND':
      return '接口不存在：后端可能还是旧版本，或该能力未装配。'
    case 'UNSUPPORTED_CAPABILITY':
      return '该能力在当前部署里未装配（不是没数据）。'
    case 'UNAVAILABLE':
      return '后端不可达：检查是否断网、或 DSH 进程是否还在跑。'
    case 'TIMEOUT':
      return '后端超时：稍后重试；连续超时请看安全诊断页。'
    default:
      return '可先刷新重试；持续失败请到「安全诊断」看后端状态。'
  }
}

/**
 * @param loader 取数函数（**用 ref 持有**：页面里写的内联箭头函数每次渲染都是新身份，
 *   直接放进依赖会导致 effect 反复重跑 → 永远停在 loading。这是实测踩到的坑）
 * @param isEmpty 判空函数（同样用 ref）
 * @param key 触发重新取数的键（页面自己给，如 'persona'、`calendar:${range}`）
 */
export function useResource<T>(
  loader: (() => Promise<T>) | undefined,
  isEmpty: EmptyCheck<T>,
  key: string,
): ResourceState<T> {
  const [state, setState] = useState<ResourceState<T>>({ kind: 'loading' })
  const loaderRef = useRef(loader)
  const emptyRef = useRef(isEmpty)
  loaderRef.current = loader
  emptyRef.current = isEmpty

  useEffect(() => {
    const load = loaderRef.current
    const checkEmpty = emptyRef.current
    if (load === undefined) {
      // 没有取数函数是"未配置"，不是"加载中"——这两件事必须分开
      setState({ kind: 'error', code: 'UNAVAILABLE', message: '数据层未配置', hint: '设置 globalThis.__DSHC_API_BASE__ 后重试。' })
      return
    }
    let cancelled = false
    setState({ kind: 'loading' })
    load()
      .then((data) => {
        if (cancelled) return
        const emptyReason = checkEmpty(data)
        setState(emptyReason === undefined ? { kind: 'ready', data } : { kind: 'empty', reason: emptyReason })
      })
      .catch((error: unknown) => {
        if (cancelled) return
        if (error instanceof PanelApiError) {
          setState({ kind: 'error', code: error.code, message: error.message, hint: hintFor(error.code) })
        } else {
          setState({ kind: 'error', code: 'UNKNOWN', message: String(error).slice(0, 160), hint: hintFor('UNKNOWN') })
        }
      })
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 只按 key 重新取数，函数走 ref
  }, [key])

  return state
}
