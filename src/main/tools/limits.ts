/**
 * 工具等待上限的换算 —— 纯函数，零依赖。
 *
 * <p>从 `tools/command.ts` 抽出：这些常量与钳制逻辑不碰文件系统、不碰 Electron，
 * 抽出来才能被单测直接加载（`tests/command-timeout.test.cjs`）。边界语义集中写在
 * 这里，实现侧只负责调用。</p>
 */

/**
 * 命令同步等待的出厂时长（120 秒）。
 *
 * <p>语义已变：**到点不再杀进程**，而是把等待转成后台任务继续跑。20 秒无新输出会
 * 更早地触发同一个转换。</p>
 *
 * <p>与后端的关系：`run_command` 在后端走长窗口（默认 620s），所以 120 秒的同步
 * 上限不会撞上后端 30 秒的默认窗口。改这个值时务必同步确认后端
 * `agent.tool-wait.long-tool-seconds` 仍大于它 + 余量。</p>
 */
export const DEFAULT_COMMAND_TIMEOUT_MS = 120_000

/** 命令超时的下限 / 上限（渲染层传入的 timeoutMs 会被钳制到这个区间）。 */
export const MIN_COMMAND_TIMEOUT_MS = 1_000
export const MAX_COMMAND_TIMEOUT_MS = 10 * 60_000

/** `get_task_output` 的等待参数边界：默认 60 秒，最长 600 秒。 */
export const DEFAULT_TASK_WAIT_MS = 60_000
export const MIN_TASK_WAIT_MS = 1_000
export const MAX_TASK_WAIT_MS = 600_000

/**
 * 取渲染层传入的超时并钳制到 [MIN_COMMAND_TIMEOUT_MS, MAX_COMMAND_TIMEOUT_MS]。
 *
 * 未传或非有限数值时回退 DEFAULT_COMMAND_TIMEOUT_MS；显式传入的有限值按原样
 * 保留（仍受上下限钳制）。
 */
export function clampCommandTimeout(timeoutMs?: number): number {
  const raw =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs)
      ? timeoutMs
      : DEFAULT_COMMAND_TIMEOUT_MS
  return Math.min(Math.max(raw, MIN_COMMAND_TIMEOUT_MS), MAX_COMMAND_TIMEOUT_MS)
}

/**
 * `waitMs` 钳制：非有限值或非正数回退默认 60s，超出上限按 600s 处理，不报错。
 *
 * <p>「不报错」是刻意的：模型传 999999 本意是「能等多久等多久」，直接失败等于
 * 把一次正常的长任务轮询变成工具错误；钳成边界比报错有用。</p>
 */
export function clampTaskWait(waitMs?: number): number {
  if (typeof waitMs !== 'number' || !Number.isFinite(waitMs) || waitMs <= 0) {
    return DEFAULT_TASK_WAIT_MS
  }
  return Math.min(Math.max(waitMs, MIN_TASK_WAIT_MS), MAX_TASK_WAIT_MS)
}
