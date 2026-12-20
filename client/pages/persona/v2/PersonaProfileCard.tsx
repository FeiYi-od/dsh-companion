import { ProfilePolicyCard } from './ProfilePolicyCard.tsx'
import { useCallback, useEffect, useRef, useState } from 'react'
import { personaAvatarImageUrl, type PersonaApi, type PersonaAvatarProfile } from '../../../api/persona.ts'
import { toDataUri, validateUpload } from '../../../design-system/appearance/appearance.ts'
import { Button, Notice } from '../../../design-system/components/index.ts'
import { AvatarArt } from '../../../design-system/components/EmptyArt.tsx'
import { PLATFORMS,type PlatformId } from '../../../api/platforms.ts'
import {BrandIcon,BRAND_TINT} from '../../../design-system/components/BrandIcon.tsx'

const MAX_AVATAR_BYTES = 2 * 1024 * 1024

function errorOf(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback
}

function ProfileAvatar({ src, label, size, platform }: { readonly src?: string; readonly label: string; readonly size: number;readonly platform?:PlatformId }) {
  const [failed, setFailed] = useState<string | undefined>(undefined)
  if (platform && (src === undefined || failed === src)) return <BrandIcon brand={platform} color={BRAND_TINT[platform]} size={size} title={label+'暂不可用'} />
  if (src === undefined || failed === src) return <AvatarArt id="default" width={size} />
  return <img className="dshc-pv2__avatar-image" src={src} alt={label} width={size} height={size}
    {...{ referrerPolicy: 'no-referrer' }} onError={() => setFailed(src)} />
}

interface PersonaProfileCardProps {
  readonly api: PersonaApi
  readonly heading: { current: HTMLHeadingElement | null }
  readonly fullName: string
  readonly age?: number
  readonly selfDescription: string
  readonly onEdit: () => void
}

