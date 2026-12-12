export const DEFAULT_BILIBILI_PORT = 6721

/**
 * 是否允许把「她看了什么」写进已登录 B 站账号的观看历史（P1-3，2026-11-19）。
 *
 * 观看历史是**账号级副作用**：一旦写入，B 站会把它推给粉丝、参与推荐。
 * 自动化浏览（定时刷 B 站、入站分享）默认不该有这种副作用，
 * 所以由 `DSH_BILIBILI_WATCH_HISTORY` 统一开关，**默认开**（保持原有行为），
 * 显式设成 `0` / `false` / `off` / `no` 才关。
 *
 * 只有明确「要」的值才算开；拼错的值（例如 `flase`）按开处理 ——
 * 宁可保持原来的行为，也不要因为一个笔误让功能静默消失。
 */
export function bilibiliWatchHistoryEnabled(env: {
  readonly DSH_BILIBILI_WATCH_HISTORY?: string | undefined
}): boolean {
  const raw = (env.DSH_BILIBILI_WATCH_HISTORY ?? '').trim().toLowerCase()
  return !(raw === '0' || raw === 'false' || raw === 'off' || raw === 'no')
}

export function resolveBilibiliEndpoint(env: {
  readonly DSH_BILIBILI_PORT?: string | undefined
  readonly DSH_BILIBILI_TOKEN?: string | undefined
}): { readonly port: number; readonly token?: string } {
  const port = Number(env.DSH_BILIBILI_PORT)
  const token = env.DSH_BILIBILI_TOKEN
  return {
    port: Number.isInteger(port) && port > 0 && port <= 65535 ? port : DEFAULT_BILIBILI_PORT,
    ...(!token ? {} : { token }),
  }
}
