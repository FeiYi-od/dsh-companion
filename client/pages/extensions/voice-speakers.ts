import type {LabCapabilities} from '../../../src/contracts/voice-lab.ts'

export const fishyId = 187

/** 工坊用独立标志报告附加声线。普通 VITS 服务按实际数量列出自己的编号。 */
export function localSpeakers(caps: LabCapabilities, voice: string, fallback = 0) {
  const fishy = caps.fishy === 1
  const count = caps.speakers ?? 0
  const numbered = caps.fishy ? Math.min(count, fishyId) : count
  const current = /^\d+$/u.test(voice) ? Number(voice) : -1
  const selected = current >= 0 && current < numbered ? current
    : fishy ? fishyId : fallback < numbered ? fallback : 0
  return {fishy, numbered, selected}
}
