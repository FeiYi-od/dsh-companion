/** 下载进度和显存均按字节计。total 为零表示暂时没有总量。 */
export type GpuJob = {
  id: string
  state: 'downloading' | 'done' | 'failed' | 'cancelled'
  bytes: number
  total: number
  reason?: string
}

/** ComfyUI 主设备与安装助手的检测结果，不含地址、密钥或原始节点定义。 */
export type GpuReport = {
  name: string
  total: number
  free: number
  checkpoints: string[]
  unets: string[]
  clips: string[]
  vaes: string[]
  mossNative: boolean
  mossLoader: boolean
  qwen: boolean
  helper: boolean
  mossPath?: string
  installed: string[]
  job?: GpuJob
}
