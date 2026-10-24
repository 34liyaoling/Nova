/**
 * 运行时自动补装的进度提示。
 *
 * <p>产品决策：<b>不询问用户</b>——环境正常时什么都不做，缺 Python 时后台装好再重试命令。
 * 但"后台装"有个副作用：那条命令会卡住 10 秒左右。不解释的话用户会以为卡死，
 * 所以这里用一条低频 toast 交代"正在准备环境"，装完再报一次结果。</p>
 *
 * <p>刻意不做成弹窗或确认框：这个流程里没有需要用户决定的事。</p>
 */
import { showToast } from '@/components/ui'
import type { RuntimeInstallProgress } from '@shared/types'

let unsubscribe: (() => void) | null = null
let lastPhase: string | null = null

/** 在应用挂载时调用一次；重复调用是安全的。 */
export function registerRuntimeProgressToasts(): void {
  if (unsubscribe) return
  const api = window.nova
  if (!api?.onRuntimeInstallProgress) return

  unsubscribe = api.onRuntimeInstallProgress((p: RuntimeInstallProgress) => {
    // 同一相位只提示一次：uv 的下载阶段会持续若干秒，逐条刷屏没有意义。
    if (p.phase === lastPhase && p.phase !== 'done') return
    lastPhase = p.phase

    switch (p.phase) {
      case 'preparing':
        showToast('info', '正在准备 Python 运行环境…')
        break
      case 'downloading':
        showToast('info', '正在下载 Python（约 21MB），完成后会自动继续')
        break
      case 'verifying':
        showToast('info', '正在验证 Python…')
        break
      case 'done':
        lastPhase = null
        showToast('success', p.message || 'Python 环境已就绪')
        break
      default:
        break
    }
  })
}

/** 供测试或热更新场景重置。 */
export function unregisterRuntimeProgressToasts(): void {
  unsubscribe?.()
  unsubscribe = null
  lastPhase = null
}
