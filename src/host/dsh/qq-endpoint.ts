/**
 * QQ 端点（OneBot HTTP）查找：**给头像抓取用的那一份**。
 *
 * 为什么单独一个文件：`resolveOutboundTransport()` 在 `src/index.ts` 里装配出站与
 * 平台探测，它持有端点地址与 token，但那个函数是**通道段**（P0-A/P0-C 已定稿），
 * 不该为了"面板要抓个头像"再改它的返回形状。这里用同一个配置来源
 * （`companion.env` + `credentials.json`）重新解析一次，只暴露 `httpUrl` + `token`。
 *
 * 两条约束：
 * 1. **不复刻解析规则**：读文件、验键、取 token 全部调用
 *    `src/channels/onebot11/companion-env.ts` 的既有实现，这里只负责"找哪几个路径"；
 * 2. **不打印 token**，也不把它写进日志/错误消息（只在 Authorization 头里用）。
 *
 * 失败语义：找不到或解析不了返回 `undefined`（调用方据此跳过端点核对，
 * 仍可按 uin 拼 qlogo 地址——uin 来自协议事件，不是猜的）。
 */

import { join } from 'node:path'

import { deriveHttpFromWs, readCompanionEnvFile, resolveTokenRef } from '../../channels/onebot11/companion-env.ts'
import { resolveCompanionPaths } from '../../infrastructure/paths.ts'

export interface QqEndpoint {
  /** HTTP API 基址（形如 `http://127.0.0.1:3000`，末尾不带斜杠）。 */
  readonly httpUrl: string
  /** 端点 token（**不打印**）。 */
  readonly token?: string
  /** Bot 自己的 QQ 号（诊断用）。 */
  readonly botUin?: string
  /** 端点 id（诊断用）。 */
  readonly endpointId?: string
}

export interface LoadQqEndpointOptions {
  /** 额外候选的 `companion.env` 路径（缺省用便携结构的两个标准位置）。 */
  readonly candidates?: readonly string[]
}

/**
 * 从便携结构里读出 QQ 端点。
 *
 * 候选顺序：`<data>/config/companion.env` → `<home>/config/companion.env`。
 * （`resolveOutboundTransport()` 用的是 `<data>/config` 与 `<data>/../config`，两者等价；
 * 这里多列一份 `<home>/config`，因为 `DSH_COMPANION_DATA_DIR` 可能被单独指到别的盘。）
 */
export async function loadQqEndpointFromEnv(options: LoadQqEndpointOptions = {}): Promise<QqEndpoint | undefined> {
  const paths = resolveCompanionPaths({})
  const candidates =
    options.candidates !== undefined && options.candidates.length > 0
      ? options.candidates
      : [join(paths.data, 'config', 'companion.env'), join(paths.config, 'companion.env')]
  for (const candidate of candidates) {
    if (candidate === '') continue
    const parsed = readCompanionEnvFile(candidate)
    if (!parsed.ok) continue
    const config = parsed.value
    const httpUrl = (config.http ?? deriveHttpFromWs(config.ws)).replace(/\/+$/u, '')
    if (httpUrl === '') continue
    // token 取不到不算错：没有 token 的 OneBot 端点（本机回环 + 无鉴权）照样能查
    const token = resolveTokenRef(config, {
      credentialsPath: join(paths.home, 'config', 'credentials.json'),
    })
    return {
      httpUrl,
      ...(token.ok ? { token: token.value } : {}),
      botUin: config.botUin,
      endpointId: config.endpointId,
    }
  }
  // 一个候选都没解析出来：返回 undefined（调用方据此跳过端点核对，不报错、不打印路径内容）
  return undefined
}

/** 组装成 `avatar-store` 需要的延迟加载器（**每次调用都重读**：端点换配置不用重启插件）。 */
export function createQqEndpointLoader(options: LoadQqEndpointOptions = {}): { load(): Promise<QqEndpoint | undefined> } {
  return {
    load: () => loadQqEndpointFromEnv(options),
  }
}
