import { AsyncLocalStorage } from 'node:async_hooks'
import type { MemoryPanelViewer } from '../../contracts/providers/memory-panel.ts'

export const panelMemoryViewer = new AsyncLocalStorage<MemoryPanelViewer>()

export function parseMemoryViewer(header: unknown): MemoryPanelViewer | undefined {
  if (typeof header !== 'string') return undefined
  const match = /^(contact|group):([A-Za-z0-9_:-]{1,160})$/u.exec(header)
  if (match === null || match[2] === undefined) return undefined
  return { kind: match[1] === 'contact' ? 'contact' : 'group', id: match[2] }
}
