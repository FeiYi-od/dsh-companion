/**
 * 平台推断（2026-11-10）。
 *
 * ## 为什么单独抽出来
 *
 * 出站意图的 `platform` 原来在代码里**写死了 7 处** `'qq-snowluma'`：
 *
 * ```ts
 * platform: 'qq-snowluma',   // ← 只有 QQ 一条通道时的遗留
 * ```
 *
 * 加了 B 站之后的后果：
 *
 * ```
 * B 站的回复被标成 QQ
 *   → sendOutbound 走 QQ 分支
 *   → 送进 OneBot 传输层
 *   → failed
 * ```
 *
 * 而日志只写「模型回复已回发 bilibili:dm:xxx → failed」——
 * 看不出是"发错了地方"而不是"发失败了"。
 *
 * **这个 bug 最恶心的地方**：它在「入站 → 回合 → 模型产出」全部正常之后
 * 才暴露。前三层全绿，最后一步莫名其妙 failed。
 *
 * ## 为什么抽成独立文件
 *
 * 它是**纯函数**，抽出来就能单测 —— 而这个 bug 恰恰是"逻辑对但没人测"造成的。
 * 留在 `index.ts` 里的话，测它要起整个宿主。
 */

import type { Platform } from '../../contracts/identity.ts'

/**
 * 从会话键推断平台。
 *
 * 会话键的格式是 `<platform>:<kind>:<target>`（见各通道的 `protocol.ts`），
 * 所以只看前缀就够了。
 *
 * 认不出来的退回 `qq-snowluma` —— **保持原来的行为**。
 * 这一点很重要：加新平台不该改变已有路径的行为，否则老功能会莫名回归。
 */
export function inferPlatform(conversation: string): Platform {
  if (conversation.startsWith('bilibili:')) return 'bilibili'
  if (conversation.startsWith('wechat:')) return 'wechat'
  if (conversation.startsWith('zhihu:')) return 'zhihu'
  if (conversation.startsWith('xiaoheihe:')) return 'xiaoheihe'
  if (conversation.startsWith('douyin:')) return 'douyin'
  if (conversation.startsWith('tieba:')) return 'tieba'
  /*
   * `qq:` 前缀是历史格式（早期会话键没有接入实现的后缀）。
   * `snowluma:` / `napcat:` 是 QQ 的两种接入实现。
   */
  if (conversation.startsWith('napcat:')) return 'qq-napcat'
  return 'qq-snowluma'
}
