import { app } from 'electron'
import { randomUUID } from 'crypto'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'

/**
 * 本机设备标识：首次调用生成 UUID 并持久化到 userData/device-id。
 *
 * <p>为什么不用硬件指纹：换网卡/主板就会变，且要采集硬件信息。UUID 只要求
 * 「同一份 userData 内稳定」，重装客户端（清空 userData）后会换新 —— 这正是
 * 「设备隔离」想要的结果。</p>
 *
 * <p>缓存到模块变量：一个进程内只读一次盘，同时避免并发首次调用各生成一份。</p>
 */
const DEVICE_ID_FILE = 'device-id'
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

let cached: string | null = null

export function getDeviceId(): string {
  if (cached) return cached
  const file = join(app.getPath('userData'), DEVICE_ID_FILE)

  try {
    if (existsSync(file)) {
      const stored = readFileSync(file, 'utf-8').trim()
      if (UUID_RE.test(stored)) {
        cached = stored
        return stored
      }
    }
  } catch {
    // 读失败（权限/损坏）不阻断启动：下面重新生成一份。
  }

  const id = randomUUID()
  try {
    writeFileSync(file, id, 'utf-8')
  } catch (e) {
    // 落盘失败时本次运行仍可用；下次启动会生成新 id（等同于「新设备」）。
    console.warn('[device] 设备标识落盘失败:', e instanceof Error ? e.message : e)
  }
  cached = id
  return id
}
