import { useState } from 'react'
import { AvatarArt } from '../../design-system/components/EmptyArt.tsx'
import { Button, Icon, Notice, Panel } from '../../design-system/components/index.ts'
import { PageShell } from '../PageShell.tsx'
import type { ContactListModel, PanelApi, PlatformBinding } from '../../api/companion.ts'
import { avatarUrl, platformLabel } from '../../api/companion.ts'
import { useResource } from '../../api/use-resource.ts'

export interface IdentitiesPageProps {
  readonly api?: PanelApi
}

const contactsIsEmpty = (contacts: readonly ContactListModel[]): string | undefined =>
  contacts.length === 0 ? '还没有任何联系人：没有任何平台消息进来过' : undefined

const BINDABLE_PLATFORMS = [
  { id: 'bilibili', label: 'B 站（数字 UID）', placeholder: '例如 100000003', hint: '请输入 B 站数字 UID（mid）；绑定后即使改名也能精确认出主人并互通私聊记忆。' },
  { id: 'wechat', label: '微信（微信号）', placeholder: '例如 your_wechat_id（非 wxid_）', hint: '请输入真实微信号（alias，非 wxid_）；如暂未拿到真实微信号，可在下方填入 wxid_ 作为待核验备选。' },
  { id: 'qq', label: 'QQ（QQ 号）', placeholder: '例如 123456789', hint: '请输入 5~16 位纯数字 QQ 号。' },
  { id: 'zhihu', label: '知乎（账号标识）', placeholder: '例如知乎主页 URL token', hint: '由知乎通道确认的账号 URL token。' },
  { id: 'xiaoheihe', label: '小黑盒（heybox_id）', placeholder: '例如数字 ID', hint: '由小黑盒通道确认的用户 heybox_id。' },
  { id: 'douyin', label: '抖音（账号标识）', placeholder: '私信发送方的数字 UID', hint: '填写给 Agent 发私信的账号 UID，个人主页展示的抖音号可能与它不同。' },
  { id: 'xiaohongshu', label: '小红书（账号标识）', placeholder: '输入小红书账号标识', hint: '绑定后将在对应通道接入后直接识别为主人。' },
  { id: 'tieba', label: '贴吧（账号标识）', placeholder: '输入贴吧账号标识', hint: '绑定后将在对应通道接入后直接识别为主人。' },
] as const

const IDENTIFY_RULES = [
  { platform: 'Bilibili', key: '数字 UID（优先）+ 昵称', note: '已绑定数字 UID 时优先精确匹配，改名后依然认得出你；未绑 UID 时才按昵称精确匹配' },
  { platform: 'QQ', key: 'QQ 号', note: '昵称/群名片/备注仅用于展示；群号与成员 QQ 号分开存' },
  { platform: '微信', key: '微信号（alias）', note: '优先匹配真实微信号（由微信通道 GetContact 解析）；也可登记 wxid_ 作为待核验备选' },
  { platform: '知乎 / 小黑盒 / 抖音 / 小红书 / 贴吧', key: '平台账号 ID', note: '可提前在此绑定主人账号；通道接入后即自动识别主人并互通记忆' },
]

const bindingsOf = (contact: ContactListModel): readonly PlatformBinding[] =>
  contact.bindings.length > 0
    ? contact.bindings
    : contact.keys.map((key) => ({ platform: key.kind, accountId: key.externalId, state: contact.verification }))

const platformsOf = (contact: ContactListModel): readonly string[] => {
  if (contact.platforms.length > 0) return contact.platforms
  const merged: string[] = []
  for (const binding of bindingsOf(contact)) {
    if (!merged.includes(binding.platform)) merged.push(binding.platform)
  }
  for (const family of contact.unbound) {
    if (!merged.includes(family)) merged.push(family)
  }
  return merged
}

function ContactAvatar({ contact }: { readonly contact: ContactListModel }) {
  const [failed, setFailed] = useState(false)
  const target = contact.avatar
  const artFallback = <AvatarArt id={contact.platformCount === 0 ? 'unbound' : 'default'} width={44} />
  if (target === undefined || failed) return artFallback
  return (
    <img
      src={avatarUrl(target)}
      alt={`${contact.displayName} 在 ${platformLabel(target.platform)} 的头像（账号 ${target.accountId}）`}
      width={44}
      height={44}
      loading="lazy"
      decoding="async"
      onError={() => setFailed(true)}
      style={{
        inlineSize: 44,
        blockSize: 44,
        borderRadius: '50%',
        objectFit: 'cover',
        flex: '0 0 auto',
        border: '1px solid var(--dshc-bd-hairline)',
      }}
    />
  )
}

