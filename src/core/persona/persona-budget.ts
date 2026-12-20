/** 宿主的角色槽按 JS 字符串长度计费。世界段和关系段独立留位，优先缩减超长行。 */
export const PERSONA_BUDGET = 4600

function shorten(text: string, limit: number): string {
  if (text.length <= limit) return text
  if (limit < 1) return ''
  return text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u,'') + '…'
}

export function fitPersona(parts: { role: string; world: string; relation: string; diary: string }) {
  const tail = [shorten(parts.world, 720), shorten(parts.relation, 400), shorten(parts.diary, 350)].filter(Boolean)
  const join = (role: string, rest: string[]) => [role, ...rest].filter(Boolean).join('\n\n')
  const room = PERSONA_BUDGET - join('', tail).length - (tail.length ? 2 : 0)
  let role = parts.role
  if (role.length > room) {
    // 按最长行优先缩短，避免一个异常长的职业字段挤掉其他段。
    const lines = role.split('\n')
    let lo = 0, hi = room
    while (lo < hi) {
      const cap = Math.ceil((lo + hi) / 2)
      const length = lines.reduce((n, line) => n + Math.min(line.length, cap), lines.length - 1)
      if (length <= room) lo = cap
      else hi = cap - 1
    }
    if (lo >= 42) role = lines.map(line => shorten(line, lo)).join('\n')
    else {
      // 极端多行导入优先保留身份、称呼、授权和自检，省略冗长样例。
      const important = lines.filter(line => /^(?:【角色身份】|你就是|行为优先级|当前是群聊|当前对象|自称与称呼|- 操作权限|【发出去之前|[1-5]\. )/u.test(line))
      role = shorten(important.map(line => shorten(line, 240)).join('\n'), room)
    }
  }
  const body = join(role, tail)
  const truncated = body !== join(parts.role, [parts.world, parts.relation, parts.diary])
  return { body, usedChars: body.length, budgetChars: PERSONA_BUDGET, truncated,
    omittedCount: [role !== parts.role, parts.world.length > 720, parts.relation.length > 400, parts.diary.length > 350].filter(Boolean).length }
}
