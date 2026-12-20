import assert from 'node:assert/strict'
import test from 'node:test'
import { parseHomeRequest, type HomeRequest } from '../../src/host/dsh/home-request.ts'

const invitations: Record<HomeRequest, string[]> = {
  snack: [
    '去吃点东西吧', '去吃点心', '大肥鱼，快去吃点儿东西吧～', '吃点小零食呀',
    '来吃点心！', '我请你吃个小蛋糕', '给你吃点心', '请你先去吃饭吧',
  ],
  book: [
    '一起看书', '小肥鱼呀，陪我看一会儿书吧', '咱们一块儿读本书呗！',
    '嘿，鱼鱼，来和我一起看看书呀～', '　我们 一起 去 书房 看书 吧 ！ ',
  ],
  soup: [
    '一起下厨做饭', '一起下厨', '宝贝，和我一起做顿饭吧', '咱俩一起煮点汤',
    '快来陪我做饭呀', '小鲸鱼，跟我一起去厨房做饭～',
  ],
  nap: [
    '去睡觉', '你快去睡觉吧', '宝宝，该睡觉了', '大肥鱼先去睡一会儿吧！',
    '乖乖，去睡个午觉哦', '我来哄你睡觉', '现在就去好好睡一觉吧',
  ],
  bubbles: [
    '一起戳泡泡', '一起来戳戳泡泡吧🫧', '来陪我玩泡泡呀', '小鱼，咱们一起戳破泡泡吧',
  ],
  pet: [
    '摸摸头', '摸摸你的头吧', '小鱼鱼，摸摸小脑袋～', '让我摸一摸你的头呀',
    '给你揉揉头', '大肥鱼，摸摸头啦！❤️', '宝宝，来，摸摸你的小脑袋瓜',
  ],
  stop: [
    '结束互动', '结束这次互动吧', '请停止当前互动', '取消互动', '鱼鱼，先结束居家互动吧。',
  ],
}

for (const [expected, texts] of Object.entries(invitations)) {
  test('直接邀请 ' + expected, () => {
    for (const text of texts) assert.equal(parseHomeRequest(text), expected, text)
  })
}

test('任一活动放进否定、转述、疑问、回忆、条件或命令后都不触发', () => {
  for (const texts of Object.values(invitations)) {
    const action = texts[0]!
    for (const text of [
      '别' + action, '大肥鱼，先不要' + action, '不用' + action, '千万别，' + action,
      '她' + action, '让他' + action, '小王，' + action, '你告诉她' + action,
      '她说，' + action, '我刚才说' + action, '还记得昨天' + action, '上次我们' + action,
      '如果' + action, '等会儿再' + action, '假如你想' + action, '要不' + action + '？',
      '你能' + action + '吗', action + '？', action + '?', action + '了吗', action + '好不好',
      '“' + action + '”', '「' + action + '」', '《' + action + '》', '>' + action,
      '/dsh ' + action, '/发送 QQ好友 12345：' + action, '指令：' + action,
      'https://example.invalid/' + action, action + ' https://example.invalid',
      '请复述\n' + action, action + '\n算了', action + '，算了还是别了',
    ]) assert.equal(parseHomeRequest(text), undefined, text)
  }
})

test('不猜测自述、第三方、否定请求、未来安排或日常闲聊中的意图', () => {
  for (const text of [
    '我去吃点东西吧', '我想去吃点心', '我去睡觉啦', '我要睡觉了', '我们正在一起看书',
    '我和你以前一起做饭', '上次你陪我去吃点心', '大肥鱼刚才去睡觉了', '鱼鱼昨天陪我看书',
    '请她吃点心', '哄她睡觉', '邀请她一起看书', '你陪他去吃点东西吧', '和朋友一起下厨',
    '大家一起戳泡泡', '摸摸他的头', '给我摸摸头', '摸摸小猫的头', '听说她想结束互动',
    '我不想一起看书', '你别去睡觉', '不要结束互动', '不要不去吃点东西', '不玩了',
    '要不要一起看书', '一起看书吗', '你想一起戳泡泡吧', '去吃点什么', '要是能一起下厨就好了',
    '明天一起下厨吧', '吃完饭再去睡觉', '去吃点东西吧，然后一起看书', '摸摸头，结束互动',
    '看书', '睡觉', '做饭', '点心', '泡泡', '结束', '晚安', '互动怎么结束', '摸摸头是什么意思',
    '我摸摸头', '我们看书', '你做饭', '吃饭！',
    '去吃点心。别真的去', '大肥鱼：去吃点心', '「一起看书」这句话', '转发消息：结束互动',
    '去睡觉\r\n', '去睡\u2028觉', '去睡\u200b觉', '', '   ', ' '.repeat(200) + '去睡觉',
  ]) assert.equal(parseHomeRequest(text), undefined, text)
})
