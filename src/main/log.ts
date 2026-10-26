import { appendFile } from 'fs/promises'
import { join } from 'path'
import { tmpdir } from 'os'

/**
 * 追加一行诊断日志到 `%TEMP%\nova-crash.log`。
 *
 * 为什么落临时目录：主进程崩在 `app ready` 之前时 `app.getPath('userData')` 不可用，
 * 而这条日志的用途正是「终端输出已经消失后还能查」。
 *
 * 写失败一律忽略：诊断日志不能反过来影响主流程。`appendFile` 每次调用自带队列，
 * 多条并发写入按调用顺序落盘，不会交错。
 */
export function crashLog(line: string): void {
  const file = join(tmpdir(), 'nova-crash.log')
  appendFile(file, `${new Date().toISOString()}  ${line}\n`).catch(() => {})
}
