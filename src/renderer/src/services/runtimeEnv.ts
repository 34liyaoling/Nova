/**
 * 环境事实块的渲染层缓存。
 *
 * <p>主进程侧探测是纯文件系统操作（5–15ms），但走 IPC 仍是异步的。发消息路径上
 * **不能为了它多等一次往返**——所以这里做三件事：</p>
 * <ol>
 *   <li>应用启动时预取一次（`primeRuntimeEnv`），后续命中内存缓存，await 一个已完成的 promise 近似零开销；</li>
 *   <li>带 200ms 硬超时：探测异常时宁可不带环境块先发出去，也绝不卡住首条消息；</li>
 *   <li>失败不缓存、不抛错——环境块是"加分项"，缺了最多是模型多问一句，不能让发送失败。</li>
 * </ol>
 */
import type { RuntimeProbeResult } from '@shared/types'

/** 超时上限：主进程是同步纯 fs 探测，正常远小于此；这里只防 IPC 卡死。 */
const PROBE_TIMEOUT_MS = 200

let cachedBlock: string | null = null
let inflight: Promise<string | null> | null = null

/**
 * 取环境事实块。命中缓存直接返回；未命中则现场探测（带超时）。
 *
 * @returns 失败或超时返回 null —— 调用方应把 null 当作"本次不带环境块"。
 */
export async function getClientEnv(): Promise<string | null> {
  if (cachedBlock) return cachedBlock
  if (inflight) return inflight

  inflight = probeWithTimeout().finally(() => {
    inflight = null
  })
  return inflight
}

/** 应用启动时调用：把探测提前做掉，避免首条消息现探。失败静默。 */
export function primeRuntimeEnv(): void {
  if (cachedBlock || inflight) return
  void getClientEnv()
}

/** 运行时被安装/卸载后调用，下一轮重新探测。 */
export function invalidateClientEnv(): void {
  cachedBlock = null
}

async function probeWithTimeout(): Promise<string | null> {
  const api = window.nova
  if (!api?.probeRuntime) return null

  try {
    const result = await withTimeout(api.probeRuntime(), PROBE_TIMEOUT_MS)
    const block = result?.envBlock?.trim()
    if (!block) return null
    cachedBlock = block
    return block
  } catch (error) {
    console.warn('[runtimeEnv] 环境探测失败，本次不带环境块:', error)
    return null
  }
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`probe timeout ${ms}ms`)), ms)
    p.then(
      (v) => {
        clearTimeout(timer)
        resolve(v)
      },
      (e) => {
        clearTimeout(timer)
        reject(e)
      }
    )
  })
}

/** 供设置页展示用（不参与发送路径）。 */
export async function probeRuntimeDetail(): Promise<RuntimeProbeResult | null> {
  try {
    return (await window.nova?.probeRuntime?.()) ?? null
  } catch {
    return null
  }
}
