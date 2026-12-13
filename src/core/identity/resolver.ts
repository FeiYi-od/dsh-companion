/**
 * 身份解析装配：把 `ContactStore` + 三平台识别键接成事件解析器需要的三个回调
 * （`resolveIdentities` / `resolveContact` / `resolveRole`）。
 *
 * 为什么单独一层：解析器（`src/channels/onebot11/event-parser.ts`）**不该知道联系人存储**，
 * 它只接受注入；而"识别 → 归属 → 授权"三步的顺序与边界必须唯一：
 *
 * 1. **识别**：QQ 号直接来自协议；B 站昵称必须经资料适配器解析（拿不到就不给键）；
 *    微信只有已绑定 `wechatId` 的会话才产生可匹配的键。
 * 2. **归属**：按识别键精确查联系人；查不到**不建号**（否则陌生人一条消息就凭空多一个联系人）。
 * 3. **授权**：识别出是谁 **不等于** 已授权（§05.10）。默认 `guest`；只有显式策略
 *    （主人白名单 / 已确认联系人）才能提升角色。所以 `roleFor` 是可注入的策略，不是内置推断。
 */

import type { ContactId } from '../../contracts/common.ts';
import type { AudienceRole, Platform, PlatformIdentityKey } from '../../contracts/identity.ts';
import type { ContactStore } from './contacts.ts';
import {
  bindWechatIdentity,
  createPendingWechatKey,
  createQqIdentityKey,
  createXiaoheiheIdentityKey,
  createZhihuIdentityKey,
  resolveBilibiliByNickname,
  type BilibiliProfileSource,
} from './platforms.ts';

export interface IdentityResolveRequest {
  readonly platform: Platform;
  /** 协议侧账号键（QQ 号 / 微信 peer id）。 */
  readonly uin?: string;
  /** 展示名（昵称/群名片），只作展示。 */
  readonly displayName?: string;
  /** B 站昵称（来自已鉴权的资料适配器，**不是**消息正文里的自称）。 */
  readonly bilibiliNickname?: string;
  /** UID from an authenticated Bilibili channel event. */
  readonly bilibiliMid?: string;
  /** 由可信知乎通道确认的用户 URL token。 */
  readonly zhihuAccountId?: string;
  /** 由可信小黑盒通道确认的 heybox_id。 */
  readonly xiaoheiheAccountId?: string;
  /** 由可信微信通道 GetContact 返回的真实微信号 alias（非 wxid_*）。 */
  readonly wechatAlias?: string;
  /** 微信待绑定流程的标识（拿不到微信号时用）。 */
  readonly wechatPendingBindId?: string;
}

export interface IdentityResolution {
  readonly identities: readonly PlatformIdentityKey[];
  readonly contactId?: ContactId;
  readonly role: AudienceRole;
  /** 为什么没解析出键（诊断页用；不是错误）。 */
  readonly note?: string;
}

export interface RolePolicyInput {
  readonly identities: readonly PlatformIdentityKey[];
  readonly contactId?: ContactId;
  readonly platformRole?: string;
}

export interface IdentityResolverOptions {
  readonly store: ContactStore;
  readonly bilibili?: BilibiliProfileSource;
  /** 授权策略（默认全部 `guest`：识别不等于授权）。 */
  readonly roleFor?: (input: RolePolicyInput) => AudienceRole;
  /** 微信待绑定的 ID 生成器（默认 `bind-<递增>`）。 */
  readonly nextPendingBindId?: () => string;
}

export interface IdentityResolver {
  resolve(request: IdentityResolveRequest): Promise<IdentityResolution>;
  /** 解析器注入用的三个回调。 */
  parserDeps(): {
    readonly resolveIdentities: (input: { platform: Platform; uin?: string; displayName?: string }) => readonly PlatformIdentityKey[];
    readonly resolveContact: (identities: readonly PlatformIdentityKey[]) => ContactId | undefined;
    readonly resolveRole: (input: { identities: readonly PlatformIdentityKey[]; platformRole?: string }) => AudienceRole;
  };
}

