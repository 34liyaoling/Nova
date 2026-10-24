import { create } from 'zustand'
import type {
  ConfigurableRuntime,
  RuntimeInstallProgress,
  RuntimePrefsView,
  RuntimeProbeResult
} from '@shared/types'

/**
 * 运行时状态的单一事实源。
 *
 * <h3>为什么要提到 store</h3>
 * 第一版把探测结果放在 `RuntimeSettingsPanel` 的局部 state 里，结果是：
 * 关掉设置再打开，组件重新挂载、重新探测，中间出现一段"没有状态"的空档；
 * 更糟的是安装期间关掉设置面板，`installing`/`progress` 随组件一起销毁，
 * 再打开就看不到"它还在装"。
 *
 * <p>所以这里承载三件事：<b>探测结果</b>（跨挂载复用）、<b>安装进行态</b>（关面板不丢）、
 * <b>进度</b>（由主进程推送，与面板生命周期解耦）。面板退化成纯展示。</p>
 */
interface RuntimeStoreState {
  probe: RuntimeProbeResult | null
  loading: boolean
  error: string | null
  installing: boolean
  progress: RuntimeInstallProgress | null
  prefs: RuntimePrefsView | null

  /** 拉取探测结果。force=true 时跳过主进程 5 分钟缓存。 */
  refresh: (force?: boolean) => Promise<void>
  /** 仅在还没有数据时拉一次——给面板挂载时用，避免每次打开都闪一下 loading。 */
  ensureLoaded: () => void
  /** 触发安装（自动补装与手动重装共用）。 */
  install: () => Promise<{ ok: boolean; message?: string }>
  /** 读偏好（自定义解释器路径 / 存储位置）。 */
  loadPrefs: () => Promise<void>
  /** 指定/清除某个运行时的可执行文件（null = 回自动探测）。 */
  setOverride: (name: ConfigurableRuntime, path: string | null) => Promise<boolean>
  /** 指定/清除私有运行时根目录（null = 回默认）。 */
  setRootDir: (dir: string | null) => Promise<void>
}

let unsubscribeProgress: (() => void) | null = null

export const useRuntimeStore = create<RuntimeStoreState>((set, get) => ({
  probe: null,
  loading: false,
  error: null,
  installing: false,
  progress: null,
  prefs: null,

  refresh: async (force = false) => {
    // 并发保护：面板与「重新检测」可能同时触发，只保留最后一次结果。
    set({ loading: true, error: null })
    try {
      const api = window.nova
      if (!api?.probeRuntime) throw new Error('当前环境不支持运行时探测')
      const result = await api.probeRuntime(force)
      set({ probe: result })
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) })
    } finally {
      set({ loading: false })
    }
  },

  ensureLoaded: () => {
    if (get().probe || get().loading) return
    void get().refresh()
  },

  install: async () => {
    const api = window.nova
    if (!api?.installPython) return { ok: false, message: '当前环境不支持安装' }

    set({ installing: true, progress: { phase: 'preparing', message: '准备安装…' } })
    try {
      // 进度由主进程推送，store 常驻订阅（见下方 ensureProgressSubscription）。
      ensureProgressSubscription(set)
      const res = await api.installPython()
      if (res.ok) {
        await get().refresh(true)
        return { ok: true }
      }
      return { ok: false, message: res.message }
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : '安装失败' }
    } finally {
      set({ installing: false, progress: null })
    }
  },

  loadPrefs: async () => {
    const api = window.nova
    if (!api?.getRuntimePrefs) return
    try {
      set({ prefs: await api.getRuntimePrefs() })
    } catch {
      /* 偏好读不到就只影响"自定义"入口，不影响状态展示 */
    }
  },

  setOverride: async (name, path) => {
    const api = window.nova
    if (!api?.setRuntimePrefs) return false
    const next = await api.setRuntimePrefs({ overrides: { [name]: path } })
    set({ prefs: next })
    // 路径变了必须重探：否则界面还显示旧状态，用户会以为没生效。
    await get().refresh(true)
    if (path === null) return true
    // 主进程只接受"存在的文件"：没写进去说明路径无效/已消失，必须如实告诉用户，
    // 否则界面弹了"已保存"但状态没变，是最容易让人不信任设置页的一种失败。
    return next.overrides[name] === path
  },

  setRootDir: async (dir) => {
    const api = window.nova
    if (!api?.setRuntimePrefs) return
    set({ prefs: await api.setRuntimePrefs({ rootDir: dir }) })
    await get().refresh(true)
  }
}))

/**
 * 进度订阅只注册一次，且**独立于面板生命周期**。
 *
 * <p>这样用户在安装过程中关掉设置面板，进度依然在写 store；再次打开能立刻看到
 * "正在下载…"，而不是一个空状态或已完成的旧快照。</p>
 */
function ensureProgressSubscription(set: (partial: Partial<RuntimeStoreState>) => void): void {
  if (unsubscribeProgress) return
  const api = window.nova
  if (!api?.onRuntimeInstallProgress) return
  unsubscribeProgress = api.onRuntimeInstallProgress((p) => {
    set({ progress: p })
    // 安装结束（无论是否经本面板触发，比如聊天里的自动补装）都要让探测缓存失效，
    // 否则下次打开设置看到的还是 5 分钟内的旧快照——"装了却不显示"。
    if (p.phase === 'done') {
      void useRuntimeStore.getState().refresh(true)
    }
  })
}
