import { create } from 'zustand'

/**
 * 插件安装的「进行中」状态。
 *
 * <p><b>为什么放在 store 而不是组件 state</b>：安装一次要下载/校验/落盘，几秒到几十秒，
 * 用户很容易在等的时候切去别的页面再回来。挂在组件上的 busy 会随卸载一起消失，
 * 界面就退回「安装」按钮，像是没点过。放到全局 store 后，页面重新挂载仍能读到。</p>
 *
 * <p>刷新（整页重载）后 store 也会清空，那种情况由 <b>主进程的任务登记表</b>兜底：
 * 页面挂载时问一次 `plugins:install-state`，把仍在 running 的插件重新标成安装中。</p>
 */
interface PluginInstallState {
  /** 正在安装的插件 id 集合（只读使用，变更都走下面三个动作）。 */
  busy: ReadonlySet<string>
  begin: (pluginId: string) => void
  end: (pluginId: string) => void
  /** 从主进程任务表恢复：把仍在 running 的插件补进 busy。 */
  syncRunning: (pluginIds: string[]) => void
}

export const usePluginInstallStore = create<PluginInstallState>((set) => ({
  busy: new Set<string>(),

  begin: (pluginId) =>
    set((state) => {
      if (state.busy.has(pluginId)) return state
      const next = new Set(state.busy)
      next.add(pluginId)
      return { busy: next }
    }),

  end: (pluginId) =>
    set((state) => {
      if (!state.busy.has(pluginId)) return state
      const next = new Set(state.busy)
      next.delete(pluginId)
      return { busy: next }
    }),

  syncRunning: (pluginIds) =>
    set((state) => {
      const missing = pluginIds.filter((id) => !state.busy.has(id))
      if (missing.length === 0) return state
      const next = new Set(state.busy)
      missing.forEach((id) => next.add(id))
      return { busy: next }
    })
}))