function stateLabel(state: string | undefined): string {
  if (state === 'verified') return '已核验'
  if (state === 'pending-review') return '待核验'
  return state ?? '待核验'
}

function PlatformChip({
  family,
  binding,
  canUnbind,
  busy,
  onUnbind,
}: {
  readonly family: string
  readonly binding: PlatformBinding | undefined
  readonly canUnbind: boolean
  readonly busy: boolean
  readonly onUnbind?: () => void
}) {
  const label = platformLabel(family)
  if (binding === undefined) {
    return (
      <span className="dshc-badge dshc-badge--empty" title={`${label}：未绑定`}>
        {label} 没绑
      </span>
    )
  }
  const account = binding.accountId === undefined || binding.accountId === '' ? '（无账号标识）' : binding.accountId
  return (
    <span className="dshc-badge dshc-badge--ready dshc-id-chip" title={`${label}：${account}（${stateLabel(binding.state)}）`}>
      <span>{label}：{account} · {stateLabel(binding.state)}</span>
      {canUnbind && onUnbind ? (
        <button
          type="button"
          className="dshc-id-chip__remove"
          disabled={busy}
          aria-label={`解绑 ${label} 账号 ${account}`}
          title={`解绑 ${label}`}
          onClick={onUnbind}
        >
          ×
        </button>
      ) : null}
    </span>
  )
}

