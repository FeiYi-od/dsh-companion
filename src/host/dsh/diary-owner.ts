const ownerTopics: readonly (readonly [RegExp, string])[] = [
  [/日程|日记|人设|近况|今天过得|生活/iu, '聊到了生活或日程'],
  [/知识|学习|阅读|读书|论文/iu, '提到了阅读或学习'],
  [/运维|服务器|NAS|路由|备份|容器|排障|日志|部署/iu, '提到了服务器维护'],
  [/写作|绘画|画画|摄影|创作|音乐/iu, '提到了创作或兴趣'],
  [/天气|晚饭|午饭|早餐|吃饭|散步|睡觉/iu, '聊到了生活小事'],
  [/帮我|麻烦你|一起看看|帮忙|找一下/iu, '找我帮忙看一件事'],
]

export function diaryOwnerObservation(text: string, channel: 'QQ' | 'DSH'): string {
  const topic = ownerTopics.find(([pattern]) => pattern.test(text.slice(0, 3_000)))?.[1]
  return topic === undefined ? `主人通过 ${channel} 发来一条私聊消息` : `主人在 ${channel} 私聊中${topic}`
}
