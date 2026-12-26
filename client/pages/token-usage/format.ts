export const number = (value: number) => value.toLocaleString('zh-CN')
export const dollars = (value: number) => value > 0 && value < 0.000001 ? '<$0.000001' :
  '$' + value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 6 })