export function createIdentityResolver(options: IdentityResolverOptions): IdentityResolver {
  const { store } = options;
  let pendingSeq = 0;
  const nextPendingBindId = options.nextPendingBindId ?? (() => `bind-${++pendingSeq}`);
  const defaultRoleFor = (): AudienceRole => 'guest';
  const roleFor = options.roleFor ?? defaultRoleFor;

  const resolveContact = (identities: readonly PlatformIdentityKey[]): ContactId | undefined => {
    for (const key of identities) {
      const contact = store.findByKey(key);
      if (contact !== undefined) return contact.contactId;
    }
    return undefined;
  };

  const resolve = async (request: IdentityResolveRequest): Promise<IdentityResolution> => {
    const identities: PlatformIdentityKey[] = [];
    let note: string | undefined;

    const trustedMid = request.platform === 'bilibili' && /^[1-9]\d{0,18}$/u.test(request.bilibiliMid ?? '')
      ? request.bilibiliMid : undefined;
    if (request.platform === 'qq-napcat' || request.platform === 'qq-snowluma') {
      if (request.uin !== undefined) {
        const key = createQqIdentityKey(request.uin);
        if (key.ok) identities.push(key.value);
        else note = `QQ 号不合法：${request.uin}`;
      }
    } else if (request.platform === 'bilibili') {
      if (trustedMid !== undefined) {
        identities.push({ kind: 'bilibili', mid: trustedMid, nickname: request.displayName ?? '', nicknameHistory: [], ambiguous: false });
      } else if (request.bilibiliNickname === undefined) {
        note = '缺少 B 站昵称：必须来自已鉴权的资料适配器，不能用消息正文自称';
      } else if (options.bilibili === undefined) {
        note = '未配置 B 站资料适配器：昵称无法解析成 mid';
      } else {
        const resolution = await resolveBilibiliByNickname(options.bilibili, request.bilibiliNickname);
        if (resolution.status === 'resolved') identities.push(resolution.key);
        else if (resolution.status === 'ambiguous') {
          identities.push(resolution.key);
          note = `昵称 ${resolution.nickname} 命中 ${resolution.candidates.length} 个账号：进待核验`;
        } else {
          // 区分"确实没有"与"这次查不了"：后者绝不能退化成猜一个候选或把昵称当 UID
          const failure = options.bilibili.lastFailure?.();
          note =
            failure === undefined
              ? `昵称 ${resolution.nickname} 未找到精确匹配（模糊命中 ${resolution.searched} 条已忽略）`
              : `昵称 ${resolution.nickname} 本次未能解析（${failure.kind}/${failure.code}）——进待核验，不猜`;
        }
      }
    } else if (request.platform === 'zhihu') {
      const key = request.zhihuAccountId === undefined ? undefined : createZhihuIdentityKey(request.zhihuAccountId);
      if (key?.ok) identities.push(key.value);
      else note = '缺少可信知乎账号键';
    } else if (request.platform === 'xiaoheihe') {
      const key =
        request.xiaoheiheAccountId === undefined ? undefined : createXiaoheiheIdentityKey(request.xiaoheiheAccountId);
      if (key?.ok) identities.push(key.value);
      else note = '缺少可信小黑盒账号键';
    } else if (request.platform === 'douyin') {
      note = '抖音会话仅按访客处理';
    } else if (request.platform === 'tieba') {
      note = '贴吧公开主题仅按访客处理';
    } else {
      // 微信：协议端若从 GetContact 返回了合法真实微信号 alias，经 trusted-profile 直接建键；
      // 否则严格退回待绑定键，绝不把 wxid_* 当微信号。
      const pending = createPendingWechatKey({
        pendingBindId: request.wechatPendingBindId ?? nextPendingBindId(),
        peerId: request.uin,
      });
      if (request.wechatAlias !== undefined && request.wechatAlias.trim() !== '') {
        const bound = bindWechatIdentity(pending, request.wechatAlias.trim(), 'trusted-profile');
        if (bound.ok) {
          identities.push(bound.value);
        } else {
          identities.push(pending);
          note = '微信 alias 未通过微信号校验：wechatId 待绑定';
        }
      } else {
        identities.push(pending);
        note = '微信仅拿到协议内部 ID：wechatId 待绑定';
      }
    }

    const uidMatches = trustedMid === undefined ? [] : store.list().filter(
      (contact) => contact.revokedAt === undefined && contact.identities.some(
        (key) => key.kind === 'bilibili' && !key.ambiguous && key.mid === trustedMid,
      ));
    const contactId = trustedMid === undefined ? resolveContact(identities)
      : uidMatches.length === 1 ? uidMatches[0]?.contactId : undefined;
    const role = roleFor({ identities, contactId });
    return { identities, contactId, role, note };
  };

  return {
    resolve,
    parserDeps() {
      return {
        resolveIdentities: (input) => {
          if (input.platform === 'qq-napcat' || input.platform === 'qq-snowluma') {
            if (input.uin === undefined) return [];
            const key = createQqIdentityKey(input.uin);
            return key.ok ? [key.value] : [];
          }
          return [];
        },
        resolveContact,
        // 解析器回调只带 identities + platformRole（契约如此），所以这里自己再查一次联系人，
        // 让授权策略始终能拿到 contactId —— 否则"白名单用户"这类策略永远匹配不上。
        resolveRole: (input) => {
          const contactId = resolveContact(input.identities);
          return roleFor({ identities: input.identities, contactId, platformRole: input.platformRole });
        },
      };
    },
  };
}
