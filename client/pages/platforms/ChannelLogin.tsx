import { useEffect, useRef, useState } from 'react'
import { call, type AnyTransport } from '../../api/transport.ts'
import { WECHAT_PERSONAL_NOTICE, wechatQrDeadline } from '../../api/wechat.ts'
import { Button, Modal } from '../../design-system/components/index.ts'

const channels = {
  douyin: { route: 'douyinProxy', name: '抖音' },
  wechat: { route: 'wechatProxy', name: '微信' },
  zhihu: { route: 'zhihuProxy', name: '知乎' },
  xiaoheihe: { route: 'xiaoheiheProxy', name: '小黑盒' },
} as const

export type ScanPlatform = keyof typeof channels
export function isScanPlatform(id: string): id is ScanPlatform {
  return Object.hasOwn(channels, id)
}

interface ResponseData {
  ok?: boolean
  reason?: string
  message?: string
  phase?: string
  status?: string
  qrStatus?: string
  verification?: 'mobile-sms' | 'push' | 'other'
  retryAfter?: string
  sent?: boolean
  submitted?: boolean
  loggedIn?: boolean
  image?: string
  qrcodeBase64?: string
  qrBase64?: string
  key?: string
  ticket?: string
  expiresAt?: number
  uid?: string
  relay?: boolean
}

function imageSource(raw?: string) {
  if (!raw || typeof raw !== 'string' || raw.length > 1_048_576) return ''
  const bytes = raw.replace(/^data:image\/(?:png|jpe?g|webp);base64,/iu, '').replace(/\s/gu, '')
  if (!/^[a-zA-Z0-9+/]+=*$/u.test(bytes)) return ''
  const format = bytes.startsWith('iVBOR') ? 'png' : bytes.startsWith('/9j/') ? 'jpeg' : bytes.startsWith('UklGR') ? 'webp' : ''
  return format ? 'data:image/' + format + ';base64,' + bytes : ''
}

