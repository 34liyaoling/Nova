import { create } from 'zustand'
import type { UpdateStatus } from '@shared/update'

/**
 * 更新状态 store：桥接主进程 updater 事件流（设计 §4.2）。
 *
 * init() 幂等：getStatus 对齐快照 + onStatus 订阅事件——渲染层挂载时调用一次，
 * 避免错过窗口创建前主进程已推过的状态（比如首查很快完成时）。
 */
interface UpdateStoreState {
  status: UpdateStatus
  /** init() 是否已执行（防重复订阅）。 */
  initialized: boolean
  init: () => void
  check: () => Promise<void>
  download: () => Promise<void>
  install: () => Promise<void>
  dismiss: (version: string) => Promise<void>
  /** 取消忽略、恢复提醒。 */
  unignore: () => Promise<void>
  /** 关闭失败提示（把主进程的 error 收敛回 idle）。 */
  clearError: () => Promise<void>
}

export const useUpdateStore = create<UpdateStoreState>()((set, get) => ({
  status: { phase: 'idle' },
  initialized: false,

  init: () => {
    const updater = window.nova?.updater
    if (!updater || get().initialized) return
    set({ initialized: true })
    void updater.getStatus().then((status) => set({ status }))
    updater.onStatus((status) => set({ status }))
  },

  check: async () => {
    await window.nova?.updater?.check()
  },

  download: async () => {
    await window.nova?.updater?.download()
  },

  install: async () => {
    await window.nova?.updater?.install()
  },

  dismiss: async (version) => {
    await window.nova?.updater?.dismiss(version)
  },

  unignore: async () => {
    await window.nova?.updater?.unignore()
  },

  clearError: async () => {
    await window.nova?.updater?.clearError()
  }
}))
