import { randomUUID } from 'crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname } from 'path'
import { deviceIdPath, legacyDeviceIdPath } from './paths/novaPaths'

/**
 * 本机设备标识：首次调用生成 UUID 并持久化到 `~/.nova/state/device-id`。
 *
 * <p>为什么不用硬件指纹：换网卡/主板就会变，且要采集硬件信息。UUID 只要求
 * 「同一份用户数据内稳定」，重装客户端（清空用户数据）后会换新 —— 这正是
 * 「设备隔离」想要的结果。</p>
 *
 * <p>旧位置 `<userData>/device-id` 只在首次读取时复制过来（保留原文件），
 * 保证升级后设备标识不变、服务端安装关系不失效。</p>
 *
 * <p>缓存到模块变量：一个进程内只读一次盘，同时避免并发首次调用各生成一份。</p>
 */
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/

let cached: string | null = null

function readValid(file: string): string | null {
  try {
    if (!existsSync(file)) return null
    const stored = readFileSync(file, 'utf-8').trim()
    return UUID_RE.test(stored) ? stored : null
  } catch {
    // 读失败（权限/损坏）不阻断启动：交给调用方走「生成新标识」分支。
    return null
  }
}

export function getDeviceId(): string {
  if (cached) return cached
  const file = deviceIdPath()

  const current = readValid(file)
  if (current) {
    cached = current
    return current
  }

  const legacy = readValid(legacyDeviceIdPath())
  if (legacy) {
    try {
      mkdirSync(dirname(file), { recursive: true })
      copyFileSync(legacyDeviceIdPath(), file)
    } catch (e) {
      // 复制失败仍沿用旧值（本次运行可用），下次启动会再尝试一次。
      console.warn('[device] 设备标识迁移失败:', e instanceof Error ? e.message : e)
    }
    cached = legacy
    return legacy
  }

  const id = randomUUID()
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, id, 'utf-8')
  } catch (e) {
    // 落盘失败时本次运行仍可用；下次启动会生成新 id（等同于「新设备」）。
    console.warn('[device] 设备标识落盘失败:', e instanceof Error ? e.message : e)
  }
  cached = id
  return id
}
