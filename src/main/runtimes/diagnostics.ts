/**
 * 主进程卡顿探针（仅开发态启用）。
 *
 * <p>用途：定位"界面能看见但点不动"这类症状。判断依据很简单——Electron 的主进程
 * 一旦被同步操作阻塞，渲染进程发出的 IPC 就全部排队，表现为窗口不响应。
 * 这里用 250ms 的心跳测量**主线程被占用了多久**，超过阈值就打一行日志。</p>
 *
 * <p>生产态不启用：它会常驻一个定时器，且日志对用户没有意义。</p>
 */
import { app } from 'electron'

const TICK_MS = 250
/** 超过这个时长就算一次可感知的卡顿（人眼约 200ms 起能察觉）。 */
const LAG_THRESHOLD_MS = 400

let timer: NodeJS.Timeout | null = null

/**
 * 安装时的事件循环心跳。
 *
 * @param tag 当前阶段名，出现卡顿时会一并打印，便于对上"卡在哪个同步调用"
 */
export function watchMainThreadLag(tag = 'main'): void {
  if (app?.isPackaged || timer) return
  let last = Date.now()
  timer = setInterval(() => {
    const now = Date.now()
    const gap = now - last
    if (gap > LAG_THRESHOLD_MS) {
      console.log(`[lag] ${tag}: 主线程被阻塞 ${gap}ms`)
    }
    last = now
  }, TICK_MS)
  timer.unref?.()
}

export function stopMainThreadLagWatch(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

/**
 * 给一段同步/异步代码计时并打日志。
 *
 * <p>注意这里刻意用 `console.log`：开发态的主进程 stdout 会出现在 `npm run dev` 终端里，
 * 是排查时最短的一条路径。</p>
 */
export async function timed<T>(label: string, fn: () => Promise<T> | T): Promise<T> {
  const t0 = Date.now()
  try {
    return await fn()
  } finally {
    const ms = Date.now() - t0
    console.log(`[rt] ${label}: ${ms}ms`)
  }
}
