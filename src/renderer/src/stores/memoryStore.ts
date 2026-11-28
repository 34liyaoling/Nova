import { create } from 'zustand'
import { STORAGE_KEYS } from '@/utils/constants'

/**
 * 记忆开关（用户级偏好，本地持久化）。
 *
 * <p>为什么放在 localStorage 而不是后端：开关是「这台设备上我要不要用它」，
 * 不是账号级设定。放本地即时生效、离线可用；每次发消息随请求上行，后端据此决定注入。
 * 将来要做跨设备一致，再迁到用户偏好表即可，接口形状不用变。</p>
 */

function readFlag(key: string, fallback: boolean): boolean {
  const raw = localStorage.getItem(key)
  return raw === null ? fallback : raw === '1'
}

function writeFlag(key: string, value: boolean): void {
  localStorage.setItem(key, value ? '1' : '0')
}

interface MemoryPrefsState {
  /** 云端用户画像（跨设备同步）。 */
  cloudEnabled: boolean
  /** 本地项目记忆（`.nova/memory/project.md`，随项目走）。 */
  localEnabled: boolean
  setCloudEnabled: (next: boolean) => void
  setLocalEnabled: (next: boolean) => void
}

export const useMemoryStore = create<MemoryPrefsState>((set) => ({
  // 默认都开：记忆是「装了就该有用」的能力，默认关会让人以为没这个功能。
  cloudEnabled: readFlag(STORAGE_KEYS.MEMORY_CLOUD_ENABLED, true),
  localEnabled: readFlag(STORAGE_KEYS.MEMORY_LOCAL_ENABLED, true),

  setCloudEnabled: (next) => {
    writeFlag(STORAGE_KEYS.MEMORY_CLOUD_ENABLED, next)
    set({ cloudEnabled: next })
  },

  setLocalEnabled: (next) => {
    writeFlag(STORAGE_KEYS.MEMORY_LOCAL_ENABLED, next)
    set({ localEnabled: next })
  }
}))

/**
 * 供非组件路径读取当前开关（构造工具清单、拼请求体）。
 *
 * <p>直接读 localStorage 而不是取 store 快照：这些调用点发生在 store 之外，
 * 拿快照容易拿到过时值；localStorage 是唯一真值，且同步可读。</p>
 */
export function readMemoryPrefs(): { cloud: boolean; local: boolean } {
  return {
    cloud: readFlag(STORAGE_KEYS.MEMORY_CLOUD_ENABLED, true),
    local: readFlag(STORAGE_KEYS.MEMORY_LOCAL_ENABLED, true)
  }
}
