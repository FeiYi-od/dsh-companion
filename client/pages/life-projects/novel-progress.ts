import { computeChaptersPerSession, novelSessionPace } from '../../../src/core/life/novel-pace.ts'
import type { NovelShelfItem, PanelApi } from '../../api/companion.ts'

export async function loadNovelPace(api: PanelApi) {
  const [settings, week] = await Promise.all([api.lifeScheduleSettings?.(), api.lifeCalendar('week')])
  if (!settings) return undefined
  return {
    ...novelSessionPace(settings, week.blocks),
    paused: settings.enableNovelReading === false || settings.leisureWeights?.novel === 0,
  }
}

export function novelProgress(book: NovelShelfItem, plan?: Awaited<ReturnType<typeof loadNovelPace>>) {
  const total = Math.max(0, book.totalChapters)
  const read = book.status === 'reading' ? Math.max(0, Math.min(total, book.readChapters)) : total
  const remaining = total - read
  const percent = total === 0 ? 0 : Math.floor(100 * read / total)
  const summary = () => {
    if (!remaining) return ''
    if (!plan) return '阅读计划待同步'
    if (plan.paused) return '日历已关闭自动安排'
    const weekly = plan.sessionsPerWeek
    if (!weekly) return '本周未安排阅读'
    const pace = computeChaptersPerSession(total, plan.chaptersPerSession, weekly)
    const sessions = Math.ceil(remaining / pace)
    const mode = plan.chaptersPerSession === undefined ? '自动' : '手动'
    return `${mode} · 每次最多 ${pace} 章 · 按本周 ${weekly} 次估算，还需 ${sessions} 次（约 ${Math.ceil(sessions * 7 / weekly)} 天）`
  }
  return { read, total, percent, summary: summary() }
}
