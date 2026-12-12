import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function createFixturePersona(personaDir: string) {
  const character = {
    schemaVersion: 2,
    characterId: 'char-test',
    worldId: 'world-test',
    name: '林小雨',
    identity: {
      fullName: '林小雨',
      occupation: { title: '古籍装裱师', organization: '示例书店' },
    },
    rhythm: {
      chronotype: 'regular',
      sleepNeedHours: 8,
      sleepWindow: { earliest: '23:00', latest: '00:30' },
      peakFocusWindows: ['09:00-11:30'],
      energyCurve: Array.from({ length: 24 }, (_, hour) => ({
        hour,
        energy: hour >= 8 && hour <= 21 ? 75 : 30,
      })),
    },
    relationshipBoundaries: {
      tiers: [
        { audience: 'friend', openness: 70, lifeDisclosure: 'normal', visibleScopes: ['daily'], topicsOffLimits: [] },
      ],
    },
    expression: {
      verbosity: 5,
      emotionalDisplay: 4,
      humorStyle: 'dry',
      speechPace: 'moderate',
      diction: 'mixed',
      emojiUse: 'occasional',
      initiative: 'situational',
    },
    personality: {
      bigFive: { openness: 55, conscientiousness: 75, extraversion: 45, agreeableness: 65, neuroticism: 30 },
    },
    interests: [
      {
        interestId: 'int-craft',
        name: '手工装帧',
        heat: 60,
        skill: 30,
        practice: '每天做手工装帧',
        cost: { time: 'fragment', money: 0, space: 'indoor' },
        decayPerDay: 0.5,
        sharingPolicy: 'by-topic',
        artifacts: [],
      },
    ],
    identities: [
      {
        slotId: 'id-main',
        title: '手工装裱值班',
        kind: 'primary',
        organization: '示例书店',
        placeId: 'work-room',
        status: 'active',
        seniority: 50,
        schedule: { days: 'all', shift: 'fixed', startTime: '09:00', endTime: '11:30' },
        transitions: [],
      },
    ],
    longTermGoals: [
      {
        goalId: 'goal-craft',
        statement: '完成手工装帧笔记',
        progressSignal: '完成装帧',
        progress: 10,
      },
    ],
  }

  const worldbook = {
    schemaVersion: 2,
    worldId: 'world-test',
    meta: { fidelity: 'realistic', timezone: '+08:00' },
    epoch: { season: 'winter' },
    livingSpace: { residencePlaceId: 'home' },
    careerTrack: {
      trackId: 'career-book',
      milestones: [
        { milestoneId: 'ms-1', label: '整理书目', deliverable: '完成书目清单', deadlineAnchor: '2026-12-30', riskLevel: 2 },
      ],
    },
    places: [
      { placeId: 'home', name: '公寓住处', category: 'home', indoor: true, travelMinFromHome: 0, openingHours: ['all-day'] },
      { placeId: 'work-room', name: '书店整理室', category: 'workplace', indoor: true, travelMinFromHome: 15, openingHours: ['all-day'] },
    ],
    npcNetwork: [
      {
        npcId: 'npc-mentor',
        name: '陈店长',
        relation: '同事',
        placeRefs: ['work-room'],
        relationshipAxis: { closeness: 3, tension: 1, trend: 'stable' },
      },
    ],
    rules: [
      { ruleId: 'rule-1', statement: '不编造未发生的外部动作' },
    ],
    hardConstraints: [],
  }

  const weekSchedule = {
    schemaVersion: '1.0.0',
    kind: 'week-schedule',
    worldId: 'world-test',
    characterId: 'char-test',
    weekStart: '2026-12-04',
    weekLabel: '测试周',
    days: [
      {
        date: '2026-12-04',
        weekday: 'fri',
        dayType: 'workday',
        energyBudget: 80,
        blocks: [
          {
            blockId: 'blk-fine',
            start: '09:00',
            end: '10:30',
            activityKind: 'fine-work',
            placeRef: 'work-room',
            expectedOutput: '整理手工装帧样书',
            preconditions: [],
            failMode: '手头被打断',
            effort: 3,
            socialLoad: 1,
          },
          {
            blockId: 'blk-nap',
            start: '13:00',
            end: '14:00',
            activityKind: 'sleep',
            placeRef: 'home',
            expectedOutput: '午睡歇息',
            preconditions: [],
            failMode: '没睡着',
            effort: 0,
            socialLoad: 0,
          },
          {
            blockId: 'blk-practice',
            start: '19:00',
            end: '20:30',
            activityKind: 'practice',
            placeRef: 'work-room',
            expectedOutput: '手工装帧练习',
            preconditions: [],
            failMode: '进度慢了点',
            effort: 2,
            socialLoad: 0,
          },
          {
            blockId: 'blk-dinner',
            start: '21:00',
            end: '21:30',
            activityKind: 'meal',
            placeRef: 'home',
            expectedOutput: '吃晚饭',
            preconditions: [],
            failMode: '随便垫了口',
            effort: 0,
            socialLoad: 0,
          },
        ],
      },
    ],
  }

  mkdirSync(personaDir, { recursive: true })
  writeFileSync(join(personaDir, 'character.json'), `${JSON.stringify(character, null, 2)}\n`, 'utf8')
  writeFileSync(join(personaDir, 'worldbook.json'), `${JSON.stringify(worldbook, null, 2)}\n`, 'utf8')
  writeFileSync(join(personaDir, 'week-schedule.json'), `${JSON.stringify(weekSchedule, null, 2)}\n`, 'utf8')
  return { character, worldbook, weekSchedule }
}
