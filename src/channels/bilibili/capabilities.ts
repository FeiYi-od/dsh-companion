/**
 * B 站能力表（§04.14；矩阵 §11）。
 *
 * 读 / 写分开声明，写操作在首版**一律不可调用**（默认关闭，不是"没实现就假装支持"）。
 * 证据等级用契约的 `EvidenceGrade`：本表来自矩阵 §11.2 的一次性只读实测（D3 → 契约记 `D2` + `one-shot-probe`），
 * 改名历史这类平台没有接口的能力记 `D0` + `none`。
 */

import type { CapabilityStatus } from '../../contracts/capabilities.ts';

const now = '2026-11-06T00:00:00.000Z';

function status(input: Omit<CapabilityStatus, 'revision' | 'probeAt'> & { readonly probeAt?: string }): CapabilityStatus {
  return { revision: 1, probeAt: input.probeAt ?? now, ...input };
}

/** B 站识别与只读能力。 */
export const BILIBILI_CAPABILITIES: readonly CapabilityStatus[] = [
  status({
    capabilityId: 'channel.bilibili.profile.by-nickname',
    state: 'callable',
    evidence: 'D2',
    probeMethod: 'one-shot-probe',
    probeTimeoutMs: 8000,
    reason: '昵称搜索接口实测可用（`search/type?search_type=bili_user`），但随时可能要求 wbi 签名',
  }),
  status({
    capabilityId: 'channel.bilibili.profile.by-mid',
    state: 'callable',
    evidence: 'D2',
    probeMethod: 'one-shot-probe',
    probeTimeoutMs: 8000,
    reason: '`card?mid=` 实测可用；昵称/头像/签名/等级/认证/粉丝数可读',
  }),
  status({
    capabilityId: 'channel.bilibili.nickname.change-detect',
    state: 'callable',
    evidence: 'D1',
    probeMethod: 'source-read',
    reason: '本底座自己按 mid 快照 diff 出改名，不依赖平台接口',
  }),
  status({
    capabilityId: 'channel.bilibili.nickname.history-from-platform',
    state: 'faulted',
    evidence: 'D0',
    probeMethod: 'none',
    reason: '平台没有公开的曾用名接口（矩阵 U12）；别名历史只能由本地观测累积',
  }),
  status({
    capabilityId: 'channel.bilibili.content.comment-read',
    state: 'installed',
    evidence: 'D0',
    probeMethod: 'none',
    reason: '首版不抓内容与评论：本次只验证了用户资料接口，内容接口未实测',
  }),
  status({
    capabilityId: 'channel.bilibili.write.comment',
    state: 'degraded',
    evidence: 'D0',
    probeMethod: 'none',
    reason: '写操作默认关闭（§04.14 读写分开声明）；首版不实现',
  }),
  status({
    capabilityId: 'channel.bilibili.write.dm',
    state: 'degraded',
    evidence: 'D0',
    probeMethod: 'none',
    reason: '私信写入未核验、首版不做',
  }),
  status({
    capabilityId: 'channel.bilibili.write.publish',
    state: 'degraded',
    evidence: 'D0',
    probeMethod: 'none',
    reason: '发布能力未核验、首版不做',
  }),
];

/** 写能力在首版是否允许被调用（一律 false）。 */
export function isBilibiliWriteEnabled(capabilityId: string): boolean {
  if (!capabilityId.startsWith('channel.bilibili.write.')) return false;
  return false;
}