export function PersonaProfileCard({ api, heading, fullName, age, selfDescription, onEdit }: PersonaProfileCardProps) {
  const [profile, setProfile] = useState<PersonaAvatarProfile | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  const [message, setMessage] = useState<string | undefined>(undefined)
  const [pendingImage, setPendingImage] = useState<string | undefined>(undefined)
  const [imageVersion, setImageVersion] = useState<string | undefined>(undefined)
  const [busy, setBusy] = useState<'read' | 'file' | 'save' | 'remove' | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement | null>(null)
  const readRequest = useRef(0)
  const supportsAvatar = api.readAvatar !== undefined
  const available = profile !== undefined && busy === undefined
  const avatar = pendingImage ?? (profile?.url === undefined ? undefined :
    personaAvatarImageUrl(imageVersion ?? profile.updatedAt))

  const reload = useCallback(async () => {
    if (api.readAvatar === undefined) return
    const request = ++readRequest.current
    setBusy('read')
    setError(undefined)
    setMessage(undefined)
    try {
      const next = await api.readAvatar()
      if (request !== readRequest.current) return
      setProfile(next)
      setImageVersion(String(Date.now()))
    } catch (cause) {
      if (request === readRequest.current) setError(errorOf(cause, '暂时无法读取头像与账号资料。'))
    } finally {
      if (request === readRequest.current) setBusy(undefined)
    }
  }, [api.readAvatar])

  useEffect(() => {
    void reload()
    return () => { readRequest.current += 1 }
  }, [reload])

  const chooseImage = async (file: File) => {
    setBusy('file')
    setError(undefined)
    setMessage(undefined)
    try {
      if (file.size > MAX_AVATAR_BYTES) {
        setError('头像大小不能超过 2 MB。')
        return
      }
      const bytes = new Uint8Array(await file.arrayBuffer())
      const result = validateUpload({ bytes, contentType: file.type })
      if (!result.ok || result.mimeType === undefined) {
        setError(result.reason ?? '只支持 PNG、JPG 或 WebP。')
        return
      }
      setPendingImage(toDataUri(bytes, result.mimeType))
    } catch (cause) {
      setError(errorOf(cause, '无法读取选中的图片。'))
    } finally {
      setBusy(undefined)
    }
  }

  const saveAvatar = async () => {
    if (!available || pendingImage === undefined || api.saveAvatar === undefined) return
    setBusy('save')
    setError(undefined)
    setMessage(undefined)
    try {
      const saved = await api.saveAvatar(pendingImage)
      if (saved.url === undefined) throw new Error('暂时无法确认头像是否已保存，请刷新后查看。')
      setProfile((current) => ({ ...saved, automation:current?.automation, platforms: current?.platforms ?? [] }))
      setImageVersion(String(Date.now()))
      setPendingImage(undefined)
      setMessage('头像已保存。')
    } catch (cause) {
      setError(errorOf(cause, '头像保存失败。'))
    } finally {
      setBusy(undefined)
    }
  }

  const removeAvatar = async () => {
    if (!available || profile.url === undefined || api.removeAvatar === undefined) return
    setBusy('remove')
    setError(undefined)
    setMessage(undefined)
    try {
      await api.removeAvatar()
      setProfile((current) => ({ automation:current?.automation, platforms: current?.platforms ?? [] }))
      setPendingImage(undefined)
      setMessage('已恢复默认头像。')
    } catch (cause) {
      setError(errorOf(cause, '无法移除头像。'))
    } finally {
      setBusy(undefined)
    }
  }

  return (
    <>
      <section className="dshc-pv2-profile" aria-label="她的名片">
        <div className="dshc-pv2-profile__head">
          <ProfileAvatar src={avatar} label={pendingImage === undefined ? '人设头像' : '待保存的头像预览'} size={64} />
          <div>
            <p className="dshc-pv2__aside-note">她的名片</p>
            <h2 ref={heading} tabIndex={-1}>{fullName.trim() || '未命名'}</h2>
            {age === undefined ? null : <p className="dshc-pv2__aside-note">{age} 岁</p>}
          </div>
        </div>
        {selfDescription.trim() === '' ? null : <p className="dshc-pv2-profile__description">{selfDescription}</p>}
        {supportsAvatar && api.saveAvatar !== undefined ? (
          <div className="dshc-pv2-profile__avatar-controls">
            <input ref={fileInput} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={(event) => {
              const file = event.currentTarget.files?.[0]
              event.currentTarget.value = ''
              if (file !== undefined && available) void chooseImage(file)
            }} />
            <div className="dshc-pv2-profile__avatar-actions">
              <Button variant="secondary" size="sm" disabled={!available} loading={busy === 'file'} onClick={() => fileInput.current?.click()}>
                选择头像
              </Button>
              {pendingImage === undefined ? (
                profile?.url === undefined || api.removeAvatar === undefined ? null :
                  <Button variant="ghost" size="sm" disabled={!available} loading={busy === 'remove'} onClick={() => void removeAvatar()}>
                    移除头像
                  </Button>
              ) : (
                <>
                  <Button variant="primary" size="sm" disabled={!available} loading={busy === 'save'} onClick={() => void saveAvatar()}>
                    保存头像
                  </Button>
                  <Button variant="ghost" size="sm" disabled={!available} onClick={() => setPendingImage(undefined)}>取消预览</Button>
                </>
              )}
            </div>
            <p className="dshc-pv2__aside-note">PNG、JPG 或 WebP，最大 2 MB。</p>
          </div>
        ) : null}
        {error === undefined ? null : <Notice kind="danger">{error}</Notice>}
        {message === undefined ? null : <Notice kind="success">{message}</Notice>}
        <Button className="dshc-pv2-jump" variant="ghost" size="sm" onClick={onEdit}>返回编辑</Button>
      </section>
      {supportsAvatar ? (
        <section className="dshc-pv2-live" aria-label="她的平台账号">
          <div className="dshc-pv2-profile__accounts-head">
            <h2 className="dshc-pv2__aside-title">她的平台账号</h2>
            <Button variant="ghost" size="sm" disabled={busy !== undefined} loading={busy === 'read'} onClick={() => void reload()}>
              刷新
            </Button>
          </div>
          {profile === undefined && busy === 'read' ? (
            <p role="status" className="dshc-pv2__aside-note">正在同步账号资料…</p>
          ) : (
            <ul className="dshc-pv2-profile__accounts">
              {PLATFORMS.map(({ id, name }) => {
                const platform = profile?.platforms.find((entry) => entry.platform === id)
                return (
                  <li key={id}>
                    <ProfileAvatar key={imageVersion} platform={id} src={platform?.avatarUrl} label={`${name} 账号头像`} size={40} />
                    <div>
                      <strong>{platform?.nickname ?? name}</strong>
                      <p className="dshc-pv2__aside-note">
                        {platform?.nickname === undefined ? '' : `${name} · `}{platform?.status ?? '暂无账号资料'}
                      </p>
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
          {profile?.automation && api.updateProfilePolicy ? <ProfilePolicyCard key={String(profile.automation.at)}
            initial={profile.automation} update={api.updateProfilePolicy} hasImage={!!profile.url} etag={profile.url?.split('?v=')[1]}/> : null}
        </section>
      ) : null}
    </>
  )
}