export function IdentitiesPage({ api }: IdentitiesPageProps) {
  const [reloadSeed, setReloadSeed] = useState(0)
  const [platform, setPlatform] = useState<string>('bilibili')
  const [accountId, setAccountId] = useState('')
  const [nickname, setNickname] = useState('')
  const [peerId, setPeerId] = useState('')
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState<{ readonly kind: 'info' | 'danger'; readonly text: string } | undefined>(undefined)

  const state = useResource<readonly ContactListModel[]>(
    api ? () => api.identityContactList() : undefined,
    contactsIsEmpty,
    `identities:${reloadSeed}`,
  )

  const selectedMeta = BINDABLE_PLATFORMS.find((p) => p.id === platform) ?? BINDABLE_PLATFORMS[0]

  const handleBind = async (event: { preventDefault: () => void }) => {
    event.preventDefault()
    if (!api?.bindOwnerIdentity) return
    const trimmedAccount = accountId.trim()
    const trimmedPeer = peerId.trim()
    if (!trimmedAccount && !(platform === 'wechat' && trimmedPeer)) {
      setFeedback({ kind: 'danger', text: '请先填写要绑定的账号标识。' })
      return
    }
    setBusy(true)
    setFeedback(undefined)
    try {
      const res = await api.bindOwnerIdentity({
        platform,
        accountId: trimmedAccount,
        ...(platform === 'bilibili' && nickname.trim() ? { nickname: nickname.trim() } : {}),
        ...(platform === 'wechat' && trimmedPeer ? { peerId: trimmedPeer } : {}),
      })
      setAccountId('')
      setNickname('')
      setPeerId('')
      const saved=res.bindings.find(b=>b.platform===platform)
      const match=saved?.accountId
      const rows=await api.identityContactList().catch(()=>undefined)
      const confirmed=rows?.some(c=>c.isOwner===true&&bindingsOf(c).some(b=>
        b.platform===platform&&b.state==='verified'&&!!match&&b.accountId===match))
      const account=match?' · 尾号 '+match.slice(-4):''
      setFeedback({
        kind:confirmed?'info':'danger',
        text:platformLabel(platform)+account+(confirmed
          ? ' 已绑定为主人，重新读取核对通过。'+(res.mergedCount?'合并历史身份 '+res.mergedCount+' 个。':'')+
            '私信收发状态可在「运行日志 → 消息与连接」查看。'
          : ' 已提交，尚未从主人记录核对成功，请点击刷新检查。'),
      })
      setReloadSeed((n) => n + 1)
    } catch (error) {
      setFeedback({ kind: 'danger', text: error instanceof Error ? error.message : '绑定失败，请核对账号格式。' })
    } finally {
      setBusy(false)
    }
  }

  const handleUnbind = async (targetPlatform: string, targetAccount?: string) => {
    if (!api?.unbindOwnerIdentity) return
    setBusy(true)
    setFeedback(undefined)
    try {
      await api.unbindOwnerIdentity({ platform: targetPlatform, ...(targetAccount ? { accountId: targetAccount } : {}) })
      setFeedback({
        kind: 'info',
        text: `已解除主人对 ${platformLabel(targetPlatform)}${targetAccount ? `（${targetAccount}）` : ''} 的绑定，并同步撤销受影响的旧会话映射。`,
      })
      setReloadSeed((n) => n + 1)
    } catch (error) {
      setFeedback({ kind: 'danger', text: error instanceof Error ? error.message : '解绑失败，请稍后重试。' })
    } finally {
      setBusy(false)
    }
  }

  return (
    <PageShell
      title="平台身份"
      purpose="各个平台的相认记录与主人跨平台身份绑定。绑定后各平台私聊自动识别为主人并共享同一份记忆。"
      dataSource="identity/contact-list"
      dataState={api ? state.kind : 'unconfigured'}
      actions={
        <Button variant="ghost" size="sm" loading={state.kind === 'loading'} onClick={() => setReloadSeed((n) => n + 1)}>
          刷新
        </Button>
      }
    >
      <div className="dshc-stack">
        {api?.bindOwnerIdentity ? (
          <Panel
            icon={<Icon name="identities" />}
            title="绑定主人跨平台身份"
            variant="read"
            subtitle="即时生效并持久化 · 与 B 站 / 微信 / QQ 等通道插件协同识别"
          >
            {state.kind==='ready' && <div className="dshc-row" style={{flexWrap:'wrap',marginBottom:'var(--dshc-s-3)'}}>
              {state.data.filter(c=>c.isOwner).flatMap(c=>bindingsOf(c)).map(b=>
                <span key={b.platform} className={'dshc-badge dshc-badge--'+(b.state==='verified'?'ready':'empty')}>
                  {platformLabel(b.platform)} · {b.state==='verified'?'已绑定':stateLabel(b.state)} {b.accountId?' · 尾号 '+b.accountId.slice(-4):''}
                </span>)}
            </div>}
            <form className="dshc-id-bind-form" onSubmit={(e) => void handleBind(e)}>
              <div className="dshc-id-bind-grid">
                <label className="dshc-id-field">
                  <span className="dshc-id-field__label">平台</span>
                  <select
                    className="dshc-input"
                    value={platform}
                    onChange={(event) => {
                      setPlatform(event.currentTarget.value)
                      setAccountId('')
                      setNickname('')
                      setPeerId('')
                    }}
                  >
                    {BINDABLE_PLATFORMS.map((p) => (
                      <option key={p.id} value={p.id}>{p.label}</option>
                    ))}
                  </select>
                </label>

                <label className="dshc-id-field">
                  <span className="dshc-id-field__label">
                    {platform === 'bilibili' ? 'B 站 UID（mid）' : platform === 'wechat' ? '微信号（alias）' : platform === 'qq' ? 'QQ 号' : '平台账号 ID'}
                  </span>
                  <input
                    type="text"
                    className="dshc-input"
                    placeholder={selectedMeta.placeholder}
                    value={accountId}
                    onChange={(event) => setAccountId(event.currentTarget.value)}
                  />
                </label>

                {platform === 'bilibili' ? (
                  <label className="dshc-id-field">
                    <span className="dshc-id-field__label">B 站昵称（可选）</span>
                    <input
                      type="text"
                      className="dshc-input"
                      placeholder="仅作辅助展示，改名不影响 UID 识别"
                      value={nickname}
                      onChange={(event) => setNickname(event.currentTarget.value)}
                    />
                  </label>
                ) : null}

                {platform === 'wechat' ? (
                  <label className="dshc-id-field">
                    <span className="dshc-id-field__label">微信协议 wxid（可选备选）</span>
                    <input
                      type="text"
                      className="dshc-input"
                      placeholder="例如 wxid_xxxxxxxx（拿不到微信号时填）"
                      value={peerId}
                      onChange={(event) => setPeerId(event.currentTarget.value)}
                    />
                  </label>
                ) : null}

                <div className="dshc-id-bind-submit">
                  <Button type="submit" variant="primary" size="sm" loading={busy}>
                    绑定为主人
                  </Button>
                </div>
              </div>
              <p className="dshc-read__meta" style={{ margin: '8px 0 0' }}>{selectedMeta.hint}</p>
              <div role="status" aria-live="polite">
                {busy?'正在保存并核对主人身份…':feedback?<Notice kind={feedback.kind} variant="inline"
                  title={feedback.kind==='info'?'主人身份已更新':'请核对绑定结果'}>{feedback.text}</Notice>:null}
              </div>
            </form>
          </Panel>
        ) : null}

        {state.kind === 'loading' ? (
          <Panel title="联系人" variant="plain" state="loading">
            <div className="dshc-skeleton" data-dshc-size="block" />
          </Panel>
        ) : null}

        {state.kind === 'error' ? (
          <Notice kind="danger" variant="inline" title={`读取失败（${state.code}）`}>
            {state.message}
            <div className="dshc-read__meta">{state.hint}</div>
          </Notice>
        ) : null}

        {state.kind === 'empty' ? (
          <Panel title="联系人" variant="read">
            <div className="dshc-empty">
              <AvatarArt id="unbound" />
              {state.reason}
            </div>
          </Panel>
        ) : null}

        {state.kind === 'ready' ? (
          <>
            <Panel
              icon={<Icon name="identities" />}
              title={`联系人（${state.data.length} 个）`}
              variant="read"
              subtitle="8 平台绑定状态 · 头像取自平台本人"
            >
              <div className="dshc-stack">
                {state.data.map((contact) => {
                  const bindings = bindingsOf(contact)
                  const platforms = platformsOf(contact)
                  const boundCount = bindings.length
                  const ownerRow = contact.isOwner === true || contact.displayName === '主人'
                  return (
                    <div key={contact.contactId} className="dshc-stack" style={{ gap: 'var(--dshc-s-2)' }}>
                      <div className="dshc-row">
                        <ContactAvatar contact={contact} />
                        <div style={{ minWidth: 0 }}>
                          <div>
                            <strong>{contact.displayName}</strong>
                            <span
                              className={`dshc-badge ${boundCount === 0 ? 'dshc-badge--empty' : 'dshc-badge--ready'}`}
                              style={{ marginInlineStart: 'var(--dshc-s-2)' }}
                            >
                              已绑定 {boundCount} 个平台
                            </span>
                          </div>
                          <div className="dshc-read__meta">
                            {contact.contactId} · 核验 {stateLabel(contact.verification)} · 修订{' '}
                            {contact.revision ?? '—'}
                            {contact.revoked ? ' · 已解绑' : ''}
                          </div>
                        </div>
                      </div>
                      <div className="dshc-row" style={{ flexWrap: 'wrap' }}>
                        {platforms.map((family) => {
                          const binding = bindings.find((b) => b.platform === family)
                          return (
                            <PlatformChip
                              key={`${contact.contactId}:${family}`}
                              family={family}
                              binding={binding}
                              canUnbind={ownerRow && api?.unbindOwnerIdentity !== undefined}
                              busy={busy}
                              onUnbind={binding ? () => void handleUnbind(family, binding.accountId) : undefined}
                            />
                          )
                        })}
                      </div>
                    </div>
                  )
                })}
              </div>
              <p className="dshc-read__meta">
                已绑定 {state.data.reduce((sum, contact) => sum + bindingsOf(contact).length, 0)} 个平台账号 · 未绑定{' '}
                {state.data.reduce((sum, contact) => sum + contact.unbound.length, 0)} 项
              </p>
              <p className="dshc-read__meta">
                头像：QQ 走 qlogo、B站走官方资料接口，抓到就存到本地（7 天后重抓）；微信与未接入平台拿不到头像，
                显示中性占位 —— 那不是她的脸，也不冒充。
              </p>
            </Panel>

            <Panel icon={<Icon name="security" />} title="识别规则" variant="read" subtitle="确认身份后再授予对应权限">
              <table className="dshc-table">
                <thead>
                  <tr>
                    <th scope="col">平台</th>
                    <th scope="col">识别键</th>
                    <th scope="col">说明</th>
                  </tr>
                </thead>
                <tbody>
                  {IDENTIFY_RULES.map((rule) => (
                    <tr key={rule.platform}>
                      <td>{rule.platform}</td>
                      <td>{rule.key}</td>
                      <td>{rule.note}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </Panel>
          </>
        ) : null}
      </div>
    </PageShell>
  )
}
