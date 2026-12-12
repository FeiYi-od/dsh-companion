import { genreOfWorldbook } from '../knowledge/genre.ts'
import type { CreativePlan, CreativeProject } from './creative-plan.ts'

const cultivation: CreativeProject = {
  projectId: 'mountain-school-manuals', title: '山门藏诀残编', format: '仿古诀文与小注',
  artifactKind: 'cultivation', tokenBudget: 49_152, sessionsPerWeek: 1, sessionMinutes: 30,
  purpose: '为仙侠世界写原创虚构功法，以短句、对举和诀后小注写境界、代价与克制关系，功法有不通之处，也有适合修习它的人。',
  outline: [
    '从水静与风止的意象推出「听泉诀」。写诀文、门人注、一道关隘和施展后影响故事的代价。',
    '写一门在雾中保护同行人的身法。用一个失败案例交代为什么不能独自贪快。',
    '写两种功法相遇时的克制关系，保留失败或误解的章节证据。',
  ],
}
const fiction: CreativeProject = {
  projectId: 'practice-fiction-series', title: '纸边短篇', format: '原创短篇或连载',
  artifactKind: 'fiction', tokenBudget: 49_152, sessionsPerWeek: 1, sessionMinutes: 30,
  purpose: '把人设真正留意的小事变成素材。写一个有人物选择与结果的故事，让每期都有可独立理解的小段落。',
  outline: ['用一个具体物件开头，写一次小小的选择及其影响。', '承接上一期留下的困难，给角色一个新的解法或代价。'],
}
const script: CreativeProject = {
  projectId: 'small-tool-workbench', title: '小工具一小时', format: '单文件 JavaScript 小程序',
  artifactKind: 'script', tokenBudget: 65_536, maxArtifactBytes: 12_288, sessionsPerWeek: 1, sessionMinutes: 30,
  purpose: '用现有兴趣里的小问题设计一个只处理输入的独立程序。保留少量输入示例，逐版改进一个行为。',
  outline: ['构思一个只做一件事的小工具，按最小功能交一份完整源文件。', '复用原有程序，补一个容易漏掉的边界，用具体例子说明变化。'],
}
const game: CreativeProject = {
  projectId: 'one-screen-arcade', title: '一屏游戏练习', format: '单页原创小游戏',
  artifactKind: 'game', tokenBudget: 98_304, maxArtifactBytes: 24_576, sessionsPerWeek: 1, sessionMinutes: 35,
  purpose: '设计一屏就够用的原创离线小游戏。写清输入、胜负与重玩，分期打磨一条规则和反馈。',
  outline: ['先完成一屏原型，说明规则、操作和怎样重开。', '改进原型的一处读不懂的反馈，并保留完整文件。'],
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

/** Explicit authored plans take precedence. Leave personas without a creative signal unscheduled. */
export function deriveCreativePlan(character: unknown, worldbook: unknown): CreativePlan {
  if (genreOfWorldbook(worldbook) === 'xianxia') return { projects: [cultivation] }
  const card = record(character)
  const profile = record(card.identity)
  const occupation = typeof profile.occupation === 'string' ? profile.occupation : record(profile.occupation).title
  const rawInterests = record(card.v2).interests ?? card.interests
  const interests = Array.isArray(rawInterests) ? rawInterests.slice(0, 30).map((item) => record(item).name) : []
  const cues = [occupation, ...interests].filter((value): value is string => typeof value === 'string').join('；').slice(0, 2000)
  const projects: CreativeProject[] = []
  if (/写小说|写短篇|小说创作|写作爱好|创意写作|小说家|作家|fiction writ/iu.test(cues)) projects.push(fiction)
  if (/程序员|软件工程|编程|写代码|软件开发|programmer|software develop/iu.test(cues)) projects.push(script)
  if (/做游戏|游戏开发|游戏制作|game develop|game design/iu.test(cues)) projects.push(game)
  return { projects }
}