export function ChannelLogin({ platform, transport, onChanged, onClose }: {
  platform: ScanPlatform
  transport: AnyTransport
  onChanged: () => void
  onClose: () => void
}) {
  const { name, route } = channels[platform]
  const dy = platform === 'douyin'
  const wechat = platform === 'wechat'
  const changed = useRef(onChanged)
  changed.current = onChanged
  const [attempt, setAttempt] = useState(0)
  const wechatConsent = useRef<AnyTransport | undefined>(undefined)
  const [image, setImage] = useState('')
  const [hint, setHint] = useState(wechat ? WECHAT_PERSONAL_NOTICE : '正在获取二维码…')
  const [retry, setRetry] = useState(false)
  const [online, setOnline] = useState<ResponseData | undefined>(undefined)
  const [sms, setSms] = useState(false)
  const [requestSms, setRequestSms] = useState(false)
  const [cooldown, setCooldown] = useState(0)
  const [smsNote, setSmsNote] = useState('')
  const [code, setCode] = useState('')
  const [busy, setBusy] = useState(false)
  const [confirmExit, setConfirmExit] = useState(false)
  const attemptedSms = useRef(false)
  const smsUntil = useRef(0)
  const generation = useRef(0)

  useEffect(() => {
    if (!sms || !requestSms || !cooldown) return
    const id = setInterval(() => setCooldown(Math.max(0, Math.ceil((smsUntil.current-Date.now())/1000))), 500)
    return () => clearInterval(id)
  }, [sms, requestSms, cooldown])

  useEffect(() => {
    if (!dy || !sms || !requestSms || busy || attemptedSms.current) return
    attemptedSms.current = true
    if (!cooldown) void submit('/login/sms/request')
  }, [dy, sms, requestSms, busy, cooldown])

  useEffect(() => {
    if (wechat && (attempt === 0 || wechatConsent.current !== transport)) {
      wechatConsent.current = undefined
      setImage('')
      setOnline(undefined)
      setHint(WECHAT_PERSONAL_NOTICE)
      setAttempt(0)
      return
    }
    let stopped = false
    let timer: ReturnType<typeof setTimeout>
    let query: { key: string } | { ticket: string } | undefined
    let expiry = Date.now() + 180_000
    let failures = 0
    let hasImage = false
    let verifying = false
    attemptedSms.current = false
    generation.current++
    setCooldown(0)
    setSms(false)
    smsUntil.current = 0
    const fail = (message: string) => {
      stopped = true
      clearTimeout(timer)
      setRetry(!wechat)
      setImage('')
      setSms(false)
      setCode('')
      setHint(message)
    }
    setHint('正在获取二维码…')
    setRetry(false)
    setImage('')
    setOnline(undefined)
    setSmsNote('')
    setRequestSms(false)
    setCode('')
    const expire = () => fail(wechat ? '二维码已过期，已停止查询。若微信提示安全限制，请暂停扫码。' : '二维码已过期，请重新获取。')
    async function read(first: boolean) {
      if (stopped) return
      if (!first && Date.now() >= expiry) return expire()
      try {
        const result = await call<ResponseData>(transport, route, {
          path: first || dy || platform === 'zhihu' ? '/login/qr' : '/login/qr/status',
          method: first ? 'POST' : 'GET', ...(query ? { query } : {}),
        })
        if (stopped) return
        if (!result || result.ok === false) {
          if (wechat) return fail(result?.reason ?? '微信接入不可用，请检查安全通知和通道状态。')
          return fail(name + '通道未返回登录信息，请检查插件版本和运行状态。')
        }
        failures = 0
        const status = dy ? result.qrStatus : result.status
        if (dy ? result.loggedIn && result.phase === 'online' : status === 'confirmed' || status === 'success') {
          setOnline(result)
          setImage('')
          setCode('')
          setSms(false)
          setHint(name + '已登录')
          changed.current()
          return
        }
        if (status === 'expired') return expire()
        if (status === 'failed' || status === 'error' || result.phase === 'error' || result.phase === 'offline') {
          if (wechat) return fail(result.message ?? '微信登录未完成，请暂停扫码并查看安全通知。')
          if (platform === 'zhihu' && result.message?.includes('知乎')) {
            return fail('知乎未能校验当前账号，请检查知乎的验证提示，或在「管理」里登录。')
          }
          return fail(name + '登录未完成，请重新获取二维码。')
        }
        if (first && !dy) {
          if (platform === 'zhihu' && result.key) query = { key: result.key }
          else if (result.ticket) query = { ticket: result.ticket }
          else return fail('登录凭据不完整，请重新获取。')
          if (wechat) expiry = wechatQrDeadline(result.expiresAt)
          else if (typeof result.expiresAt === 'number' && result.expiresAt > 1e12) expiry = result.expiresAt
          if (wechat && expiry <= Date.now()) return expire()
        }
        const src = imageSource(result.qrcodeBase64 ?? result.qrBase64 ?? result.image)
        if (src) {
          setImage(src)
          hasImage = true
        } else if (!dy && first) return fail('没有收到有效的二维码，请检查通道配置。')
        const mobile = result.phase === 'verification' && result.verification === 'mobile-sms'
        if (!verifying && (mobile || result.phase === 'sms')) {
          verifying = true
          expiry = Date.now()+180_000
        }
        setSms(result.phase === 'sms' || mobile)
        setRequestSms(mobile)
        if (mobile) {
          const remaining = Math.min(600, Math.max(0, Number(result.retryAfter) || 0))
          if (remaining > 0) {
            smsUntil.current = Math.max(smsUntil.current,Date.now()+remaining*1000)
            attemptedSms.current = true
            setCooldown(remaining)
          }
          setImage('')
          setHint('已扫码 · 请用抖音绑定手机接收短信。')
          timer = setTimeout(() => void read(false), 1500)
          return
        }
        if (result.phase === 'sms' || result.phase === 'verification' || status === 'confirmed') {
          setImage('')
          setHint(result.phase === 'sms' ? '请填写抖音下发的验证码。' :
            result.phase === 'verification' ? (result.verification === 'push' ? '请在手机抖音上确认登录通知。' : '需要额外验证，当前面板暂不支持该方式。') : '手机已确认，正在连接抖音…')
        } else if (status === 'scanned') {
          setImage('')
          if (platform === 'zhihu' && result.message?.includes('额外验证')) setHint('知乎要求额外验证，请在知乎完成验证。')
          else if (platform === 'zhihu' && /核对|校验|更新登录/.test(result.message ?? '')) setHint('已扫码，正在核对知乎账号。')
          else setHint('已扫码，请在手机上确认。')
        }
        else if (hasImage) setHint('请使用手机' + name + '扫一扫')
        else if (dy && !result.phase && !first) return fail('请先在插件商店升级抖音接入通道。')
        timer = setTimeout(() => void read(false), dy && !hasImage ? 800 : 2000)
      } catch {
        if (stopped) return
        if (!wechat && !first && ++failures < 3) {
          setHint('连接中断，正在重试…')
          timer = setTimeout(() => void read(false), 2000)
        } else fail('获取登录状态失败，请检查主人会话和通道连接。')
      }
    }
    timer = setTimeout(() => void read(true), 0)
    return () => { generation.current++; stopped = true; clearTimeout(timer) }
  }, [attempt, dy, name, platform, route, transport, wechat])

  async function submit(path: '/relay' | '/logout' | '/login/sms' | '/login/sms/request') {
    if (busy) return
    if(path==='/login/sms/request' && Date.now()<smsUntil.current)return
    const version=generation.current
    if(path==='/login/sms/request')setSmsNote('正在请求短信验证码…')
    setBusy(true)
    try {
      const body = path === '/login/sms' ? { code } : path === '/relay' ? { uid: online?.uid, enabled: !online?.relay } : {}
      setCode('')
      const result = await call<ResponseData>(transport, 'douyinProxy', { method: 'POST', path, body })
      if(version!==generation.current)return
      if (!result || result.ok === false) throw Error()
      if (path === '/logout') {
        changed.current()
        onClose()
      } else if (path === '/relay') {
        setOnline(current => ({ ...current, relay: result.relay === true }))
        setHint('抖音已登录')
      } else if (path === '/login/sms/request' && result.sent) {
        smsUntil.current=Date.now()+60_000
        setCooldown(60)
        setSmsNote('短信已发送，请在下方输入验证码。')
      } else if (result.submitted) setSmsNote('验证码已提交，正在等待抖音上线。')
      else throw Error()
    } catch {
      if(version!==generation.current)return
      if (path === '/login/sms/request') setSmsNote('未能发送短信，请稍后再试。')
      else if (path === '/login/sms') setSmsNote('验证码未通过，请检查后重试。')
      else setHint('操作未确认，请检查抖音登录状态。')
    } finally {
      setBusy(false)
    }
  }

  return <Modal open size="sm" title={name + (online ? '账号' : '扫码登录')} onClose={onClose}
    footer={wechat && attempt === 0 ? <Button onClick={() => { wechatConsent.current = transport; setAttempt(1) }}>了解风险，申请二维码</Button> :
      retry && !wechat ? <Button onClick={() => setAttempt(n => n + 1)}>重新获取</Button> :
      online ? <Button onClick={onClose}>完成</Button> : undefined}>
    <div style={{ display: 'grid', justifyItems: 'center', gap: 12, textAlign: 'center' }}>
      {image && <img alt={name + '登录二维码'} src={image} width={256} height={256}
        style={{ padding: 16, background: 'var(--dshc-input-fill)', borderRadius: 16, maxWidth: '100%', height: 'auto', boxSizing: 'border-box', imageRendering: 'pixelated' }}
        onError={() => { setHint('二维码无法显示，请重新获取。'); setRetry(true); setImage('') }} />}
      <div role="status" aria-live="polite">{hint}</div>
      {sms && requestSms && <Button disabled={busy || cooldown > 0} onClick={() => void submit('/login/sms/request')}>
        {cooldown > 0 ? cooldown + ' 秒后可重发' : '重新发送验证码'}
      </Button>}
      {sms && smsNote && <div role="status">{smsNote}</div>}
      {sms && <div className="dshc-row">
        <input className="dshc-input" placeholder="短信验证码" type="password" aria-label="抖音验证码" inputMode="numeric" autoComplete="one-time-code"
          onKeyDown={e=>{if(e.key==='Enter'&&code.length>=4&&!busy)void submit('/login/sms')}}
          value={code} onChange={e => setCode(e.currentTarget.value.replace(/\D/gu, '').slice(0, 8))} />
        <Button disabled={busy || code.length < 4} onClick={() => void submit('/login/sms')}>提交验证码</Button>
      </div>}
      {dy && online && <>
        <span className="dshc-read__meta">自动回复只对当前接入账号生效，私信与群聊可在管理页分别设置。</span>
        <Button disabled={busy || !online.uid} onClick={() => void submit('/relay')}>
          {online.relay ? '关闭自动回复' : '开启自动回复'}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={() => confirmExit ? void submit('/logout') : setConfirmExit(true)}>
          {confirmExit ? '确认退出抖音' : '退出账号'}
        </Button>
      </>}
    </div>
  </Modal>
}
