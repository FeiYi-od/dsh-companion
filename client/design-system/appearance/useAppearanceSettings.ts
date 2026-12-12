import { useEffect, useRef, useState } from 'react'
import type { AnyTransport } from '../../api/transport.ts'
import { loadAppearance, saveAppearance, type AppearanceLoadResult, type AppearanceState } from './appearance.ts'

export function useAppearanceSettings(transport: AnyTransport | undefined) {
  const [settings, setSettings] = useState<(AppearanceLoadResult & { readonly saving?: boolean }) | undefined>(undefined)
  const current = useRef<AppearanceState | undefined>(undefined)

  useEffect(() => {
    let cancelled = false
    setSettings(undefined)
    void loadAppearance(transport).then((loaded) => {
      if (cancelled) return
      current.current = loaded.state
      setSettings(loaded)
    })
    return () => {
      cancelled = true
      current.current = undefined
    }
  }, [transport])

  const update = async (patch: Partial<AppearanceState>): Promise<void> => {
    if (current.current === undefined) return
    const next = { ...current.current, ...patch }
    current.current = next
    setSettings({ state: next, source: 'local', saving: true })
    const result = await saveAppearance(transport, next)
    if (current.current === next) {
      setSettings({ state: next, source: result.savedRemotely ? 'remote' : 'local', warning: result.warning })
    }
  }

  return { settings, update }
}
