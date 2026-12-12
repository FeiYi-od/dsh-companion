/**
 * 微信能力表（§04.13；矩阵 §10）。
 *
 * 三条"不可用"写死，不许在实现里悄悄降级成"能用"：
 * 1. **拿不到真实微信号**：三个候选桥接（gtaifu / pan17 / NattoCB）都只给 openid 风格 ID
 *    → 识别键恒为 `wechatId: null` + `pendingBindId`（契约 `WechatIdentityKey`）；
 * 2. **发不出原生语音气泡**：微信客户端会把 bot 发的语音整条丢弃（服务端返回成功、客户端什么都没有）
 *    → 音频当普通文件发；
 * 3. **群聊不保证**：iLink 官方插件当前声明仅 direct chat。
 *
 * 另外两条限流是通道本身的：单窗口连发 10 条需对方先说话、24 小时主动消息窗口。
 */

import type { CapabilityStatus } from '../../contracts/capabilities.ts';

const now = '2026-11-06T00:00:00.000Z';

function status(input: Omit<CapabilityStatus, 'revision' | 'probeAt'> & { readonly probeAt?: string }): CapabilityStatus {
  return { revision: 1, probeAt: input.probeAt ?? now, ...input };
}

export const WECHAT_CAPABILITIES: readonly CapabilityStatus[] = [
  status({
    capabilityId: 'channel.wechat.private.text.receive',
    state: 'callable',
    evidence: 'D2',
    probeMethod: 'doc-read',
    reason: 'iLink 类桥接可收私聊文本（候选实现声明）',
  }),
  status({
    capabilityId: 'channel.wechat.private.text.send',
    state: 'degraded',
    evidence: 'D2',
    probeMethod: 'doc-read',
    probeTimeoutMs: 10000,
    reason: '可发，但受"单窗口连发 10 条需对方先说话"与"24h 主动消息窗口"限制',
  }),
  status({
    capabilityId: 'channel.wechat.media.file',
    state: 'callable',
    evidence: 'D2',
    probeMethod: 'doc-read',
    reason: '文件/图片双向可用（媒体走 CDN 加密上传下载）',
  }),
  status({
    capabilityId: 'channel.wechat.media.voice-bubble',
    state: 'faulted',
    evidence: 'D2',
    probeMethod: 'doc-read',
    reason: '微信客户端丢弃 bot 语音气泡（服务端仍返回成功），只能按普通文件发',
  }),
  status({
    capabilityId: 'channel.wechat.group',
    state: 'degraded',
    evidence: 'D2',
    probeMethod: 'doc-read',
    reason: 'iLink 官方插件当前声明仅 direct chat，群消息不保证',
  }),
  status({
    capabilityId: 'channel.wechat.identity.wechat-id',
    state: 'faulted',
    evidence: 'D2',
    probeMethod: 'doc-read',
    reason: '候选桥接只提供 openid 风格会话 ID，拿不到真实微信号；一律记"待绑定"',
  }),
  status({
    capabilityId: 'channel.wechat.identity.pending-binding',
    state: 'callable',
    evidence: 'D1',
    probeMethod: 'source-read',
    reason: '待绑定流程由管理端写入微信号完成（唯一允许的来源）',
  }),
];

/** 微信号是否可由本通道解析得到（首版恒为 false：只能待绑定）。 */
export function canResolveWechatId(): false {
  return false;
}
